// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {BuckBasketEquityStorage, IBuckNetAccount} from "./BuckBasketEquityStorage.sol";
import {BasketJubileeMath} from "./BasketJubileeMath.sol";
import {BasketMarketOps} from "./BasketMarketOps.sol";
import {IBuckBasketVenue} from "./IBuckBasketVenue.sol";
import {IProtectedBasketCore} from "./IProtectedBasketCore.sol";
import {ProtectedBasketCore} from "./ProtectedBasketCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Position execution for the equity shell. The shell deploys this
/// immutable facet and delegates only while it holds the position lock.
contract BasketExitFacet is BuckBasketEquityStorage {
    using SafeERC20 for IERC20;

    error PositionAssetMismatch();
    error PositionOverflow();

    function depositPosition(uint256 id, address asset, uint256 amount, uint256 minReceived, uint256 minShares)
        external returns (uint256 positionId, uint256 received, uint256 shares)
    {
        if (!_positionEntered) revert NotSelf();
        if (amount == 0) revert Amount0();
        bool existing = id != 0;
        if (existing) {
            if (receipt.ownerOf(id) != msg.sender) revert NotOwner();
            if (deposits[id].token != asset) revert PositionAssetMismatch();
        }
        bool protectedCore = ProtectedBasketCore.enabled();
        if (protectedCore && asset != address(buck)) revert ProtectedBasketCore.CoreAsset();
        uint256 idx = type(uint256).max;
        if (asset != address(buck)) {
            idx = indexOf[asset];
            if (idx == 0) revert NotInBasket();
            idx -= 1;
        }
        Snap memory sn = _snap();

        // One pass over the pools: the guard, the deposit's value, the charge,
        // and the basket at the incumbents' (high) marks.
        uint256 n = constituents.length;
        uint256 feeMax = 0;
        for (uint256 i = 0; i < n; i++) {
            IBuckBasketVenue.Marks memory m = sn.m[i];
            if (defaultMaxDeviationBp > 0 && m.pLow > 0
                && (m.pHigh - m.pLow) * 10000 > m.pLow * defaultMaxDeviationBp) revert Slippage();
            if (constituents[i].feeTier > feeMax) feeMax = constituents[i].feeTier;
        }

        uint256 k = sn.k;
        uint256 charge = asset == address(buck)
            ? feeMax * 1e12 * (1e18 + k) / 2e18
            : (k < 1e18 ? uint256(constituents[idx].feeTier) * 1e12 * (1e18 - k) / 2e18 : 0);
        uint256 S = totalShares;
        uint256 eHigh = _equityS(sn, MARK_HIGH);
        // A live, zero-equity basket has no defined fair entry price. Issuing
        // one share per BUCK would give its existing worthless shares a
        // windfall at the new depositor's expense.
        if (S != 0 && eHigh == 0) revert Underwater();
        if (asset == address(buck)) {
            IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
            if (netAccounting) {
                // A deposit can revalue the mutual claim. Credit only cash
                // actually delivered; reprice the claim after issuing shares.
                uint256 cash = IBuckNetAccount(address(buck)).netBalanceOf(address(this));
                if (cash <= sn.cash) revert NoValue();
                received = cash - sn.cash;
            } else {
                int256 beforeBuckEquity = sn.buckEq;
                _account(sn);
                if (sn.buckEq <= beforeBuckEquity) revert NoValue();
                received = uint256(sn.buckEq - beforeBuckEquity);
            }
        } else {
            uint256 beforeBalance = IERC20(asset).balanceOf(address(this));
            IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
            received = IERC20(asset).balanceOf(address(this)) - beforeBalance;
            idleToken[idx] += received;
        }
        if (received == 0 || received > amount) revert NoValue();
        if (received < minReceived) revert MinOut();
        uint256 value = asset == address(buck)
            ? received : received * sn.m[idx].pLow / (10 ** constituents[idx].decimals);
        if (value == 0) revert NoValue();
        uint256 net = protectedCore
            ? IProtectedBasketCore(address(this)).protectSubscription(received)
            : value * (1e18 - charge) / 1e18;
        shares = S == 0 ? net : net * S / eHigh;
        if (shares == 0 || shares < minShares) revert MinOut();

        if (!existing) id = receipt.nextId();
        Holding storage h = holdings[id];
        if (shares > type(uint128).max - uint256(h.shares)
            || value > type(uint128).max - uint256(h.basis)) revert PositionOverflow();
        uint256 decayed = _withdrawalBasisScaled(id, h.basis);
        _writeBasis(id, decayed + value * BASIS_SCALE);
        h.shares += uint128(shares);
        h.basis += uint128(value);
        Deposit storage d = deposits[id];
        d.buckPrincipal = h.basis;
        if (!existing) {
            d.token = asset;
            d.depositTime = uint64(block.timestamp);
        }
        if (asset != address(buck)) d.tokenPrincipal += received;
        totalShares = S + shares;
        dayFlow += int256(value);
        if (protectedCore) sn = _snap();
        else _account(sn);
        _markS(sn);                                     // the deposit's K, as credit
        if (!existing) assert(receipt.mint(msg.sender) == id);
        // The pro-rata shells' event (the sim reads it): buckMinted is the
        // credit the deposit brings, K x its value.
        emit Deposited(msg.sender, id, asset, amount, k * value / 1e18, 0);
        if (existing) emit PositionIncreased(msg.sender, id, asset, amount, received, shares);
        return (id, received, shares);
    }


    /// @notice Settle a holder's exit and retire the corresponding receipt shares and basis.
    /// The shell has authenticated the owner and will reconcile credit after releasing its lock.
    function exitPosition(uint256 id, uint256 shares, uint256 minBuck, bool inKind, Snap memory sn,
        uint256 openingShortfall)
        external returns (uint256 paid, uint256 retired, uint256 remaining, uint256 remainingBp, uint256 fee)
    {
        if (!_positionEntered) revert NotSelf();
        Holding storage h = holdings[id];
        uint256 equity = _equityS(sn, MARK_TWAP);
        uint256 supply = totalShares;
        uint256 decayed = _withdrawalBasisScaled(id, h.basis);
        uint256 basis = Math.mulDiv(decayed, shares, h.shares) / BASIS_SCALE;
        uint256 worth = Math.mulDiv(shares, equity, supply);
        uint256 cut = worth > basis ? Math.mulDiv((worth - basis) * LAMBDA_BP / 10000, supply, equity) : 0;
        uint256 out = shares - cut;
        uint256 left;
        uint256 releasedSubscription;
        if (ProtectedBasketCore.enabled()) {
            ProtectedBasketCore.State storage core = ProtectedBasketCore.state();
            releasedSubscription = Math.mulDiv(h.basis, out, h.shares);
            core.treasurySubscribed += Math.mulDiv(h.basis, shares, h.shares) - releasedSubscription;
        }
        (paid, left) = _exitShares(out, sn, msg.sender, inKind, openingShortfall, releasedSubscription);
        uint256 paidShares = out - left;
        // Charge the gain fee only on the settled fraction of a clipped exit.
        cut = Math.mulDiv(cut, paidShares, out);
        treasuryShares += cut;
        retired = paidShares + cut;
        remainingBp = _retire(id, h, retired, decayed);
        if (paid < minBuck && !(ProtectedBasketCore.enabled() && totalShares == 0)) revert MinOut();
        return (paid, retired, h.shares, remainingBp, Math.mulDiv(cut, equity, supply));
    }

    /// @dev Retire paid and treasury shares and consume their proportional bases.
    function _retire(uint256 id, Holding storage h, uint256 gone, uint256 decayed)
        internal returns (uint256 remainingBp)
    {
        uint256 priorShares = h.shares;
        h.shares -= uint128(gone);
        h.basis -= uint128(Math.mulDiv(h.basis, gone, priorShares));
        Deposit storage d = deposits[id];
        d.buckPrincipal = h.basis;
        d.tokenPrincipal -= d.tokenPrincipal * gone / priorShares;
        remainingBp = h.shares == 0 ? 0 : uint256(h.shares) * 10000 / (uint256(h.shares) + gone);
        if (h.shares == 0) {
            delete _withdrawalBasis[id];
            receipt.burn(id);
        } else {
            _writeBasis(id, decayed - Math.mulDiv(decayed, gone, priorShares));
        }
    }

    /// @dev Retire `out` shares, paying `to`.  In BUCK from cash when the
    ///      account can spend it and still fund the principal the exit may
    ///      have to retire (at most K x the payment); else from its share of
    ///      the positions (`_exitInKind`): sold for BUCK, or delivered in kind
    ///      on request.  The exit fee (the stress fee's hook) retires the
    ///      shares but leaves its fraction of the assets.  Returns the BUCK
    ///      paid and the shares NOT retired.
    function exitShares(uint256 out, Snap memory sn, address to, bool inKind, uint256 openingShortfall,
                        uint256 releasedSubscription)
        external returns (uint256 pay, uint256 left)
    {
        if (!_positionEntered) revert NotSelf();
        return _exitShares(out, sn, to, inKind, openingShortfall, releasedSubscription);
    }

    function _exitShares(uint256 out, Snap memory sn, address to, bool inKind, uint256 openingShortfall,
                         uint256 releasedSubscription)
        private returns (uint256 pay, uint256 left)
    {
        uint256 S = totalShares;
        bool protectedCore = ProtectedBasketCore.enabled();
        uint256 feeShares = protectedCore && out == S ? 0 : out * eq.exitFeeBp / 10000;
        uint256 fWad = (out - feeShares) * 1e18 / S;
        uint256 eLow = _equityS(sn, MARK_LOW);
        uint256 value = eLow * fWad / 1e18;
        if (value == 0) revert Underwater();
        pay = value * (1e18 - _chargeBuck(sn.k)) / 1e18;

        if (protectedCore) {
            ProtectedBasketCore.state().subscribed -= releasedSubscription;
            return _exitInKind(out, fWad, sn, to, inKind, openingShortfall);
        }

        if (portfolioLimits && netAccounting && netMark && !inKind && address(credit) != address(0) && out < S) {
            uint256 mark = _creditValueS(sn, eLow);
            _markAt(mark);
            uint256 redeemed;
            (pay, redeemed) = BasketJubileeMath.fundExit(address(buck), address(credit), creditId, mark,
                                                         sn.k, sn.spend, sn.lien, pay, out);
            if (redeemed != 0) {
                if (pay > sn.spend) creditLive = true;
                totalShares -= redeemed;
                _payCash(to, pay);
                dayFlow -= int256(pay);
                if (out == redeemed) return (pay, 0);
                out -= redeemed;
                fWad = (out - out * eq.exitFeeBp / 10000) * 1e18 / totalShares;
                sn = _snap();
            }
            (uint256 sold, uint256 remaining) = _exitInKind(out, fWad, sn, to, false, openingShortfall);
            return (pay + sold, remaining);
        }

        // Legacy Buck constrains an implicit draw through this prospective
        // mark. Canonical Buck spends cash only; its final actual collateral
        // and unchanged principal are checked after receipt retirement.
        if (!netAccounting) _markAt(_creditValueS(sn, eLow - pay));
        if (!inKind && pay + (netAccounting ? pay * sn.k / 1e18 : 0) <= _cashAvailable()) {
            totalShares = S - out;
            _payCash(to, pay);
            dayFlow -= int256(pay);
            return (pay, 0);
        }
        (pay, left) = _exitInKind(out, fWad, sn, to, inKind || !netAccounting, openingShortfall);
    }

    /// @dev The pro-rata exit, in kind: fraction `fWad` of every position and
    ///      of the wallet's TOKEN goes to `to` by transfer -- no swap, no
    ///      market moved. Canonical LP proceeds remain cash, never automatic
    ///      repayment. Net equity is paid by retaining TOKEN for a negative
    ///      BUCK residue (released cash + its fraction of cash-principal+claim).
    ///      Actual principal stays fixed; _exitSnapshot guards final backing.
    ///      Legacy Buck alone treats proceeds as implicit repayment. Corners:
    ///        * short of its lien share (leverage above one), it leaves TOKEN
    ///          behind worth the shortfall, at the low marks;
    ///        * legacy: past what an under-water account can spend, the rest stays in
    ///          the receipt as shares at the price that remains -- the exit
    ///          completes, and nobody's claim moves ahead of anybody's.
    function _exitInKind(uint256 out, uint256 fWad, Snap memory sn, address to, bool inKind, uint256 openingShortfall)
        internal returns (uint256 pay, uint256 left)
    {
        uint256 S = totalShares;
        bool protectedCore = ProtectedBasketCore.enabled();
        uint256[] memory corePayout;
        uint256 withheldValue;
        if (protectedCore) {
            uint256 paidShares = out == S ? S : out - out * eq.exitFeeBp / 10000;
            (corePayout, withheldValue) = _releaseCore(sn, paidShares, S);
        } else {
            corePayout = new uint256[](0);
        }
        (int256 residue, uint256 flow) = BasketMarketOps.exitAssets(
            constituents, idleToken, liquidityOf, address(buck), netAccounting, fWad,
            sn.buckEq * int256(fWad) / 1e18 + int256(withheldValue), to, inKind, lendingSleeve, corePayout
        );
        // Close a protected facility before transferring the last holder's
        // BUCK. Grossing up a pre-retirement payout can consume principal cash.
        if (residue > 0 && !(protectedCore && out == S)) {
            uint256 spend = _cashAvailable();
            if (!protectedCore && portfolioLimits && netAccounting && netMark && !inKind) {
                // Selling shifts the LOW mark on the LP that stays. The cash backing
                // the lien is worth one-for-one, so retain the actual post-sale gap.
                Snap memory afterSale = _snap();
                uint256 value = _creditValueS(afterSale, _equityS(afterSale, MARK_LOW));
                uint256 limit = Math.mulDiv(value, afterSale.k, 1e18);
                uint256 allowance = limit + openingShortfall;
                uint256 room = allowance > afterSale.lien ? allowance - afterSale.lien : 0;
                spend = Math.min(spend, room > 0 ? room - 1 : 0);
            }
            pay = uint256(residue) < spend ? uint256(residue) : spend;
            uint256 unpaid = uint256(residue) - pay;
            if (unpaid > 0) {
                if (protectedCore) revert MinOut();
                // Value what stays from a FRESH read: the positions just burned
                // are no longer in the snapshot's marks.
                uint256 eAfter = _equityS(_snap(), MARK_LOW);
                uint256 stay = S - out;
                left = eAfter > unpaid ? unpaid * stay / (eAfter - unpaid) : 0;
            }
            if (pay > 0) _payCash(to, pay);
            flow += pay;
        }
        if (protectedCore && out == S && ProtectedBasketCore.state().subscribed != 0) {
            revert ProtectedBasketCore.CoreUnavailable();
        }
        totalShares = S - out + left;
        dayFlow -= int256(flow);
        // Canonical mode checks/marks after the receipt holding also changes.
        if (!netAccounting) _markS(_snap());
    }

    function _releaseCore(Snap memory sn, uint256 shares, uint256 supply)
        private returns (uint256[] memory payout, uint256 withheldValue)
    {
        payout = new uint256[](constituents.length);
        ProtectedBasketCore.State storage core = ProtectedBasketCore.state();
        for (uint256 i; i < payout.length; ++i) {
            Constituent storage c = constituents[i];
            uint256 proRata = Math.mulDiv(core.units[i], shares, supply);
            payout[i] = ProtectedBasketCore.releaseSlice(c, i, core.subscribed, shares, supply);
            // Compensate for the physical slice that remains to satisfy
            // other receipts' floor, valued at the same LOW mark as the exit.
            withheldValue += Math.mulDiv(proRata - payout[i], sn.m[i].pLow, 10 ** c.decimals);
        }
    }

    /// @notice (1+K)/2 of the dearest pool fee: what placing a BUCK deposit
    ///         costs, charged on BUCK in and BUCK out alike (1e18).
    function _chargeBuck(uint256 k) internal view returns (uint256) {
        uint256 feeMax = 0;
        for (uint256 i = 0; i < constituents.length; i++) {
            if (constituents[i].feeTier > feeMax) feeMax = constituents[i].feeTier;
        }
        return feeMax * 1e12 * (1e18 + k) / 2e18;
    }

}

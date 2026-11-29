// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20}             from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20}          from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IBuckKController}   from "../IBuckKController.sol";
import {BuckBasketReceipt}  from "./BuckBasketReceipt.sol";
import {IBuckBasketVenue}   from "./IBuckBasketVenue.sol";
import {IUniswapV3Factory, IBuckMintBurn} from "./BuckBasketStorage.sol";
import {BuckBasketEquityStorage, IMarkedCredit, IBuckNetAccount, IBasketCreditFund} from "./BuckBasketEquityStorage.sol";
import {IBasketUpkeep} from "./IBasketUpkeep.sol";
import {IBuckBasketPosition} from "./IBuckBasketPosition.sol";
import {IBasketLendingView} from "./IBasketLendingView.sol";
import {ILendingSleeve} from "./ILendingSleeve.sol";
import {IBasketArb} from "./IBasketArb.sol";
import {IBuckFlashBorrower} from "../IBuckFlashBorrower.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BasketExitFacet} from "./BasketExitFacet.sol";
import {BasketJubileeMath} from "./BasketJubileeMath.sol";
import {BasketMarketOps} from "./BasketMarketOps.sol";
import {IBuckNetView} from "../IBuckNetView.sol";


/// @title BuckBasketEquity -- the BuckBasket as equity: shares, one pooled
///        lien, BUCK payouts, a wallet the work wheel places.
///
/// @notice (alberta-buck-ethereum.org, "BuckBasketEquity: the Basket as a Credit Holder".)
///
///         Canonical snapshots distinguish net cash, actual NFT principal
///         and a fee-aware marked Jubilee claim. LP prices include the claim;
///         new-credit collateral excludes it. Canonical credit opening checks
///         the public service identity, Carrying issuer approval where needed,
///         token model and matching credit NFT.
///         Canonical spending/repayment is explicit, and an exit may not make the
///         K shortfall of its activated backing larger. The implicit leveraged
///         flow described below is the legacy fixture path alone.
///
///         The canonical basket is an approved Carrying service. Nominal
///         ERC-20 flow is separate from net cash/ROI/collateral and payouts.
///         It owns one self-issued MARKED
///         BuckCredit (`openCredit`), marked at its equity before it spends,
///         so its limit is K x equity and Buck enforces it.  Its debt is its
///         lien, which earns Jubilee relief like any other.
///
///         A DEPOSIT of TOKEN or BUCK is equity valued in BUCK: at the lower of
///         its pool's spot and TWAP, against the basket at the higher of each
///         pool's, less the pool fee on the swap the wheel will make to place
///         it.  It buys shares, and raises the mark: K x its value of new
///         credit, unless the basket is under water, when it restores the
///         limit first (an under-water account stops issuing).  The asset
///         lands in the WALLET; the wheel's components (the facet) place it,
///         spending the credit.
///
///         A REDEMPTION gives the treasury 25% of the receipt's gain over its
///         cost basis (as shares), and pays the rest in BUCK (owner, 2026-11-14):
///         its value at the exiter's marks (each pool at the lower of spot and
///         TWAP), less the same charge, from the wallet when it can pay that and
///         still fund the principal the exit may have to retire.  Otherwise its
///         fraction of every position and of the wallet's TOKEN is withdrawn and
///         the TOKEN sold through each constituent's own pool
///         (`BasketMarketOps.exitAssets`): the exiter bears the slippage, bounded
///         by its minimum, and the displaced price is the wheel's arbitrage for
///         the holders who stay.  It is paid what its positions released and its
///         TOKEN fetched less its share of the lien; sold short of that share it
///         cannot leave (`Underwater`).  `redeemInKind` delivers the TOKEN by
///         transfer instead, leaving TOKEN behind for its lien share.
///
///         An exit is never refused for being under water.  The TOKEN back the
///         lien, so after the exit the basket retires as much principal as keeps
///         its K shortfall from growing (none while it has room), from the debt
///         share the exiter left as cash; the fund may refuse a retirement larger
///         than its relief liquidity, and the exit then reverts so a smaller one
///         may follow.
///
///         No margin calls: a K cut lowers the limit, never the lien.
///
/// # Dispatch
///
///         Two delegatecall facets over the shared storage: the components
///         (`equityWheel`: wheelDue / wheelStep) and the AMM venue (every
///         other selector, the V3 callbacks included), as the pro-rata shell
///         does.
contract BuckBasketEquity is BuckBasketEquityStorage, IBuckBasketPosition {
    using SafeERC20 for IERC20;
    BasketExitFacet private immutable _exitFacet = new BasketExitFacet();

    error PositionReentrant();
    error PositionAssetMismatch();
    error PositionOverflow();
    error PositionSharesExceeded();
    error NetCreditUnavailable();
    error InvalidNetToken();
    error CreditCashLimit();

    event PositionIncreased(address indexed who, uint256 indexed receiptId, address indexed asset,
                            uint256 nominalAmount, uint256 received, uint256 sharesAdded);
    event PositionReduced(address indexed who, uint256 indexed receiptId, uint256 requestedShares,
                          uint256 paid, uint256 sharesRetired, uint256 sharesRemaining);
    event NetAccountingEnabled();
    event CreditRetired(uint256 indexed tokenId, uint256 principal,
                        uint256 reliefScaled, uint256 cashSpentScaled);

    modifier positionLock() {
        if (_positionEntered || _creditEntered) revert PositionReentrant();
        _positionEntered = true;
        _;
        _positionEntered = false;
    }

    /// @dev A credit operation runs outside the position lock. Both locks
    ///      exclude each other and reject mutating upkeep callbacks; the
    ///      fund may still read the complete, unchanged position inventory.
    modifier creditLock() {
        if (_positionEntered || _creditEntered) revert PositionReentrant();
        _creditEntered = true;
        _;
        _creditEntered = false;
    }

    constructor(
        address _buck,
        address _controller,
        address _v3Factory,
        address _governance,
        uint24  _defaultFeeTier,
        uint32  _twapWindow,
        uint16  _observationCardinality,
        uint256 _defaultMaxDeviationBp,
        uint256 _minSeedLiquidity
    ) {
        require(_buck != address(0) && _controller != address(0)
                && _v3Factory != address(0) && _governance != address(0), "zero addr");
        buck                   = IBuckMintBurn(_buck);
        controller             = IBuckKController(_controller);
        v3Factory              = IUniswapV3Factory(_v3Factory);
        governance             = _governance;
        defaultFeeTier         = _defaultFeeTier;
        twapWindow             = _twapWindow;
        observationCardinality = _observationCardinality;
        defaultMaxDeviationBp  = _defaultMaxDeviationBp;
        minSeedLiquidity       = _minSeedLiquidity;
        eq = EquityParams({floorBp: 100, flowZx100: 200, bandBp: 5000, parkBp: 30000,
                           flowDays: 30, stepBp: 500, weightBandBp: 200, grainPpm: 100,
                           exitFeeBp: 0, swapCapBp: 100, ceilBp: 2000});
        refreshFloorBp = 9900;
        refreshTopBp = 9950;
        response = ResponseParams({leashBp: 3000, interval: 1800, tiltBp: 0, leanCapBp: 0});
        receipt = new BuckBasketReceipt(address(this));
    }

    function _venue() internal view returns (IBuckBasketVenue) {
        return IBuckBasketVenue(address(this));
    }

    // --- Governance ------------------------------------------------------- //

    function setGovernance(address g) external onlyGov {
        if (g == address(0)) revert Gov0();
        governance = g;
    }

    function setVenue(address v) external onlyGov {
        venue = IBuckBasketVenue(v);
        emit VenueSet(v);
    }

    event LendingSleeveSet(address indexed sleeve, LendingParams params);

    function setLendingSleeve(address sleeve, LendingParams calldata p) external onlyGov {
        require(uint256(p.lendCapBp) + uint256(p.idleFloorBp) + uint256(p.ammCapBp) <= 10000, "lending caps");
        lendingSleeve = sleeve;
        lending = p;
        emit LendingSleeveSet(sleeve, p);
        _markS(_snap());
    }

    function setEquityWheel(address w) external onlyGov { equityWheel = w; }

    event ArbitrageCreditorSet(address indexed creditor);

    function setArbitrageCreditor(address source) external onlyGov {
        arbitrageCreditor = source;
        emit ArbitrageCreditorSet(source);
    }

    event ResponseConfigured(ResponseParams params);

    /// @notice Apply the TOKEN-exposure credit limit and its discounted response ceiling.
    function setPortfolioLimits(bool enabled) external onlyGov {
        portfolioLimits = enabled;
        _markS(_snap());
    }

    /// @notice Refresh the most discounted eligible pool below the floor toward the top.
    function setRefreshBand(uint16 floorBp, uint16 topBp) external onlyGov {
        require(floorBp <= topBp && topBp <= 10000, "refresh band");
        refreshFloorBp = floorBp;
        refreshTopBp = topBp;
    }

    /// @dev A target never leans as far as the leash, so the safeguard that
    ///      keeps a constituent inside its leash cannot fight the lean.
    function setResponse(ResponseParams calldata p) external onlyGov {
        require(p.leashBp > 0 && p.leashBp <= 10000 && p.interval > 0
                && p.tiltBp <= 10000 && p.leanCapBp < p.leashBp, "response params");
        response = p;
        emit ResponseConfigured(p);
    }

    event NetMarkSet(bool on);

    /// @notice Mark the credit so that K bounds the lien net of the BUCKs the
    ///         basket still holds in its positions (on), or the whole lien
    ///         (off, as it was made). The next verb or wheel step re-marks.
    function setNetMark(bool on) external onlyGov {
        netMark = on;
        emit NetMarkSet(on);
    }

    event ReferencePriceSet(uint256 indexed i, uint256 priceInBuck);

    /// @notice Set the price constituent i is taken to return to, in BUCK
    ///         units per whole TOKEN as the venue quotes it; zero restores
    ///         its anchor price. It moves rebalancing targets only: the
    ///         reference basket K steers by keeps its quantities.
    function setReferencePrice(uint256 i, uint256 priceInBuck) external onlyGov {
        require(i < constituents.length, "constituent");
        referencePrice[i] = priceInBuck;
        emit ReferencePriceSet(i, priceInBuck);
    }

    function setEquityParams(EquityParams calldata p) external onlyGov {
        if (p.bandBp >= 10000 || p.stepBp == 0 || p.stepBp > 10000
            || p.exitFeeBp > 1000 || p.flowDays == 0 || p.swapCapBp == 0
            || p.swapCapBp > 1000 || p.ceilBp < p.floorBp || p.ceilBp > 10000) revert Bp10000();
        eq = p;
    }

    /// @notice Select the experimental net-token integration before any
    ///         deposits or credit are opened. This mode can invest existing
    ///         BUCK. Credit opening additionally validates the canonical model,
    ///         public service identity and credit binding. Draws are explicit.
    function enableNetAccounting() external onlyGov {
        if (netAccounting || totalShares != 0 || address(credit) != address(0)) revert AlreadyPresent();
        (bool ok, bytes memory data) = address(buck).staticcall(
            abi.encodeWithSelector(IBuckNetView.netBalanceOf.selector, address(this))
        );
        if (!ok || data.length != 32) revert InvalidNetToken();
        netAccounting = true;
        emit NetAccountingEnabled();
    }

    /// @notice Open the basket's credit: a MARKED BuckCredit it issues itself
    ///         (the basket is its own insurer; zero premium), whose face caps
    ///         all it may ever issue at K x face.  Once, by governance, with
    ///         the basket bound as a public, non-Carrying identity.  It is
    ///         activated at the first mark above zero.
    function openCredit(address credit_, uint256 face) external onlyGov {
        _openCredit(credit_, face);
    }

    function _openCredit(address credit_, uint256 face) internal {
        IBasketUpkeep(address(this)).initializeEquityCredit(credit_, face);
    }

    /// @notice Register a constituent (the pro-rata shell's rule: declared
    ///         weights renormalized to 10000, each existing constituent's price
    ///         kept).
    function addBasketToken(address token, uint8 decimals, uint256 initialPriceInBuck,
                            uint256 weightBp, uint24 feeTier)
        external onlyGov returns (address pool)
    {
        return _venue().registerToken(token, decimals, initialPriceInBuck, weightBp, feeTier);
    }

    function constituentsLength() external view returns (uint256) {
        return constituents.length;
    }

    // --- Deposit ------------------------------------------------------------ //

    /// @notice The pro-rata shell's name and arguments (the sim's agents call
    ///         it); the deviation bound is the basket's own guard.
    function depositToken(address token, uint256 amount, uint256)
        external returns (uint256)
    {
        return deposit(token, amount, 0);
    }

    function deposit(address asset, uint256 amount, uint256 minShares)
        public override positionLock returns (uint256 id)
    {
        (id,,) = _deposit(0, asset, amount, 0, minShares);
    }

    /// @notice Add to an existing receipt without creating another NFT.
    /// @dev The same original asset is required so the receipt metadata has
    ///      one unambiguous TOKEN principal. BUCK is credited at its increase
    ///      in the basket's net equity, not the sender's nominal amount.
    function increasePosition(uint256 id, address asset, uint256 amount, uint256 minReceived, uint256 minShares)
        external override positionLock returns (uint256 positionId, uint256 received, uint256 sharesAdded)
    {
        if (id == 0) revert EmptyDeposit();
        return _deposit(id, asset, amount, minReceived, minShares);
    }

    function _deposit(uint256 id, address asset, uint256 amount, uint256 minReceived, uint256 minShares)
        internal returns (uint256 positionId, uint256 received, uint256 shares)
    {
        if (amount == 0) revert Amount0();
        bool existing = id != 0;
        if (existing) {
            if (receipt.ownerOf(id) != msg.sender) revert NotOwner();
            if (deposits[id].token != asset) revert PositionAssetMismatch();
        }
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
        uint256 net = value * (1e18 - charge) / 1e18;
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
        _account(sn);
        _markS(sn);                                     // the deposit's K, as credit
        if (!existing) assert(receipt.mint(msg.sender) == id);
        // The pro-rata shells' event (the sim reads it): buckMinted is the
        // credit the deposit brings, K x its value.
        emit Deposited(msg.sender, id, asset, amount, k * value / 1e18, 0);
        if (existing) emit PositionIncreased(msg.sender, id, asset, amount, received, shares);
        return (id, received, shares);
    }

    // --- Redemption ----------------------------------------------------------- //

    function redeem(uint256 id, uint256 bp) external returns (uint256) {
        return redeem(id, bp, 0);
    }

    /// @notice Redeem `bp` of receipt `id` (0: all of it, the pro-rata shells'
    ///         convention); revert unless at least `minBuck` is paid.
    function redeem(uint256 id, uint256 bp, uint256 minBuck) public returns (uint256 paid) {
        if (receipt.ownerOf(id) != msg.sender) revert NotOwner();
        if (bp == 0) bp = 10000;
        if (bp > 10000) revert Bp10000();
        Holding storage h = holdings[id];
        uint256 shares = uint256(h.shares) * bp / 10000;
        if (shares == 0) revert RedeemZero();
        (paid,,) = _redeemShares(id, h, shares, minBuck, false);
    }

    /// @notice Redeem exactly `shares`; unlike basis-point redemption, zero
    ///         never denotes a full exit. Returns zero ID only if burned.
    function redeemShares(uint256 id, uint256 shares, uint256 minBuck)
        external override returns (uint256, uint256, uint256, uint256)
    {
        return _redeemExact(id, shares, minBuck, false);
    }

    /// @notice The same exit, delivered in kind on the holder's request.
    function redeemInKind(uint256 id, uint256 shares)
        external override returns (uint256, uint256, uint256, uint256)
    {
        return _redeemExact(id, shares, 0, true);
    }

    function _redeemExact(uint256 id, uint256 shares, uint256 minBuck, bool inKind)
        internal returns (uint256 positionId, uint256 paid, uint256 sharesRetired, uint256 sharesRemaining)
    {
        if (receipt.ownerOf(id) != msg.sender) revert NotOwner();
        Holding storage h = holdings[id];
        uint256 priorShares = h.shares;
        if (shares == 0) revert RedeemZero();
        if (shares > priorShares) revert PositionSharesExceeded();
        (paid, sharesRetired, sharesRemaining) = _redeemShares(id, h, shares, minBuck, inKind);
        positionId = sharesRemaining == 0 ? 0 : id;
        emit PositionReduced(msg.sender, id, shares, paid, sharesRetired, sharesRemaining);
    }

    /// @dev The exit runs under the position lock; the principal it must retire to hold the
    ///      basket's K shortfall is retired after the lock is released (a credit operation, which
    ///      the fund values against the complete, settled inventory).
    function _redeemShares(uint256 id, Holding storage h, uint256 shares, uint256 minBuck, bool inKind)
        internal returns (uint256 paid, uint256 retired, uint256 remaining)
    {
        if (_positionEntered || _creditEntered) revert PositionReentrant();
        _positionEntered = true;
        (Snap memory sn, uint256 before) = _exitSnapshot();
        uint256 equity = _equityS(sn, MARK_TWAP);
        uint256 supply = totalShares;
        uint256 decayed = _withdrawalBasisScaled(id, h.basis);
        uint256 basis = Math.mulDiv(decayed, shares, h.shares) / BASIS_SCALE;
        uint256 worth = Math.mulDiv(shares, equity, supply);
        uint256 cut = worth > basis ? Math.mulDiv((worth - basis) * LAMBDA_BP / 10000, supply, equity) : 0;
        uint256 out = shares - cut;
        uint256 left;
        (paid, left) = _exit(out, sn, msg.sender, inKind, before);
        uint256 paidShares = out - left;
        // Charge the gain fee only on the settled fraction of a clipped exit.
        cut = Math.mulDiv(cut, paidShares, out);
        treasuryShares += cut;
        retired = paidShares + cut;
        uint256 remainingBp = _retire(id, h, retired, decayed);
        if (paid < minBuck) revert MinOut();
        _positionEntered = false;
        // The fund's own receipt may have changed: the mark below values its final shares.
        _holdShortfall(before);
        // The pro-rata shells' event: nothing burned, BUCK paid, the cut's value.
        emit Redeemed(msg.sender, id, 0, paid, Math.mulDiv(cut, equity, supply), remainingBp);
        return (paid, retired, h.shares);
    }

    function withdrawalBasis(uint256 id) external view override returns (uint256) {
        return _withdrawalBasisScaled(id, holdings[id].basis) / BASIS_SCALE;
    }

    function _withdrawalBasisScaled(uint256 id, uint256 nominal) internal view returns (uint256) {
        if (nominal == 0) return 0;
        BasisCheckpoint memory checkpoint = _withdrawalBasis[id];
        // Older receipts have one recorded date for their remaining principal.
        if (checkpoint.timestamp == 0) {
            return BasketJubileeMath.decayBasis(nominal * BASIS_SCALE, block.timestamp - deposits[id].depositTime);
        }
        return BasketJubileeMath.decayBasis(checkpoint.amount, block.timestamp - checkpoint.timestamp);
    }

    function _writeBasis(uint256 id, uint256 amount) internal {
        _withdrawalBasis[id] = BasisCheckpoint(uint192(amount), uint64(block.timestamp));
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

    /// @notice The treasury's shares leave by the same door, with no cut.
    function redeemTreasury(uint256 bp, address to) external onlyGov returns (uint256 paid) {
        if (to == address(0)) revert To0();
        uint256 out = treasuryShares * bp / 10000;
        if (out == 0) revert RedeemZero();
        if (_positionEntered || _creditEntered) revert PositionReentrant();
        _positionEntered = true;
        (Snap memory sn, uint256 before) = _exitSnapshot();
        treasuryShares -= out;
        uint256 left;
        (paid, left) = _exit(out, sn, to, false, before);
        treasuryShares += left;
        _positionEntered = false;
        _holdShortfall(before);
    }

    /// @dev Pre: position lock held. Fresh K and complete inventory; returns the
    ///      basket's K shortfall (lien less K x bare collateral) before the exit.
    ///      An exit is never refused for being under water: it may not make
    ///      the shortfall larger (`_holdShortfall`).
    function _exitSnapshot() internal returns (Snap memory s, uint256 shortfall) {
        if (netAccounting) controller.compute();
        s = _snap();
        shortfall = _shortfallS(s);
    }

    /// @dev Post-exit, outside the position lock: retire the principal by which
    ///      the exit made the shortfall larger (from the basket's cash: the debt
    ///      share the leaver left), then require it no larger and mark afresh.
    ///      The fund may refuse a retirement larger than its relief liquidity:
    ///      the exit then reverts, and a smaller one may follow.
    function _holdShortfall(uint256 before) internal {
        if (!netAccounting) return;
        Snap memory s = _snap();
        uint256 grown = _shortfallS(s);
        if (grown > before) {
            this.retireCredit(grown - before, type(uint256).max, 0);
            s = _snap();
            if (_shortfallS(s) > before) revert CreditShortfallIncreased();
        }
        _markS(s);
    }

    function _exit(uint256 out, Snap memory sn, address to, bool inKind, uint256 openingShortfall)
        internal returns (uint256 pay, uint256 left)
    {
        (bool ok, bytes memory result) = address(_exitFacet).delegatecall(
            abi.encodeCall(BasketExitFacet.exitShares, (out, sn, to, inKind, openingShortfall)));
        if (!ok) assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        return abi.decode(result, (uint256, uint256));
    }

    // --- The work wheel's credits (its arbitrage captures) ------------------------ //

    /// @notice TOKEN the wheel captured, into the wallet (equity for every
    ///         holder; Deploy places it).  The pro-rata shell's name, so the
    ///         wheel's arbitrage kind needs no change.
    function creditDepositors(uint256 i, uint256 amount) external positionLock returns (uint128, uint256) {
        _requireIncomeSource();
        IERC20(constituents[i].token).transferFrom(msg.sender, address(this), amount);
        idleToken[i] += amount;
        emit WalletCredited(constituents[i].token, amount);
        return (0, 0);
    }

    /// @notice BUCK the wheel captured, into the basket's account.
    function creditTreasury(uint256 amount) external positionLock {
        _requireIncomeSource();
        IERC20(address(buck)).transferFrom(msg.sender, address(this), amount);
        emit WalletCredited(address(buck), amount);     // canonical cash; legacy implicit repayment
    }

    function _requireIncomeSource() private view {
        if (msg.sender == address(0) || (msg.sender != wheel && msg.sender != arbitrageCreditor)) revert NotWheel();
    }

    /// @notice Retire an exact amount of this basket's issued NFT principal.
    /// @param principal Raw issued BUCK to extinguish, never a coverage-room amount.
    /// @param maxCashCost Maximum full-value wallet BUCK spent, in raw units.
    /// @param minimumReliefScaled Minimum actual net Jubilee relief, scaled by 1e36.
    /// @dev Pre: canonical basket, existing NFT and authorized governor/wheel
    ///      (or an internal self-call), with no position operation in progress.
    ///      K/collateral are refreshed before authorizing the fund; the fund
    ///      owns age, refund, valuation and shared-block liquidity enforcement.
    ///      Post: principal and supply fall only through that real settlement,
    ///      wallet cost fits maxCashCost, and collateral is marked afresh.
    ///      No LP is sold here. Any failure rolls back authorization, owner /
    ///      insurer / fund cash, claim seconds and principal together. A large
    ///      reduction may need smaller calls across blocks; zero never closes
    ///      an NFT or means maximum.
    function retireCredit(uint256 principal, uint256 maxCashCost, uint256 minimumReliefScaled)
        external creditLock returns (uint256 reliefScaled, uint256 cashSpentScaled)
    {
        if (msg.sender != governance && msg.sender != wheel && msg.sender != address(this)) revert NotWheel();
        if (!netAccounting || address(credit) == address(0)) revert NetCreditUnavailable();
        if (principal == 0) revert Amount0();
        controller.compute();
        _markS(_snap());
        IBuckNetAccount token = IBuckNetAccount(address(buck));
        (, uint256 beforeNet) = token.accountBalancesScaled(address(this));
        token.authorizeReduction(creditId, principal, minimumReliefScaled, uint64(block.timestamp));
        (reliefScaled,) = IBasketCreditFund(token.jubilee()).reduce(creditId, principal);
        // Settlement deactivates coverage with the principal; the basket's self-insured,
        // zero-premium backing is all free, so it is activated again (no cash, no principal).
        (uint256 face, uint256 active,) = credit.creditInfo(creditId);
        if (active < face) token.issue(creditId, face - active, 0, 0, address(0));
        (, uint256 afterNet) = token.accountBalancesScaled(address(this));
        cashSpentScaled = beforeNet > afterNet ? beforeNet - afterNet : 0;
        if (Math.ceilDiv(cashSpentScaled, 1e36) > maxCashCost) revert CreditCashLimit();
        Snap memory s = _snap();
        creditLive = s.lien != 0;
        _markS(s);
        emit CreditRetired(creditId, principal, reliefScaled, cashSpentScaled);
    }

    // --- Views ------------------------------------------------------------------ //

    function gross() external view returns (uint256) { return _gross(MARK_TWAP); }
    function grossAt(uint8 mark) external view returns (uint256) { return _gross(mark); }
    function equity() external view returns (uint256) { return _equity(MARK_TWAP); }
    function kNow() external view returns (uint256) { return _k(); }
    /// @notice Outstanding facility issuance, independent of wallet cash.
    function lien() external view returns (uint256) {
        if (netAccounting) {
            if (address(credit) == address(0)) return 0;
            (uint256 principal,) = credit.issuanceOf(creditId);
            return principal;
        }
        int256 s_ = _bk().signedBalanceOf(address(this));
        return s_ < 0 ? uint256(-s_) : 0;
    }
    /// @notice Relief accrued on the lien and not yet paid.
    function reliefAccrued() external view returns (uint256) {
        return netAccounting ? _snap().relief : _bk().reliefOf(address(this));
    }
    /// @notice The mark the credit carries now (the equity it was last marked at).
    function markNow() external view returns (uint256) {
        return address(credit) == address(0) ? 0 : credit.markOf(creditId);
    }
    /// @notice K x the mark, less the lien: the room to issue (< 0: under water).
    function headroom() external view returns (int256) {
        if (netAccounting) return _headroomS(_snap());
        int256 s_ = _bk().signedBalanceOf(address(this));
        uint256 m = address(credit) == address(0) ? 0 : credit.markOf(creditId);
        int256 lim = int256(_k() * m / 1e18);
        return s_ < 0 ? lim + s_ : lim;
    }
    /// @notice Actual canonical wallet cash; legacy fixtures include unused
    ///         headroom. Upkeep's potential issuance budget is separate.
    function liquidity() external view returns (uint256) { return _cashAvailable(); }
    function liquidityTarget() external view returns (uint256) { return _target(); }

    function sharePrice() public view returns (uint256) {
        uint256 S = totalShares;
        return S == 0 ? 1e18 : _equity(MARK_TWAP) * 1e18 / S;
    }

    function valueOf(uint256 id) external view returns (uint256) {
        uint256 S = totalShares;
        // One rounding, matching the fund's fixed-point receipt valuation.
        return S == 0 ? 0 : Math.mulDiv(holdings[id].shares, _equity(MARK_TWAP), S);
    }

    function weightsBp() external view returns (uint256[] memory w) {
        return _weights(false);
    }

    /// @notice The allocation including waiting deposits and harvested TOKEN.
    function responseWeightsBp() external view returns (uint256[] memory) {
        return _weights(true);
    }

    function _weights(bool includeIdle) private view returns (uint256[] memory) {
        return BasketJubileeMath.weights(constituents, liquidityOf, idleToken, includeIdle);
    }

    // --- IBasketLendingView ----------------------------------------------------- //

    function lendingMarket(uint256 i)
        external view returns (address sleeve, bytes32 marketId, uint16 lendCapBp, uint16 idleFloorBp, uint16 ammCapBp)
    {
        sleeve = lendingSleeve;
        marketId = sleeve == address(0) ? bytes32(0) : ILendingSleeve(sleeve).marketIdOf(constituents[i].token);
        LendingParams memory lp = lending;
        return (sleeve, marketId, lp.lendCapBp, lp.idleFloorBp, lp.ammCapBp);
    }

    function constituentInventory(uint256 i)
        external view returns (uint256 idle, uint256 lentPrincipal, uint256 lentRecoverable, uint256 ammUnits)
    {
        idle = idleToken[i];
        address sleeve = lendingSleeve;
        if (sleeve != address(0)) {
            (lentPrincipal,, lentRecoverable) = ILendingSleeve(sleeve).totalAssets(constituents[i].token);
        }
        IBuckBasketVenue.Marks memory m = _marks(i);
        if (m.pTwap > 0) {
            ammUnits = Math.mulDiv(m.posTwap / 2, 10 ** constituents[i].decimals, m.pTwap);
        }
    }

    function creditBuffer()
        external view returns (uint256 buckCash, uint256 targetBuffer, uint256 debt, uint256 creditCap)
    {
        Snap memory s = _snap();
        buckCash = s.spend;
        targetBuffer = _targetS(s);
        debt = s.lien;
        creditCap = address(credit) == address(0) ? 0 : Math.mulDiv(credit.markOf(creditId), s.k, 1e18);
    }

    function redemptionCapacity()
        external view returns (uint256 cashAvailable, uint256 idleTokenValue, uint256 lentLockedValue)
    {
        Snap memory s = _snap();
        cashAvailable = s.spend;
        address sleeve = lendingSleeve;
        for (uint256 i = 0; i < s.m.length; i++) {
            uint256 scale = 10 ** constituents[i].decimals;
            idleTokenValue += idleToken[i] * s.m[i].pLow / scale;
            if (sleeve != address(0)) {
                (uint256 tot, uint256 liq,) = ILendingSleeve(sleeve).totalAssets(constituents[i].token);
                if (tot > liq) lentLockedValue += (tot - liq) * s.m[i].pLow / scale;
            }
        }
    }

    // --- Dispatch: the components facet, else the venue ------------------------- //

    fallback() external {
        bool arb = msg.sig == IBasketArb.executeBasketArb.selector
                || msg.sig == IBasketArb.basketArbPlan.selector
                || msg.sig == IBuckFlashBorrower.onBuckFlash.selector;
        bool setup = msg.sig == IBasketUpkeep.initializeEquityCredit.selector
                  || msg.sig == IBasketUpkeep.authorizeIdentityBinding.selector
                  || msg.sig == IBasketUpkeep.revokeIdentityBinding.selector;
        if ((_positionEntered || _creditEntered) && (setup || msg.sig == IBasketUpkeep.wheelStep.selector
            || msg.sig == bytes4(keccak256("setWheel(address)")))) revert PositionReentrant();
        address v = (setup || arb || msg.sig == IBasketUpkeep.wheelStep.selector
                     || msg.sig == IBasketUpkeep.wheelDue.selector)
            ? equityWheel : address(venue);
        if (v == address(0)) revert VenueUnset();
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let ok := delegatecall(gas(), v, ptr, calldatasize(), 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch ok
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }
}

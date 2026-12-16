// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ProtectedBasketCore} from "./ProtectedBasketCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BuckBasketEquityStorage} from "./BuckBasketEquityStorage.sol";
import {IBuckBasketVenue} from "./IBuckBasketVenue.sol";

interface IAccumulationSleeve {
    function due() external view returns (bool);
    function value() external view returns (uint256);
    function valueAt(uint256[] calldata prices) external view returns (uint256);
    function plan(uint256[] calldata prices, uint256[] calldata book, uint256 budget, uint256 grain)
        external returns (uint256[] memory);
    function planned() external view returns (uint256[] memory);
    function sharesOf(address token) external view returns (uint256);
    function supply(address token, uint256 amount) external returns (uint256);
    function withdraw(address token, uint256 amount, address to) external returns (uint256);
}

interface IBasketRetire {
    function retireCredit(uint256 principal, uint256 maxCashCost, uint256 minimumReliefScaled)
        external returns (uint256 reliefScaled, uint256 cashSpentScaled);
}

/// @title BasketSleeveModule -- the basket's daily trade with its accumulation sleeve.
///
/// @notice Delegatecalled by an upkeep facet on the basket's storage after each response;
///         declares no state. Once a day it asks the sleeve (the basket's `lendingSleeve`) for
///         the units to hold; every response then works toward that plan, one swap per
///         constituent and side, each within the wheel's swap cap. It sells what the sleeve
///         releases through the TOKEN/BUCK pool and retires as much principal as the sale
///         raised, then buys what the sleeve asks for with fresh issue, paid into the pool as
///         the swap's BUCK, and deposits the TOKEN in the sleeve. The sleeve's budget is the
///         basket's issuable room plus (1 - K) of the sleeve's value, the room its own units
///         take as collateral.
contract BasketSleeveModule is BuckBasketEquityStorage {
    using SafeERC20 for IERC20;

    event SleeveTraded(uint256 indexed i, bool bought, uint256 units, uint256 buck);
    event SleeveRetired(uint256 principal, bool ok);

    function sleeveStep() external returns (uint256 work) {
        IAccumulationSleeve sleeve = IAccumulationSleeve(lendingSleeve);
        if (address(sleeve) == address(0)) return 0;
        Snap memory s = _snap();
        bool protectedCore = ProtectedBasketCore.enabled();
        ProtectedBasketCore.State storage core = ProtectedBasketCore.state();
        uint256 openingShortfall = protectedCore ? _shortfallS(s) : 0;
        uint256 n = s.m.length;
        uint256 grain = _grainS(s);
        uint256[] memory target;
        if (sleeve.due()) {
            uint256[] memory prices = new uint256[](n);
            uint256[] memory book = new uint256[](n);
            for (uint256 i; i < n; ++i) {
                prices[i] = s.m[i].pTwap;
                if (protectedCore) book[i] = Math.mulDiv(ProtectedBasketCore.accessible(constituents[i], i), prices[i], 10 ** constituents[i].decimals);
                else book[i] = s.m[i].posTwap / 2 + idleToken[i] * prices[i] / (10 ** constituents[i].decimals);
            }
            uint256 k = s.k > 1e18 ? 1e18 : s.k;
            uint256 budget = _issuableS(s) + sleeve.valueAt(prices) * (1e18 - k) / 1e18;
            target = sleeve.plan(prices, book, budget, grain);
        } else {
            target = sleeve.planned();
            if (target.length != n) return 0;
        }

        uint256 proceeds;
        for (uint256 i; i < n; ++i) {
            address token = constituents[i].token;
            uint256 held = sleeve.sharesOf(token);
            if (target[i] >= held || s.m[i].pHigh == 0) continue;
            uint256 scale = 10 ** constituents[i].decimals;
            uint256 units = held - target[i];
            uint256 most = _swapCap(s.m[i]) * scale / s.m[i].pHigh;
            if (units > most) units = most;
            if (units * s.m[i].pTwap / scale <= grain) continue;
            uint256 got = sleeve.withdraw(token, units, address(this));
            idleToken[i] += got;
            (uint256 spent, uint256 received) = _marketLeg(i, false, got);
            idleToken[i] -= spent;
            proceeds += received;
            ++work;
            emit SleeveTraded(i, false, spent, received);
        }
        if (proceeds > 0 && netAccounting && address(credit) != address(0)) {
            uint256 lien = _snap().lien;
            uint256 principal = Math.min(proceeds, protectedCore ? Math.min(core.overlayPrincipal, lien) : lien);
            if (principal > 0) {
                if (protectedCore) core.overlayRetiring = true;
                try IBasketRetire(address(this)).retireCredit(principal, proceeds, 0) {
                    emit SleeveRetired(principal, true);
                } catch {
                    emit SleeveRetired(principal, false);
                }
                if (protectedCore) core.overlayRetiring = false;
            }
        }

        for (uint256 i; i < n; ++i) {
            address token = constituents[i].token;
            uint256 held = sleeve.sharesOf(token);
            if (target[i] <= held) continue;
            uint256 wanted = (target[i] - held) * s.m[i].pTwap / (10 ** constituents[i].decimals);
            uint256 most = _swapCap(s.m[i]);
            if (wanted > most) wanted = most;
            if (wanted <= grain) continue;
            (uint256 funded, uint256 shortfall) = _fundCash(wanted, true);
            if (funded <= grain) continue;
            if (netAccounting && address(credit) != address(0)) _paymentCredit = creditId + 1;
            (uint256 spent, uint256 got) = IBuckBasketVenue(address(this)).monetaryLeg(i, true, funded);
            _paymentCredit = 0;
            if (protectedCore) core.overlayPrincipal += spent;
            IERC20(token).forceApprove(address(sleeve), got);
            sleeve.supply(token, got);
            _finishBuy(shortfall);
            ++work;
            emit SleeveTraded(i, true, got, spent);
        }
        if (protectedCore) _finishBuy(openingShortfall);
        else _markS(_snap());
    }
}

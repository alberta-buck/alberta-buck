// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BuckBasketEquityStorage} from "./BuckBasketEquityStorage.sol";
import {BasketJubileeMath} from "./BasketJubileeMath.sol";
import {IProtectedBasketCore} from "./IProtectedBasketCore.sol";
import {ProtectedBasketCore} from "./ProtectedBasketCore.sol";
import {ProtectedBasketVault} from "./ProtectedBasketVault.sol";

/// @notice Subscription policy, reached through the protected venue in the basket's storage context.
contract BasketProtectedCoreFacet is BuckBasketEquityStorage {
    uint256 private constant MAX_FILLS = 8;

    event ProtectedCoreEnabled(address indexed vault);
    event ProtectedCoreFilled(uint256 indexed constituent, uint256 units, uint256 principal);
    event ProtectedSubscription(uint256 deposit, uint256 totalSubscribed, uint256 principal, uint256 lowValue);

    function enableProtectedCore() external onlyGov {
        if (ProtectedBasketCore.enabled() || !netAccounting || !netMark || !portfolioLimits
            || _positionEntered || _creditEntered || totalShares != 0 || receipt.nextId() != 1
            || address(credit) == address(0) || constituents.length == 0
            || defaultMaxDeviationBp == 0 || defaultMaxDeviationBp > 1000) {
            revert ProtectedBasketCore.CoreUnavailable();
        }
        for (uint256 i; i < constituents.length; ++i) {
            if (constituents[i].basketAmount == 0 || constituents[i].decimals > 38) {
                revert ProtectedBasketCore.CoreUnavailable();
            }
        }
        ProtectedBasketVault vault = new ProtectedBasketVault();
        ProtectedBasketCore.state().vault = vault;
        emit ProtectedCoreEnabled(address(vault));
    }

    function protectedCoreVault() external view returns (address) {
        return address(ProtectedBasketCore.state().vault);
    }

    function protectedCoreState(uint256 i) external view returns (uint256 subscribed, uint256 required, uint256 held) {
        ProtectedBasketCore.State storage core = ProtectedBasketCore.state();
        subscribed = core.subscribed;
        required = ProtectedBasketCore.required(constituents[i], subscribed);
        held = ProtectedBasketCore.accessible(constituents[i], i);
    }

    function protectedCoreDebts() external view returns (uint256 core, uint256 overlay) {
        if (!ProtectedBasketCore.enabled()) return (0, 0);
        (uint256 total,) = credit.issuanceOf(creditId);
        overlay = Math.min(total, ProtectedBasketCore.state().overlayPrincipal);
        core = total - overlay;
    }

    function protectedTreasurySubscription() external view returns (uint256) {
        return ProtectedBasketCore.state().treasurySubscribed;
    }

    function protectSubscription(uint256 deposit) external returns (uint256 shareValue) {
        if (msg.sender != address(this) || !_positionEntered) revert NotSelf();
        ProtectedBasketCore.State storage core = ProtectedBasketCore.state();
        if (address(core.vault) == address(0)) revert ProtectedBasketCore.CoreUnavailable();

        controller.compute();
        Snap memory opening = _snap();
        // The deposit's own liquid cash can collateralize new principal. Each
        // further draw is backed by settled cash and the physical units already filled.
        _markS(opening);
        BasketJubileeMath.activateAndDraw(address(buck), address(credit), creditId, 0);
        creditLive = true;
        uint256 subscribed = core.subscribed + deposit;
        uint256 spend;
        uint256 acquiredValue;
        for (uint256 i; i < constituents.length; ++i) {
            Constituent storage c = constituents[i];
            uint256 target = ProtectedBasketCore.required(c, subscribed);
            uint256 held = core.units[i];
            if (ProtectedBasketCore.accessible(c, i) != held) revert ProtectedBasketCore.CoreUnavailable();
            if (target <= held) continue;
            uint256 units = target - held;
            acquiredValue += Math.mulDiv(units, opening.m[i].pLow, 10 ** c.decimals);
            spend += _fill(core, i, target, _swapCap(opening.m[i]));
        }
        _finishBuy(0);
        if (spend >= deposit + acquiredValue) revert Underwater();
        core.subscribed = subscribed;
        emit ProtectedSubscription(deposit, subscribed, spend, acquiredValue);
        // Spread, fees and carrying discount are charged to the subscriber
        // through the value of actual units acquired, net of actual issuance.
        return deposit + acquiredValue - spend;
    }

    function _fill(ProtectedBasketCore.State storage core, uint256 i, uint256 target, uint256 depthCap)
        private returns (uint256 totalSpent)
    {
        Constituent storage c = constituents[i];
        uint256 scale = 10 ** c.decimals;
        IProtectedBasketCore venue_ = IProtectedBasketCore(address(this));
        for (uint256 j; j < MAX_FILLS && core.units[i] < target; ++j) {
            Snap memory s = _snap();
            _markS(s);
            uint256 limit = Math.min(depthCap - totalSpent, _issuableS(s));
            // pTwap is net-valued. Use the nominal TWAP for a bound on the
            // actual fresh, fully spendable BUCK paid to the pool.
            uint256 nominal = IProtectedBasketPrice(address(this)).protectedCorePrice(i);
            uint256 maxPrice = Math.mulDiv(nominal, 10000, 10000 - defaultMaxDeviationBp, Math.Rounding.Ceil);
            if (maxPrice == 0) revert ProtectedBasketCore.CoreUnavailable();
            uint256 units = Math.min(target - core.units[i], Math.mulDiv(limit, scale, maxPrice));
            if (units == 0) revert ProtectedBasketCore.CoreUnavailable();
            uint256 spent = venue_.buyProtectedUnits(i, address(core.vault), units, limit, creditId);
            core.units[i] += units;
            totalSpent += spent;
            emit ProtectedCoreFilled(i, units, spent);
        }
        if (core.units[i] != target) revert ProtectedBasketCore.CoreUnavailable();
    }
}

interface IProtectedBasketPrice {
    function protectedCorePrice(uint256 i) external view returns (uint256);
}

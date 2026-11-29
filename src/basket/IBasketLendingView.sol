// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

/// @notice Companion view interface for a lending-enabled basket, keeping `IBasketView`
///         binary-compatible for existing observers (PairSignals, PairRebalancePolicy).
interface IBasketLendingView {
    function lendingMarket(uint256 i)
        external view returns (address sleeve, bytes32 marketId, uint16 lendCapBp, uint16 idleFloorBp, uint16 ammCapBp);

    function constituentInventory(uint256 i)
        external view returns (uint256 idle, uint256 lentPrincipal, uint256 lentRecoverable, uint256 ammUnits);

    function creditBuffer()
        external view returns (uint256 buckCash, uint256 targetBuffer, uint256 debt, uint256 creditCap);

    function redemptionCapacity()
        external view returns (uint256 cashAvailable, uint256 idleTokenValue, uint256 lentLockedValue);
}

// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

interface IProtectedBasketCore {
    function enableProtectedCore() external;
    function protectedCoreVault() external view returns (address);
    function protectedCoreState(uint256 i) external view returns (uint256 subscribed, uint256 required, uint256 held);
    function protectedCoreDebts() external view returns (uint256 core, uint256 overlay);
    function protectedTreasurySubscription() external view returns (uint256);
    function protectSubscription(uint256 deposit) external returns (uint256 shareValue);
    function buyProtectedUnits(uint256 i, address to, uint256 units, uint256 maxSpend, uint256 creditId)
        external returns (uint256 spent);
}

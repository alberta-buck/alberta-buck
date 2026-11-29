// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

/// @notice Adapter interface isolating the basket from lending-venue specifics
///         (MiniMorpho in local simulation / Morpho Blue or Aave on mainnet).
interface ILendingSleeve {
    function supply(address token, uint256 amount) external returns (uint256 shares);
    function withdraw(address token, uint256 amount, address to) external returns (uint256 received);
    function withdrawShares(address token, uint256 shares, address to) external returns (uint256 received);
    function accrue(address token) external;

    /// @notice Returns (totalAssets, liquidAssets, recoverableAssets) for the basket's position in `token`.
    function totalAssets(address token) external view returns (uint256 total, uint256 liquid, uint256 recoverable);
    function sharesOf(address token) external view returns (uint256);
    function marketIdOf(address token) external view returns (bytes32);
}

// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

/// @notice Interest rate model interface compatible with Morpho Blue's pull-rate pattern.
interface IMiniIrm {
    /// @notice Annualized borrow rate in WAD (1e18 = 100% APR).
    function borrowRate(uint256 totalSupplyAssets, uint256 totalBorrowAssets) external view returns (uint256);
}

/// @notice Price oracle interface returning collateral price in loanToken units scaled by 1e36.
///         For a commodity TOKEN loan with BUCK collateral, price = (TOKEN per BUCK) * 1e36
///         adjusted for token decimals: (collateral * price) / 1e36 = collateral value in loanToken.
interface IMiniOracle {
    function price() external view returns (uint256);
}

/// @notice Minimal isolated lending market interface modeled on Morpho Blue.
///         Designed for deterministic execution in Foundry, pyrevm, and webevm.
interface IMiniMorpho {
    struct MarketParams {
        address loanToken;
        address collateralToken;
        address oracle;
        address irm;
        uint256 lltv; // WAD (e.g. 0.80e18 = 80%)
    }

    struct Market {
        uint128 totalSupplyAssets;
        uint128 totalSupplyShares;
        uint128 totalBorrowAssets;
        uint128 totalBorrowShares;
        uint128 lastUpdate;
        uint128 badDebtAssets;
    }

    struct Position {
        uint256 supplyShares;
        uint128 borrowShares;
        uint128 collateral;
    }

    function id(MarketParams calldata params) external pure returns (bytes32);
    function createMarket(MarketParams calldata params) external returns (bytes32 marketId);
    function accrueInterest(MarketParams calldata params) external;

    function supply(MarketParams calldata params, uint256 assets, address onBehalf)
        external returns (uint256 assetsSupplied, uint256 sharesSupplied);
    function withdraw(MarketParams calldata params, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external returns (uint256 assetsWithdrawn, uint256 sharesWithdrawn);

    function supplyCollateral(MarketParams calldata params, uint256 assets, address onBehalf) external;
    function withdrawCollateral(MarketParams calldata params, uint256 assets, address onBehalf, address receiver) external;

    function borrow(MarketParams calldata params, uint256 assets, address onBehalf, address receiver)
        external returns (uint256 assetsBorrowed, uint256 sharesBorrowed);
    function repay(MarketParams calldata params, uint256 assets, uint256 shares, address onBehalf)
        external returns (uint256 assetsRepaid, uint256 sharesRepaid);

    function liquidate(MarketParams calldata params, address borrower, uint256 seizedAssets)
        external returns (uint256 seized, uint256 repaid);

    function market(bytes32 marketId) external view returns (Market memory);
    function position(bytes32 marketId, address user) external view returns (Position memory);
    function expectedMarket(MarketParams calldata params) external view returns (Market memory);
    function isHealthy(MarketParams calldata params, address borrower) external view returns (bool);
}

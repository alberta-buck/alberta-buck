// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IMiniIrm, IMiniMorpho, IMiniOracle} from "./IMiniMorpho.sol";

/// @notice Compact, deterministic isolated lending singleton modeled on Morpho Blue.
///         Each market lends a single `loanToken` (e.g. commodity TOKEN) against
///         a single `collateralToken` (e.g. BUCK). Built for Foundry, pyrevm, and webevm.
contract MiniMorpho is IMiniMorpho {
    using SafeERC20 for IERC20;

    uint256 public constant WAD = 1e18;
    uint256 public constant ORACLE_PRICE_SCALE = 1e36;
    uint256 public constant YEAR = 365 days;
    uint256 public constant VIRTUAL_SHARES = 1e6;
    uint256 public constant VIRTUAL_ASSETS = 1;
    /// @notice Fixed 5% liquidation incentive (LIF = 1.05e18).
    uint256 public constant LIF = 1.05e18;

    mapping(bytes32 => Market) internal _markets;
    mapping(bytes32 => mapping(address => Position)) internal _positions;

    event MarketCreated(bytes32 indexed marketId, MarketParams params);
    event AccrueInterest(bytes32 indexed marketId, uint256 borrowRate, uint256 interest);
    event Supply(bytes32 indexed marketId, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares);
    event Withdraw(bytes32 indexed marketId, address indexed caller, address indexed onBehalf, address receiver, uint256 assets, uint256 shares);
    event SupplyCollateral(bytes32 indexed marketId, address indexed caller, address indexed onBehalf, uint256 assets);
    event WithdrawCollateral(bytes32 indexed marketId, address indexed caller, address indexed onBehalf, address receiver, uint256 assets);
    event Borrow(bytes32 indexed marketId, address indexed caller, address indexed onBehalf, address receiver, uint256 assets, uint256 shares);
    event Repay(bytes32 indexed marketId, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares);
    event Liquidate(bytes32 indexed marketId, address indexed caller, address indexed borrower, uint256 seizedAssets, uint256 repaidAssets, uint256 badDebtAssets);

    function id(MarketParams calldata params) public pure override returns (bytes32) {
        return keccak256(abi.encode(params));
    }

    function createMarket(MarketParams calldata params) external override returns (bytes32 marketId) {
        require(params.loanToken != address(0) && params.collateralToken != address(0), "MiniMorpho: zero token");
        require(params.oracle != address(0) && params.irm != address(0), "MiniMorpho: zero dep");
        require(params.lltv > 0 && params.lltv < WAD, "MiniMorpho: bad lltv");
        marketId = id(params);
        require(_markets[marketId].lastUpdate == 0, "MiniMorpho: exists");
        _markets[marketId].lastUpdate = uint128(block.timestamp);
        emit MarketCreated(marketId, params);
    }

    function accrueInterest(MarketParams calldata params) external override {
        bytes32 marketId = id(params);
        require(_markets[marketId].lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);
    }

    function supply(MarketParams calldata params, uint256 assets, address onBehalf)
        external override returns (uint256 assetsSupplied, uint256 sharesSupplied)
    {
        require(assets > 0 && onBehalf != address(0), "MiniMorpho: bad input");
        bytes32 marketId = id(params);
        Market storage m = _markets[marketId];
        require(m.lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);

        sharesSupplied = _toSharesDown(assets, m.totalSupplyAssets, m.totalSupplyShares);
        assetsSupplied = assets;

        _positions[marketId][onBehalf].supplyShares += sharesSupplied;
        m.totalSupplyShares += uint128(sharesSupplied);
        m.totalSupplyAssets += uint128(assetsSupplied);

        IERC20(params.loanToken).safeTransferFrom(msg.sender, address(this), assetsSupplied);
        emit Supply(marketId, msg.sender, onBehalf, assetsSupplied, sharesSupplied);
    }

    function withdraw(MarketParams calldata params, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external override returns (uint256 assetsWithdrawn, uint256 sharesWithdrawn)
    {
        require((assets == 0) != (shares == 0), "MiniMorpho: assets xor shares");
        require(msg.sender == onBehalf, "MiniMorpho: unauthorized");
        require(receiver != address(0), "MiniMorpho: zero receiver");

        bytes32 marketId = id(params);
        Market storage m = _markets[marketId];
        require(m.lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);

        if (assets > 0) {
            assetsWithdrawn = assets;
            sharesWithdrawn = _toSharesUp(assets, m.totalSupplyAssets, m.totalSupplyShares);
        } else {
            sharesWithdrawn = shares;
            assetsWithdrawn = _toAssetsDown(shares, m.totalSupplyAssets, m.totalSupplyShares);
        }

        _positions[marketId][onBehalf].supplyShares -= sharesWithdrawn;
        m.totalSupplyShares -= uint128(sharesWithdrawn);
        m.totalSupplyAssets -= uint128(assetsWithdrawn);
        require(m.totalBorrowAssets <= m.totalSupplyAssets, "MiniMorpho: insufficient liquidity");

        IERC20(params.loanToken).safeTransfer(receiver, assetsWithdrawn);
        emit Withdraw(marketId, msg.sender, onBehalf, receiver, assetsWithdrawn, sharesWithdrawn);
    }

    function supplyCollateral(MarketParams calldata params, uint256 assets, address onBehalf) external override {
        require(assets > 0 && onBehalf != address(0), "MiniMorpho: bad input");
        bytes32 marketId = id(params);
        require(_markets[marketId].lastUpdate != 0, "MiniMorpho: unknown market");

        _positions[marketId][onBehalf].collateral += uint128(assets);
        IERC20(params.collateralToken).safeTransferFrom(msg.sender, address(this), assets);
        emit SupplyCollateral(marketId, msg.sender, onBehalf, assets);
    }

    function withdrawCollateral(MarketParams calldata params, uint256 assets, address onBehalf, address receiver) external override {
        require(assets > 0 && receiver != address(0), "MiniMorpho: bad input");
        require(msg.sender == onBehalf, "MiniMorpho: unauthorized");
        bytes32 marketId = id(params);
        require(_markets[marketId].lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);

        _positions[marketId][onBehalf].collateral -= uint128(assets);
        require(_isHealthy(marketId, params, onBehalf), "MiniMorpho: unhealthy");

        IERC20(params.collateralToken).safeTransfer(receiver, assets);
        emit WithdrawCollateral(marketId, msg.sender, onBehalf, receiver, assets);
    }

    function borrow(MarketParams calldata params, uint256 assets, address onBehalf, address receiver)
        external override returns (uint256 assetsBorrowed, uint256 sharesBorrowed)
    {
        require(assets > 0 && receiver != address(0), "MiniMorpho: bad input");
        require(msg.sender == onBehalf, "MiniMorpho: unauthorized");
        bytes32 marketId = id(params);
        Market storage m = _markets[marketId];
        require(m.lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);

        sharesBorrowed = _toSharesUp(assets, m.totalBorrowAssets, m.totalBorrowShares);
        assetsBorrowed = assets;

        _positions[marketId][onBehalf].borrowShares += uint128(sharesBorrowed);
        m.totalBorrowShares += uint128(sharesBorrowed);
        m.totalBorrowAssets += uint128(assetsBorrowed);
        require(m.totalBorrowAssets <= m.totalSupplyAssets, "MiniMorpho: insufficient liquidity");
        require(_isHealthy(marketId, params, onBehalf), "MiniMorpho: unhealthy");

        IERC20(params.loanToken).safeTransfer(receiver, assetsBorrowed);
        emit Borrow(marketId, msg.sender, onBehalf, receiver, assetsBorrowed, sharesBorrowed);
    }

    function repay(MarketParams calldata params, uint256 assets, uint256 shares, address onBehalf)
        external override returns (uint256 assetsRepaid, uint256 sharesRepaid)
    {
        require((assets == 0) != (shares == 0), "MiniMorpho: assets xor shares");
        require(onBehalf != address(0), "MiniMorpho: zero onBehalf");
        bytes32 marketId = id(params);
        Market storage m = _markets[marketId];
        require(m.lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);

        if (assets > 0) {
            assetsRepaid = assets;
            sharesRepaid = _toSharesDown(assets, m.totalBorrowAssets, m.totalBorrowShares);
        } else {
            sharesRepaid = shares;
            assetsRepaid = _toAssetsUp(shares, m.totalBorrowAssets, m.totalBorrowShares);
        }

        _positions[marketId][onBehalf].borrowShares -= uint128(sharesRepaid);
        m.totalBorrowShares -= uint128(sharesRepaid);
        m.totalBorrowAssets = assetsRepaid >= m.totalBorrowAssets ? 0 : m.totalBorrowAssets - uint128(assetsRepaid);

        IERC20(params.loanToken).safeTransferFrom(msg.sender, address(this), assetsRepaid);
        emit Repay(marketId, msg.sender, onBehalf, assetsRepaid, sharesRepaid);
    }

    function liquidate(MarketParams calldata params, address borrower, uint256 seizedAssets)
        external override returns (uint256 seized, uint256 repaid)
    {
        require(seizedAssets > 0, "MiniMorpho: zero seize");
        bytes32 marketId = id(params);
        Market storage m = _markets[marketId];
        require(m.lastUpdate != 0, "MiniMorpho: unknown market");
        _accrue(marketId, params);
        require(!_isHealthy(marketId, params, borrower), "MiniMorpho: healthy");

        Position storage p = _positions[marketId][borrower];
        seized = seizedAssets > p.collateral ? p.collateral : seizedAssets;
        uint256 collateralPrice = IMiniOracle(params.oracle).price();

        // Value of seized collateral in loanToken, discounted by LIF.
        uint256 seizedLoanValue = Math.mulDiv(seized, collateralPrice, ORACLE_PRICE_SCALE);
        uint256 repaidTarget = Math.mulDiv(seizedLoanValue, WAD, LIF);
        uint256 borrowerDebt = _toAssetsUp(p.borrowShares, m.totalBorrowAssets, m.totalBorrowShares);

        uint256 repaidShares;
        if (repaidTarget >= borrowerDebt) {
            repaid = borrowerDebt;
            repaidShares = p.borrowShares;
            // Recompute seized collateral to match exact debt * LIF.
            seized = Math.mulDiv(Math.mulDiv(repaid, LIF, WAD), ORACLE_PRICE_SCALE, collateralPrice, Math.Rounding.Ceil);
            if (seized > p.collateral) seized = p.collateral;
        } else {
            repaid = repaidTarget;
            repaidShares = _toSharesDown(repaid, m.totalBorrowAssets, m.totalBorrowShares);
        }

        p.borrowShares -= uint128(repaidShares);
        m.totalBorrowShares -= uint128(repaidShares);
        m.totalBorrowAssets = repaid >= m.totalBorrowAssets ? 0 : m.totalBorrowAssets - uint128(repaid);
        p.collateral -= uint128(seized);

        // Socialize bad debt if all collateral is gone while debt shares remain.
        uint256 badDebt;
        if (p.collateral == 0 && p.borrowShares > 0) {
            uint256 badShares = p.borrowShares;
            badDebt = _toAssetsUp(badShares, m.totalBorrowAssets, m.totalBorrowShares);
            if (badDebt > m.totalBorrowAssets) badDebt = m.totalBorrowAssets;
            p.borrowShares = 0;
            m.totalBorrowShares -= uint128(badShares);
            m.totalBorrowAssets -= uint128(badDebt);
            m.totalSupplyAssets = badDebt >= m.totalSupplyAssets ? 0 : m.totalSupplyAssets - uint128(badDebt);
            m.badDebtAssets += uint128(badDebt);
        }

        IERC20(params.loanToken).safeTransferFrom(msg.sender, address(this), repaid);
        IERC20(params.collateralToken).safeTransfer(msg.sender, seized);
        emit Liquidate(marketId, msg.sender, borrower, seized, repaid, badDebt);
    }

    function market(bytes32 marketId) external view override returns (Market memory) {
        return _markets[marketId];
    }

    function position(bytes32 marketId, address user) external view override returns (Position memory) {
        return _positions[marketId][user];
    }

    function expectedMarket(MarketParams calldata params) external view override returns (Market memory m) {
        bytes32 marketId = id(params);
        m = _markets[marketId];
        if (m.lastUpdate == 0 || block.timestamp <= m.lastUpdate || m.totalBorrowAssets == 0) return m;
        uint256 elapsed = block.timestamp - m.lastUpdate;
        uint256 rate = IMiniIrm(params.irm).borrowRate(m.totalSupplyAssets, m.totalBorrowAssets);
        uint256 interest = Math.mulDiv(m.totalBorrowAssets, rate * elapsed, WAD * YEAR);
        m.totalBorrowAssets += uint128(interest);
        m.totalSupplyAssets += uint128(interest);
        m.lastUpdate = uint128(block.timestamp);
    }

    function isHealthy(MarketParams calldata params, address borrower) external view override returns (bool) {
        return _isHealthy(id(params), params, borrower);
    }

    function _accrue(bytes32 marketId, MarketParams calldata params) internal {
        Market storage m = _markets[marketId];
        uint256 elapsed = block.timestamp - m.lastUpdate;
        if (elapsed == 0) return;
        m.lastUpdate = uint128(block.timestamp);
        if (m.totalBorrowAssets == 0) return;
        uint256 rate = IMiniIrm(params.irm).borrowRate(m.totalSupplyAssets, m.totalBorrowAssets);
        uint256 interest = Math.mulDiv(m.totalBorrowAssets, rate * elapsed, WAD * YEAR);
        m.totalBorrowAssets += uint128(interest);
        m.totalSupplyAssets += uint128(interest);
        emit AccrueInterest(marketId, rate, interest);
    }

    function _isHealthy(bytes32 marketId, MarketParams calldata params, address borrower) internal view returns (bool) {
        Position storage p = _positions[marketId][borrower];
        if (p.borrowShares == 0) return true;
        Market storage m = _markets[marketId];
        uint256 borrowed = _toAssetsUp(p.borrowShares, m.totalBorrowAssets, m.totalBorrowShares);
        uint256 collateralPrice = IMiniOracle(params.oracle).price();
        uint256 maxBorrow = Math.mulDiv(Math.mulDiv(p.collateral, collateralPrice, ORACLE_PRICE_SCALE), params.lltv, WAD);
        return borrowed <= maxBorrow;
    }

    function _toSharesDown(uint256 assets, uint256 totalAssets, uint256 totalShares) internal pure returns (uint256) {
        return Math.mulDiv(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS, Math.Rounding.Floor);
    }

    function _toSharesUp(uint256 assets, uint256 totalAssets, uint256 totalShares) internal pure returns (uint256) {
        return Math.mulDiv(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS, Math.Rounding.Ceil);
    }

    function _toAssetsDown(uint256 shares, uint256 totalAssets, uint256 totalShares) internal pure returns (uint256) {
        return Math.mulDiv(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES, Math.Rounding.Floor);
    }

    function _toAssetsUp(uint256 shares, uint256 totalAssets, uint256 totalShares) internal pure returns (uint256) {
        return Math.mulDiv(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES, Math.Rounding.Ceil);
    }
}

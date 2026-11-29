// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IMiniMorpho} from "../lending/IMiniMorpho.sol";
import {ILendingSleeve} from "./ILendingSleeve.sol";

/// @notice ILendingSleeve implementation backed by MiniMorpho (and ABI-compatible
///         with Morpho Blue via isolated per-TOKEN markets). Owned by a single basket.
contract MorphoLendingSleeve is ILendingSleeve {
    using SafeERC20 for IERC20;

    uint256 internal constant VIRTUAL_SHARES = 1e6;
    uint256 internal constant VIRTUAL_ASSETS = 1;

    IMiniMorpho public immutable morpho;
    address public immutable basket;
    address public governance;

    mapping(address => IMiniMorpho.MarketParams) internal _params;
    mapping(address => bytes32) internal _marketIds;

    modifier onlyBasket() {
        require(msg.sender == basket, "MorphoSleeve: basket only");
        _;
    }

    modifier onlyGov() {
        require(msg.sender == governance, "MorphoSleeve: gov only");
        _;
    }

    constructor(address morpho_, address basket_, address governance_) {
        require(morpho_ != address(0) && basket_ != address(0) && governance_ != address(0), "MorphoSleeve: zero");
        morpho = IMiniMorpho(morpho_);
        basket = basket_;
        governance = governance_;
    }

    function registerMarket(IMiniMorpho.MarketParams calldata params) external onlyGov returns (bytes32 marketId) {
        marketId = morpho.id(params);
        require(morpho.market(marketId).lastUpdate != 0, "MorphoSleeve: market missing");
        _params[params.loanToken] = params;
        _marketIds[params.loanToken] = marketId;
        IERC20(params.loanToken).forceApprove(address(morpho), type(uint256).max);
    }

    function supply(address token, uint256 amount) external override onlyBasket returns (uint256 shares) {
        bytes32 mid = _marketIds[token];
        require(mid != bytes32(0), "MorphoSleeve: unregistered");
        IERC20(token).safeTransferFrom(basket, address(this), amount);
        (, shares) = morpho.supply(_params[token], amount, address(this));
    }

    function withdraw(address token, uint256 amount, address to) external override onlyBasket returns (uint256 received) {
        bytes32 mid = _marketIds[token];
        require(mid != bytes32(0), "MorphoSleeve: unregistered");
        (received,) = morpho.withdraw(_params[token], amount, 0, address(this), to);
    }

    function withdrawShares(address token, uint256 shares, address to)
        external override onlyBasket returns (uint256 received)
    {
        bytes32 mid = _marketIds[token];
        require(mid != bytes32(0), "MorphoSleeve: unregistered");
        (received,) = morpho.withdraw(_params[token], 0, shares, address(this), to);
    }

    function accrue(address token) external override {
        bytes32 mid = _marketIds[token];
        if (mid == bytes32(0)) return;
        morpho.accrueInterest(_params[token]);
    }

    function totalAssets(address token)
        external view override returns (uint256 total, uint256 liquid, uint256 recoverable)
    {
        bytes32 mid = _marketIds[token];
        if (mid == bytes32(0)) return (0, 0, 0);
        IMiniMorpho.Market memory m = morpho.expectedMarket(_params[token]);
        IMiniMorpho.Position memory p = morpho.position(mid, address(this));
        total = Math.mulDiv(
            p.supplyShares,
            uint256(m.totalSupplyAssets) + VIRTUAL_ASSETS,
            uint256(m.totalSupplyShares) + VIRTUAL_SHARES,
            Math.Rounding.Floor
        );
        uint256 marketLiquid = m.totalSupplyAssets > m.totalBorrowAssets
            ? uint256(m.totalSupplyAssets - m.totalBorrowAssets)
            : 0;
        liquid = total < marketLiquid ? total : marketLiquid;
        // Bad debt is already socialized into m.totalSupplyAssets on liquidation.
        recoverable = total;
    }

    function sharesOf(address token) external view override returns (uint256) {
        bytes32 mid = _marketIds[token];
        if (mid == bytes32(0)) return 0;
        return morpho.position(mid, address(this)).supplyShares;
    }

    function marketIdOf(address token) external view override returns (bytes32) {
        return _marketIds[token];
    }
}

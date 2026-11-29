// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IMiniOracle} from "./IMiniMorpho.sol";
import {IUniswapV3Pool} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol";
import {UniswapV3OracleLib as V3Lib} from "../lib/UniswapV3OracleLib.sol";

/// @notice Reads a Uniswap V3 pool's TWAP (or spot when twapWindow == 0) and returns
///         collateral price in loanToken units scaled by 1e36 (Morpho convention).
///         When `collateralIsToken0` is true, price = (token1 / token0) * 1e36.
///         When `collateralIsToken0` is false, price = (token0 / token1) * 1e36.
contract TwapOracleAdapter is IMiniOracle {
    uint256 public constant ORACLE_PRICE_SCALE = 1e36;

    IUniswapV3Pool public immutable pool;
    bool public immutable collateralIsToken0;
    uint32 public immutable twapWindow;

    constructor(address pool_, bool collateralIsToken0_, uint32 twapWindow_) {
        require(pool_ != address(0), "TwapOracleAdapter: zero pool");
        pool = IUniswapV3Pool(pool_);
        collateralIsToken0 = collateralIsToken0_;
        twapWindow = twapWindow_;
    }

    function price() external view override returns (uint256) {
        uint160 sqrtPriceX96 = _sqrtPriceX96();
        // price1Per0 = (sqrtPriceX96^2) / 2^192
        uint256 priceX96 = V3Lib.mulDiv(uint256(sqrtPriceX96), uint256(sqrtPriceX96), 1 << 96);
        if (collateralIsToken0) {
            return V3Lib.mulDiv(priceX96, ORACLE_PRICE_SCALE, 1 << 96);
        }
        require(priceX96 > 0, "TwapOracleAdapter: zero price");
        return V3Lib.mulDiv(1 << 96, ORACLE_PRICE_SCALE, priceX96);
    }

    function _sqrtPriceX96() internal view returns (uint160) {
        if (twapWindow == 0) {
            (uint160 sp,,,,,,) = pool.slot0();
            return sp;
        }
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = twapWindow;
        secondsAgos[1] = 0;
        (int56[] memory tickCumulatives,) = pool.observe(secondsAgos);
        int56 delta = tickCumulatives[1] - tickCumulatives[0];
        int24 tick = int24(delta / int56(uint56(twapWindow)));
        if (delta < 0 && (delta % int56(uint56(twapWindow)) != 0)) tick--;
        return V3Lib.getSqrtRatioAtTick(tick);
    }
}

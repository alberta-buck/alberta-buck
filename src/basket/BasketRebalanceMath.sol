// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUniswapV3Pool} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol";
import {BuckBasketStorage} from "./BuckBasketStorage.sol";
import {IBuckBasketVenue} from "./IBuckBasketVenue.sol";
import {ILendingSleeve} from "./ILendingSleeve.sol";
import {IRebalancePolicy} from "./IRebalancePolicy.sol";
import {PortfolioMath as PM} from "./PortfolioMath.sol";

/// @notice Allocation, sizing and lending maintenance used by the basket's upkeep facet.
library BasketRebalanceMath {
    // Sizing flags for confirmed fills. Tied local caps can both bind.
    uint8 internal constant STEP_LIMIT = 1;
    uint8 internal constant DEPTH_LIMIT = 2;
    uint8 internal constant PORTFOLIO_LIMIT = 4;

    function targets(BuckBasketStorage.Constituent[] storage assets,
        mapping(uint256 => uint256) storage referencePrice, IBuckBasketVenue.Marks[] memory marks,
        uint256 total, uint256 tilt, uint256 leanCapBp) public view returns (uint256[] memory target)
    {
        uint256 n = marks.length;
        if (tilt == 0) {
            target = new uint256[](n);
            for (uint256 i; i < n; ++i) target[i] = total * assets[i].targetWeightBp / 10000;
            return target;
        }
        uint256[] memory weights = new uint256[](n);
        uint256[] memory prices = new uint256[](n);
        uint256[] memory anchors = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            prices[i] = marks[i].pTwap;
            uint256 anchor = referencePrice[i];
            anchors[i] = anchor == 0 ? assets[i].initialPriceInBuck : anchor;
            weights[i] = assets[i].targetWeightBp;
        }
        return rebalanceTargets(weights, prices, anchors, total, tilt, leanCapBp);
    }

    function spotTicks(BuckBasketStorage.Constituent[] storage assets) public view returns (int24[] memory ticks) {
        ticks = new int24[](assets.length);
        for (uint256 i; i < ticks.length; ++i) (, ticks[i],,,,,) = IUniswapV3Pool(assets[i].pool).slot0();
    }

    function recordImpact(BuckBasketStorage.Constituent[] storage assets, IRebalancePolicy policy,
        int24[] memory beforeTicks) public
    {
        int24[] memory afterTicks = spotTicks(assets);
        for (uint256 i; i < beforeTicks.length; ++i)
            if (beforeTicks[i] != afterTicks[i]) policy.recordImpact(i, beforeTicks[i], afterTicks[i]);
    }

    function bookValues(BuckBasketStorage.Constituent[] storage assets, mapping(uint256 => uint256) storage idle,
        IBuckBasketVenue.Marks[] memory marks) public view returns (uint256[] memory values, uint256 tokens, uint256 held)
    {
        values = new uint256[](marks.length);
        for (uint256 i; i < marks.length; ++i) {
            uint256 half = marks[i].posTwap / 2;
            held += half;
            values[i] = half + idle[i] * marks[i].pTwap / (10 ** assets[i].decimals);
            tokens += values[i];
        }
    }

    function allocationRate(BuckBasketStorage.Constituent[] storage assets, IRebalancePolicy policy,
        uint256 i, bool sold, uint256 n, uint256 excursion) public view returns (uint256)
    {
        uint256[] memory weights = new uint256[](n);
        for (uint256 j; j < n; ++j) weights[j] = assets[j].targetWeightBp;
        return policy.allocationRate(i, sold, excursion, weights);
    }

    function placementValue(address sleeve, BuckBasketStorage.Constituent storage asset,
        IBuckBasketVenue.Marks memory mark, uint256 idleValue, uint16 capBp) public view returns (uint256)
    {
        (uint256 lent,,) = ILendingSleeve(sleeve).totalAssets(asset.token);
        uint256 ammValue = mark.posTwap / 2;
        uint256 total = idleValue + ammValue + Math.mulDiv(lent, mark.pTwap, 10 ** asset.decimals);
        uint256 cap = total * capBp / 10000;
        return cap > ammValue ? PM.min(idleValue, cap - ammValue) : 0;
    }

    function adjustLending(address sleeve, uint16 idleFloorBp, uint16 lendCapBp,
        BuckBasketStorage.Constituent[] storage assets, mapping(uint256 => uint256) storage idle,
        IBuckBasketVenue.Marks[] memory marks) public returns (bool changed)
    {
        for (uint256 i; i < marks.length; ++i) {
            address token = assets[i].token;
            if (ILendingSleeve(sleeve).marketIdOf(token) == bytes32(0)) continue;
            (uint256 lent, uint256 liquid,) = ILendingSleeve(sleeve).totalAssets(token);
            IBuckBasketVenue.Marks memory mark = marks[i];
            uint256 ammUnits = mark.pTwap == 0 ? 0 : Math.mulDiv(mark.posTwap / 2, 10 ** assets[i].decimals, mark.pTwap);
            uint256 total = idle[i] + lent + ammUnits;
            uint256 floor = total * idleFloorBp / 10000;
            uint256 cap = total * lendCapBp / 10000;
            if (idle[i] < floor && liquid > 0) {
                uint256 received = ILendingSleeve(sleeve).withdraw(token, PM.min(floor - idle[i], liquid), address(this));
                idle[i] += received;
                changed = changed || received > 0;
            } else if (idle[i] > floor && lent < cap) {
                uint256 supply = PM.min(idle[i] - floor, cap - lent);
                SafeERC20.forceApprove(IERC20(token), sleeve, supply);
                ILendingSleeve(sleeve).supply(token, supply);
                idle[i] -= supply;
                changed = true;
            }
        }
    }

    function _limitLeg(uint256 requested, uint256 step, uint256 depth, uint256 grain)
        private pure returns (uint256 amount, uint8 flags)
    {
        amount = Math.min(requested, Math.min(step, depth));
        if (amount <= 2 * grain) return (0, 0);
        if (amount < requested) {
            if (amount == step) flags |= STEP_LIMIT;
            if (amount == depth) flags |= DEPTH_LIMIT;
        }
    }

    /// @notice Apply the basket's trade caps and report which reduced the requested sizes.
    function limitRebalance(uint256[] memory sells, uint256[] memory buys, uint256[] memory held,
        uint256[] memory target, uint256[] memory depth, uint256 stepBp, uint256 grain, int256 headroom)
        public pure returns (uint256[] memory, uint256[] memory, uint8[] memory sellLimits, uint8[] memory buyLimits)
    {
        uint256 n = sells.length;
        sellLimits = new uint8[](n);
        buyLimits = new uint8[](n);
        uint256 selling;
        uint256 buying;
        for (uint256 i; i < n; ++i) {
            (sells[i], sellLimits[i]) = _limitLeg(sells[i], held[i] * stepBp / 10000, depth[i], grain);
            (buys[i], buyLimits[i]) = _limitLeg(buys[i], target[i] * stepBp / 10000, depth[i], grain);
            selling += sells[i];
            buying += buys[i];
        }
        int256 line = headroom + int256(selling);
        uint256 budget = line > 0 ? uint256(line) : 0;
        if (buying > budget) {
            for (uint256 i; i < n; ++i) {
                if (buys[i] == 0) continue;
                buys[i] = buys[i] * budget / buying;
                buyLimits[i] |= PORTFOLIO_LIMIT;
            }
        }
        return (sells, buys, sellLimits, buyLimits);
    }

    /// @notice Allocate a book-wide expansion or contraction in proportion to each eligible gap.
    function rebalanceMove(uint256[] memory held, uint256[] memory target, uint256 total,
        uint256 tokens, uint256 excess, uint256 bandBp) public pure returns (uint256[] memory move)
    {
        uint256 n = held.length;
        move = new uint256[](n);
        bool grow = total > tokens;
        uint256 amount = grow ? total - tokens : tokens - total;
        if (amount * 10000 <= total * bandBp) return move;
        if (!grow) amount = amount > excess ? amount - excess : 0;
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            if (grow ? target[i] > held[i] : held[i] > target[i])
                move[i] = grow ? target[i] - held[i] : held[i] - target[i];
            sum += move[i];
        }
        if (sum == 0) return move;
        for (uint256 i; i < n; ++i) move[i] = amount * move[i] / sum;
    }

    /// @notice Tilt declared weights by relative price and clamp the resulting exposures.
    function rebalanceTargets(uint256[] memory weights, uint256[] memory prices, uint256[] memory anchors,
        uint256 total, uint256 tilt, uint256 leanCapBp) public pure returns (uint256[] memory target)
    {
        uint256 n = weights.length;
        target = new uint256[](n);
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            int256 above = prices[i] == 0 || anchors[i] == 0 ? int256(0) : PM.lnWad(prices[i] * 1e18 / anchors[i]);
            target[i] = weights[i] * PM.expWad(-above * int256(tilt) / 10000);
            sum += target[i];
        }
        for (uint256 i; i < n; ++i) {
            uint256 declared = total * weights[i] / 10000;
            uint256 most = declared * leanCapBp / 10000;
            uint256 leaned = total * target[i] / sum;
            target[i] = leaned > declared + most ? declared + most : leaned + most < declared ? declared - most : leaned;
        }
    }
}

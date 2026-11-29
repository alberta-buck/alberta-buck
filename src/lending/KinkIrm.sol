// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IMiniIrm} from "./IMiniMorpho.sol";

/// @notice Utilization-kink interest rate model matching `alberta_buck.sim.basket_lending.borrow_rate`:
///         rate(u) = baseRate + slope1 * u + slope2 * max(0, u - kink).
///         Defaults: baseRate = 2%, slope1 = 8%, slope2 = 50%, kink = 80% (all in WAD).
contract KinkIrm is IMiniIrm {
    uint256 public constant WAD = 1e18;

    uint256 public immutable baseRate;
    uint256 public immutable slope1;
    uint256 public immutable slope2;
    uint256 public immutable kink;

    constructor(uint256 baseRate_, uint256 slope1_, uint256 slope2_, uint256 kink_) {
        require(kink_ <= WAD, "KinkIrm: kink > 1");
        baseRate = baseRate_;
        slope1 = slope1_;
        slope2 = slope2_;
        kink = kink_;
    }

    function borrowRate(uint256 totalSupplyAssets, uint256 totalBorrowAssets) external view override returns (uint256) {
        if (totalSupplyAssets == 0 || totalBorrowAssets == 0) return baseRate;
        uint256 util = (totalBorrowAssets * WAD) / totalSupplyAssets;
        if (util > WAD) util = WAD;
        uint256 rate = baseRate + (slope1 * util) / WAD;
        if (util > kink) {
            rate += (slope2 * (util - kink)) / WAD;
        }
        return rate;
    }
}

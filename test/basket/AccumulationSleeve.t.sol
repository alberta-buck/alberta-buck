// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {AccumulationSleeve} from "../../src/basket/AccumulationSleeve.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract SleeveMath is AccumulationSleeve {
    constructor(address[] memory t, uint8[] memory d, uint256[] memory w, Params memory p)
        AccumulationSleeve(msg.sender, msg.sender, t, d, w, p) {}

    function ln(uint256 x) external pure returns (int256) { return _ln(x); }
    function exp(int256 y) external pure returns (int256) { return _exp(y); }
}

/// @notice The sleeve on its own: this test is its basket and governance, and passes the prices.
contract AccumulationSleeveTest is Test {
    uint256 constant N = 2;
    uint256 constant BOOK = 1_000_000e6;      // each constituent's book value, BUCK base units
    MockERC20[N] tok;
    AccumulationSleeve sleeve;
    uint256 day;

    function _params(uint8 release, uint64 credit) internal pure returns (AccumulationSleeve.Params memory) {
        return AccumulationSleeve.Params({neutralDays: 0, spanDays: 5, warmupDays: 2, release: release,
            turn: false, entry: 5e16, band: 5e16, size: 1e18, credit: credit});
    }

    function _deploy(uint8 release, uint64 credit) internal {
        address[] memory t = new address[](N);
        uint8[] memory d = new uint8[](N);
        uint256[] memory w = new uint256[](N);
        for (uint256 i; i < N; ++i) {
            tok[i] = new MockERC20("T", "T", 18);
            t[i] = address(tok[i]);
            d[i] = 18;
            w[i] = 5000;
        }
        sleeve = new AccumulationSleeve(address(this), address(this), t, d, w, _params(release, credit));
        day = block.timestamp / 1 days;
    }

    function _planDay(uint256 p0, uint256 p1, uint256 budget, uint256 grain)
        internal returns (uint256[] memory target)
    {
        day += 1;
        vm.warp(day * 1 days + 1);
        uint256[] memory prices = new uint256[](N);
        prices[0] = p0;
        prices[1] = p1;
        uint256[] memory book = new uint256[](N);
        book[0] = BOOK;
        book[1] = BOOK;
        return sleeve.plan(prices, book, budget, grain);
    }

    /// @dev Fill the day's plan by minting purchases and withdrawing sales.
    function _day(uint256 p0, uint256 p1, uint256 budget) internal returns (uint256[] memory target) {
        target = _planDay(p0, p1, budget, 0);
        for (uint256 i; i < N; ++i) {
            uint256 held = sleeve.units(address(tok[i]));
            if (target[i] > held) {
                tok[i].mint(address(this), target[i] - held);
                tok[i].approve(address(sleeve), target[i] - held);
                sleeve.supply(address(tok[i]), target[i] - held);
            } else if (target[i] < held) {
                sleeve.withdraw(address(tok[i]), held - target[i], address(this));
            }
        }
    }

    /// @dev Token 0 falls 20% against token 1, then recovers to 20% above where it started,
    ///      accelerating; returns the first day the sleeve holds none after it held some.
    function _cycle() internal returns (uint256 boughtDay, uint256 soldDay, uint256 peakUnits) {
        for (uint256 t; t < 140; ++t) {
            uint256 p0 = 100e6;
            if (t >= 10 && t < 30) p0 = 100e6 - (t - 10) * 1e6;
            else if (t >= 30 && t < 60) p0 = 80e6;
            else if (t >= 60 && t < 120) p0 = 80e6 + (t - 60) * (t - 60) * 40e6 / 3600;
            else if (t >= 120) p0 = 120e6;
            uint256[] memory target = _day(p0, 100e6, type(uint128).max);
            if (target[0] > peakUnits) peakUnits = target[0];
            if (boughtDay == 0 && target[0] > 0) boughtDay = t;
            if (boughtDay != 0 && soldDay == 0 && target[0] == 0) soldDay = t;
        }
    }

    function test_ln_and_exp() public {
        _deploy(1, 1e18);
        SleeveMath m = new SleeveMath(new address[](1), new uint8[](1), new uint256[](1), _params(1, 1e18));
        assertApproxEqAbs(m.ln(1), 0, 1);
        assertApproxEqAbs(m.ln(2), 693147180559945309, 2);
        assertApproxEqAbs(m.ln(1e6), 13815510557964274104, 100);
        assertApproxEqAbs(m.ln(123456789), 18631401766168018032, 100);
        assertApproxEqAbs(m.exp(0), 1e18, 0);
        assertApproxEqAbs(m.exp(1e18), 2718281828459045235, 20);
        assertApproxEqAbs(m.exp(-m.ln(4) + m.ln(8)), 2e18, 1e3);
    }

    function test_buys_the_cheap_token_and_sells_when_its_recovery_slows() public {
        _deploy(1, 1e18);
        (uint256 bought, uint256 sold, uint256 peak) = _cycle();
        // Bought once the gap passed the 5% entry, sold after the recovery stopped accelerating.
        assertGt(bought, 10);
        assertLt(bought, 30);
        assertGt(peak, 0);
        assertGe(sold, 120);
        // Prices are relative: token 0's rise leaves token 1 about 9% cheap, and it is bought.
        assertGt(sleeve.units(address(tok[1])), 0);
    }

    function test_neutral_release_sells_before_slowing_release() public {
        _deploy(0, 1e18);
        (, uint256 neutralSold,) = _cycle();
        _deploy(1, 1e18);
        (, uint256 slowingSold,) = _cycle();
        assertLt(neutralSold, slowingSold);
    }

    function test_never_release_holds_and_gradual_follows_the_deficit() public {
        _deploy(5, 1e18);
        (, uint256 sold, uint256 peak) = _cycle();
        assertEq(sold, 0);
        assertEq(sleeve.units(address(tok[0])), peak);
        _deploy(4, 1e18);
        (, uint256 gradualSold,) = _cycle();
        assertGt(gradualSold, 0);
        assertLt(gradualSold, 120);
    }

    function test_credit_caps_purchases_but_not_holdings() public {
        _deploy(5, 1e17);
        uint256 budget = 100_000e6;   // 10% of it: 10,000 BUCK of TOKEN
        uint256[] memory target;
        for (uint256 t; t < 40; ++t) target = _day(t < 10 ? 100e6 : 50e6, 100e6, budget);
        assertApproxEqRel(sleeve.value(), 10_000e6, 1e15);
        // The price doubles: the held units are kept, worth twice the cap.
        for (uint256 t; t < 3; ++t) target = _day(100e6, 100e6, budget);
        assertApproxEqRel(sleeve.value(), 20_000e6, 1e15);
    }

    function test_credit_share_cannot_exceed_all_headroom() public {
        _deploy(5, 1e18);
        vm.expectRevert(AccumulationSleeve.BadParams.selector);
        sleeve.setParams(_params(5, 1e18 + 1));
    }

    function _partiallyRelease(uint256 remaining) private {
        _deploy(0, 1e18);
        uint256 budget = type(uint128).max;
        _day(100e6, 100e6, budget);
        _day(100e6, 100e6, budget);
        _day(80e6, 100e6, budget);
        assertEq(_planDay(100e6, 100e6, budget, 800e6)[0], 0);
        sleeve.withdraw(address(tok[0]), sleeve.units(address(tok[0])) - remaining, address(this));
    }

    function test_reentry_counts_subgrain_release_residue_against_purchase_budget() public {
        _partiallyRelease(10e18);
        // The module skips trades at or below grain. Treat the old units as inventory
        // when a fresh entry arrives, with 900 BUCK left for an executable addition.
        uint256[] memory target = _planDay(80e6, 100e6, 1700e6, 800e6);
        assertEq(target[0], 21.25e18);
        assertGt((target[0] - 10e18) * 80e6 / 1e18, 800e6);
        assertEq(sleeve.value(), 800e6);
        assertEq(sleeve.units(address(tok[0])), 10e18);
        assertEq(tok[0].balanceOf(address(sleeve)), 10e18);
    }

    function test_release_larger_than_grain_keeps_its_sell_target_during_new_dip() public {
        _partiallyRelease(11e18);
        assertEq(_planDay(80e6, 100e6, 900e6, 800e6)[0], 0);
        assertEq(sleeve.units(address(tok[0])), 11e18);
    }

    function test_held_release_residue_can_become_economic_again_without_reentry() public {
        _partiallyRelease(7e18);
        assertEq(_planDay(100e6, 100e6, type(uint128).max, 800e6)[0], 7e18);
        assertEq(_planDay(120e6, 100e6, type(uint128).max, 800e6)[0], 0);
        assertEq(sleeve.units(address(tok[0])), 7e18);
    }

    function test_the_basket_alone_moves_units_and_exits_take_them_pro_rata() public {
        _deploy(1, 1e18);
        tok[0].mint(address(this), 10e18);
        tok[0].approve(address(sleeve), 10e18);
        sleeve.supply(address(tok[0]), 10e18);
        (uint256 total, uint256 liquid, uint256 recoverable) = sleeve.totalAssets(address(tok[0]));
        assertEq(total, 10e18);
        assertEq(liquid, 10e18);
        assertEq(recoverable, 10e18);
        assertEq(sleeve.marketIdOf(address(tok[0])), bytes32(0));
        vm.prank(address(0xBEEF));
        vm.expectRevert(AccumulationSleeve.NotBasket.selector);
        sleeve.withdraw(address(tok[0]), 1e18, address(0xBEEF));
        assertEq(sleeve.withdrawShares(address(tok[0]), 4e18, address(0xBEEF)), 4e18);
        assertEq(tok[0].balanceOf(address(0xBEEF)), 4e18);
        assertEq(sleeve.withdraw(address(tok[0]), 100e18, address(this)), 6e18);
    }

    function test_plans_once_a_day() public {
        _deploy(1, 1e18);
        _day(100e6, 100e6, 0);
        uint64 observed = sleeve.observed();
        uint256[] memory prices = new uint256[](N);
        prices[0] = 50e6;
        prices[1] = 100e6;
        uint256[] memory book = new uint256[](N);
        sleeve.plan(prices, book, 0, 0);
        assertEq(sleeve.observed(), observed);
        assertFalse(sleeve.due());
    }
}

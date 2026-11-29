// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {JubileeEquityFixture} from "./JubileeEquityIntegration.t.sol";
import {IBasketUpkeep} from "../../src/basket/IBasketUpkeep.sol";
import {BuckBasketEquityStorage} from "../../src/basket/BuckBasketEquityStorage.sol";
import {BasketMarketOps} from "../../src/basket/BasketMarketOps.sol";
import {MorphoLendingSleeve} from "../../src/basket/MorphoLendingSleeve.sol";
import {IMiniMorpho, IMiniOracle} from "../../src/lending/IMiniMorpho.sol";
import {KinkIrm} from "../../src/lending/KinkIrm.sol";
import {MiniMorpho} from "../../src/lending/MiniMorpho.sol";
import {EqToken, IPool} from "./BuckBasketEquity.t.sol";

contract LendingFixtureOracle is IMiniOracle {
    // 1 BUCK (6 dec) = 1 AST (18 dec) -> price = 1e36 * 1e18 / 1e6 = 1e48
    uint256 public price = 1e48;
}

/// @notice End-to-end drop-in test of BuckBasketEquity with MorphoLendingSleeve,
///         a 5% capped AMM sleeve, 15% lending cap, and 60% idle floor.
contract BuckBasketLendingTest is JubileeEquityFixture {
    function test_dropInLendingBasketCapsAmmSuppliesLendingAccruesAndRedeems() public {
        _bind(address(this), false, address(this));
        _credit(ALICE, 2_000_000e6);
        vm.prank(ALICE); buck.transfer(address(this), 1_500_000e6);

        EqToken asset = new EqToken("Asset", "AST", 18);
        asset.mint(address(this), 2_000_000e18);
        asset.mint(ALICE, 1000e18);

        vm.prank(GOV);
        address pool = basket.addBasketToken(address(asset), 18, 1e6, 10_000, 3000);
        _bind(pool, true, address(this));
        (,,,,,, int24 lo, int24 hi,,,) = basket.constituents(0);
        IPool(pool).mint(address(this), lo, hi, 1e18, "");
        vm.warp(t0 + 601);
        k.setK(0.75e18);

        // Deploy MiniMorpho + KinkIrm + MorphoLendingSleeve and attach to basket.
        MiniMorpho morpho = new MiniMorpho();
        _bind(address(morpho), true, address(this));
        KinkIrm irm = new KinkIrm(0.02e18, 0.08e18, 0.50e18, 0.80e18);
        LendingFixtureOracle oracle = new LendingFixtureOracle();
        IMiniMorpho.MarketParams memory mp = IMiniMorpho.MarketParams({
            loanToken: address(asset),
            collateralToken: address(buck),
            oracle: address(oracle),
            irm: address(irm),
            lltv: 0.80e18
        });
        morpho.createMarket(mp);

        MorphoLendingSleeve sleeve = new MorphoLendingSleeve(address(morpho), address(basket), GOV);
        vm.startPrank(GOV);
        sleeve.registerMarket(mp);
        basket.setLendingSleeve(address(sleeve), BuckBasketEquityStorage.LendingParams({
            lendCapBp: 1500,
            idleFloorBp: 6000,
            ammCapBp: 500
        }));
        basket.setNetMark(true);
        basket.openCredit(address(credit), 1e15);
        vm.stopPrank();

        // Alice deposits 1000 AST via unchanged IBuckBasketPosition.deposit.
        vm.startPrank(ALICE);
        asset.approve(address(basket), type(uint256).max);
        uint256 receipt = basket.deposit(address(asset), 1000e18, 0);
        vm.stopPrank();

        // Work Wheel Respond: places <= 5% in AMM, supplies <= 15% to MiniMorpho, keeps >= 60% idle.
        assertEq(IBasketUpkeep(address(basket)).wheelStep(2, 0), 1);

        (uint256 idle, uint256 lentPrincipal, uint256 lentRecoverable, uint256 ammUnits) =
            basket.constituentInventory(0);
        assertGe(idle, 600e18, "idle floor breached");
        assertLe(ammUnits, 55e18, "AMM cap exceeded");
        assertGt(ammUnits, 0, "AMM presence missing");
        assertApproxEqAbs(lentPrincipal, 150e18, 1e15);
        assertEq(lentRecoverable, lentPrincipal);

        // External borrower borrows 100 AST against BUCK collateral.
        buck.approve(address(morpho), type(uint256).max);
        morpho.supplyCollateral(mp, 500e6, address(this));
        morpho.borrow(mp, 100e18, address(this), address(this));

        // Advance 1 year and run Work Wheel Sync(0) to accrue lending interest.
        vm.warp(block.timestamp + YEAR);
        assertTrue(IBasketUpkeep(address(basket)).wheelDue(1, 0));
        assertEq(IBasketUpkeep(address(basket)).wheelStep(1, 0), 1);

        (, uint256 lentAfter,,) = basket.constituentInventory(0);
        assertGt(lentAfter, lentPrincipal, "lending interest not accrued");

        // An exit that needs the locked lending slice must leave the holder's shares intact.
        (uint128 shares,) = basket.holdings(receipt);
        vm.expectRevert(BasketMarketOps.LendingExitIlliquid.selector);
        vm.prank(ALICE);
        basket.redeemInKind(receipt, shares);
        (uint128 stillHeld,) = basket.holdings(receipt);
        assertEq(stillHeld, shares);

        // Borrower repays so full liquidity is available, then Alice redeems in kind.
        asset.approve(address(morpho), type(uint256).max);
        IMiniMorpho.Position memory bp = morpho.position(morpho.id(mp), address(this));
        morpho.repay(mp, 0, bp.borrowShares, address(this));

        vm.prank(ALICE);
        (uint256 remaining,, uint256 retired, uint256 sharesLeft) =
            basket.redeemInKind(receipt, shares);
        assertGt(retired, 0);
        assertEq(remaining, 0);
        assertEq(sharesLeft, 0);
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {JubileeEquityFixture} from "./JubileeEquityIntegration.t.sol";
import {EqToken, IPool} from "./BuckBasketEquity.t.sol";
import {BuckBasketEquity} from "../../src/basket/BuckBasketEquity.sol";
import {BuckBasketStorage} from "../../src/basket/BuckBasketStorage.sol";
import {BuckBasketEquityStorage} from "../../src/basket/BuckBasketEquityStorage.sol";
import {BasketProtectedCoreUpkeep} from "../../src/basket/BasketProtectedCoreUpkeep.sol";
import {ProtectedBasketVenueFacet} from "../../src/basket/ProtectedBasketVenueFacet.sol";
import {ProtectedBasketCore} from "../../src/basket/ProtectedBasketCore.sol";
import {ProtectedBasketVault} from "../../src/basket/ProtectedBasketVault.sol";
import {IProtectedBasketCore} from "../../src/basket/IProtectedBasketCore.sol";
import {BuckBasketReceipt} from "../../src/basket/BuckBasketReceipt.sol";
import {IBasketUpkeep} from "../../src/basket/IBasketUpkeep.sol";
import {IBuckBasketVenue} from "../../src/basket/IBuckBasketVenue.sol";

contract BasketProtectedCoreTest is JubileeEquityFixture {
    EqToken private gold;
    EqToken private grain;
    IProtectedBasketCore private core;
    address private vault;
    address private venue;
    address private upkeep;

    function _carryingBasket() internal pure override returns (bool) { return true; }

    function setUp() public override {
        super.setUp();
        _bind(address(this), false, address(this));
        _credit(ALICE, 2_000_000e6);
        _credit(BOB, 20_000e6);
        vm.prank(ALICE);
        buck.transfer(address(this), 1_000_000e6);
        venue = address(new ProtectedBasketVenueFacet(address(0)));
        upkeep = address(new BasketProtectedCoreUpkeep(address(0)));
        vm.startPrank(GOV);
        basket.setVenue(venue);
        basket.setEquityWheel(upkeep);
        vm.stopPrank();

        gold = new EqToken("Gold", "GLD", 18);
        grain = new EqToken("Grain", "GRN", 6);
        _seed(gold, 18, 0, 1e17);
        _seed(grain, 6, 1, 2e10);
        vm.warp(t0 + 601);
        core = IProtectedBasketCore(address(basket));
        vm.startPrank(GOV);
        basket.setPortfolioLimits(true);
        basket.openCredit(address(credit), 1e18);
        core.enableProtectedCore();
        vm.stopPrank();
        vault = core.protectedCoreVault();
    }

    function _seed(EqToken token, uint8 decimals, uint256 i, uint128 liquidity) private {
        token.mint(address(this), 2_000_000 * 10 ** uint256(decimals));
        vm.prank(GOV);
        address pool = basket.addBasketToken(address(token), decimals, 1e6, i == 0 ? 10_000 : 5000, 3000);
        _bind(pool, true, address(this));
        (,,,,,, int24 lo, int24 hi,,,) = basket.constituents(i);
        IPool(pool).mint(address(this), lo, hi, liquidity, "");
    }

    function _deposit(address owner, uint256 amount) private returns (uint256 id) {
        vm.startPrank(owner);
        buck.approve(address(basket), type(uint256).max);
        id = basket.depositToken(address(buck), amount, 0);
        vm.stopPrank();
    }

    function _checkCore(uint256 expected) private view {
        for (uint256 i; i < 2; ++i) {
            (uint256 subscribed, uint256 needed, uint256 held) = core.protectedCoreState(i);
            assertEq(subscribed, expected);
            assertEq(needed, i == 0 ? expected * 5e11 : (expected + 1) / 2);
            assertGe(held, needed);
            assertEq(i == 0 ? gold.balanceOf(vault) : grain.balanceOf(vault), held);
        }
    }

    function testDepositsIncreaseOriginalDAndAccrueOnlyActualPrincipal() public {
        uint256 issued = buck.totalIssued();
        uint256 id = _deposit(ALICE, 100e6);
        _checkCore(100e6);
        assertEq(buck.netBalanceOf(address(basket)), 100e6);
        assertGt(basket.lien(), 100e6);
        assertEq(buck.totalIssued(), issued + basket.lien());
        assertEq(basket.idleToken(0), 0);
        assertEq(basket.idleToken(1), 0);
        (uint256 principal, uint256 overlay) = core.protectedCoreDebts();
        assertEq(principal, basket.lien());
        assertEq(overlay, 0);

        vm.prank(ALICE);
        basket.increasePosition(id, address(buck), 25e6, 25e6, 1);
        _checkCore(125e6);
        (, uint128 basis) = basket.holdings(id);
        assertEq(basis, 125e6);
        uint256 marked;
        for (uint256 i; i < 2; ++i) {
            (,, uint256 held) = core.protectedCoreState(i);
            IBuckBasketVenue.Marks memory m = IBuckBasketVenue(address(basket)).marks(i, 0);
            marked += held * m.pTwap / (i == 0 ? 1e18 : 1e6);
        }
        assertEq(basket.gross(), marked);
        assertEq(basket.equity(), marked + buck.netBalanceOf(address(basket)) - basket.lien());
    }

    function testDepositWithSharesReturnsAmountsFromTheActualFill() public {
        vm.startPrank(ALICE);
        buck.approve(address(basket), type(uint256).max);
        (uint256 id, uint256 received, uint256 shares) = basket.depositWithShares(address(buck), 100e6, 1);
        vm.stopPrank();
        (uint128 held, uint128 basis) = basket.holdings(id);
        assertEq(shares, held);
        assertEq(received, basis);
        assertEq(received, 100e6);
        _checkCore(received);
    }

    function testLaterLegRefusalRollsBackCashIssuesReceiptAndNativeUnits() public {
        uint256 beforeCash = buck.netBalanceOf(ALICE);
        uint256 beforeSupply = buck.totalIssued();
        vm.startPrank(ALICE);
        buck.approve(address(basket), type(uint256).max);
        vm.expectRevert();
        basket.deposit(address(buck), 500e6, 1);
        vm.stopPrank();
        _checkCore(0);
        assertEq(buck.netBalanceOf(ALICE), beforeCash);
        assertEq(buck.totalIssued(), beforeSupply);
        assertEq(basket.lien(), 0);
        assertEq(basket.totalShares(), 0);
        assertEq(basket.receipt().nextId(), 1);
    }

    function testHigherNavHolderExitAndTreasuryKeepSurvivingReceiptFullyBacked() public {
        uint256 alice = _deposit(ALICE, 100e6);
        vm.prank(ALICE);
        buck.transfer(address(basket), 75e6);
        uint256 bob = _deposit(BOB, 100e6);
        (uint128 aliceShares,) = basket.holdings(alice);
        (uint128 bobShares, uint128 bobBasis) = basket.holdings(bob);
        assertGt(aliceShares, bobShares);
        uint256 aliceCash = buck.netBalanceOf(ALICE);

        vm.prank(ALICE);
        (, uint256 paid,, uint256 left) = basket.redeemInKind(alice, aliceShares);
        assertEq(left, 0);
        assertApproxEqAbs(buck.netBalanceOf(ALICE) - aliceCash, paid, 1);
        uint256 treasuryBasis = core.protectedTreasurySubscription();
        assertGt(treasuryBasis, 0);
        assertGt(basket.treasuryShares(), 0);
        _checkCore(bobBasis + treasuryBasis);

        vm.prank(GOV);
        basket.redeemTreasury(10_000, ALICE);
        _checkCore(bobBasis);
        assertEq(core.protectedTreasurySubscription(), 0);
        assertEq(basket.treasuryShares(), 0);

        vm.prank(BOB);
        basket.redeemShares(bob, bobShares / 2, 1);
        (, uint128 remainingBasis) = basket.holdings(bob);
        _checkCore(remainingBasis + core.protectedTreasurySubscription());
    }

    function testTransfersAndMaintenanceCannotTouchVaultOrChangeDefinition() public {
        uint256 id = _deposit(ALICE, 100e6);
        BuckBasketReceipt receipt = basket.receipt();
        vm.prank(ALICE);
        receipt.transferFrom(ALICE, BOB, id);
        vm.expectRevert(BuckBasketStorage.NotOwner.selector);
        vm.prank(ALICE);
        basket.redeem(id, 100);
        vm.expectRevert(ProtectedBasketVault.NotBasket.selector);
        ProtectedBasketVault(vault).release(address(gold), address(this), 1);
        EqToken extra = new EqToken("New", "NEW", 18);
        vm.expectRevert(ProtectedBasketCore.CoreLocked.selector);
        vm.prank(GOV);
        basket.addBasketToken(address(extra), 18, 1e6, 1000, 3000);
        vm.expectRevert(ProtectedBasketCore.CoreLocked.selector);
        vm.prank(GOV);
        basket.setVenue(address(0));
        vm.expectRevert(ProtectedBasketCore.CoreLocked.selector);
        vm.prank(GOV);
        basket.setEquityWheel(address(0));
        vm.expectRevert(ProtectedBasketCore.CoreAsset.selector);
        vm.prank(BOB);
        basket.deposit(address(gold), 1e18, 0);
        vm.warp(t0 + 1 days);
        assertEq(IBasketUpkeep(address(basket)).wheelStep(2, 0), 1);
        _checkCore(100e6);
    }

    function testMinOutRollsBackCoreAndReceipt() public {
        uint256 id = _deposit(ALICE, 100e6);
        (uint128 shares,) = basket.holdings(id);
        vm.expectRevert(BuckBasketEquityStorage.MinOut.selector);
        vm.prank(ALICE);
        basket.redeemShares(id, shares / 2, type(uint256).max);
        assertEq(basket.totalShares(), shares);
        _checkCore(100e6);
    }

    function testFinalCashExitSettlesPrincipalAndEmptiesTheVault() public {
        uint256 id = _deposit(ALICE, 100e6);
        vm.prank(GOV);
        basket.setEquityParams(BuckBasketEquityStorage.EquityParams({
            floorBp: 100, flowZx100: 200, bandBp: 5000, parkBp: 30000,
            flowDays: 30, stepBp: 500, weightBandBp: 200, grainPpm: 100,
            exitFeeBp: 100, swapCapBp: 100, ceilBp: 2000
        }));
        (uint128 shares,) = basket.holdings(id);
        vm.prank(ALICE);
        (, uint256 paid,, uint256 remaining) = basket.redeemShares(id, shares, 1);
        assertGt(paid, 0);
        assertEq(remaining, 0);
        assertEq(basket.totalShares(), 0);
        assertEq(basket.lien(), 0);
        _checkCore(0);
        assertEq(gold.balanceOf(vault), 0);
        assertEq(grain.balanceOf(vault), 0);
    }

    function testCustodyShortfallIsReportedAndBlocksNewSubscription() public {
        _deposit(ALICE, 100e6);
        uint256 before = basket.totalShares();
        vm.mockCall(address(gold), abi.encodeCall(gold.balanceOf, (vault)), abi.encode(0));
        (uint256 subscribed, uint256 needed, uint256 held) = core.protectedCoreState(0);
        assertEq(subscribed, 100e6);
        assertGt(needed, 0);
        assertEq(held, 0);
        vm.startPrank(BOB);
        buck.approve(address(basket), type(uint256).max);
        vm.expectRevert(ProtectedBasketCore.CoreUnavailable.selector);
        basket.deposit(address(buck), 100e6, 1);
        vm.stopPrank();
        vm.clearMockedCalls();
        assertEq(basket.totalShares(), before);
        _checkCore(100e6);
    }

    function testContractsFitRuntimeAndInitcodeLimitsIncludingArgs() public view {
        assertLe(address(basket).code.length, 24_576);
        assertLe(venue.code.length, 24_576);
        assertLe(upkeep.code.length, 24_576);
        assertLe(vault.code.length, 24_576);
        assertLe(type(BuckBasketEquity).creationCode.length + 9 * 32, 49_152);
        assertLe(type(ProtectedBasketVenueFacet).creationCode.length + 32, 49_152);
        assertLe(type(BasketProtectedCoreUpkeep).creationCode.length + 32, 49_152);
    }
}

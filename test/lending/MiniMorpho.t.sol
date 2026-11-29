// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IMiniMorpho, IMiniOracle} from "../../src/lending/IMiniMorpho.sol";
import {KinkIrm} from "../../src/lending/KinkIrm.sol";
import {MiniMorpho} from "../../src/lending/MiniMorpho.sol";

contract MockERC20 is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockOracle is IMiniOracle {
    uint256 public price;

    constructor(uint256 price_) {
        price = price_;
    }

    function setPrice(uint256 price_) external {
        price = price_;
    }
}

contract MiniMorphoTest is Test {
    MiniMorpho internal morpho;
    KinkIrm internal irm;
    MockOracle internal oracle;
    MockERC20 internal loanToken;
    MockERC20 internal collateralToken;
    IMiniMorpho.MarketParams internal params;
    bytes32 internal marketId;

    address internal lender = address(0x1001);
    address internal borrower = address(0x1002);
    address internal liquidator = address(0x1003);

    function setUp() public {
        morpho = new MiniMorpho();
        irm = new KinkIrm(0.02e18, 0.08e18, 0.50e18, 0.80e18);
        // 1 BUCK collateral = 1 TOKEN initially (1e36 scale)
        oracle = new MockOracle(1e36);
        loanToken = new MockERC20("PAXG", "PAXG");
        collateralToken = new MockERC20("BUCK", "BUCK");

        params = IMiniMorpho.MarketParams({
            loanToken: address(loanToken),
            collateralToken: address(collateralToken),
            oracle: address(oracle),
            irm: address(irm),
            lltv: 0.80e18
        });
        marketId = morpho.createMarket(params);

        loanToken.mint(lender, 1_000_000e18);
        loanToken.mint(liquidator, 1_000_000e18);
        collateralToken.mint(borrower, 1_000_000e18);

        vm.prank(lender);
        loanToken.approve(address(morpho), type(uint256).max);
        vm.prank(borrower);
        collateralToken.approve(address(morpho), type(uint256).max);
        vm.prank(borrower);
        loanToken.approve(address(morpho), type(uint256).max);
        vm.prank(liquidator);
        loanToken.approve(address(morpho), type(uint256).max);
    }

    function testKinkIrmMatchesSpec() public view {
        assertEq(irm.borrowRate(100e18, 0), 0.02e18);
        assertEq(irm.borrowRate(100e18, 50e18), 0.06e18);
        assertEq(irm.borrowRate(100e18, 80e18), 0.084e18);
        // 90% utilization: 2% + 8%*0.9 + 50%*0.1 = 14.2%
        assertEq(irm.borrowRate(100e18, 90e18), 0.142e18);
        // 100% utilization: 2% + 8% + 10% = 20%
        assertEq(irm.borrowRate(100e18, 100e18), 0.20e18);
    }

    function testSupplyBorrowAccrueRepayWithdraw() public {
        vm.prank(lender);
        morpho.supply(params, 1000e18, lender);

        vm.startPrank(borrower);
        morpho.supplyCollateral(params, 1000e18, borrower);
        morpho.borrow(params, 500e18, borrower, borrower);
        vm.stopPrank();

        // Advance 1 year at 50% utilization (6% APR -> 30 TOKEN interest).
        vm.warp(block.timestamp + 365 days);
        IMiniMorpho.Market memory exp = morpho.expectedMarket(params);
        assertApproxEqAbs(exp.totalBorrowAssets, 530e18, 1e12);
        assertApproxEqAbs(exp.totalSupplyAssets, 1030e18, 1e12);

        // Mint interest to borrower and repay full borrowShares.
        loanToken.mint(borrower, 35e18);
        IMiniMorpho.Position memory bp = morpho.position(marketId, borrower);
        vm.prank(borrower);
        (uint256 repaid,) = morpho.repay(params, 0, bp.borrowShares, borrower);
        assertApproxEqAbs(repaid, 530e18, 1e12);

        // Lender withdraws full supplyShares and receives principal + interest.
        IMiniMorpho.Position memory lp = morpho.position(marketId, lender);
        vm.prank(lender);
        (uint256 withdrawn,) = morpho.withdraw(params, 0, lp.supplyShares, lender, lender);
        assertApproxEqAbs(withdrawn, 1030e18, 1e12);
    }

    function testUtilizationBlocksExcessWithdraw() public {
        vm.prank(lender);
        morpho.supply(params, 1000e18, lender);

        vm.startPrank(borrower);
        morpho.supplyCollateral(params, 1000e18, borrower);
        morpho.borrow(params, 700e18, borrower, borrower);
        vm.stopPrank();

        // Only 300 TOKEN is liquid; withdrawing 400 must revert.
        vm.prank(lender);
        vm.expectRevert("MiniMorpho: insufficient liquidity");
        morpho.withdraw(params, 400e18, 0, lender, lender);

        vm.prank(lender);
        morpho.withdraw(params, 300e18, 0, lender, lender);
    }

    function testLiquidationAndBadDebtSocialization() public {
        vm.prank(lender);
        morpho.supply(params, 1000e18, lender);

        vm.startPrank(borrower);
        morpho.supplyCollateral(params, 1000e18, borrower);
        morpho.borrow(params, 750e18, borrower, borrower);
        vm.stopPrank();

        // TOKEN jumps 2x vs BUCK -> collateral price in TOKEN halves to 0.5e36.
        // Borrower collateral is now worth 500 TOKEN < 750 TOKEN debt -> underwater!
        oracle.setPrice(0.5e36);
        assertFalse(morpho.isHealthy(params, borrower));

        vm.prank(liquidator);
        (uint256 seized, uint256 repaid) = morpho.liquidate(params, borrower, 1000e18);
        assertEq(seized, 1000e18);
        // Liquidator repays 500 / 1.05 ~= 476.19 TOKEN; remaining ~273.81 TOKEN is socialized bad debt.
        assertApproxEqAbs(repaid, 476.190476190476190476e18, 1e12);

        IMiniMorpho.Market memory m = morpho.market(marketId);
        assertEq(m.totalBorrowAssets, 0);
        assertEq(m.totalBorrowShares, 0);
        assertGt(m.badDebtAssets, 270e18);
        assertApproxEqAbs(m.totalSupplyAssets, 1000e18 - m.badDebtAssets, 1e12);
    }

    function testEip170BytecodeSizeLimit() public view {
        assertLt(address(morpho).code.length, 24_576);
        assertLt(address(irm).code.length, 24_576);
    }
}

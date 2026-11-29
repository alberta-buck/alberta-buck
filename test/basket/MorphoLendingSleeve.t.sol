// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IMiniMorpho, IMiniOracle} from "../../src/lending/IMiniMorpho.sol";
import {KinkIrm} from "../../src/lending/KinkIrm.sol";
import {MiniMorpho} from "../../src/lending/MiniMorpho.sol";
import {MorphoLendingSleeve} from "../../src/basket/MorphoLendingSleeve.sol";

contract SleeveMockToken is ERC20 {
    constructor(string memory n, string memory s) ERC20(n, s) {}
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

contract SleeveMockOracle is IMiniOracle {
    uint256 public price = 1e36;
}

contract MorphoLendingSleeveTest is Test {
    MiniMorpho internal morpho;
    KinkIrm internal irm;
    SleeveMockOracle internal oracle;
    SleeveMockToken internal tok;
    SleeveMockToken internal buck;
    MorphoLendingSleeve internal sleeve;
    IMiniMorpho.MarketParams internal params;

    address internal basket = address(0xB001);
    address internal gov = address(0xA001);
    address internal borrower = address(0xC001);

    function setUp() public {
        morpho = new MiniMorpho();
        irm = new KinkIrm(0.02e18, 0.08e18, 0.50e18, 0.80e18);
        oracle = new SleeveMockOracle();
        tok = new SleeveMockToken("LABR", "LABR");
        buck = new SleeveMockToken("BUCK", "BUCK");

        params = IMiniMorpho.MarketParams({
            loanToken: address(tok),
            collateralToken: address(buck),
            oracle: address(oracle),
            irm: address(irm),
            lltv: 0.80e18
        });
        morpho.createMarket(params);

        sleeve = new MorphoLendingSleeve(address(morpho), basket, gov);
        vm.prank(gov);
        sleeve.registerMarket(params);

        tok.mint(basket, 1000e18);
        buck.mint(borrower, 1000e18);

        vm.prank(basket);
        tok.approve(address(sleeve), type(uint256).max);
        vm.prank(borrower);
        buck.approve(address(morpho), type(uint256).max);
    }

    function testSupplyAccrueAndWithdrawThroughSleeve() public {
        vm.prank(basket);
        uint256 shares = sleeve.supply(address(tok), 200e18);
        assertGt(shares, 0);

        vm.startPrank(borrower);
        morpho.supplyCollateral(params, 500e18, borrower);
        morpho.borrow(params, 100e18, borrower, borrower);
        vm.stopPrank();

        // Advance 1 year at 50% util (6% APR -> 6 TOKEN interest).
        vm.warp(block.timestamp + 365 days);
        (uint256 total, uint256 liquid, uint256 recoverable) = sleeve.totalAssets(address(tok));
        assertApproxEqAbs(total, 206e18, 1e12);
        assertApproxEqAbs(liquid, 100e18, 1e12);
        assertEq(recoverable, total);

        // Basket can withdraw up to liquid amount immediately.
        vm.prank(basket);
        uint256 received = sleeve.withdraw(address(tok), 50e18, basket);
        assertEq(received, 50e18);
        assertEq(tok.balanceOf(basket), 850e18);
    }

    function testOnlyBasketCanSupplyOrWithdraw() public {
        vm.expectRevert("MorphoSleeve: basket only");
        sleeve.supply(address(tok), 10e18);
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3Pool} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BasketVenueFacet} from "./BasketVenueFacet.sol";
import {BasketProtectedCoreFacet} from "./BasketProtectedCoreFacet.sol";
import {ProtectedBasketCore} from "./ProtectedBasketCore.sol";

/// @notice Uniswap V3 venue with funded exact-output legs for an opt-in physical core.
contract ProtectedBasketVenueFacet is BasketVenueFacet {
    BasketProtectedCoreFacet private immutable _coreFacet = new BasketProtectedCoreFacet();

    constructor(address book_) BasketVenueFacet(book_) {}

    function registerToken(address token, uint8 decimals, uint256 initialPriceInBuck,
                           uint256 weightBp, uint24 feeTier)
        public override onlySelf returns (address)
    {
        if (ProtectedBasketCore.enabled()) revert ProtectedBasketCore.CoreLocked();
        return super.registerToken(token, decimals, initialPriceInBuck, weightBp, feeTier);
    }

    function protectedCorePrice(uint256 i) external view returns (uint256) {
        return _readPoolPrice(constituents[i], twapWindow);
    }

    function buyProtectedUnits(uint256 i, address to, uint256 units, uint256 maxSpend, uint256 creditId)
        external onlySelf returns (uint256 spent)
    {
        if (units == 0 || units > uint256(type(int256).max) || to != address(ProtectedBasketCore.state().vault)
            || to == address(0) || _swapCallbackPool != address(0) || _paymentCredit != 0) {
            revert ProtectedBasketCore.CoreUnavailable();
        }
        Constituent storage c = constituents[i];
        uint256 price = _readPoolPrice(c, twapWindow);
        uint256 tolerance = defaultMaxDeviationBp;
        _checkSpot(c, price, tolerance);
        uint256 before = IERC20(c.token).balanceOf(to);
        _paymentCredit = creditId + 1;
        _swapCallbackPool = c.pool;
        (int256 delta0, int256 delta1) = IUniswapV3Pool(c.pool).swap(
            to, c.buckIsToken0, -int256(units),
            c.buckIsToken0 ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, ""
        );
        _paymentCredit = 0;
        _swapCallbackPool = address(0);
        (int256 paid, int256 bought) = c.buckIsToken0 ? (delta0, delta1) : (delta1, delta0);
        if (paid <= 0 || bought != -int256(units) || IERC20(c.token).balanceOf(to) != before + units) {
            revert ProtectedBasketCore.CoreUnavailable();
        }
        spent = uint256(paid);
        uint256 fair = Math.mulDiv(units, price, 10 ** c.decimals, Math.Rounding.Ceil);
        if (spent > maxSpend || spent > Math.mulDiv(fair, 10000, 10000 - tolerance, Math.Rounding.Ceil)) {
            revert Slippage();
        }
        _checkSpot(c, price, tolerance);
    }

    fallback() external {
        address facet = address(_coreFacet);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let ok := delegatecall(gas(), facet, ptr, calldatasize(), 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch ok
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }
}

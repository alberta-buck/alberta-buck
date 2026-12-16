// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Physical custody for a protected basket. Only the basket can release a receipt's slice.
contract ProtectedBasketVault {
    using SafeERC20 for IERC20;

    address public immutable basket = msg.sender;

    error NotBasket();
    error CoreTransferFailed();

    function release(address asset, address to, uint256 amount) external {
        if (msg.sender != basket) revert NotBasket();
        IERC20 token = IERC20(asset);
        uint256 before = token.balanceOf(to);
        token.safeTransfer(to, amount);
        if (token.balanceOf(to) != before + amount) revert CoreTransferFailed();
    }
}

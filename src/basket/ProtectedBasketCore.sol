// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ProtectedBasketVault} from "./ProtectedBasketVault.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BuckBasketStorage} from "./BuckBasketStorage.sol";

/// @dev Opt-in core ledger shared across the shell's facets without moving other storage.
library ProtectedBasketCore {
    bytes32 private constant SLOT = keccak256("alberta-buck.basket.protected-core");

    struct State {
        ProtectedBasketVault vault;
        uint256 subscribed;
        uint256 treasurySubscribed;
        uint256 overlayPrincipal;
        bool overlayRetiring;
        mapping(uint256 => uint256) units;
    }

    error CoreLocked();
    error CoreAsset();
    error CoreUnavailable();

    function state() internal pure returns (State storage s) {
        bytes32 slot = SLOT;
        assembly ("memory-safe") { s.slot := slot }
    }

    function enabled() internal view returns (bool) {
        return address(state().vault) != address(0);
    }

    function required(BuckBasketStorage.Constituent storage c, uint256 subscribed) internal view returns (uint256) {
        // basketAmount is whole TOKEN per BUCK at 1e18 precision. Round up to
        // the next native unit so coarse denominations never underback subscriptions.
        return Math.mulDiv(subscribed, c.basketAmount * (10 ** c.decimals), 1e36, Math.Rounding.Ceil);
    }

    function accessible(BuckBasketStorage.Constituent storage c, uint256 i) internal view returns (uint256) {
        State storage s = state();
        uint256 held = s.units[i];
        if (held == 0) return 0;
        return Math.min(held, IERC20(c.token).balanceOf(address(s.vault)));
    }

    function releaseSlice(BuckBasketStorage.Constituent storage c, uint256 i,
                          uint256 retainedSubscription, uint256 shares, uint256 supply)
        internal returns (uint256 released)
    {
        State storage s = state();
        uint256 held = s.units[i];
        uint256 keep = required(c, retainedSubscription);
        if (accessible(c, i) != held) revert CoreUnavailable();
        // The floor before and after an exit rounds independently. Bound the
        // release by both the retired shares and the remaining recipe.
        released = Math.min(Math.mulDiv(held, shares, supply), held - keep);
        if (released > 0) {
            s.units[i] = held - released;
            s.vault.release(c.token, address(this), released);
        }
    }
}

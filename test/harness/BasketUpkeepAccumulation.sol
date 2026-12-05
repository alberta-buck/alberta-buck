// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {BasketUpkeepMaintenanceControl} from "./BasketUpkeepMaintenanceControl.sol";

/// @notice Experimental treatment: the maintenance control plus an accumulation sleeve. After
/// each response the sleeve module (BasketSleeveModule) trades the day's sleeve plan on the
/// basket's storage. The sleeve's TOKEN is outside the book and its principal is netted out of
/// the book's issue, so the book keeps the size it would have without the sleeve. The calls
/// are written in assembly to keep the facet within the contract size limit.
contract BasketUpkeepAccumulation is BasketUpkeepMaintenanceControl {
    address public immutable sleeveModule;

    /// @notice The sleeve's step reverted; the response itself stands.
    event SleeveStepFailed();

    constructor(address policy, address parity_, uint256 parityGain_, uint256 parityGainDear_, address module_)
        BasketUpkeepMaintenanceControl(policy, parity_, parityGain_, parityGainDear_)
    {
        sleeveModule = module_;
    }

    function _respond() internal override returns (uint256 r) {
        r = super._respond();
        address module = sleeveModule;
        bool ok;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, shl(224, 0xf114be3d))  // sleeveStep()
            ok := delegatecall(gas(), module, ptr, 4, 0, 0)
        }
        if (!ok) emit SleeveStepFailed();
    }

    function _outsideBook(Snap memory) internal view override returns (uint256 v) {
        address sleeve = lendingSleeve;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, shl(224, 0x3fa4f245))  // value()
            // Yul evaluates arguments right to left: make the call before reading its size.
            let ok := staticcall(gas(), sleeve, ptr, 4, ptr, 32)
            if and(ok, eq(returndatasize(), 32)) { v := mload(ptr) }
        }
    }
}

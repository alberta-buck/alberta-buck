// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {BasketUpkeepSignalTraceMaintenance} from "./BasketUpkeepSignalTraceMaintenance.sol";

/// @notice The traced maintenance arm of the patient-holder studies plus the accumulation sleeve,
/// as BasketUpkeepAccumulation adds it to the untraced maintenance control.
contract BasketUpkeepSignalTraceAccumulation is BasketUpkeepSignalTraceMaintenance {
    address public immutable sleeveModule;

    event SleeveStepFailed();

    constructor(address policy, address parity_, uint256 parityGain_, uint256 parityGainDear_, address module_)
        BasketUpkeepSignalTraceMaintenance(policy, parity_, parityGain_, parityGainDear_)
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

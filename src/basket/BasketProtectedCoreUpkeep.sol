// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BasketUpkeepFacet} from "./BasketUpkeepFacet.sol";
import {BasketSleeveModule, IAccumulationSleeve} from "./BasketSleeveModule.sol";
import {ProtectedBasketCore} from "./ProtectedBasketCore.sol";

/// @notice Refreshes marks and optionally trades a separately custodied sleeve.
contract BasketProtectedCoreUpkeep is BasketUpkeepFacet {
    address public immutable sleeveModule;

    event SleeveStepFailed();

    constructor(address module_) BasketUpkeepFacet(address(0), address(0), 0, 0) {
        sleeveModule = module_;
    }

    function wheelDue(uint8 kind, uint256 i) public view override returns (bool) {
        if (kind < 2) return super.wheelDue(kind, i);
        if (kind != 2 || !ProtectedBasketCore.enabled()
            || block.timestamp < uint256(lastResponseAt) + response.interval) return false;
        Snap memory s = _snap();
        if (_staleMark(s)) return true;
        if (sleeveModule == address(0) || lendingSleeve == address(0) || totalShares == 0) return false;
        IAccumulationSleeve sleeve = IAccumulationSleeve(lendingSleeve);
        if (sleeve.due()) return true;
        uint256[] memory target = sleeve.planned();
        if (target.length != s.m.length) return false;
        uint256 grain = _grainS(s);
        for (uint256 j; j < target.length; ++j) {
            uint256 held = sleeve.sharesOf(constituents[j].token);
            uint256 gap = target[j] > held ? target[j] - held : held - target[j];
            if (_swapCap(s.m[j]) > grain
                && Math.mulDiv(gap, s.m[j].pTwap, 10 ** constituents[j].decimals) > grain) return true;
        }
        return false;
    }

    function _respond() internal override returns (uint256) {
        if (!ProtectedBasketCore.enabled()) return 0;
        _markS(_snap());
        lastResponseAt = uint64(block.timestamp);
        uint256 fills;
        if (sleeveModule != address(0) && lendingSleeve != address(0) && totalShares != 0) {
            (bool ok, bytes memory data) = sleeveModule.delegatecall(abi.encodeCall(BasketSleeveModule.sleeveStep, ()));
            if (ok) fills = abi.decode(data, (uint256));
            else emit SleeveStepFailed();
        }
        emit WheelWork(2, 0, fills);
        return 1;
    }
}

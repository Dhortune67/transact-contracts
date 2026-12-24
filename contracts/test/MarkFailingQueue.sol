// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import {IReviewQueue} from "../IReviewQueue.sol";

/// @title MarkFailingQueue (test stub)
/// @notice Minimal IReviewQueue whose `open` succeeds but `markTimedOut`
///         always reverts. Used by test/DisputeClockRegression.test.js to
///         prove that after the issue #4 fix, a failing markTimedOut cannot
///         roll back a settleByTimeout refund.
/// @dev Placement: contracts/test/MarkFailingQueue.sol (next to MockUSDC).
contract MarkFailingQueue is IReviewQueue, ERC165 {
    error MarkAlwaysFails();

    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(IReviewQueue).interfaceId || super.supportsInterface(interfaceId);
    }

    function open(address, uint8) external pure returns (uint256 id) {
        return 0;
    }

    function markTimedOut(uint256) external pure {
        revert MarkAlwaysFails();
    }
}

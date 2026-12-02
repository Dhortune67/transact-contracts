// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ICustodian} from "./ICustodian.sol";
import {FreelanceEscrow} from "./FreelanceEscrow.sol";

/// @title FreelanceEscrowDeployer
/// @notice External constructor helper so `TransactFactory` stays under the 24KB limit.
/// @dev Deployed by the factory; only that factory may call `deploy`.
contract FreelanceEscrowDeployer {
    address public immutable factory;

    error NotFactory();

    constructor() {
        factory = msg.sender;
    }

    function deploy(
        address client,
        address freelancer,
        address arbiter,
        address token,
        uint256 amount,
        uint64 deadline,
        uint64 reviewPeriod,
        uint64 disputeWindow,
        string calldata title,
        ICustodian custodian,
        address reviewQueue,
        address treasury
    ) external returns (address agreement) {
        if (msg.sender != factory) revert NotFactory();
        agreement = address(
            new FreelanceEscrow(
                client,
                freelancer,
                arbiter,
                token,
                amount,
                deadline,
                reviewPeriod,
                disputeWindow,
                title,
                custodian,
                reviewQueue,
                treasury
            )
        );
    }
}

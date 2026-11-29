// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ICustodian} from "./ICustodian.sol";
import {RentalAgreement} from "./RentalAgreement.sol";

/// @title RentalAgreementDeployer
/// @notice External constructor helper so `TransactFactory` stays under the 24KB limit.
/// @dev Deployed by the factory; only that factory may call `deploy`.
contract RentalAgreementDeployer {
    address public immutable factory;

    error NotFactory();

    constructor() {
        factory = msg.sender;
    }

    function deploy(
        address landlord,
        address tenant,
        address token,
        uint256 depositAmount,
        uint256 rentAmount,
        uint64 firstDueDate,
        uint64 period,
        uint32 numPayments,
        uint64 protectionPeriod,
        string calldata title,
        ICustodian payouts
    ) external returns (address agreement) {
        if (msg.sender != factory) revert NotFactory();
        agreement = address(
            new RentalAgreement(
                landlord,
                tenant,
                token,
                depositAmount,
                rentAmount,
                firstDueDate,
                period,
                numPayments,
                protectionPeriod,
                title,
                payouts
            )
        );
    }
}

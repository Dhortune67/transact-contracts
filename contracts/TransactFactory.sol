// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ReviewQueue} from "./ReviewQueue.sol";
import {ICustodian} from "./ICustodian.sol";
import {IAgreementRegistry} from "./IReviewQueue.sol";
import {FreelanceEscrowDeployer} from "./FreelanceEscrowDeployer.sol";
import {RentalAgreementDeployer} from "./RentalAgreementDeployer.sol";

/// @title TransactFactory
/// @notice Creates agreements from templates and indexes them per participant, so the
///         dashboard needs no off-chain indexer.
/// @dev Holds no funds and has no owner or admin. It deploys the ReviewQueue and wires
///      every agreement to the chosen custodian. Replacing the custodian or the review
///      queue implementation is a matter of deploying a new factory; existing agreements
///      keep the adapters they were constructed with.
///
///      `createFreelanceEscrow` and `createRentalAgreement` signatures are part of the
///      frontend ABI and must stay stable. Extra constructor arguments (the payouts
///      adapter for rentals, the review queue for escrows) are supplied by this factory.
///
///      Accidental ETH is rejected.
// receive/fallback always revert; the factory never holds funds.
// slither-disable-next-line locked-ether
contract TransactFactory is IAgreementRegistry {
    enum Kind { FreelanceEscrow, RentalAgreement }

    struct Entry {
        address agreement;
        Kind kind;
        uint64 createdAt;
    }

    ICustodian public immutable custodian;
    ReviewQueue public immutable reviewQueue;
    FreelanceEscrowDeployer public immutable freelanceDeployer;
    RentalAgreementDeployer public immutable rentalDeployer;
    /// @notice Test networks only: when true a rental may use a shortened deposit-protection
    ///         period so the reminder states can be seen in minutes. When false only the
    ///         30-day period is allowed.
    bool public immutable demoMode;
    /// @notice Protocol-fee recipient wired into every FreelanceEscrow this factory creates.
    ///         Fixed at deployment; there is no setter. Use a Safe at the same address on every chain.
    address public immutable treasury;

    Entry[] public all;
    mapping(address => uint256[]) private _byUser;
    mapping(address => bool) public isAgreement;

    event AgreementCreated(address indexed agreement, Kind kind, address indexed creator, address indexed counterparty);

    error BadProtectionPeriod();
    error ZeroAddress();
    error UnsupportedInterface();
    error FundsNotAccepted();

    /// @param _custodian Must be non-zero and support `ICustodian` via ERC-165.
    /// @param reviewer Independent reviewer for the deployed `ReviewQueue`. Must be non-zero.
    /// @param _treasury Protocol-fee recipient for freelance escrows. Must be non-zero.
    /// @param _demoMode Enables shortened TDP demo periods on test networks only.
    constructor(ICustodian _custodian, address reviewer, address _treasury, bool _demoMode) {
        if (address(_custodian) == address(0) || reviewer == address(0) || _treasury == address(0)) revert ZeroAddress();
        if (!_supportsInterface(address(_custodian), type(ICustodian).interfaceId)) {
            revert UnsupportedInterface();
        }
        custodian = _custodian;
        demoMode = _demoMode;
        treasury = _treasury;
        reviewQueue = new ReviewQueue(reviewer, address(this));
        freelanceDeployer = new FreelanceEscrowDeployer();
        rentalDeployer = new RentalAgreementDeployer();
    }

    /// @notice Caller becomes the client. Validation of parties, amounts and windows
    ///         is performed by `FreelanceEscrow`.
    function createFreelanceEscrow(
        address freelancer,
        address arbiter,
        address token,
        uint256 amount,
        uint64 deadline,
        uint64 reviewPeriod,
        uint64 disputeWindow,
        string calldata title
    ) external returns (address agreement) {
        agreement = freelanceDeployer.deploy(
            msg.sender,
            freelancer,
            arbiter,
            token,
            amount,
            deadline,
            reviewPeriod,
            disputeWindow,
            title,
            custodian,
            address(reviewQueue),
            treasury
        );
        _record(agreement, Kind.FreelanceEscrow, msg.sender, freelancer, arbiter);
    }

    /// @notice Caller becomes the landlord. `protectionPeriod` 0 = the standard 30 days.
    /// @dev The factory injects `custodian` as the rental's payouts adapter; the
    ///      function signature itself is unchanged for frontend compatibility.
    function createRentalAgreement(
        address tenant,
        address token,
        uint256 depositAmount,
        uint256 rentAmount,
        uint64 firstDueDate,
        uint64 period,
        uint32 numPayments,
        uint64 protectionPeriod,
        string calldata title
    ) external returns (address agreement) {
        // 0 or exactly 30 days is the statutory period. Shorter only on a demo (test network) factory.
        if (protectionPeriod != 0 && protectionPeriod != 30 days) {
            if (!demoMode || protectionPeriod < 60 || protectionPeriod > 30 days) revert BadProtectionPeriod();
        }
        agreement = rentalDeployer.deploy(
            msg.sender,
            tenant,
            token,
            depositAmount,
            rentAmount,
            firstDueDate,
            period,
            numPayments,
            protectionPeriod,
            title,
            custodian
        );
        _record(agreement, Kind.RentalAgreement, msg.sender, tenant, address(0));
    }

    function _record(address agreement, Kind kind, address a, address b, address c) internal {
        uint256 idx = all.length;
        all.push(Entry(agreement, kind, uint64(block.timestamp)));
        isAgreement[agreement] = true;
        _byUser[a].push(idx);
        _byUser[b].push(idx);
        if (c != address(0)) _byUser[c].push(idx);
        emit AgreementCreated(agreement, kind, a, b);
    }

    function count() external view returns (uint256) {
        return all.length;
    }

    function agreementsOf(address user) external view returns (Entry[] memory out) {
        uint256[] storage ids = _byUser[user];
        out = new Entry[](ids.length);
        for (uint256 i = 0; i < ids.length; i++) out[i] = all[ids[i]];
    }


    function _supportsInterface(address account, bytes4 interfaceId) private view returns (bool) {
        try IERC165(account).supportsInterface(interfaceId) returns (bool supported) {
            return supported;
        } catch {
            return false;
        }
    }

    receive() external payable {
        revert FundsNotAccepted();
    }

    fallback() external payable {
        revert FundsNotAccepted();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IReviewQueue, IReviewable, IAgreementRegistry} from "./IReviewQueue.sol";

/// @title ReviewQueue
/// @notice Public, on-chain queue of disputes that need a person to look at them.
/// @dev Cases are opened by factory-registered agreements (never by users directly).
///      A single independent reviewer (an appointed mediator / ADR provider; in the
///      demo, a demo account) works the queue. The reviewer is not Transact. Their
///      only power is to split an escalated dispute between the two parties of that
///      agreement, or to record a note on a timed-out case. They cannot send money
///      anywhere else, and there is no admin of any kind.
///
///      Post-MVP this contract is replaced by (or this address is pointed at) a
///      licensed arbitration / ADR adapter that implements `IReviewQueue` and ERC-165.
///      Agreement logic does not need to be rewritten.
///
///      Timeout is never a terminal "no referee" state: the agreement refunds the
///      payer and either opens a PostTimeout case or marks the escalated case
///      TimedOut. The reviewer may then only `recordFollowUp`.
///
///      Accidental ETH is rejected. This contract never holds funds.
// receive/fallback always revert; the queue never holds funds.
// slither-disable-next-line locked-ether
contract ReviewQueue is IReviewQueue, ReentrancyGuard, ERC165 {
    enum CaseKind { Escalated, PostTimeout }
    enum CaseStatus { Open, Decided, TimedOut, FollowedUp }

    uint256 public constant MAX_NOTE_LENGTH = 512;

    struct Case {
        address agreement;
        address openedBy; // address(0) when opened automatically after a timeout
        uint64 openedAt;
        CaseKind kind;
        CaseStatus status;
        uint256 toFreelancer;
        string note;
    }

    address public immutable reviewer;
    address public immutable registry;
    Case[] private _cases;

    event CaseOpened(uint256 indexed id, address indexed agreement, CaseKind kind);
    event CaseDecided(uint256 indexed id, uint256 toFreelancer, string note);
    event CaseTimedOut(uint256 indexed id);
    event CaseFollowedUp(uint256 indexed id, string note);

    error NotAgreement();
    error NotReviewer();
    error BadStatus();
    error ZeroAddress();
    error InvalidCase();
    error InvalidKind();
    error NoteTooLong();
    error FundsNotAccepted();

    /// @param _reviewer Independent reviewer / ADR adapter operator. Must be non-zero.
    /// @param _registry Factory that can attest `isAgreement`. Must be non-zero.
    constructor(address _reviewer, address _registry) {
        if (_reviewer == address(0) || _registry == address(0)) revert ZeroAddress();
        reviewer = _reviewer;
        registry = _registry;
    }

    /// @inheritdoc IERC165
    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(IReviewQueue).interfaceId || super.supportsInterface(interfaceId);
    }

    modifier onlyAgreement() {
        if (!IAgreementRegistry(registry).isAgreement(msg.sender)) revert NotAgreement();
        _;
    }

    /// @inheritdoc IReviewQueue
    function open(address openedBy, uint8 kind) external onlyAgreement returns (uint256 id) {
        if (kind > uint8(CaseKind.PostTimeout)) revert InvalidKind();
        CaseKind k = CaseKind(kind);
        id = _cases.length;
        _cases.push(
            Case({
                agreement: msg.sender,
                openedBy: openedBy,
                openedAt: uint64(block.timestamp),
                kind: k,
                status: k == CaseKind.PostTimeout ? CaseStatus.TimedOut : CaseStatus.Open,
                toFreelancer: 0,
                note: ""
            })
        );
        emit CaseOpened(id, msg.sender, k);
    }

    /// @inheritdoc IReviewQueue
    function markTimedOut(uint256 id) external {
        Case storage c = _get(id);
        if (msg.sender != c.agreement) revert NotAgreement();
        if (c.status != CaseStatus.Open) revert BadStatus();
        c.status = CaseStatus.TimedOut;
        emit CaseTimedOut(id);
    }

    /// @notice Reviewer decides an escalated dispute. The agreement credits the split
    ///         via the custodian (pull-payment). Effects are written before the external call.
    function decide(uint256 id, uint256 toFreelancer, string calldata note) external nonReentrant {
        if (msg.sender != reviewer) revert NotReviewer();
        if (bytes(note).length > MAX_NOTE_LENGTH) revert NoteTooLong();
        Case storage c = _get(id);
        if (c.status != CaseStatus.Open) revert BadStatus();
        c.status = CaseStatus.Decided;
        c.toFreelancer = toFreelancer;
        c.note = note;
        emit CaseDecided(id, toFreelancer, note);
        IReviewable(c.agreement).resolveByReview(toFreelancer);
    }

    /// @notice Reviewer records follow-up on a timed-out case. Moves no money.
    function recordFollowUp(uint256 id, string calldata note) external {
        if (msg.sender != reviewer) revert NotReviewer();
        if (bytes(note).length > MAX_NOTE_LENGTH) revert NoteTooLong();
        Case storage c = _get(id);
        if (c.status != CaseStatus.TimedOut) revert BadStatus();
        c.status = CaseStatus.FollowedUp;
        c.note = note;
        emit CaseFollowedUp(id, note);
    }

    function count() external view returns (uint256) {
        return _cases.length;
    }

    function getCase(uint256 id) external view returns (Case memory) {
        return _get(id);
    }

    function allCases() external view returns (Case[] memory) {
        return _cases;
    }

    function _get(uint256 id) private view returns (Case storage c) {
        if (id >= _cases.length) revert InvalidCase();
        c = _cases[id];
    }

    receive() external payable {
        revert FundsNotAccepted();
    }

    fallback() external payable {
        revert FundsNotAccepted();
    }
}

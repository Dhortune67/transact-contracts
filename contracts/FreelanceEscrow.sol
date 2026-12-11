// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ICustodian, IEscrowController} from "./ICustodian.sol";
import {IReviewQueue, IReviewable} from "./IReviewQueue.sol";

/// @title FreelanceEscrow
/// @notice The rules of one freelance job. This contract NEVER holds money: the fee sits
///         with a custodian (`ICustodian`) and this contract only instructs it to credit
///         claimable balances.
/// @dev Lifecycle
///  1. Client funds the escrow with the custodian; the custodian calls `onFunded`.
///  2. Freelancer signs (`accept`), then marks the work delivered.
///  3. Client releases the fee, or the freelancer claims it if the client stays silent
///     for the review period after delivery. Credits are pulled via `custodian.withdraw`.
///     On release the freelancer is credited 99% and the protocol treasury 1%
///     (`FEE_BPS`), both as pull-payment credits in the same custodian call sequence.
///  4. No delivery by the deadline: client takes the money back. Client may cancel for a
///     full refund until the freelancer accepts.
///  5. Disputes can never leave money stuck:
///       raise -> parties settle (propose/accept) or the optional referee decides
///             -> or either party escalates to the human ReviewQueue before the window ends
///             -> otherwise, after the window, ANYONE can trigger the default: funds are
///                credited back to the payer, and a manual follow-up case is opened.
///     An escalated case the reviewer does not decide within `REVIEW_WINDOW` also defaults
///     to the payer.
///
/// Protocol fee (`FEE_BPS` = 100 = 1%)
///  - Charged ONLY on money paid to the freelancer: a full release / claim, and the
///    freelancer's share of a dispute split (settlement, referee or review).
///    fee = toFreelancer * FEE_BPS / 10_000 (rounded down); freelancer gets the rest,
///    so freelancer + fee == the amount paid out to the freelancer side, with no dust.
///  - NEVER charged on money returned to the client: cancel, refund after deadline,
///    timeout default, or the client's share of a split.
///  - `treasury` is fixed in the constructor (from the factory), non-zero and immutable.
///    The fee is credited to it by the custodian like any other payout; the treasury pulls
///    it with `custodian.withdraw`. Nothing in Transact can change it or pause it.
///
/// Invariants
///  - No owner or admin. There is no function that can redirect funds to a third party;
///    the only non-party recipient is the immutable `treasury`, and only for the fee.
///  - Accidental ETH is rejected by `receive` / `fallback`.
///  - `onFunded` is callable only by the bound custodian, only once, from `AwaitingDeposit`.
///  - Timeout always credits the payer and opens or marks a ReviewQueue case
///    ("no referee" is never terminal).
///  - Parties must be distinct and non-zero; optional arbiter, if set, is distinct from both.
// receive/fallback always revert; this contract never accepts or holds ETH.
// slither-disable-next-line locked-ether
contract FreelanceEscrow is ReentrancyGuard, IEscrowController, IReviewable {
    enum Status {
        AwaitingDeposit,
        Funded,
        Accepted,
        Delivered,
        Disputed,
        Escalated,
        Released,
        Refunded,
        Resolved,
        Cancelled,
        TimedOut
    }

    string public constant KIND = "FreelanceEscrow";
    /// @notice Window after escalation during which the reviewer may decide. After this,
    ///         anyone may `settleByTimeout` and the payer is credited.
    uint64 public constant REVIEW_WINDOW = 30 days;
    uint64 public constant MIN_REVIEW_PERIOD = 1 hours;
    uint64 public constant MAX_REVIEW_PERIOD = 90 days;
    uint64 public constant MIN_DISPUTE_WINDOW = 1 hours;
    uint64 public constant MAX_DISPUTE_WINDOW = 180 days;
    uint64 public constant MAX_DEADLINE_LEAD = 730 days;
    uint256 public constant MAX_TITLE_LENGTH = 128;
    /// @notice Protocol fee in basis points (100 = 1%) on amounts paid to the freelancer.
    uint256 public constant FEE_BPS = 100;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    address public immutable client;
    address public immutable freelancer;
    /// @notice Optional referee; `address(0)` means none.
    address public immutable arbiter;
    /// @notice `address(0)` = native ETH, otherwise a standard ERC-20.
    address public immutable token;
    uint256 public immutable amount;
    uint64 public immutable deadline;
    uint64 public immutable reviewPeriod;
    uint64 public immutable disputeWindow;
    ICustodian public immutable custodian;
    IReviewQueue public immutable reviewQueue;
    /// @notice Receives the protocol fee. Set once by the factory; never changes.
    address public immutable treasury;
    string public title;

    Status public status;
    Status public statusBeforeDispute;
    uint64 public deliveredAt;
    address public disputedBy;
    uint64 public disputedAt;
    uint64 public disputeDeadline;
    uint64 public reviewDeadline;
    uint256 public reviewCaseId;
    address public settlementProposer;
    uint256 public settlementToFreelancer;
    bool public clientDisputed;
    bool public freelancerDisputed;

    struct Summary {
        Status status;
        address client;
        address freelancer;
        address arbiter;
        address token;
        uint256 amount;
        uint64 deadline;
        uint64 reviewPeriod;
        uint64 deliveredAt;
        uint64 disputeWindow;
        uint64 disputeDeadline;
        uint64 reviewDeadline;
        address settlementProposer;
        uint256 settlementToFreelancer;
        address disputedBy;
        uint256 heldByCustodian;
        address custodian;
        string custodianName;
        string title;
    }

    event Funded(uint256 amount);
    event Accepted(address indexed freelancer);
    event Delivered(uint64 at);
    event Released(uint256 amount);
    event Refunded(uint256 amount);
    event Cancelled();
    event DisputeRaised(address indexed by, uint64 deadline);
    event DisputeWithdrawn(address indexed by);
    event SettlementProposed(address indexed by, uint256 toFreelancer);
    event Escalated(address indexed by, uint256 caseId, uint64 reviewDeadline);
    event DisputeResolved(uint256 toFreelancer, uint256 toClient, string how);
    event TimedOutToPayer(uint256 amount);
    /// @notice The protocol fee credited to the treasury for this job (pull payment).
    event ProtocolFeeCredited(address indexed job, address indexed treasury, uint256 amount);

    error NotAllowed();
    error BadStatus();
    error BadParams();
    error TooEarly();
    error TooLate();
    error ZeroAddress();
    error SameParty();
    error InvalidArbiter();
    error ZeroAmount();
    error DeadlineTooSoon();
    error DeadlineTooFar();
    error ReviewPeriodOutOfBounds();
    error DisputeWindowOutOfBounds();
    error TitleTooLong();
    error UnsupportedInterface();
    error FundsNotAccepted();
    error WrongDeposit();

    modifier only(address who) {
        if (msg.sender != who) revert NotAllowed();
        _;
    }

    /// @param _client Payer. Must be non-zero and distinct from `_freelancer`.
    /// @param _freelancer Payee. Must be non-zero and distinct from `_client`.
    /// @param _arbiter Optional referee; zero means none. If set, must not be a party.
    /// @param _token address(0) for ETH, otherwise a standard ERC-20.
    /// @param _amount Non-zero principal.
    /// @param _deadline Exclusive of now; at most `MAX_DEADLINE_LEAD` from now.
    /// @param _reviewPeriod In `[MIN_REVIEW_PERIOD, MAX_REVIEW_PERIOD]`.
    /// @param _disputeWindow In `[MIN_DISPUTE_WINDOW, MAX_DISPUTE_WINDOW]`.
    /// @param _title At most `MAX_TITLE_LENGTH` bytes.
    /// @param _custodian Must support `ICustodian` via ERC-165.
    /// @param _reviewQueue Must support `IReviewQueue` via ERC-165.
    /// @param _treasury Protocol-fee recipient. Non-zero and not a party.
    constructor(
        address _client,
        address _freelancer,
        address _arbiter,
        address _token,
        uint256 _amount,
        uint64 _deadline,
        uint64 _reviewPeriod,
        uint64 _disputeWindow,
        string memory _title,
        ICustodian _custodian,
        address _reviewQueue,
        address _treasury
    ) {
        if (_client == address(0) || _freelancer == address(0)) revert ZeroAddress();
        if (_client == _freelancer) revert SameParty();
        if (_arbiter == _client || _arbiter == _freelancer) revert InvalidArbiter();
        if (_amount == 0) revert ZeroAmount();
        if (_deadline <= block.timestamp) revert DeadlineTooSoon();
        if (_deadline > block.timestamp + MAX_DEADLINE_LEAD) revert DeadlineTooFar();
        if (_reviewPeriod < MIN_REVIEW_PERIOD || _reviewPeriod > MAX_REVIEW_PERIOD) revert ReviewPeriodOutOfBounds();
        if (_disputeWindow < MIN_DISPUTE_WINDOW || _disputeWindow > MAX_DISPUTE_WINDOW) revert DisputeWindowOutOfBounds();
        if (bytes(_title).length > MAX_TITLE_LENGTH) revert TitleTooLong();
        if (address(_custodian) == address(0) || _reviewQueue == address(0) || _treasury == address(0)) revert ZeroAddress();
        if (_treasury == _client || _treasury == _freelancer) revert SameParty();
        if (!_supportsInterface(address(_custodian), type(ICustodian).interfaceId)) revert UnsupportedInterface();
        if (!_supportsInterface(_reviewQueue, type(IReviewQueue).interfaceId)) revert UnsupportedInterface();

        client = _client;
        freelancer = _freelancer;
        arbiter = _arbiter;
        // slither-disable-next-line missing-zero-check
        token = _token; // address(0) denotes native ETH; a zero-check would reject the MVP path
        amount = _amount;
        deadline = _deadline;
        reviewPeriod = _reviewPeriod;
        disputeWindow = _disputeWindow;
        title = _title;
        custodian = _custodian;
        reviewQueue = IReviewQueue(_reviewQueue);
        treasury = _treasury;
        status = Status.AwaitingDeposit;
        _custodian.openEscrow(_client, _freelancer, _treasury, _token, _amount);
    }

    /// @inheritdoc IEscrowController
    /// @dev Only the bound custodian, only once, only from `AwaitingDeposit`, and only
    ///      before the deadline. The custodian must already be holding the exact principal.
    function onFunded() external {
        if (msg.sender != address(custodian)) revert NotAllowed();
        if (status != Status.AwaitingDeposit) revert BadStatus();
        if (block.timestamp >= deadline) revert TooLate();
        if (custodian.held(address(this)) != amount) revert WrongDeposit();
        status = Status.Funded;
        emit Funded(amount);
    }

    /// @notice Freelancer signs the job after it has been funded.
    function accept() external only(freelancer) {
        if (status != Status.Funded) revert BadStatus();
        status = Status.Accepted;
        emit Accepted(msg.sender);
    }

    /// @notice Client cancels before the freelancer accepts. Refunds if already funded.
    function cancel() external nonReentrant only(client) {
        if (status == Status.AwaitingDeposit) {
            status = Status.Cancelled;
        } else if (status == Status.Funded) {
            status = Status.Cancelled;
            custodian.payOut(client, amount);
        } else {
            revert BadStatus();
        }
        emit Cancelled();
    }

    /// @notice Freelancer marks the work delivered, starting the client's review period.
    function markDelivered() external only(freelancer) {
        if (status != Status.Accepted) revert BadStatus();
        if (block.timestamp > deadline) revert TooLate();
        status = Status.Delivered;
        deliveredAt = uint64(block.timestamp);
        emit Delivered(deliveredAt);
    }

    /// @notice Client releases the payment: 99% to the freelancer, 1% protocol fee.
    function release() external nonReentrant only(client) {
        if (status != Status.Accepted && status != Status.Delivered) revert BadStatus();
        status = Status.Released;
        _payFreelancer(amount);
        emit Released(amount);
    }

    /// @notice Freelancer claims the fee after the review period if the client is silent.
    function claimAfterReview() external nonReentrant only(freelancer) {
        if (status != Status.Delivered) revert BadStatus();
        if (block.timestamp < uint256(deliveredAt) + reviewPeriod) revert TooEarly();
        status = Status.Released;
        _payFreelancer(amount);
        emit Released(amount);
    }

    /// @notice Client takes the fee back if the deadline passed with no delivery.
    function refundAfterDeadline() external nonReentrant only(client) {
        if (status != Status.Funded && status != Status.Accepted) revert BadStatus();
        if (block.timestamp <= deadline) revert TooEarly();
        status = Status.Refunded;
        custodian.payOut(client, amount);
        emit Refunded(amount);
    }

    /// @notice Either party raises a dispute, freezing release and claim.
    /// @dev Bounded to the active delivery/review window and at most once per party so neither
    ///      party can lock funds past the deadline or loop raise/withdraw to stall settlement.
    function raiseDispute() external {
        if (msg.sender != client && msg.sender != freelancer) revert NotAllowed();
        if (status == Status.Accepted) {
            if (block.timestamp > deadline) revert TooLate();
        } else if (status == Status.Delivered) {
            if (block.timestamp >= uint256(deliveredAt) + reviewPeriod) revert TooLate();
        } else {
            revert BadStatus();
        }
        if (msg.sender == client) {
            if (clientDisputed) revert NotAllowed();
            clientDisputed = true;
        } else {
            if (freelancerDisputed) revert NotAllowed();
            freelancerDisputed = true;
        }
        statusBeforeDispute = status;
        status = Status.Disputed;
        disputedBy = msg.sender;
        disputedAt = uint64(block.timestamp);
        disputeDeadline = uint64(block.timestamp) + disputeWindow;
        settlementProposer = address(0);
        settlementToFreelancer = 0;
        emit DisputeRaised(msg.sender, disputeDeadline);
    }

    /// @notice The party who raised the dispute can drop it before the dispute window expires.
    function withdrawDispute() external {
        if (status != Status.Disputed) revert BadStatus();
        if (msg.sender != disputedBy) revert NotAllowed();
        if (block.timestamp > disputeDeadline) revert TooLate();
        status = statusBeforeDispute;
        // Do not let the client reset deliveredAt by disputing and withdrawing; only pause
        // the review clock for the dispute's duration if the freelancer initiated the dispute.
        if (status == Status.Delivered && disputedBy == freelancer) {
            deliveredAt += uint64(block.timestamp) - disputedAt;
        }
        disputedBy = address(0);
        disputedAt = 0;
        disputeDeadline = 0;
        settlementProposer = address(0);
        settlementToFreelancer = 0;
        emit DisputeWithdrawn(msg.sender);
    }

    /// @notice Either party proposes how to split the money; the other can accept.
    function proposeSettlement(uint256 toFreelancer) external {
        if (msg.sender != client && msg.sender != freelancer) revert NotAllowed();
        if (status != Status.Disputed) revert BadStatus();
        if (block.timestamp > disputeDeadline) revert TooLate();
        if (toFreelancer > amount) revert BadParams();
        settlementProposer = msg.sender;
        settlementToFreelancer = toFreelancer;
        emit SettlementProposed(msg.sender, toFreelancer);
    }

    /// @notice The other party accepts the proposal while the dispute window is open.
    ///         `expected` must match, so a last-second change by the proposer cannot catch them out.
    function acceptSettlement(uint256 expected) external nonReentrant {
        if (msg.sender != client && msg.sender != freelancer) revert NotAllowed();
        if (status != Status.Disputed) revert BadStatus();
        if (block.timestamp > disputeDeadline) revert TooLate();
        if (settlementProposer == address(0) || settlementProposer == msg.sender) revert NotAllowed();
        if (expected != settlementToFreelancer) revert BadParams();
        _split(expected, "settlement");
    }

    /// @notice Optional referee decides while the dispute window is open.
    function resolveDispute(uint256 toFreelancer) external nonReentrant {
        if (arbiter == address(0) || msg.sender != arbiter) revert NotAllowed();
        if (status != Status.Disputed) revert BadStatus();
        if (block.timestamp > disputeDeadline) revert TooLate();
        if (toFreelancer > amount) revert BadParams();
        _split(toFreelancer, "referee");
    }

    /// @notice Either party hands the dispute to the human review queue.
    function escalate() external nonReentrant {
        if (msg.sender != client && msg.sender != freelancer) revert NotAllowed();
        if (status != Status.Disputed) revert BadStatus();
        if (block.timestamp > disputeDeadline) revert TooLate();
        status = Status.Escalated;
        reviewDeadline = uint64(block.timestamp) + REVIEW_WINDOW;
        reviewCaseId = reviewQueue.open(msg.sender, 0);
        emit Escalated(msg.sender, reviewCaseId, reviewDeadline);
    }

    /// @inheritdoc IReviewable
    function resolveByReview(uint256 toFreelancer) external nonReentrant {
        if (msg.sender != address(reviewQueue)) revert NotAllowed();
        if (status != Status.Escalated) revert BadStatus();
        if (toFreelancer > amount) revert BadParams();
        _split(toFreelancer, "review");
    }

    /// @notice Default outcome. Anyone can call this once the window has run out with no
    ///         decision. The payer is credited and a manual follow-up case is opened or marked.
    function settleByTimeout() external nonReentrant {
        if (status == Status.Disputed) {
            if (block.timestamp <= disputeDeadline) revert TooEarly();
            status = Status.TimedOut;
            custodian.payOut(client, amount);
            reviewCaseId = reviewQueue.open(address(0), 1);
        } else if (status == Status.Escalated) {
            if (block.timestamp <= reviewDeadline) revert TooEarly();
            status = Status.TimedOut;
            custodian.payOut(client, amount);
            reviewQueue.markTimedOut(reviewCaseId);
        } else {
            revert BadStatus();
        }
        emit TimedOutToPayer(amount);
    }

    /// @dev `toFreelancer` is gross: the protocol fee comes out of the freelancer's share only.
    ///      Credits both parties first (no external token transfer), so one reverting
    ///      recipient cannot block the other. Recipients pull via `custodian.withdraw`.
    function _split(uint256 toFreelancer, string memory how) private {
        status = Status.Resolved;
        uint256 toClient = amount - toFreelancer;
        _payFreelancer(toFreelancer);
        custodian.payOut(client, toClient);
        emit DisputeResolved(toFreelancer, toClient, how);
    }

    /// @notice Protocol fee on `gross` paid to the freelancer, rounded down.
    function protocolFee(uint256 gross) public pure returns (uint256) {
        return (gross * FEE_BPS) / BPS_DENOMINATOR;
    }

    /// @notice What the freelancer actually receives from `gross` (gross minus the fee).
    function netToFreelancer(uint256 gross) external pure returns (uint256) {
        return gross - protocolFee(gross);
    }

    /// @dev Credits `gross` to the freelancer side: net to the freelancer, fee to the
    ///      treasury. Both are custodian credits (pull payments); nothing is pushed, so a
    ///      treasury that cannot receive tokens can never block a release.
    function _payFreelancer(uint256 gross) private {
        uint256 fee = protocolFee(gross);
        custodian.payOut(freelancer, gross - fee);
        if (fee != 0) {
            custodian.payOut(treasury, fee);
            emit ProtocolFeeCredited(address(this), treasury, fee);
        }
    }

    /// @notice Dashboard snapshot. Field layout is part of the frontend ABI and must stay stable.
    function summary() external view returns (Summary memory s) {
        s.status = status;
        s.client = client;
        s.freelancer = freelancer;
        s.arbiter = arbiter;
        s.token = token;
        s.amount = amount;
        s.deadline = deadline;
        s.reviewPeriod = reviewPeriod;
        s.deliveredAt = deliveredAt;
        s.disputeWindow = disputeWindow;
        s.disputeDeadline = disputeDeadline;
        s.reviewDeadline = reviewDeadline;
        s.settlementProposer = settlementProposer;
        s.settlementToFreelancer = settlementToFreelancer;
        s.disputedBy = disputedBy;
        s.heldByCustodian = custodian.held(address(this));
        s.custodian = address(custodian);
        s.custodianName = custodian.name();
        s.title = title;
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

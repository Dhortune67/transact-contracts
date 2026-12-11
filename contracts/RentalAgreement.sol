// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ICustodian} from "./ICustodian.sol";
import {PaymentHelper} from "./PaymentHelper.sol";

/// @title RentalAgreement
/// @notice A fixed-term tenancy record, rent schedule and tenancy-deposit COMPLIANCE trigger.
/// @dev This contract does NOT hold the tenancy deposit and is not a custody venue for rent.
///
///      In England and Wales a landlord must protect a tenancy deposit in a
///      government-approved scheme (DPS, mydeposits or TDS) within 30 days of receiving
///      it. The deposit stays off-chain with the landlord until they place it in the
///      scheme. This contract only records: the agreed amount; when the landlord
///      confirmed receiving it (or, failing that, when the tenant signed); the 30-day
///      protection deadline; which scheme protects it and the scheme reference, with a
///      late flag; and the tenant's acknowledgement.
///
///      Rent is paid by the tenant through `payRent` and credited as a claimable
///      balance on the custodian for the landlord, who later calls `withdraw`. A
///      reverting or USDC-blocklisted landlord cannot prevent the tenant from recording
///      a valid payment. The agreement itself never retains ETH or ERC-20s
///      (`receive` / `fallback` reject accidental ETH).
///
///      There is no owner or admin. This is not legal advice.
// receive/fallback always revert; rent is credited on the custodian and the deposit is never held.
// slither-disable-next-line locked-ether
contract RentalAgreement is ReentrancyGuard, PaymentHelper {
    enum Status { AwaitingSignature, Active, Ended, Cancelled }
    enum Scheme { None, DPS, MyDeposits, TDS }
    /// Pending: clock running, before the reminder window. DueSoon: reminder window (day 23 of 30).
    /// Overdue: deadline passed with no protection recorded.
    enum ProtectionState { NotRequired, NotStarted, Pending, DueSoon, Overdue, Protected, ProtectedLate }

    string public constant KIND = "RentalAgreement";
    /// @notice The statutory protection period (England and Wales). Always used outside a test-network demo.
    uint64 public constant PROTECTION_PERIOD = 30 days;
    /// @notice The reminder window opens at day 23 of 30 (i.e. 7 days before the deadline).
    uint64 public constant REMINDER_NUMERATOR = 23;
    uint64 public constant REMINDER_DENOMINATOR = 30;
    uint64 public constant MIN_PERIOD = 1 days;
    uint64 public constant MAX_PERIOD = 365 days;
    uint32 public constant MAX_PAYMENTS = 120;
    uint64 public constant MAX_FIRST_DUE_LEAD = 730 days;
    uint256 public constant MAX_TITLE_LENGTH = 128;
    uint256 public constant MAX_SCHEME_REF_LENGTH = 64;

    address public immutable landlord;
    address public immutable tenant;
    /// @notice Rent currency; `address(0)` = native ETH, otherwise a standard ERC-20 (e.g. USDC).
    address public immutable token;
    /// @notice RECORDED only, never held here. Zero means no protection duty.
    uint256 public immutable depositAmount;
    uint256 public immutable rentAmount;
    uint64 public immutable firstDueDate;
    uint64 public immutable period;
    uint32 public immutable numPayments;
    /// @notice 30 days, unless a test-network demo factory created a shortened demo period.
    uint64 public immutable protectionPeriod;
    string public title;

    Status public status;
    uint32 public paymentsMade;
    uint64 public signedAt;
    uint64 public depositReceivedAt;
    uint64 public protectedAt;
    uint64 public tenantAcknowledgedAt;
    uint64 public prescribedInfoAt;
    Scheme public scheme;
    string public schemeReference;

    struct Summary {
        Status status;
        address landlord;
        address tenant;
        address token;
        uint256 depositAmount;
        uint256 rentAmount;
        uint64 firstDueDate;
        uint64 period;
        uint32 numPayments;
        uint32 paymentsMade;
        uint64 nextDueDate;
        uint32 overdue;
        uint64 signedAt;
        uint64 depositReceivedAt;
        uint64 protectionDeadline;
        ProtectionState protectionState;
        Scheme scheme;
        string schemeReference;
        uint64 protectedAt;
        uint64 tenantAcknowledgedAt;
        uint64 protectionPeriod;
        uint64 reminderFrom;
        uint64 prescribedInfoAt;
        string title;
    }

    event Signed(uint64 at);
    event DepositReceivedConfirmed(uint64 receivedAt, uint64 protectionDeadline);
    event DepositProtected(Scheme scheme, string ref, uint64 at, bool late);
    event PrescribedInfoRecorded(uint64 at, bool late);
    event ProtectionAcknowledged(uint64 at);
    event RentPaid(uint32 indexed instalment, uint256 amount, uint64 dueDate, bool late);
    event AgreementEnded();
    event Cancelled();

    error NotAllowed();
    error BadStatus();
    error BadParams();
    error TooEarly();
    error AllPaid();
    error SameParty();
    error ZeroAmount();
    error PeriodOutOfBounds();
    error PaymentsOutOfBounds();
    error FirstDueTooSoon();
    error FirstDueTooFar();
    error TitleTooLong();
    error UnsupportedInterface();
    error FundsNotAccepted();

    modifier only(address who) {
        if (msg.sender != who) revert NotAllowed();
        _;
    }

    /// @param _landlord Must be non-zero and distinct from `_tenant`.
    /// @param _tenant Must be non-zero and distinct from `_landlord`.
    /// @param _token address(0) for ETH, otherwise a standard ERC-20.
    /// @param _depositAmount Recorded only. Zero means no TDP duty.
    /// @param _rentAmount Non-zero instalment size.
    /// @param _firstDueDate Exclusive of now; at most `MAX_FIRST_DUE_LEAD` from now.
    /// @param _period In `[MIN_PERIOD, MAX_PERIOD]`.
    /// @param _numPayments In `[1, MAX_PAYMENTS]`.
    /// @param _protectionPeriod 0 means the statutory 30 days; otherwise used as-is
    ///        (the factory is responsible for restricting shortened demo periods).
    /// @param _title At most `MAX_TITLE_LENGTH` bytes.
    /// @param _payouts Custodian that will hold claimable rent. Must support `ICustodian`.
    constructor(
        address _landlord,
        address _tenant,
        address _token,
        uint256 _depositAmount,
        uint256 _rentAmount,
        uint64 _firstDueDate,
        uint64 _period,
        uint32 _numPayments,
        uint64 _protectionPeriod,
        string memory _title,
        ICustodian _payouts
    ) PaymentHelper(_payouts) {
        if (_landlord == address(0) || _tenant == address(0)) revert ZeroAddress();
        if (_landlord == _tenant) revert SameParty();
        if (_rentAmount == 0) revert ZeroAmount();
        if (_period < MIN_PERIOD || _period > MAX_PERIOD) revert PeriodOutOfBounds();
        if (_numPayments == 0 || _numPayments > MAX_PAYMENTS) revert PaymentsOutOfBounds();
        if (_firstDueDate <= block.timestamp) revert FirstDueTooSoon();
        if (_firstDueDate > block.timestamp + MAX_FIRST_DUE_LEAD) revert FirstDueTooFar();
        if (bytes(_title).length > MAX_TITLE_LENGTH) revert TitleTooLong();
        if (!_supportsInterface(address(_payouts), type(ICustodian).interfaceId)) revert UnsupportedInterface();

        landlord = _landlord;
        tenant = _tenant;
        // slither-disable-next-line missing-zero-check
        token = _token; // address(0) denotes native ETH; a zero-check would reject the MVP path
        depositAmount = _depositAmount;
        rentAmount = _rentAmount;
        firstDueDate = _firstDueDate;
        period = _period;
        numPayments = _numPayments;
        protectionPeriod = _protectionPeriod == 0 ? PROTECTION_PERIOD : _protectionPeriod;
        title = _title;
        status = Status.AwaitingSignature;
    }

    /// @notice Tenant signs the agreement. Starts the deposit-protection clock.
    function sign() external only(tenant) {
        if (status != Status.AwaitingSignature) revert BadStatus();
        status = Status.Active;
        signedAt = uint64(block.timestamp);
        emit Signed(signedAt);
    }

    /// @notice Landlord cancels before the tenant has signed. No funds move.
    function cancel() external only(landlord) {
        if (status != Status.AwaitingSignature) revert BadStatus();
        status = Status.Cancelled;
        emit Cancelled();
    }

    /// @notice Landlord states the date they actually received the deposit (off-chain), on or before
    ///         signing and before the default signing-based deadline expires. The 30 days run from
    ///         that date; without it, they run from the signing date.
    function confirmDepositReceived(uint64 receivedAt) external only(landlord) {
        if (status != Status.Active || depositAmount == 0) revert BadStatus();
        if (depositReceivedAt != 0 || protectedAt != 0) revert BadStatus();
        if (block.timestamp > protectionDeadline()) revert BadStatus();
        if (receivedAt == 0 || receivedAt > signedAt) revert BadParams();
        depositReceivedAt = receivedAt;
        emit DepositReceivedConfirmed(receivedAt, receivedAt + protectionPeriod);
    }

    /// @notice Landlord records that the deposit is protected, with the scheme and its reference.
    function recordProtection(Scheme _scheme, string calldata ref) external only(landlord) {
        if ((status != Status.Active && status != Status.Ended) || depositAmount == 0) revert BadStatus();
        if (protectedAt != 0) revert BadStatus();
        if (_scheme == Scheme.None || bytes(ref).length == 0 || bytes(ref).length > MAX_SCHEME_REF_LENGTH) revert BadParams();
        bool late = block.timestamp > protectionDeadline();
        scheme = _scheme;
        schemeReference = ref;
        protectedAt = uint64(block.timestamp);
        emit DepositProtected(_scheme, ref, protectedAt, late);
    }

    /// @notice Landlord records that the prescribed information was given to the tenant
    /// (it is due within the same 30 days). Recorded only, nothing is verified on-chain.
    function recordPrescribedInfo() external only(landlord) {
        if ((status != Status.Active && status != Status.Ended) || depositAmount == 0) revert BadStatus();
        if (prescribedInfoAt != 0) revert BadStatus();
        prescribedInfoAt = uint64(block.timestamp);
        emit PrescribedInfoRecorded(prescribedInfoAt, prescribedInfoAt > protectionDeadline());
    }

    /// @notice Tenant confirms they received the scheme details.
    function acknowledgeProtection() external only(tenant) {
        if (protectedAt == 0 || tenantAcknowledgedAt != 0) revert BadStatus();
        tenantAcknowledgedAt = uint64(block.timestamp);
        emit ProtectionAcknowledged(tenantAcknowledgedAt);
    }

    /// @notice 0 when no protection is needed or the clock hasn't started.
    function protectionDeadline() public view returns (uint64) {
        if (depositAmount == 0) return 0;
        uint64 start = depositReceivedAt != 0 ? depositReceivedAt : signedAt;
        return start == 0 ? 0 : start + protectionPeriod;
    }

    /// @notice The date the 30-day clock started (deposit received, else signing). 0 if not started.
    function triggerAt() public view returns (uint64) {
        if (depositAmount == 0) return 0;
        return depositReceivedAt != 0 ? depositReceivedAt : signedAt;
    }

    /// @notice Time from which reminders show: day 23 of 30 (proportionally earlier in a demo period).
    function reminderFrom() public view returns (uint64) {
        uint64 t = triggerAt();
        return t == 0 ? 0 : t + protectionPeriod * REMINDER_NUMERATOR / REMINDER_DENOMINATOR;
    }

    function protectionState() public view returns (ProtectionState) {
        if (depositAmount == 0) return ProtectionState.NotRequired;
        if (protectedAt != 0) return protectedAt > protectionDeadline() ? ProtectionState.ProtectedLate : ProtectionState.Protected;
        if (status == Status.AwaitingSignature || status == Status.Cancelled) return ProtectionState.NotStarted;
        if (block.timestamp > protectionDeadline()) return ProtectionState.Overdue;
        return block.timestamp >= reminderFrom() ? ProtectionState.DueSoon : ProtectionState.Pending;
    }

    /// @notice Pay the next rent instalment. Credited as claimable on the custodian for the landlord.
    /// @dev The landlord later calls `payouts.withdraw(token)`. This contract does not retain the rent.
    function payRent() external payable nonReentrant {
        if (status != Status.Active) revert BadStatus();
        if (paymentsMade >= numPayments) revert AllPaid();
        uint64 due = nextDueDate();
        paymentsMade += 1;
        _collectTo(token, rentAmount, landlord);
        emit RentPaid(paymentsMade, rentAmount, due, block.timestamp > due);
    }

    function termEnd() public view returns (uint64) {
        return firstDueDate + period * numPayments;
    }

    function nextDueDate() public view returns (uint64) {
        return firstDueDate + period * paymentsMade;
    }

    function instalmentsOverdue() public view returns (uint32) {
        if (status != Status.Active || block.timestamp < firstDueDate) return 0;
        uint256 dueCount = (block.timestamp - firstDueDate) / period + 1;
        if (dueCount > numPayments) dueCount = numPayments;
        return dueCount > paymentsMade ? uint32(dueCount - paymentsMade) : 0;
    }

    /// @notice Either party marks the tenancy ended once the term is over.
    /// Deposit return is handled through the protection scheme, not here.
    function endAgreement() external {
        if (msg.sender != landlord && msg.sender != tenant) revert NotAllowed();
        if (status != Status.Active) revert BadStatus();
        if (block.timestamp < termEnd()) revert TooEarly();
        status = Status.Ended;
        emit AgreementEnded();
    }

    /// @notice Dashboard snapshot. Field layout is part of the frontend ABI and must stay stable.
    function summary() external view returns (Summary memory s) {
        s.status = status;
        s.landlord = landlord;
        s.tenant = tenant;
        s.token = token;
        s.depositAmount = depositAmount;
        s.rentAmount = rentAmount;
        s.firstDueDate = firstDueDate;
        s.period = period;
        s.numPayments = numPayments;
        s.paymentsMade = paymentsMade;
        s.nextDueDate = nextDueDate();
        s.overdue = instalmentsOverdue();
        s.signedAt = signedAt;
        s.depositReceivedAt = depositReceivedAt;
        s.protectionDeadline = protectionDeadline();
        s.protectionState = protectionState();
        s.scheme = scheme;
        s.schemeReference = schemeReference;
        s.protectedAt = protectedAt;
        s.tenantAcknowledgedAt = tenantAcknowledgedAt;
        s.protectionPeriod = protectionPeriod;
        s.reminderFrom = reminderFrom();
        s.prescribedInfoAt = prescribedInfoAt;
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

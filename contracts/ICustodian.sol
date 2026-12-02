// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ICustodian
/// @notice Pluggable custody adapter. Transact agreements NEVER hold or control money.
/// @dev Architecture
///  - A freelance fee is opened, funded and paid out exclusively through an `ICustodian`.
///  - Production: an adapter to a licensed custodian or EMI, or a multi-sig with an
///    independent third party, implements this interface. The adapter — not Transact —
///    is responsible for safeguarding, KYC/AML and any regulated activity.
///  - This repository ships `MockCustodian`, a test-network stand-in
///    (`isLicensedProvider() == false`) so the demo can exercise the flow with
///    worthless tokens. Replacing the mock is a factory-constructor change; agreement
///    logic does not need to be rewritten.
///
/// Trust assumptions
///  - The custodian is trusted to credit exactly the instructed amounts to the escrow's
///    named payer or payee, and to honour `withdraw`. A malicious custodian can freeze
///    or mis-attribute funds; it cannot be authorised to pay a third party through this
///    interface, and Transact itself has no admin key that could redirect funds.
///  - Protocol fee: an escrow may name ONE fee recipient (the Transact treasury) when it is
///    opened. That address is fixed for the escrow's lifetime, so the only accounts a
///    controller can ever credit are payer, payee and that pre-declared fee recipient.
///  - Agreements only ever *instruct* payouts. They never receive, hold or forward the
///    principal.
///
/// Pull-over-push (mandatory)
///  - `payOut` and `collectAndCredit` MUST credit a per-(token, account) claimable
///    balance. They MUST NOT push ETH or ERC-20 to the recipient.
///  - The recipient later calls `withdraw(token)`. A reverting smart-contract wallet or
///    a USDC-blocklisted address can only fail its *own* withdraw; it cannot block the
///    counterparty's credit, a timeout refund, or a split.
///
/// Tokens (MVP)
///  - `token == address(0)` is native ETH. Any other address is a standard ERC-20
///    (USDC on Base). Fee-on-transfer and rebasing tokens MUST be rejected via a
///    balance-delta check (`FeeOnTransferToken`). Use SafeERC20 for every ERC-20 move.
///
/// Interface detection: implementers MUST also implement ERC-165 and return true for
/// `type(ICustodian).interfaceId` (this interface only — do not XOR in IERC165).
interface ICustodian {
    /// @notice Human-readable name, shown in the UI.
    function name() external view returns (string memory);

    /// @notice True only for a licensed/regulated provider. Always false for the mock.
    function isLicensedProvider() external view returns (bool);

    /// @notice Register an escrow. `msg.sender` becomes its sole controller (the agreement).
    /// @param payer The client who will fund and who receives refunds/timeouts.
    /// @param payee The freelancer who receives a release or a split share.
    /// @param feeRecipient Protocol-fee recipient (treasury) fixed for this escrow, or
    ///        address(0) for none. It may receive credits only via `payOut`.
    /// @param token address(0) for ETH, otherwise a standard ERC-20.
    /// @param amount Exact principal that must later be deposited, in wei or token units.
    function openEscrow(address payer, address payee, address feeRecipient, address token, uint256 amount) external;

    /// @notice The named payer funds the escrow directly with the custodian (never via Transact).
    /// @dev Native coin when the escrow token is address(0); otherwise an ERC-20 pull
    ///      with a balance-delta check. On success the custodian MUST call
    ///      `IEscrowController(controller).onFunded()` in the same transaction.
    /// @param controller The agreement that opened the escrow.
    function deposit(address controller) external payable;

    /// @notice Amount still escrowed (not yet credited as claimable) for a controller.
    function held(address controller) external view returns (uint256);

    /// @notice Controller credits `to` with a claimable payout. No external transfer.
    /// @dev `to` MUST be the escrow's payer, payee or (if set) its fee recipient. Decrements `held`.
    /// @param to Payer, payee or fee recipient of this controller's escrow.
    /// @param amount Amount to credit, in the escrow token. Zero is a no-op.
    function payOut(address to, uint256 amount) external;

    /// @notice Pull `msg.sender`'s entire claimable balance of `token`.
    /// @param token address(0) for ETH, otherwise the ERC-20.
    function withdraw(address token) external;

    /// @notice Claimable (not yet withdrawn) balance of `account` in `token`.
    function claimable(address account, address token) external view returns (uint256);

    /// @notice Collect a payment from `msg.sender` and credit `to` as claimable.
    /// @dev Used for instantaneous transfers that must not sit in an agreement
    ///      (e.g. rent). ETH is taken from `msg.value`; ERC-20 is pulled with a
    ///      balance-delta check. A production adapter may implement this as an
    ///      internal ledger without mixing it into escrow `held` balances.
    /// @param token address(0) for ETH, otherwise a standard ERC-20.
    /// @param amount Exact amount that must be received.
    /// @param to Account that may later `withdraw` the amount.
    function collectAndCredit(address token, uint256 amount, address to) external payable;
}

/// @title IEscrowController
/// @notice Callback so an agreement learns it was funded, in the same transaction as the deposit.
/// @dev Only the bound custodian may call `onFunded`, and only once, from `AwaitingDeposit`.
interface IEscrowController {
    /// @notice Mark the agreement funded after the custodian has accepted the exact principal.
    function onFunded() external;
}

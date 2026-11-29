// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IReviewable
/// @notice Agreement-side hook used by the review queue when a reviewer decides a split.
/// @dev Only the bound `ReviewQueue` may call `resolveByReview`. The agreement credits
///      the split via the custodian (pull-payment); it never holds the funds.
interface IReviewable {
    /// @notice Apply the reviewer's split. `toFreelancer` is the payee's share; the
    ///         remainder of the principal is credited to the payer.
    /// @param toFreelancer Amount credited to the freelancer, in the escrow token.
    function resolveByReview(uint256 toFreelancer) external;
}

/// @title IReviewQueue
/// @notice Human backstop for disputes. Agreements open cases; an independent reviewer works them.
/// @dev Post-MVP this address is the integration seam for a licensed ADR / arbitration
///      partner or a decentralised dispute-resolution adapter. The reviewer is NOT
///      Transact: they can only (a) split an escalated case between the two named
///      parties of that agreement, or (b) record a note on a timed-out case. They
///      cannot send money to anyone else, and there is no admin.
///
/// Invariants
///  - Only a factory-registered agreement can `open` or `markTimedOut`.
///  - Timeout is never a terminal "no referee" dead-end: `settleByTimeout` on the
///    agreement refunds the payer and either opens a PostTimeout case or marks the
///    escalated case TimedOut, after which the reviewer may only `recordFollowUp`.
///  - Implementers MUST also implement ERC-165 and return true for
///    `type(IReviewQueue).interfaceId` (this interface only — do not XOR in IERC165).
interface IReviewQueue {
    /// @notice Kind of case being opened. 0 = Escalated (reviewer may decide a split);
    ///         1 = PostTimeout (refund already paid; reviewer may only record a note).
    /// @param openedBy Party who escalated, or address(0) when opened automatically after timeout.
    /// @param kind 0 = Escalated, 1 = PostTimeout.
    /// @return id Newly assigned case id (append-only).
    function open(address openedBy, uint8 kind) external returns (uint256 id);

    /// @notice Called by the agreement when an escalated case times out and funds have
    ///         already been credited back to the payer.
    /// @param id Case previously opened by this agreement as Escalated / Open.
    function markTimedOut(uint256 id) external;
}

/// @title IAgreementRegistry
/// @notice Minimal factory surface used by the review queue to accept only real agreements.
interface IAgreementRegistry {
    /// @notice True if `a` was created by this factory and is therefore allowed to open cases.
    function isAgreement(address a) external view returns (bool);
}

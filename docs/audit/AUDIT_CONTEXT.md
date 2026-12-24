# Audit context: community findings (8 December 2026)

## Purpose

This document lists the bug reports that outside researchers opened on this repository on 8 December 2026, together with our own preliminary assessment of each. It is prepared so that the independent auditor (Cyfrin, planned for January 2027) can see what the community has already reported and check our assessment. These are our working assessments, not an audit and not an audit result.

## Audited target and versions

- **Audit target:** v2.0.0, commit [`4d3abbb`](https://github.com/Dhortune67/transact-contracts/commit/4d3abbb) ("Publish v2 contracts with the 1% protocol fee").
- **v1 bounty commit:** [`04bc57b`](https://github.com/Dhortune67/transact-contracts/commit/04bc57b), the v1 code with no protocol fee. The public $200 micro-bounty is pinned to it (see `README.md`).
- **Dispute and timeout code:** identical in v1 and v2. The v1 to v2 changes in `FreelanceEscrow.sol` add the protocol fee (treasury, `FEE_BPS`, `_payFreelancer`) and do not change `raiseDispute`, `withdrawDispute`, `claimAfterReview`, `refundAfterDeadline`, `acceptSettlement`, `escalate` or `settleByTimeout`. `ReviewQueue.sol` and `RentalAgreement.sol` are unchanged between the two commits. All five findings below therefore apply to both versions.
- **Freeze:** the contracts are frozen at v2.0.0 for the audit. None of the suggested directions below has been implemented, and PR #5 has not been merged.
- Line references are to commit `4d3abbb`.

## Summary

| # | Reporter | Reported (8 Dec 2026, UTC) | Area | Our assessment | v1 | v2 |
|---|---|---|---|---|---|---|
| [#3](https://github.com/Dhortune67/transact-contracts/issues/3) | Darkernity | 05:37 | `withdrawDispute` resets the review clock | Partially valid, low to medium (griefing / delay) | Yes | Yes |
| [#4](https://github.com/Dhortune67/transact-contracts/issues/4) | Darkernity | 05:38 | `settleByTimeout` payout tied to `ReviewQueue.open` | Invalid for factory-created escrows; informational | Yes (direct deployment only) | Yes (direct deployment only) |
| [PR #5](https://github.com/Dhortune67/transact-contracts/pull/5), item 1 | SmartWorker08 | 07:48 | Late dispute blocks client refund | Partially valid, low | Yes | Yes |
| PR #5, item 2 | SmartWorker08 | 07:48 | `acceptSettlement` after dispute deadline | Valid, low | Yes | Yes |
| PR #5, item 3 | SmartWorker08 | 07:48 | `confirmDepositReceived` resets protection deadline | Valid, low (record accuracy, no funds) | Yes | Yes |

## Finding 1: Issue #3, client dispute loop resets the review clock

- **Reporter:** Darkernity. **Link:** https://github.com/Dhortune67/transact-contracts/issues/3
- **Reported:** 8 Dec 2026, 05:37 UTC. Bounty claim against v1 `04bc57b`, with a Foundry PoC snippet.
- **Claim (reporter's words: critical):** `withdrawDispute()` resets `deliveredAt` to `block.timestamp` when returning to `Delivered`. A client can repeat `raiseDispute()` then `withdrawDispute()` so the review clock never matures and the freelancer's `claimAfterReview()` is never callable. The reporter adds that if the freelancer escalates and the reviewer does not decide within `REVIEW_WINDOW`, `settleByTimeout` credits the client in full.
- **Affected code (v2):**
  - `contracts/FreelanceEscrow.sol:308`: `if (status == Status.Delivered) deliveredAt = uint64(block.timestamp); // fresh review time` inside `withdrawDispute()` (L304-313).
  - `contracts/FreelanceEscrow.sol:291-301`: `raiseDispute()` has no limit per party and no check against the review period.
  - `contracts/FreelanceEscrow.sol:273-275`: `claimAfterReview()` requires `block.timestamp >= deliveredAt + reviewPeriod`.
  - In v1 the same reset is at `withdrawDispute`, line 283.
- **Exists in v1:** yes. **Exists in v2 (4d3abbb):** yes.
- **Our assessment:** partially valid, low to medium.
  - The clock reset and the loop are real: while the loop continues, the freelancer cannot use `claimAfterReview()`.
  - The end state described (client recovers the full amount, freelancer receives nothing) does not need the loop. It is reachable with a single dispute followed by escalation and a silent reviewer, because an undecided escalated case defaults to the payer. That default is the documented design (threat model, invariant 3).
  - The practical effect is delay and forcing the dispute to review, not a new way to take funds.
- **Mitigating paths:**
  - The freelancer can escalate the client's dispute (`escalate()`, L346-354). Once the status is `Escalated`, the client can no longer call `withdrawDispute()` (it needs `Disputed`), so the loop stops.
  - A reviewer decision on the escalated case (`ReviewQueue.decide`) can pay the freelancer.
  - The cost of each cycle is two transactions per review period (minimum review period 1 hour).
- **Suggested v3 direction (not implemented):** pause the review clock during a dispute instead of restarting it, for example by extending the claim deadline by only the time spent in the dispute, or leave `deliveredAt` unchanged when a dispute is withdrawn. Consider limiting repeat disputes by the same party or barring a new dispute once the review period has elapsed. PR #5 proposes a related change (one dispute per party, and no `deliveredAt` reset when the client withdraws its own dispute); it is not merged.
- **Reproduction:** `test_I3_reporterPoC_clientLoopBlocksClaim_thenReviewerSilent` (reporter's scenario), `test_I3_noLoopNeeded_singleDisputeThenSilence`, `test_I3_remedy_escalateFreezesLoop_reviewerPays`, and control `test_I3_control_claimAfterReviewWorks`. All pass on both v1 and v2.
- **Bounty:** decision on 8 Dec 2026: although this does not meet the strict "critical" criterion, it is a valid first-reported design finding, and a $200 goodwill bounty was approved for the reporter. **Paid** on 11 Dec 2026: 200 USDC on Base to `0x38D48853AA5dac50AC0Bbf73d63649f2fC4D73df`, transaction [0x2887…88ba](https://basescan.org/tx/0x2887ac2c0fad11a7054df3a180599de26cfafda501ac263a62e252fea89688ba). Issue #3 has been closed as completed.

## Finding 2: Issue #4, timeout payout depends on the ReviewQueue call

- **Reporter:** Darkernity. **Link:** https://github.com/Dhortune67/transact-contracts/issues/4
- **Reported:** 8 Dec 2026, 05:38 UTC. Against v1 `04bc57b`, with a Foundry PoC snippet.
- **Claim:** `settleByTimeout()` credits the payer and then calls `ReviewQueue.open` (Disputed branch) or `markTimedOut` (Escalated branch). If that queue call reverts, the whole transaction reverts and the credit is rolled back. For an escrow deployed directly (not through `TransactFactory`) against the factory's queue, `open` reverts with `NotAgreement`, so if the party who raised the dispute does not withdraw it, the funds stay in the custodian.
- **Affected code (v2):**
  - `contracts/FreelanceEscrow.sol:366-381`: `settleByTimeout()`, with the queue calls at L371 (`reviewQueue.open(address(0), 1)`) and L376 (`reviewQueue.markTimedOut(reviewCaseId)`).
  - `contracts/FreelanceEscrow.sol:352`: `escalate()` also calls `reviewQueue.open`.
  - `contracts/ReviewQueue.sol:76-79` (`onlyAgreement`) and L82: `open` requires `isAgreement(msg.sender)` on the factory registry.
- **Exists in v1:** yes, for directly deployed escrows. **Exists in v2:** yes, same code.
- **Our assessment:** invalid for factory-created escrows; informational.
  - Factory-created escrows are registered, so `open` does not revert for them, and the timeout always credits the payer (tested).
  - Direct deployment of an agreement outside the factory is not a supported path. The threat model records this under "Deployer misuse" (§5): "Unindexed agreements cannot open review cases."
  - Even in the direct-deployment case, the party who raised the dispute can call `withdrawDispute()` and leave the `Disputed` state, so the lock is not unconditional.
- **Mitigating paths:** use the factory (the supported path); `withdrawDispute()` by the dispute raiser.
- **Suggested v3 direction (not implemented):** separate the payout from the queue bookkeeping so a reverting queue call cannot roll back the refund, for example a `try/catch` around the queue call that records a flag or event for later follow-up, as the reporter suggests. Alternatively, make agreements deployed outside the factory unusable with a queue that will reject them.
- **Reproduction:** `test_I4_reporterPoC_directDeployTimeoutReverts` (reporter's scenario, direct deployment) and `test_I4_factoryPath_timeoutAlwaysPaysPayer` (factory path, timeout pays the payer). Both pass on both v1 and v2.

## Third-party proposed fixes: PR #9, Darkernity #3 and #4 (24 Dec 2026)

- Darkernity opened [PR #9](https://github.com/Dhortune67/transact-contracts/pull/9) on 24 Dec 2026 as an unsolicited, free contribution. It proposes fixes for Darkernity #3 (Finding 1) and Darkernity #4 (Finding 2) in two separate commits, plus an 8-test regression file (`test/DisputeClockRegression.test.js`) and a test-only queue stub.
- **Reviewed, not merged.** The frozen v2.0.0 (`4d3abbb`) and `contracts/` on `main` are unchanged, and PR #9 is kept open as a reference for the independent auditor.
- Review summary: the 8 regression tests pass on PR #9; on unpatched `4d3abbb`, the 3 tests that assert the #3 fix and the 2 tests that assert the #4 fix fail, so they reproduce both scenarios. The #3 commit stops `withdrawDispute()` resetting `deliveredAt` and blocks `raiseDispute()` from `Delivered` once the review period has run. The #4 commit wraps both `ReviewQueue` calls in `settleByTimeout()` in try/catch so a reverting queue cannot roll back the payer credit. Either commit applies on its own. Neither fix reopens or worsens Delynith #1 to #4, the PR #5 items or Issue #8; those remain as documented.

## Finding 3: PR #5, item 1, late dispute by the freelancer blocks the client refund

- **Reporter:** SmartWorker08. **Link:** https://github.com/Dhortune67/transact-contracts/pull/5 (PR description, item 1).
- **Reported:** 8 Dec 2026, 07:48 UTC.
- **Claim (reporter's words: critical):** `raiseDispute()` can be called after the delivery deadline with no delivery, which blocks `client.refundAfterDeadline()`. By repeating `withdrawDispute()` and `raiseDispute()` (also after `disputeDeadline`), the freelancer can keep the client's principal in the custodian indefinitely.
- **Affected code (v2):**
  - `contracts/FreelanceEscrow.sol:291-301`: `raiseDispute()` only checks the caller and that status is `Accepted` or `Delivered`; there is no deadline check.
  - `contracts/FreelanceEscrow.sol:304-313`: `withdrawDispute()` has no check against `disputeDeadline`.
  - `contracts/FreelanceEscrow.sol:282-288`: `refundAfterDeadline()` requires status `Funded` or `Accepted`.
- **Exists in v1:** yes. **Exists in v2:** yes.
- **Our assessment:** partially valid, low. The loop is real and blocks `refundAfterDeadline()` while it runs. It is not permanent: the client can escalate within the dispute window, and once escalated the freelancer cannot withdraw the dispute. If the reviewer does not decide within `REVIEW_WINDOW` (30 days), anyone can call `settleByTimeout`, which credits the client.
- **Mitigating paths:** client `escalate()`; `settleByTimeout()` after `REVIEW_WINDOW`.
- **Suggested v3 direction (not implemented):** limit `raiseDispute()` to the active delivery or review window, limit disputes per party, and stop `withdrawDispute()` after `disputeDeadline`. PR #5 proposed these changes and was closed without merging on 23 Dec 2026 because of the freeze (findings documented here, goodwill bounty paid, fixes tracked on the internal v3 branch).
- **Reproduction:** `test_P1_freelancerLateDisputeLoopBlocksRefund` (reporter's scenario) and `test_P1_remedy_clientEscalates_thenRefundedByTimeout`. Both pass on both v1 and v2.

## Finding 4: PR #5, item 2, settlement accepted after the dispute deadline

- **Reporter:** SmartWorker08. **Link:** https://github.com/Dhortune67/transact-contracts/pull/5 (PR description, item 2).
- **Reported:** 8 Dec 2026, 07:48 UTC.
- **Claim (reporter's words: high):** `proposeSettlement()`, `resolveDispute()` and `escalate()` reject calls after `disputeDeadline`, but `acceptSettlement()` does not. If the client proposes a split during the window and the freelancer does not accept before it ends, the client can no longer change or cancel the proposal, while the freelancer can still accept it after the deadline, before anyone calls `settleByTimeout()`.
- **Affected code (v2):**
  - `contracts/FreelanceEscrow.sol:328-334`: `acceptSettlement()` has no `disputeDeadline` check.
  - For comparison: `proposeSettlement()` L319, `resolveDispute()` L340, `escalate()` L349 all check `block.timestamp > disputeDeadline`.
  - In v1, `acceptSettlement()` is at line 303.
- **Exists in v1:** yes. **Exists in v2:** yes.
- **Our assessment:** valid, low. The missing check is real and the functions are inconsistent. The impact is limited: the freelancer can only accept a proposal the other party made, and the `expected` parameter stops a last-second change by the proposer. The client ends up with the split it offered itself. Whether accepting a proposal after the dispute window should still be allowed is a design question.
- **Mitigating paths:** the proposer can call `settleByTimeout()` after the deadline if it no longer wants the offer accepted; a race between the two calls is possible.
- **Suggested v3 direction (not implemented):** decide whether a pending proposal should remain acceptable after `disputeDeadline`. If not, add the same deadline check to `acceptSettlement()` (as PR #5 does). If so, document it.
- **Reproduction:** `test_P2_acceptSettlementAfterDisputeDeadline`. Passes on both v1 and v2.

## Finding 5: PR #5, item 3, landlord can reset the deposit-protection deadline after it is overdue

- **Reporter:** SmartWorker08. **Link:** https://github.com/Dhortune67/transact-contracts/pull/5 (PR description, item 3).
- **Reported:** 8 Dec 2026, 07:48 UTC.
- **Claim (reporter's words: medium/high):** `confirmDepositReceived(receivedAt)` only checks `receivedAt <= block.timestamp`. A landlord whose protection status is already `Overdue` can set `receivedAt` to the current time, moving `protectionDeadline()` 30 days forward (`Overdue` to `Pending`), and then call `recordProtection()`, which records `late = false` and `ProtectionState.Protected`.
- **Affected code (v2):**
  - `contracts/RentalAgreement.sol:196-202`: `confirmDepositReceived()`.
  - `contracts/RentalAgreement.sol:233-237`: `protectionDeadline()` uses `depositReceivedAt` if set, otherwise `signedAt`.
  - `contracts/RentalAgreement.sol:205-214`: `recordProtection()` sets `late = block.timestamp > protectionDeadline()`.
  - `contracts/RentalAgreement.sol:251-258`: `protectionState()`.
  - `RentalAgreement.sol` is identical in v1 and v2.
- **Exists in v1:** yes. **Exists in v2:** yes.
- **Our assessment:** valid, low. The on-chain record can misstate whether protection was recorded on time. No funds move. The deposit is held and protected off-chain with a scheme, and the contract's record is informational; the true dates can be checked against the emitted events and the scheme's own records.
- **Mitigating paths:** events record each `confirmDepositReceived` call with its timestamp; the scheme's records are independent of the contract.
- **Suggested v3 direction (not implemented):** do not allow `confirmDepositReceived()` to move the start of the clock later than `signedAt`, and/or reject it once the signing-based protection deadline has passed. PR #5 proposes requiring `receivedAt <= signedAt` and rejecting the call after `protectionDeadline()`; it is not merged.
- **Reproduction:** `test_P3_overdueLandlordResetsProtectionDeadline`. Passes on both v1 and v2.
- **Bounty:** decision on 8 Dec 2026: although the three PR #5 items do not meet the strict "critical" criterion, items 2 and 3 were first reported in PR #5, and a $200 goodwill bounty was approved for the reporter. **Paid** on 23 Dec 2026: 200 USDC on Base to `0xaDe64a1cf406f533cC11358e30f9293563Ad1cEE`, transaction [0x313f…22c](https://basescan.org/tx/0x313fb7de40637223ebf8ff54fab8c2af1c3cde1b5288290dc8f0a7c204ffa22c). Receipt confirmed by `SmartWorker08` on PR #5 on 23 Dec 2026. PR #5 was closed without merging on 23 Dec 2026 because of the freeze (findings documented here, goodwill bounty paid, fixes tracked on the internal v3 branch).

## Overlap between reports

- PR #5 says it also fixes the `withdrawDispute()` `deliveredAt` reset reported in #3 (its fix changes that line). Issue #3 was reported first (05:37 UTC, against 07:48 UTC for PR #5).
- Issue #4 is a separate issue in the timeout path, filed by the same reporter as #3.

## Reproduction tests

We wrote Foundry tests that reproduce each finding and check the mitigating paths, against unmodified sources at both `04bc57b` and `4d3abbb`. Result on each commit: 10 of 10 tests passed.

| Test | Finding |
|---|---|
| `test_I3_control_claimAfterReviewWorks` | #3 (control, no dispute) |
| `test_I3_reporterPoC_clientLoopBlocksClaim_thenReviewerSilent` | #3 (reporter's scenario) |
| `test_I3_noLoopNeeded_singleDisputeThenSilence` | #3 |
| `test_I3_remedy_escalateFreezesLoop_reviewerPays` | #3 (mitigation) |
| `test_I4_reporterPoC_directDeployTimeoutReverts` | #4 (reporter's scenario, direct deployment) |
| `test_I4_factoryPath_timeoutAlwaysPaysPayer` | #4 (factory path) |
| `test_P1_freelancerLateDisputeLoopBlocksRefund` | PR #5 item 1 (reporter's scenario) |
| `test_P1_remedy_clientEscalates_thenRefundedByTimeout` | PR #5 item 1 (mitigation) |
| `test_P2_acceptSettlementAfterDisputeDeadline` | PR #5 item 2 |
| `test_P3_overdueLandlordResetsProtectionDeadline` | PR #5 item 3 |

The reporters did not attach full test files (Darkernity posted snippets in the issues; PR #5 contains regression tests for its own fix), so we rebuilt their scenarios from the descriptions. The Foundry tests are kept outside this repository and are not committed here; they are available on request for the audit.

## Points for the auditor

1. Review clock handling when a dispute is withdrawn (#3).
2. Whether dispute raising and withdrawal should be limited in time or per party (PR #5 item 1, #3).
3. Whether the timeout payout should be independent of the ReviewQueue call (#4).
4. Whether `acceptSettlement()` should enforce `disputeDeadline` (PR #5 item 2).
5. Whether the landlord-supplied `receivedAt` in `confirmDepositReceived()` should be bounded (PR #5 item 3).

## Third-party review — Delynith Security (22 Dec 2026)

Delynith Security (Morgan, Delynith's AI security reviewer) sent a write-up and five Foundry tests by email on 22 December 2026. No bounty was offered for this review.

- **Commit check:** all 12 files under `contracts/` are byte-identical (identical git blob hashes) between v2.0.0 (`4d3abbb`) and `main` (`010c6e9`). The only differences between the two commits are docs (`README.md`, `docs/THREAT_MODEL.md`, `docs/audit/AUDIT_CONTEXT.md`).
- **Reproduction:** we ran Delynith's `TransactV2PoC.t.sol` unchanged, locally, against unmodified sources from v2.0.0 (`4d3abbb`) with solc 0.8.24, `via_ir = true` and `optimizer_runs = 200`. Result: 5 of 5 tests passed.
- **Audit handoff:** the findings are being passed to Cyfrin. v2.0.0 remains frozen.

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | Client early dispute to refund | Medium | Confirmed on v2.0.0; not fixed; planned for v3 |
| 2 | Late `ReviewQueue.decide()` / `resolveByReview()` after `reviewDeadline` | Medium/Low | Confirmed; not fixed |
| 3 | `arbiter == treasury` | Design/economic note | Not a code bug |
| 4 | Stale `settlementToFreelancer` after `withdrawDispute()` | Info | State/UI hygiene only |

### 1. Client early dispute to refund (Medium)

- The client can call `raiseDispute()` while the escrow is `Accepted`, which blocks `markDelivered()`. After the deadline passes, the client calls `withdrawDispute()`, which returns the escrow to `Accepted`, and then `refundAfterDeadline()` to recover the full amount with no protocol fee.
- Loop case: when `disputeWindow < deadline`, the client can withdraw and re-raise the dispute before each `disputeDeadline` to keep the escrow `Disputed` past the deadline.
- Tests: `test_ClientEarlyDisputeBlocksDeliveryThenRefunds`, `test_ClientEarlyDisputeShorterWindowLoopBlocksDeliveryThenRefunds`.
- Confirmed on v2.0.0. Related to but distinct from Darkernity #3. Not fixed; planned for v3.
- Also reported independently and earlier as [Issue #7](https://github.com/Dhortune67/transact-contracts/issues/7) by mmajjd926-netizen on 22 Dec 2026 (05:09 UTC), submitted for the v1 micro-bounty with a Hardhat PoC; reproduced on both 04bc57b and 4d3abbb.

### 2. Late `ReviewQueue.decide()` / `resolveByReview()` after `reviewDeadline` (Medium/Low)

- Neither `ReviewQueue.decide()` nor `FreelanceEscrow.resolveByReview()` checks `reviewDeadline`, so a reviewer can still rule after the 30-day review window until someone calls `settleByTimeout()`.
- Test: `test_ReviewerDecidesAfterReviewDeadlineExpires`.
- Confirmed; not fixed.

### 3. `arbiter == treasury` (Design/economic note)

- The constructor and factory allow the arbiter to be the treasury. Because the 1% fee is charged only on amounts paid to the freelancer, a treasury acting as referee has an asymmetric fee incentive toward the freelancer.
- Test: `test_ArbiterCanEqualTreasuryFeeRecipient`.
- Not a code bug.

### 4. Stale `settlementToFreelancer` after `withdrawDispute()` (Info)

- `withdrawDispute()` clears `settlementProposer` but does not reset `settlementToFreelancer`, so the previous proposed amount stays readable.
- Test: `test_WithdrawDisputeLeavesStaleSettlementAmount`.
- State/UI hygiene only.

### Community report: Issue #8, arrears hidden after endAgreement() (Low)

- **Reporter:** mmajjd926-netizen. **Link:** https://github.com/Dhortune67/transact-contracts/issues/8
- **Reported:** 22 Dec 2026, 05:09 UTC. Not a bounty claim. Reported with a Hardhat PoC (`test/EndInArrears.test.js`).
- **Claim (reporter's words: low):** `endAgreement()` can be called by either party once the term is over, whether or not the rent was paid. `instalmentsOverdue()` returns 0 for any status other than `Active`, and `payRent()` requires `Active`. A tenant in arrears can therefore end the tenancy, after which the overdue count reads 0 and the missed instalments can no longer be paid through the contract.
- **Affected code (v2):**
  - `contracts/RentalAgreement.sol:287-294`: `endAgreement()` requires `Active` and `block.timestamp >= termEnd()`, with no check on payment state.
  - `contracts/RentalAgreement.sol:278-283`: `instalmentsOverdue()` returns 0 when status is not `Active`.
  - `contracts/RentalAgreement.sol:261-268`: `payRent()` requires `Active`.
  - `RentalAgreement.sol` is identical in v1 and v2.
- **Exists in v1:** yes. **Exists in v2 (4d3abbb):** yes.
- **Our assessment:** valid, low. Reproduced unchanged on `4d3abbb` and `04bc57b` (1 of 1 test passed on each). No funds move: rent is forwarded to the landlord as it is paid. The effect is on the arrears record and on collecting late rent through the contract. `paymentsMade` stays correct, so unpaid instalments can still be worked out as `numPayments - paymentsMade`. Either party can call `endAgreement()`, so the landlord can also clear the displayed arrears this way.
- **Duplicate check:** distinct from Darkernity #3 and #4, SmartWorker08 PR #5 items 1 to 3 (item 3 concerns the deposit-protection clock), and Delynith #1 to #4.
- **Suggested direction (not implemented):** keep counting unpaid instalments in `instalmentsOverdue()` when the status is `Ended`, and consider whether `payRent()` should accept remaining instalments after `Ended`. Any change is planned for a later iteration; v2.0.0 remains frozen.

## Liveness matrix (v2.0.0)

Who can move each non-terminal state forward, what happens if that party goes silent, and whether any timeout or neutral party can move it instead. Line references are to `contracts/FreelanceEscrow.sol` and `contracts/RentalAgreement.sol` at `4d3abbb`. "Neutral exit" means a path that someone other than the two parties (or the optional referee or reviewer) can use to move the state on.

Completeness: `FreelanceEscrow.Status` (L52-64) has 11 values. `Released`, `Refunded`, `Resolved`, `Cancelled` and `TimedOut` are terminal, so the six states below are all of its non-terminal states. `RentalAgreement.Status` (L31) has 4 values. `Ended` and `Cancelled` are terminal, so `AwaitingSignature` and `Active` are all of its non-terminal states. `withdrawDispute()` (L304-313) can move `Disputed` back to `Accepted` or `Delivered`, so those two states can be re-entered.

### FreelanceEscrow

| State | (a) Who can move it forward | (b) If that party disappears | (c) Timeout / neutral-party path | (d) Known liveness gaps documented | (e) Cost to force the state repeatedly |
|---|---|---|---|---|---|
| `AwaitingDeposit` | Client deposits with the custodian, which calls `onFunded()` (L226-233) before `deadline` (L229); or client calls `cancel()` (L243-253). | No escrow funds are held yet (see note 1). If the client never deposits and never cancels, the escrow stays here after `deadline`, because `onFunded()` then reverts. | None. No timeout and no neutral exit; only the client can cancel. **Design finding for the auditor (record only, no funds locked).** | None documented. | No funds locked. `cancel()` costs gas only. |
| `Funded` | Freelancer calls `accept()` (L236-240); or client calls `cancel()` (L246-248), or `refundAfterDeadline()` (L282-288) after `deadline` (L284). | Freelancer silent: client can cancel at any time, or refund after `deadline`. Client silent and freelancer does not accept: the principal stays held by the custodian, but the freelancer can accept, deliver and claim after the review period if they choose to. | None. No timeout and no neutral exit. `refundAfterDeadline()` is client-only. **Design finding for the auditor.** | None documented. | Principal `amount` locked with the custodian until the client or freelancer acts. Entered once; cannot be re-entered. |
| `Accepted` | Freelancer calls `markDelivered()` (L256-262) by `deadline` (L258); client calls `release()` (L265-270) at any time, or `refundAfterDeadline()` after `deadline`; either party calls `raiseDispute()` (L291-301). | Freelancer silent and never delivered: client can release, or refund after `deadline`. Client silent: freelancer can deliver, then claim after the review period from `Delivered`. If neither party acts, the principal stays held. | None directly. No neutral exit from `Accepted`. If a party raises a dispute, the dispute timeout applies (see `Disputed`). **Design finding for the auditor.** | PR #5 item 1 (freelancer's late dispute blocks `refundAfterDeadline()`); Delynith #1 / Issue #7 (client disputes from `Accepted` to block `markDelivered()`, then withdraws and refunds). | Principal locked. Re-entered by `withdrawDispute()` when the dispute came from `Accepted`; each loop costs gas only. Loops are unbounded (no limit on disputes). |
| `Delivered` | Client calls `release()` (L265-270); freelancer calls `claimAfterReview()` (L273-279) once `deliveredAt + reviewPeriod` has passed (L275); either party calls `raiseDispute()`. | Client silent: freelancer can claim after the review period. Freelancer silent: client can release at any time. If neither party acts, the principal stays held. | Freelancer-only timeout (`claimAfterReview()`). No neutral exit: nobody else can trigger the claim. **Design finding for the auditor (low impact while the freelancer is active).** | Darkernity #3 (`withdrawDispute()` resets `deliveredAt` at L308, so a client loop keeps the claim from maturing). | Principal locked. Re-entered by `withdrawDispute()`. The #3 loop costs two transactions (`raiseDispute()` then `withdrawDispute()`) per review period (minimum 1 hour, L70), gas only, unbounded. |
| `Disputed` | Either party: `proposeSettlement()` (L316-324) plus the other party's `acceptSettlement()` (L328-334); dispute raiser: `withdrawDispute()`; optional referee: `resolveDispute()` (L337-343) within the window; either party: `escalate()` (L346-354) within the window (L349). | If nobody settles, escalates or withdraws, anyone can call `settleByTimeout()` after `disputeDeadline` (L367-371), which credits the client. | Yes. `settleByTimeout()` by anyone when `block.timestamp > disputeDeadline` (L368). `disputeDeadline = dispute time + disputeWindow` (L297). Exception: see Darkernity #4. | PR #5 item 2 (`acceptSettlement()` has no deadline check, L328-334); PR #5 item 1 (withdrawal allowed after `disputeDeadline`, L304-313); Darkernity #4 (`settleByTimeout()` reverts if the `ReviewQueue` call at L371 reverts, direct deployment only); Delynith #4 (stale `settlementToFreelancer`, info). | Gas only per dispute. `disputeDeadline` is set again on every new dispute (L297), so raise/withdraw cycles can keep extending the time before the timeout is available. Unbounded in count. |
| `Escalated` | Reviewer calls `ReviewQueue.decide()` (`ReviewQueue.sol` L111-121), which calls `resolveByReview()` (L357-362). | If the reviewer does not decide, anyone can call `settleByTimeout()` after `reviewDeadline` (L372-376), which credits the client and marks the case timed out (L376). | Yes. `settleByTimeout()` by anyone when `block.timestamp > reviewDeadline` (L373). `reviewDeadline = escalation time + REVIEW_WINDOW` (30 days, L69, L351). Exception: see Darkernity #4. | Delynith #2 (reviewer can still decide after `reviewDeadline` until someone calls `settleByTimeout()`); Darkernity #4 (`markTimedOut` at L376, direct deployment only); Darkernity #3 (escalation stops the withdrawal loop, and a silent reviewer leads to the payer default). | Entered at most once per escrow, since nothing returns to `Disputed` from `Escalated`. Escalating opens one queue case (L352). |

### RentalAgreement

| State | (a) Who can move it forward | (b) If that party disappears | (c) Timeout / neutral-party path | (d) Known liveness gaps documented | (e) Cost to force the state repeatedly |
|---|---|---|---|---|---|
| `AwaitingSignature` | Tenant calls `sign()` (L180-185); landlord calls `cancel()` (L188-192). | Tenant silent: landlord can cancel. Landlord silent and tenant does not sign: the agreement stays here. No funds are held by the contract. | None. No timeout and no neutral exit. **Design finding for the auditor (record only, no funds locked).** | None documented. | No funds locked. Gas only. |
| `Active` | Landlord or tenant calls `endAgreement()` (L287-293) once `block.timestamp >= termEnd()` (L290). | If one party is silent, the other can end it after `termEnd()`. If neither calls it, the agreement stays `Active` indefinitely. | No automatic end. No neutral exit: only the two parties can call `endAgreement()`. Before `termEnd()` no one can end it. **Design finding for the auditor (record only; rent is credited to the landlord as it is paid, L261-268).** | Issue #8 (`endAgreement()` allowed with unpaid rent, which hides arrears and stops late `payRent()`); PR #5 item 3 (landlord can move the protection deadline, record only). | No funds held by the agreement. `payRent()` has no caller restriction (L261), so anyone can pay an instalment while it is `Active`. |

### Notes

1. In `MockCustodian`, `deposit()` (`MockCustodian.sol` L98-107) calls `onFunded()` in the same transaction, so a failed or late funding reverts the deposit and nothing is held while the escrow is `AwaitingDeposit`.
2. There is no function that returns from `Escalated` to an earlier state, so escalation is final for the dispute route. `withdrawDispute()` needs `Disputed` (L305).
3. Summary of states with no neutral exit: `AwaitingDeposit`, `Funded`, `Accepted`, `Delivered` (freelancer-only timeout), `AwaitingSignature`, `Active`. `Disputed` and `Escalated` have a permissionless timeout, subject to Darkernity #4 for escrows deployed outside the factory.


## Darkernity second pass: Issue #10 (unsolicited, no bounty)

Darkernity opened [Issue #10](https://github.com/Dhortune67/transact-contracts/issues/10) on 24 December 2026 with a second-pass review write-up and 10 runnable PoC tests. This was an unsolicited review: no bounty payment applies and there is no obligation. Darkernity confirmed that the $200 bounty is closed and that they expect no payment.

- **Reproduction:** we ran Darkernity's `test/audit_pocs.test.js` unchanged against unmodified v2.0.0 (`4d3abbb`) in a throwaway worktree. Result: 10 passing, 0 failing.
- **Scope change from the PR #9 summary:** Darkernity withdrew their 11th informational claim, which said that `TransactFactory`'s hard-coded `ReviewQueue` contradicted `THREAT_MODEL.md`, and acknowledged that `THREAT_MODEL.md` already notes that replacing the queue is a factory-constructor change. The final count is 10 findings (6 Low, 4 Informational).
- **Transparency note:** Darkernity corrected earlier draft figures and wording, and noted that two escalation hypotheses on PR #5 items 1 and 2 were tested and rejected.

| Issue #10 ID | Finding | Severity | Status |
|---|---|---|---|
| N-01 | Finding 1: `FreelanceEscrow.accept()` callable after `deadline` | Low | Reproduced on v2.0.0; not fixed; planned for a later iteration |
| N-02 | Finding 2: post-deposit rebasing token bypasses balance-delta checks | Low | Reproduced; docs wording correction only |
| N-03 | Finding 3: `FreelanceEscrow.protocolFee()` overflows above `type(uint256).max / 100` | Low | Reproduced; low priority |
| N-04 | Finding 4: `TransactFactory.agreementsOf()` unbounded gas scaling; `AgreementCreated` omits arbiter | Low | Reproduced; planned for a later iteration |
| N-05 | Finding 9: registry-gated production `ICustodian` reverts in construction-time `openEscrow()` | Informational | Reproduced; production custodian adapter design note |
| N-06 | Finding 10: `MockCustodian.deposit()` has no funded-once flag | Informational | Reproduced; backstopped by the escrow state machine |
| N-07 | Finding 5: `RentalAgreement.sign()` callable after `termEnd()` | Low | Reproduced on v2.0.0; not fixed; planned for a later iteration |
| N-08 | Finding 6: `RentalAgreement.confirmDepositReceived()` callable after `recordPrescribedInfo()` | Low | Reproduced on v2.0.0; not fixed; planned for a later iteration |
| N-09 | Finding 7: `RentalAgreement.instalmentsOverdue()` off-by-one at exact due timestamp | Informational | Reproduced; planned for a later iteration |
| N-10 | Finding 8: `ReviewQueue.reviewer` can be a party and self-adjudicate; reviewer absent from `Summary` | Informational | Reproduced; production ReviewQueue / ADR design note |

### N-01: `FreelanceEscrow.accept()` callable after `deadline` (Low, Finding 1)

- `accept()` has no deadline check, so the freelancer can accept after `deadline`. This removes the client's `cancel()` path and unlocks post-deadline dispute and escalation.
- Reproduced (N-01). Related to PR #5 item 1.

### N-02: post-deposit rebasing token bypasses balance-delta checks (Low, Finding 2)

- A token that rebases after deposit bypasses the `MockCustodian` and `PaymentHelper` balance-delta checks, which can leave a pooled custodian short and lock up the last withdrawer.
- **Docs wording correction only:** `THREAT_MODEL.md` wording overstates rebasing rejection. The balance-delta checks catch short transfers at deposit time only. Supported assets are standard ERC-20s like USDC. The frozen `THREAT_MODEL.md` is not edited.
- Reproduced (N-02).

### N-03: `FreelanceEscrow.protocolFee()` overflow (Low, Finding 3)

- `protocolFee()` overflows `uint256` for a gross amount above `type(uint256).max / 100` (about 1.158e75), which blocks the freelancer payout, while the client refund still works.
- Reproduced (N-03). Low priority.

### N-04: `TransactFactory.agreementsOf()` gas scaling and `AgreementCreated` arbiter omission (Low, Finding 4)

- `agreementsOf()` returns an unbounded array, so gas grows with the list: `agreementsOf(100)` used 583,171 gas and `agreementsOf(200)` used 1,143,685 gas, about 5,605 gas per entry. `AgreementCreated` omits the arbiter.
- Reproduced (N-04).
- **Production note:** `AgreementCreated` omits the arbiter, and `agreementsOf()` needs pagination for production.

### N-05: construction-time `openEscrow()` ordering (Informational, Finding 9)

- A registry-gated production `ICustodian` that checks `isAgreement(msg.sender)` or `extcodesize` inside `openEscrow()` reverts, because of the constructor call order.
- Reproduced (N-05).
- **Production / mainnet note:** this matters for the constructor ordering of the licensed production custodian adapter.

### N-06: `MockCustodian.deposit()` has no funded-once flag (Informational, Finding 10)

- `deposit()` has no explicit funded-once flag. It is currently backstopped by the escrow state machine.
- Reproduced (N-06).

### N-07: `RentalAgreement.sign()` callable after `termEnd()` (Low, Finding 5)

- `sign()` has no `termEnd()` check, so the tenant can sign after `termEnd()`. This removes `cancel()` and leaves the tenancy in an overdue deposit-protection state even after `endAgreement()`.
- Reproduced (N-07).

### N-08: `confirmDepositReceived()` callable after `recordPrescribedInfo()` (Low, Finding 6)

- The landlord can call `confirmDepositReceived()` after `recordPrescribedInfo()`, which retroactively shifts `protectionDeadline()` and invalidates the emitted late flag.
- Reproduced (N-08). Shares root cause with PR #5 item 3.

### N-09: `instalmentsOverdue()` off-by-one at the exact due timestamp (Informational, Finding 7)

- At the exact due timestamp, `instalmentsOverdue()` and the `payRent()` late flag disagree by one.
- Reproduced (N-09).

### N-10: reviewer can be a party to the escrow (Informational, Finding 8)

- `ReviewQueue.reviewer` can be the client or the freelancer on a `FreelanceEscrow` and can adjudicate their own escalated dispute. The reviewer is also omitted from `Summary`.
- Reproduced (N-10).
- **Production note:** the production `ReviewQueue` / ADR reviewer must not be a party to the escrow, and should appear in `Summary`.

### Overlaps with earlier findings

- N-01 is related to PR #5 item 1.
- N-08 shares root cause with PR #5 item 3.
- The remaining items are distinct from Darkernity #3 and #4, Delynith #1 to #4, and Issues #7 and #8.

### Status

- Unsolicited review: no payment, no obligation.
- v2.0.0 (`4d3abbb`) stays frozen, `contracts/` on `main` stays byte-identical to `4d3abbb`, and PR #9 stays open and unmerged as auditor reference.

# Transact Smart Contracts — Threat Model & Audit Scope

**Audience:** external security auditors and the Transact team.
**Code:** this repository (v2 contracts, tag `v2.0.0`). The $200 micro-bounty remains pinned to commit `04bc57b` (v1, no protocol fee).
**Date:** 29 November 2026 (Europe/London); updated 2 December 2026
**Scope:** the contracts that will be handed to an external auditor. This is the
hardened post-MVP design for Base, with native ETH and standard ERC-20s (USDC).

This document describes the architecture, non-negotiable legal and product
invariants, trust boundaries, state machines, and the threats we designed
against. It also summarises the Hardhat test suite and the Slither static
analysis run performed on this tree.

---

## 1. System architecture and contract map

Transact is a **non-custodial agreement protocol**. Agreements encode rules.
They never hold or control money. Funds sit with a pluggable **custodian**
(`ICustodian`) and are paid out as **claimable balances** that the recipient
pulls with `withdraw`.

```
                    ┌──────────────────┐
   client / tenant  │  TransactFactory │  indexes agreements; no funds; no owner
                    │  (IAgreement     │  deploys ReviewQueue + thin deployers
                    │   Registry)      │
                    └────────┬─────────┘
           createFreelance   │   createRental
                    ┌────────┴─────────┐
                    ▼                  ▼
         ┌──────────────────┐  ┌─────────────────────┐
         │ FreelanceEscrow  │  │  RentalAgreement    │
         │ rules only       │  │  rent schedule +    │
         │ IEscrowController│  │  UK TDP *trigger*   │
         │ IReviewable      │  │  (never holds the   │
         └────────┬─────────┘  │  tenancy deposit)   │
                  │            └──────────┬──────────┘
         open / deposit / payOut          │ collectAndCredit (rent)
                  ▼                       ▼
         ┌──────────────────────────────────────────┐
         │ ICustodian  (MVP: MockCustodian)         │
         │ held[] + claimable[token][account]       │
         │ payOut / collectAndCredit credit only    │
         │ recipient calls withdraw(token)          │
         └──────────────────────────────────────────┘

         FreelanceEscrow ──open / markTimedOut──► IReviewQueue (ReviewQueue)
                                                reviewer.decide → resolveByReview
```

| Contract | Role |
|---|---|
| `ICustodian.sol` / `IEscrowController.sol` | Pluggable custody adapter. Production: licensed custodian / EMI adapter. MVP: `MockCustodian`. |
| `IReviewQueue.sol` / `IReviewable.sol` / `IAgreementRegistry.sol` | Pluggable human / ADR backstop for disputes. |
| `MockCustodian.sol` | Demo stand-in (`isLicensedProvider() == false`). Pull-payment ledger, SafeERC20, balance-delta checks, ERC-165. No owner, admin, sweep or rescue. |
| `FreelanceEscrow.sol` | Rules of one freelance job. Instructs the custodian; never holds funds. |
| `RentalAgreement.sol` | Fixed-term tenancy record, rent schedule, and TDP *compliance trigger*. Never holds the deposit or lingering rent. |
| `PaymentHelper.sol` | Shared path: collect from payer, credit payee on the custodian. |
| `ReviewQueue.sol` | On-chain queue. Independent reviewer may split an escalated case or note a timeout. ERC-165 + `ReentrancyGuard`. |
| `TransactFactory.sol` | Creates and indexes agreements. No owner. Rejects accidental ETH. |
| `FreelanceEscrowDeployer.sol` / `RentalAgreementDeployer.sol` | Thin, factory-only constructors so the factory stays under the 24KB runtime limit. |
| `PaymentHelper.sol` | See above. |

Factory function signatures (`createFreelanceEscrow`, `createRentalAgreement`)
and the `summary()` structs are part of the frontend ABI and were kept stable.
The factory injects the custodian into `RentalAgreement` without changing the
create-function ABI.

Interface detection: implementers of `ICustodian` and `IReviewQueue` **must**
also implement ERC-165 and return true for `type(ICustodian).interfaceId` /
`type(IReviewQueue).interfaceId` (the interface alone — do not XOR in
`IERC165`, or `type(I).interfaceId` will not match). The factory and agreements
call `supportsInterface` through a try/catch so a contract without ERC-165 is
rejected as `UnsupportedInterface` rather than bubbling a random revert.

---

## 2. Non-custodial and legal-compliance invariants

These are product and legal constraints, not just coding style.

1. **Transact never holds funds.** `FreelanceEscrow`, `RentalAgreement`,
   `ReviewQueue` and `TransactFactory` reject accidental ETH in `receive()` /
   `fallback()` with `FundsNotAccepted`. Rent is credited on the custodian in
   the same transaction as `payRent`. After any successful (or reverting)
   `payRent`, the agreement's token balance is zero.

2. **`RentalAgreement` never holds a tenancy deposit.** The deposit amount is
   a record only. In England, a landlord must protect a tenancy deposit in a
   government-approved scheme (DPS, mydeposits or TDS) within **30 days** of
   receiving it if the tenancy is an assured periodic tenancy (assured periodic
   tenancies replaced assured shorthold tenancies on 1 May 2026). In Wales, a
   landlord under an occupation contract has up to **30 days** to protect the
   deposit in a government-approved scheme and provide the required information.
   The same three schemes are available in England and Wales. Sources:
   [GOV.UK, Tenancy deposit protection](https://www.gov.uk/tenancy-deposit-protection);
   [GOV.UK, Private renting: Deposits](https://www.gov.uk/private-renting/deposits);
   [GOV.WALES, Deposits: guidance for tenants](https://www.gov.wales/deposits-guidance-tenants).
   This contract records the agreed amount, the start of the
   clock (landlord's confirmed receipt date, otherwise the tenant's signature),
   the deadline, the scheme and reference (with a late flag), prescribed
   information, and the tenant's acknowledgement. It is a compliance *trigger
   and record*, not a custody venue. Deposit return is handled by the scheme.

3. **Dispute timeout always refunds the payer and opens or marks a ReviewQueue
   case.** "No referee" is never a terminal state that traps funds. After the
   dispute window (or the 30-day `REVIEW_WINDOW` on an escalated case) anyone
   may call `settleByTimeout`: the client is credited, and a `PostTimeout` case
   is opened or the escalated case is marked `TimedOut` for manual follow-up
   only.

4. **No owner or admin backdoor** in escrow, rental, factory, review queue or
   the mock custodian. There is no upgrade, sweep, rescue, `setAdmin` or
   `transferOwnership`. The only `withdraw` in the system is the *user*
   claim-function on the custodian.

5. **Payouts cannot be used as a DoS lever.** `payOut` and `collectAndCredit`
   never push tokens. A reverting smart-contract wallet or a USDC-blocklisted
   recipient can only fail their own later `withdraw`; they cannot block the
   counterparty, a split, a timeout refund, or a rent payment being recorded.

---

## 3. Roles, actors and trust boundaries

| Actor | Trust assumption | Powers |
|---|---|---|
| **Client / payer** | Untrusted | Funds the escrow (exact amount, once), cancels before accept, releases, refunds after deadline, raises/withdraws disputes, proposes/accepts settlements, escalates. |
| **Freelancer / payee** | Untrusted | Accepts, marks delivered, claims after review, same dispute rights as the client except release/refund/cancel. |
| **Optional arbiter** | Semi-trusted if set | May split a live dispute *within the window* between the two named parties only. May not be the client or freelancer. `address(0)` means none. |
| **Reviewer** | Semi-trusted, independent of Transact | May `decide` an Open escalated case (split between the two parties, via `resolveByReview`) or `recordFollowUp` on a timed-out case (no money). Cannot pay a third party. |
| **Custodian** | **Trusted for solvency and honesty of credits.** A malicious or insolvent custodian can freeze or mis-attribute funds. This interface cannot be instructed to pay anyone other than the escrow's payer or payee. Production adapters must be a licensed custodian/EMI (or equivalent). The mock is not licensed and is not for real money. | Holds principal, credits claimable balances, honours `withdraw`. |
| **Factory / agreements / queue** | Untrusted as a custody venue (they cannot hold funds). Trusted as rule engines once deployed. | Encode state transitions. No admin key. |
| **Token** | MVP assumes **standard ERC-20 behaviour** (USDC on Base) or native ETH (`address(0)`). Fee-on-transfer and rebasing tokens are rejected. A malicious ERC-20 can still grief a payer (approve + fail) but cannot make the agreement mis-account a successful deposit. | — |
| **Miner / sequencer** | Can order transactions and bias `block.timestamp` by a small amount. | Cannot skip a one-hour-or-longer window in a single block. |

Trust boundary of note: **replacing `MockCustodian` with a production adapter
does not require rewriting agreement logic.** It is a factory-constructor
change (plus the adapter itself). The same is true of `IReviewQueue`.

---

## 4. State machines and accounting invariants

### 4.1 FreelanceEscrow

```
AwaitingDeposit ─onFunded─► Funded ─accept─► Accepted ─markDelivered─► Delivered
       │                     │                  │                         │
     cancel                cancel             release                   release
       │                     │                  │                    claimAfterReview
       ▼                     ▼                  ▼                         ▼
   Cancelled             Cancelled           Released                  Released
                         (client credited)
                                                Accepted/Funded past deadline
                                                       │ refundAfterDeadline
                                                       ▼ Refunded (client)

Accepted / Delivered ─raiseDispute─► Disputed ┬─withdrawDispute─► prior status
                                              ├─propose + acceptSettlement ─► Resolved (split credited)
                                              ├─resolveDispute (arbiter, in window) ─► Resolved
                                              ├─escalate (in window) ─► Escalated
                                              │         ├─reviewQueue.decide ─► Resolved
                                              │         └─settleByTimeout after REVIEW_WINDOW
                                              │              ─► TimedOut, payer credited, case marked
                                              └─settleByTimeout after disputeWindow
                                                   ─► TimedOut, payer credited, PostTimeout case opened
```

Bounds (constructor-enforced):

- Parties non-zero and distinct; arbiter, if set, distinct from both.
- `amount > 0`.
- `deadline` in `(now, now + 730 days]`.
- `reviewPeriod` in `[1 hours, 90 days]`.
- `disputeWindow` in `[1 hours, 180 days]`.
- `REVIEW_WINDOW = 30 days` (escalated cases).
- `title` ≤ 128 bytes.

`onFunded` is callable only by the bound custodian, only once, only from
`AwaitingDeposit`, only before the deadline, and only if
`custodian.held(this) == amount`.

### 4.2 RentalAgreement

```
AwaitingSignature ─sign─► Active ─endAgreement after termEnd─► Ended
        │
      cancel ─► Cancelled
```

Protection state (view-only, off the 30-day clock):
`NotRequired` (deposit amount 0) / `NotStarted` / `Pending` / `DueSoon`
(day 23 of 30) / `Overdue` / `Protected` / `ProtectedLate`.

Rent: `payRent` increments `paymentsMade` then credits the landlord on the
custodian. The landlord later `withdraw`s. Schedule bounds: period
`[1 day, 365 days]`, `numPayments` in `[1, 120]`, `firstDueDate` in
`(now, now + 730 days]`.

### 4.3 Custodian accounting

For each token `T` (including `T = address(0)` for ETH):

```
balanceOf(custodian, T)  >=  Σ held(controller)[T]  +  Σ claimable[T][account]
```

- `deposit` pulls the exact principal (balance-delta checked for ERC-20;
  `msg.value` checked for ETH) and sets `held = amount`.
- `payOut` moves `held → claimable[token][to]` for `to ∈ {payer, payee, feeRecipient}`
  only, where `feeRecipient` is the treasury named once in `openEscrow` (v2, see
  section 11; zero/unset for none). Zero is a no-op. No external transfer.
- `collectAndCredit` pulls from `msg.sender` and credits `claimable`.
- `withdraw` zeros the caller's claimable **before** the transfer (CEI). A
  failed transfer reverts and restores the credit. A reentrant `withdraw`
  sees a zero balance (`NothingToWithdraw`).

Agreements, the factory and the review queue always have a zero ETH and
ERC-20 balance after any successful transaction.

---

## 5. Threat matrix and mitigations

| Threat | Path | Mitigation |
|---|---|---|
| **Reentrancy** | `withdraw` sends ETH/ERC-20; `decide` calls `resolveByReview`; `payRent` talks to the token and custodian; `deposit` callbacks `onFunded`. | Checks-Effects-Interactions. `ReentrancyGuard` on custodian mutating paths, escrow payouts, `ReviewQueue.decide`, and `payRent`. Claimable is zeroed before the external transfer. Adversarial test: `ReentrantWithdrawer` cannot drain twice. |
| **Recipient DoS (reverting ETH wallet)** | A payee whose `receive` reverts used to brick `_split`, refunds and timeouts under push-payments. | Pull-payments. `_split` / timeout / release only *credit*. The other party withdraws freely. Test: `RevertingReceiver`. |
| **USDC blocklist / reverting ERC-20 transfer** | A blocklisted freelancer would revert a push `safeTransfer`, freezing the client's share. | Same pull model. Test: `BlocklistToken`. |
| **Fee-on-transfer / rebasing tokens** | A deposit that arrives short would under-account `held` or credit rent that was never fully received. | `SafeERC20` everywhere. Exact `balanceOf` delta on `deposit` / `collectAndCredit` / the payment helper's pull. Custom error `FeeOnTransferToken` (custodian) or `WrongAmount` (helper). MVP does not support these tokens. Tests cover deposit and rent. |
| **Unauthorized `onFunded` / `resolve` / `timeout`** | A stranger marks an escrow funded, or a reviewer calls `resolveByReview` directly, or timeout is invoked early. | `onFunded` only from the bound custodian, once, from `AwaitingDeposit`, with `held == amount`. `resolveByReview` only from the bound queue. `settleByTimeout` only in `Disputed` / `Escalated` after the window. Tests include a `RogueCustodian`. |
| **Front-running a settlement** | Proposer changes `settlementToFreelancer` in the same block as `acceptSettlement`. | `acceptSettlement(expected)` requires the accepted amount to match. |
| **Timestamp manipulation** | Sequencer / miner nudges `block.timestamp`. | All windows have a **minimum of 1 hour** (review, dispute) or 1 day (rent period) or 30 days (`REVIEW_WINDOW` / TDP). A ~15s bias cannot skip a window. Deadlines cannot be in the past or more than 730 days out. |
| **Malicious custodian** | Freezes withdrawals, credits the wrong party, becomes insolvent. | Trusted role, declared in NatSpec. Interface still refuses `payOut` to anyone but payer/payee, and only the controller can `payOut`. Mitigation in production is a licensed provider, not the mock. Agreements cannot "rescue" funds (they never held them). |
| **Malicious / captured arbiter or reviewer** | Biased split. | Can only split between the two named parties. Parties can still settle or, before the window ends, escalate. After the window the default is **payer refund + manual follow-up**, not a silent win for the referee. No admin override. |
| **Griefing** | Open many agreements, escalate to clog the queue, giant titles/notes, 0-second windows, past deadlines. | Title ≤ 128 bytes, scheme ref ≤ 64, notes ≤ 512, bounded windows and payment counts, non-zero amounts, distinct parties. Queue cases are append-only and cheap to ignore. Timeout is permissionless. |
| **Factory / agreement used as a wallet** | User sends ETH to the wrong address. | `FundsNotAccepted` on `receive`/`fallback`. No sweep (by design: nothing should be there). ERC-20 dust sent directly to an agreement would be stuck — users must not send tokens to agreements; deposits go to the custodian, rent is pulled via `payRent`. |
| **Unregistered agreement opening a review case** | A rogue contract calls `ReviewQueue.open`. | `onlyAgreement` consults the factory's `isAgreement` mapping, set only in `_record` after a real deploy. |
| **Deployer misuse** | Someone calls `FreelanceEscrowDeployer.deploy` directly, bypassing the index. | Deployers record `factory = msg.sender` in the constructor and revert `NotFactory` otherwise. Unindexed agreements cannot open review cases. |
| **IERC165 false negative / unexpected revert** | Checking `supportsInterface` on a contract whose `fallback` reverts (e.g. our own factory). | try/catch: any revert is treated as "not supported" → `UnsupportedInterface`. |
| **Code-size / undeployable factory** | Embedding both agreement constructors in the factory runtime exceeded 24KB. | Split into factory-only deployer contracts. All runtimes are under the Spurious Dragon limit (factory ~3.6KB; deployers ~12–13KB; agreements ~9–10KB). |

---

## 6. MVP scope and assumptions

- **Chain:** Base (and Base Sepolia for the current live demo). Solidity 0.8.24,
  `viaIR`, optimizer 200 runs, EVM Paris.
- **Assets:** native ETH (`address(0)`) and standard ERC-20s with 1:1 transfer
  semantics, typified by USDC. No fee-on-transfer, rebasing, or ERC-777
  hooks as a supported feature (hooks, if present, must not break the
  balance-delta check; a failing hook reverts the deposit).
- **Custodian:** `MockCustodian` is a **demo stand-in**, not a licensed
  provider, and not for real money. A production cutover replaces it with an
  adapter; agreement code is not rewritten.
- **Reviewer:** a demo account on test networks; production is an independent
  ADR / arbitration partner implementing `IReviewQueue`.
- **Demo TDP period:** a factory constructed with `demoMode = true` may allow
  a shortened protection period in `[60 seconds, 30 days)` so reminder states
  can be shown on test networks. `demoMode = false` (or a 0 / 30-day input)
  always records the statutory 30 days.
- **This audit hardening does not redeploy to Base Sepolia.** The live demo
  continues to use the previously deployed addresses until a deliberate
  cutover. After cutover the UI must prompt recipients to call
  `custodian.withdraw(token)` (new ABI methods; existing `summary()` and
  factory signatures are unchanged).
- **Not in scope:** a production licensed-custodian adapter, L2 canonical
  bridge risk, official USDC contract risk, off-chain KYC/AML, the frontend
  wallet stack, and upgradeability (there is none).

---

## 7. Test coverage summary

Framework: Hardhat 2 + Chai + `@nomicfoundation/hardhat-toolbox` network helpers.
Command: `npx hardhat test` in `contracts/`.

**Result: 63 passing, 0 failing.**

| Suite | What it covers |
|---|---|
| `Custodian.test.js` | Non-custody (agreements/factory/queue hold 0; custodian holds the fee); no admin/sweep/rescue; only the mock exposes user `withdraw`; exact-amount, once, payer-only deposits; controller- and recipient-restricted `payOut`. |
| `FreelanceEscrow.test.js` | Happy path, access control, cancel/refund/claim, ERC-20, `summary()`, the full dispute machine (withdraw, settlement, referee, escalation, reviewer decide, default timeout to payer + queue follow-up) with **credit-then-withdraw** assertions. |
| `RentalAgreement.test.js` | No deposit custody, 30-day clock and reminder states, late flags, prescribed info, demo vs statutory period, rent schedule, wrong amount, ERC-20 rent, `summary()`. |
| `Adversarial.test.js` | Reverting ETH recipient cannot block a split; USDC-style blocklist cannot trap the other party; fee-on-transfer rejected on deposit and on rent; reentrant `withdraw` cannot double-spend; unauthorized `onFunded` / `resolveByReview` / early timeout; constructor bounds (deadlines, windows, title, distinct parties, EIP-165); accidental ETH rejected; factory rejects a non-`ICustodian`. |
| `Invariant.test.js` | 8 randomised ETH + 4 randomised ERC-20 state-machine sequences (30 steps each). After every step: agreements/factory/queue hold 0; `custodian balance == held + claimable`; `held + claimable + withdrawn == funded`; terminal states have `held == 0`; a second `withdraw` reverts `NothingToWithdraw`. Plus a rent-instalment conservation check. |

---

## 8. Slither static analysis summary

- Tool: `slither-analyzer` 0.11.6, run from a local Python venv.
- Command: `slither .` in `contracts/` with `slither.config.json`
  (`filter_paths` excludes `node_modules/`, `contracts/test/` and `test/`;
  `exclude_dependencies` is on so OpenZeppelin is not scored as ours).
- **No High findings.**
- **No Medium findings that required a code change.** Several Medium-classified
  detectors fire as *false positives* or *intentional design* and are either
  annotated in source or listed below.

### 8.1 Findings addressed in code or classified as false positives

| Detector | Where | Disposition |
|---|---|---|
| `locked-ether` (Medium) | `FreelanceEscrow`, `RentalAgreement`, `ReviewQueue`, `TransactFactory` | **False positive.** `receive` / `fallback` are payable only so they can revert with the custom error `FundsNotAccepted`; they never accept ETH, and there is no withdrawal function because nothing is held. Annotated `slither-disable-next-line locked-ether`. |
| `reentrancy-balance` (Medium) | `PaymentHelper._collectTo` | **Safe.** Called only from `RentalAgreement.payRent`, which is `nonReentrant`. The post-call `balanceOf == before` check is a *residual-funds assertion*, not a stale-balance authorization. A revert unwinds the pull. Annotated with justification. |
| `missing-zero-check` (Low) | `token = _token` in both agreement constructors | **Intentional.** `address(0)` is the MVP native-ETH sentinel. A zero-check would reject ETH. Commented in source. |
| `incorrect-equality` (Medium) | `RentalAgreement.protectionDeadline` / `reminderFrom` (`start == 0`, `t == 0`) | **False positive, intentional sentinel** meaning "the protection clock has not started". Not a balance comparison. Full triage in `SLITHER_TRIAGE.md`. These two findings are still reported by Slither (they are not suppressed), so the accurate summary is "0 High, 0 unresolved Medium; 2 Medium triaged as false positives". |

### 8.2 Remaining informational / optimization items (accepted)

| Detector | Why it is safe / intentional |
|---|---|
| `reentrancy-benign` on `TransactFactory.create*` | The external call is to a factory-owned deployer that only does `new Agreement(...)`. `_record` then indexes the returned address. A reentrant create would at worst register two genuine agreements. No funds sit in the factory. |
| `reentrancy-benign` on `FreelanceEscrow.settleByTimeout` writing `reviewCaseId` | Status is already set to `TimedOut` and the payer is already credited before `reviewQueue.open`. A reentrant `settleByTimeout` reverts `BadStatus`. The case id can only come from the queue. |
| `reentrancy-events` on factory creates | `AgreementCreated` is emitted after deploy, which is the desired order (the address must exist). |
| `timestamp` on all deadline / window / TDP comparisons | By design. Minimum windows are 1 hour or longer; `REVIEW_WINDOW` and the statutory TDP period are 30 days. Sequencer timestamp bias cannot skip them. |
| `low-level-calls` in `MockCustodian.withdraw` | Required to send ETH. Success is checked; failure reverts `TransferFailed` and restores the claimable balance. |
| `cyclomatic-complexity` on `FreelanceEscrow.constructor` | Constructor validation of many independent bounds. Prefer explicit checks over a compacted helper. |
| `naming-convention` (`recordProtection`'s `_scheme`) | Leading underscore on a parameter; readability only, no security impact. |

---

## 9. What we are asking the auditor to focus on

1. The pull-payment ledger in `MockCustodian` (and the `ICustodian` contract
   that a production adapter must honour): can funds be locked, overpaid,
   double-spent, or credited to a third party?
2. That a malicious or incompatible *recipient* can never block a
   counterparty or a timeout.
3. That `onFunded`, `payOut`, `resolveByReview`, `decide` and `settleByTimeout`
   cannot be abused to skip states or drain an escrow.
4. That the TDP path cannot be misread as deposit custody, and that rent
   cannot remain in `RentalAgreement`.
5. That the pluggable interfaces (`ICustodian`, `IReviewQueue`) plus ERC-165
   are sufficient for a licensed custodian / ADR partner to be substituted
   without a core rewrite, and that the trust assumptions are honestly stated.
6. Residual risk of a **malicious or insolvent custodian** — this is accepted
   and must be discharged operationally, not by agreement-layer admin keys
   (which we deliberately do not have).

---

## 10. Out of scope for this audit package

- Historical pre-hardening (push-payment) testnet deployments. Current v2 testnet
  addresses for this tree are in `deployments.v2.json`.
- An application frontend, wallet connectors, and hosting.
- A production licensed-custodian or ADR adapter (interfaces only).
- Formal verification (invariants are currently tested by a randomised
  state-machine suite, not a spec language).

---

## 11. Protocol fee (v2 contracts)

Status: published in this repository as v2 (tag `v2.0.0`); deployed to the four test networks only
(see `deployments.v2.json`). It is **not on mainnet** and has **not been independently audited**.
The public $200 micro-bounty (`transact-contracts@04bc57b`) remains the v1 code and has **no fee**;
v2 is outside the bounty scope. See `PROTOCOL_FEE.md` for the rule table and deploy commands.

### 11.1 Design

- **Non-custodial.** The fee is never held or forwarded by Transact contracts. At release the escrow
  instructs the custodian to credit two balances: `payOut(freelancer, gross - fee)` and
  `payOut(treasury, fee)`. Both are pull-payment credits, exactly like every other payout. The
  treasury takes its credit with `custodian.withdraw(token)`. Escrow, factory and review queue still
  hold zero ETH/tokens after every transaction.
- **Fee rule.** `FEE_BPS = 100` is a `constant` (1%), `BPS_DENOMINATOR = 10_000`.
  `fee = gross * FEE_BPS / 10_000`, rounded down.
- **Where it applies.** Only to money paid to the freelancer: `release`, `claimAfterReview`, and the
  freelancer's share of a dispute split (settlement, referee, review). Split inputs
  (`proposeSettlement`, `resolveDispute`, `decide`) are gross; the client's share is never reduced.
- **Where it does not.** `cancel`, `refundAfterDeadline`, and `settleByTimeout` (default to payer) refund
  100%. A referee decision paying the freelancer 0 charges 0.
- **Immutable treasury.** `treasury` is a `TransactFactory` constructor argument (immutable), passed into
  every `FreelanceEscrow` (immutable). Both reject `address(0)`; the escrow also rejects a treasury equal
  to the client or freelancer; the custodian rejects a fee recipient equal to a party. There is no setter,
  owner, admin, pause or upgrade function for the treasury or the fee (asserted by a test over both ABIs).
- **Custodian restriction.** The fee recipient is fixed per escrow in `openEscrow`. `payOut` credits only
  payer, payee or that address. A rogue controller that did not declare a recipient cannot credit the
  treasury or `address(0)` (tested).

### 11.2 Threats and residual risk

| Threat | Analysis |
|---|---|
| **Treasury cannot receive funds** (reverting contract, USDC-blocklisted address) | Cannot block release: the fee is a credit, never a push. Only the treasury's own `withdraw` fails; its credit stays claimable. Tested with a reverting-receiver treasury. |
| **Treasury key compromise** | **Testnet:** the treasury is a personal EOA (Coinbase Wallet) because only worthless test tokens are involved. **Mainnet:** a Safe multisig (same address on every chain) will be used before real money. Residual risk is limited to *accrued, unwithdrawn fees*: compromise can never touch user escrow, redirect a job's funds, or change the fee, because the treasury address has no power over any agreement. Because it is immutable, rotating a compromised treasury requires deploying a new factory (existing escrows keep the old treasury); that is a deliberate trade-off against an admin key. |
| **Fee manipulation / admin abuse** | None possible post-deploy: constant fee, immutable recipient, no privileged functions. Changing either means a new factory, visible on-chain and to users before they create jobs there. |
| **Fee-avoidance** | A client and freelancer who collude can settle off-chain, or settle a dispute at 0 to the freelancer and pay outside Transact. Accepted: the protocol only charges for payouts it routes. Splitting work into jobs under 100 base units to round the fee to zero is uneconomic (gas far exceeds the saving; 100 units is $0.0001 for 6-decimal USDC). |
| **Over-crediting / accounting** | `fee <= gross` always (1% of gross), so `gross - fee` cannot underflow. `payOut` still enforces `amount <= held`, so total credits can never exceed the deposit. The invariant suite checks, after every step of randomised ETH and ERC-20 sequences: `freelancer + fee == gross paid to the freelancer side`, `treasury == floor(1% of that gross)`, credits never exceed deposits, and `custodian balance == held + claimable (client, freelancer, treasury)`. |
| **Rounding / dust** | Fee rounds down and the freelancer receives `gross - fee`, so every unit is credited: no dust is lost, stranded or created. Gross below 100 units pays no fee (1 unit, 99 units: fee 0). 100 and 101 units: fee 1. Rounding favours the freelancer by < 1 unit per payout. In a split, rounding is applied once to the freelancer's share (not to the whole amount), so the client's refund is exact. |
| **Griefing via the extra credit** | The additional `payOut` is one storage write inside the existing `nonReentrant` custodian call; gas cost is bounded and there is no loop or external push. |
| **Interface change** | `ICustodian.openEscrow` gained a `feeRecipient` argument. A production custodian adapter must implement the same restriction (credit only payer, payee, and the single declared recipient). This is part of the custodian trust assumption. |

### 11.3 Tests

`ProtocolFee.test.js` (20 tests): 99/1 split on a $100 job, claim after review, rounding at 1/99/100/101/199/12,345
units, treasury withdrawal in ETH and ERC-20, reverting-treasury release, no fee on cancel/deadline refund/timeout/zero
referee share, fee on the freelancer's split share only, zero/party treasury reverts, no setter in the ABI, and custodian
recipient restriction. `Invariant.test.js` now also asserts the fee invariants above.

### 11.4 Mainnet fee adjustability (decision)

**Decision (1 Dec 2026): Option A, fee set per factory at deployment and immutable per factory. Option B rejected.**

- **A (chosen):** the fee becomes a factory constructor argument, copied into each escrow as an `immutable`. Changing the fee means deploying a new factory; every existing job keeps the fee it was created with. There is still **no admin, pause or upgrade key**, so §2's invariants and the "zero admin keys, zero backdoors" claim hold. New risk: none beyond a mis-set constructor value at deployment, mitigated by a sanity bound (`feeBps <= 200`) and the deployment checklist.
- **B (rejected):** an adjustable fee with a hard-coded cap (e.g. 2%), changeable only by a Safe multisig through a timelock (e.g. 7 days), with the fee snapshotted per job at creation. Even with the cap, timelock and snapshot, B introduces an admin key (key compromise, governance capture, social-engineering of signers) and would contradict the published "no admin keys" claim, so it is out.
- Testnet deployments keep the constant 1% (`FEE_BPS = 100`); no contract change is made now. Full comparison: `PROTOCOL_FEE.md`, "Mainnet fee adjustability options".

## 12. Quantum Readiness

This section records what is and is not post-quantum today. It is a description of the architecture, not a guarantee of future resistance. It is written with reference to NSA Cybersecurity Advisory PP-26-4956, [Immediate Actions to Push Toward Post-Quantum](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF) (version 1.0, December 2026), and to the CNSA 2.0 milestones in the NSA's [Commercial National Security Algorithm Suite 2.0 and Quantum Computing Frequently Asked Questions](https://media.defense.gov/2022/Sep/07/2003071836/-1/-1/0/CSI_CNSA_2.0_FAQ_.PDF) (PP-26-3194, version 2.2, October 2026). Under those milestones, which apply to US National Security Systems: CNSA 2.0 algorithms are required in all new NSS acquisitions by 1 January 2027; NSS equipment and services that cannot support CNSA 2.0 must be phased out by 31 December 2030 unless an exception is granted; and CNSA 2.0 algorithms are mandated for use by 31 December 2031 to achieve full quantum resistance for NSS. Transact is not a US National Security System. CNSA 2.0 is used here as a reference benchmark, not as a claim of compliance.

**On-chain rules are unchanged by transport cryptography.** Transact is a non-custodial agreement protocol: agreements encode rules and never hold or control money (see §2). There is no owner, admin, pause, upgrade, sweep or rescue key in the escrow, rental, factory, review queue or mock custodian. The protocol fee is set per factory at deployment and copied into each escrow as an `immutable`. Changing the fee means deploying a new factory; existing jobs keep the fee they were created with.

**Transport (TLS).** The site is served at `usetransact.co.uk` on Cloudflare, with no separate origin. On 3 December 2026, visitor-to-edge TLS 1.3 negotiated the hybrid key agreement `X25519MLKEM768` when the client offered it, and fell back to classical `X25519` when it did not. That hybrid protects TLS confidentiality against a later quantum adversary ("harvest now, decrypt later"). It is not available to every browser, and TLS certificates remain classical. Worker `fetch()` to a third party is a separate hop: the public Base, Arbitrum and Optimism Sepolia RPCs and Brevo's API support the same hybrid; Stripe's API and Alchemy's public World Chain Sepolia RPC do not (classical X25519). Checked from a direct client, not via the Worker. Worker access to Cloudflare KV, D1 and Assets, and browser or wallet connections to an RPC or wallet provider, sit outside this verification.

**Outbound TLS.** Worker connections to third parties such as Stripe and Alchemy will be upgraded to a PQC-hybrid key agreement once those providers support it. Cloudflare's "Automatic key exchange" setting is the intended mechanism for preferring hybrid key agreement on this zone once it is available on our plan. On 3 December 2026 an attempt to save that setting failed, apparently because the zone has no qualifying plan, so it remains off.

**Data at rest and stored personal data.** Cloudflare encrypts Workers KV and D1 at rest with AES-256, using GCM as the preferred mode; the keys are managed by Cloudflare (see Cloudflare's [KV](https://developers.cloudflare.com/kv/reference/data-security/) and [D1](https://developers.cloudflare.com/d1/reference/data-security/) data-security pages). That is symmetric encryption, so the harvest-now-decrypt-later risk that applies to classical public-key TLS does not apply in the same way to these stores. We store wallet addresses, billing email and country, and Stripe identifiers in D1; short-lived SIWE nonces and SHA-256 session identifiers in the same database; and optional UAT feedback (which may include an email and comments) in KV. Worker logs may include the comments and ratings, but not the email address. Update-list emails go to Brevo; billing customer records go to Stripe. We do not control how those providers store that data. As recorded above, the Worker-to-Brevo hop has been measured as hybrid; the Worker-to-Stripe hop is classical.

**Signatures ("trust now, forge later").** Alongside harvest-now-decrypt-later risk to confidentiality, we also consider "trust now, forge later" (TNFL): the risk that a future quantum adversary derives a classical signing private key and forges signatures that verifiers still accept. Transact has no central admin keys and no long-lived off-chain signatures that control funds, which minimises TNFL exposure. On-chain signature migration for secp256k1/ECDSA user accounts depends on Ethereum and Base.

**What Transact can change, and what it cannot.** The application does not implement TLS. Cryptographic agility at the app layer is the ability to swap RPC URLs, email and billing providers, and the pluggable `ICustodian` and `IReviewQueue` interfaces (a factory-constructor change) without rewriting agreement rules. The contracts are not upgradeable: they have zero admin keys, and the protocol fee is immutable per factory. On-chain post-quantum signatures will be adopted when Ethereum or Base deliver quantum-safe account abstraction or native post-quantum signature verification. That change would be a new factory deployment, not an in-place upgrade. Existing agreements would continue to run on the contracts they were created with and would not be migrated. Only new agreements would be created by a new factory version pointing at post-quantum-capable contracts.

**On-chain cryptography is not post-quantum.** Wallets and the Base/Ethereum protocol authenticate with secp256k1 ECDSA (or, for some smart wallets, their own schemes). Transact does not control those algorithms and relies on protocol upgrades by Ethereum and Base, and on wallet providers, for that migration.

This section does not claim an audit, users or traction, or that every connection is post-quantum.

# Protocol fee (v2 contracts)

Status: published as v2 (tag `v2.0.0`), deployed to the four test networks (see
`deployments.v2.json`; testnet treasury is an EOA, mainnet will use a Safe), and **not part of the public
bounty scope** (the bounty is pinned to `transact-contracts@04bc57b`, the v1 code with no fee).
v2 is **not on mainnet** and has **not been independently audited**.

## Rule

| Outcome | Freelancer | Client | Treasury |
|---|---|---|---|
| `release` / `claimAfterReview` | `amount - fee(amount)` | 0 | `fee(amount)` |
| Dispute split (settlement, referee, review) paying `toFreelancer` | `toFreelancer - fee(toFreelancer)` | `amount - toFreelancer` | `fee(toFreelancer)` |
| `cancel`, `refundAfterDeadline`, `settleByTimeout` (default to payer) | 0 | `amount` | 0 |

`fee(x) = x * FEE_BPS / 10_000`, rounded down, with `FEE_BPS = 100` (1%) as a compile-time constant.
The freelancer gets the remainder, so `freelancer + fee == gross` and no dust is lost or stuck.
Amounts under 100 base units pay no fee. Refunds are never charged: the client only ever pays for work
that is paid out. Dispute settlement figures (`proposeSettlement`, `resolveDispute`, reviewer `decide`)
are gross; the fee comes out of the freelancer's share only.

## Non-custodial routing

- `treasury` is a constructor argument of `TransactFactory`, passed to every `FreelanceEscrow`. Both store
  it as `immutable`, both reject `address(0)`, and the escrow rejects a treasury equal to the client or
  the freelancer. There is no setter, owner, pause or upgrade path.
- The escrow names the treasury to the custodian in `openEscrow(payer, payee, feeRecipient, token, amount)`.
  The custodian will credit that one pre-declared address and nothing else beyond payer and payee.
- The fee is a pull-payment credit (`custodian.payOut(treasury, fee)`), exactly like the freelancer's
  share. Nothing is pushed, so a treasury that cannot receive funds can never block a release. The
  treasury withdraws with `custodian.withdraw(token)`.
- Event: `ProtocolFeeCredited(address indexed job, address indexed treasury, uint256 amount)`, plus
  the custodian's usual `Credited` event. `Released(amount)` and `DisputeResolved(...)` keep reporting gross figures.

## Multi-chain

No cross-chain routing. Each chain's factory is deployed with that chain's treasury address and fees
accrue as credits on that chain's custodian. Recommended treasury: one Safe multisig deployed at the
**same address on Base, Arbitrum, OP and World Chain** (Safe's deterministic deployment with the same owners,
threshold and salt nonce), so the address can be published once and checked by anyone on any chain.
Revenue can be consolidated off-protocol later (bridge or exchange) without touching the contracts.

## Deploy (test networks only)

```
TREASURY_ADDRESS=0x... npm run deploy:v2:baseSepolia     # also arbitrumSepolia | opSepolia | worldSepolia
TREASURY_ADDRESS=0x... npm run deploy:v2:testnets        # all four, in order
npm run deploy:v2:dry                                    # in-process chain: deploy + 99/1 smoke test, writes nothing
```

Records go to `deployments.v2.json`; the v1 `deployments.json` is never rewritten.

## Mainnet fee adjustability options

**Decision (Dotun, 1 Dec 2026): Option A — fee set per factory at deployment, immutable per factory. Option B is rejected to keep "zero admin keys, zero backdoors".**

Test networks stay at a constant 1% (`FEE_BPS = 100`). Nothing in the contracts changes for testnet. Before mainnet the fee must be choosable (for example 1.5% or 2%) without breaking the no-admin-key promise.

| | **A. Per-factory immutable fee (chosen)** | B. Adjustable fee, capped, Safe + timelock (rejected) |
|---|---|---|
| How the fee is set | Constructor argument on `TransactFactory` (e.g. `feeBps`), passed to every escrow it deploys; stored as `immutable` in each escrow | A `setFeeBps()` on the factory, callable only by a Safe multisig through a timelock (e.g. 7 days), bounded by a hard-coded cap (e.g. `MAX_FEE_BPS = 200`, 2%) |
| Changing the fee | Deploy a new factory with the new fee; the app points new jobs at it | Queue a change in the timelock; it applies after the delay |
| Open escrows | Keep the fee of the factory that created them, forever | Must snapshot the fee per job at creation so a change never affects open escrows |
| Admin key | **None.** Nothing can be changed after deployment | **Yes** (the Safe + timelock). Conflicts with the current "no admin keys" claim in the README, bounty and threat model |
| Attack surface | Same as today | Adds access control, timelock and cap logic to audit; key-compromise and governance risk |
| User trust story | "The fee in this contract can never change" — verifiable on-chain | "The fee can change, but only up to 2% and with 7 days' notice" |
| Cost of a change | A redeploy (factory + deployers) and an app config update; old factories stay readable | One governance transaction |
| Bounty / audit impact | None — the pattern is already what v2 does with a constant | Needs a fresh audit scope and an update to every "no admin key" statement |

**Proposed implementation of A (for the mainnet release, not now):**
- `TransactFactory` constructor gains `uint16 feeBps_` with `require(feeBps_ <= 200)` (a sanity bound, not a governance cap), stored `immutable`.
- `FreelanceEscrowDeployer` passes it through; `FreelanceEscrow` stores it as `immutable FEE_BPS` instead of the current `constant 100`. `netToFreelancer()` / `protocolFee()` are unchanged.
- Each escrow exposes `FEE_BPS`, so a client can read the fee from the contract itself. A factory-level `feeBps` would be read the same way.
- `deployments.v2.json` already records `feeBps` per factory.

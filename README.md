# Transact Contracts

Non-custodial **pull-payment escrow** and **UK rental Tenancy Deposit Protection (TDP) compliance trigger** for [Base](https://base.org).

Agreements (`FreelanceEscrow`, `RentalAgreement`) never hold user funds. Payouts sit behind a pluggable `ICustodian` adapter and are credited to a `claimable[token][account]` ledger that recipients withdraw themselves. There are no admin or pause keys in the escrow contracts. Unresolved disputes time out to a payer refund credit plus an on-chain `ReviewQueue` record. The rental flow records the statutory 30-day UK TDP duty (DPS / mydeposits / TDS) without ever taking custody of a tenancy deposit.

## Quick start

```bash
npm ci
npx hardhat test
```

Expected result: **63/63 tests passing** (unit, adversarial DoS/reentrancy/fee-on-transfer, and randomised ETH/ERC-20 invariant sequences).

Optional static analysis (requires [Slither](https://github.com/crytic/slither)):

```bash
slither . --config-file slither.config.json
```

On this tree, Slither 0.11.6 reported **0 High** and **0 unfixed Medium** findings.

## Audit / $200 micro-bounty scope

This repository is the contracts-only export of monorepo commit [`2cbe796`](https://github.com/Dhortune67/transact/commit/2cbe796).

**In scope**

- `FreelanceEscrow.sol`, `RentalAgreement.sol`, `ReviewQueue.sol`
- `TransactFactory.sol`, `FreelanceEscrowDeployer.sol`, `RentalAgreementDeployer.sol`
- `PaymentHelper.sol`
- Interfaces `ICustodian.sol`, `IReviewQueue.sol`
- Reference `MockCustodian.sol`

Please read [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) before reviewing.

A **$200 out-of-pocket micro-bounty** is offered for the first valid **critical** bug in the pull-payment / claimable-withdraw logic or a broken invariant in the test suite. Open a GitHub issue with a PoC, or DM the founder.

Live Base Sepolia demo (no real money): [https://transact.transact-demo.workers.dev](https://transact.transact-demo.workers.dev)

## Networks & tooling

- Target: Base (ETH + standard ERC-20 / USDC). Tests and the included deploy script are limited to Hardhat / localhost and Base Sepolia.
- Solidity `0.8.24`, Hardhat, OpenZeppelin contracts.
- Deployer keys, if you run `scripts/deploy.js`, belong in a local `.env` (`DEPLOYER_PRIVATE_KEY`). That file is gitignored and is never committed.

`MockCustodian` is a demo stand-in (`isLicensedProvider() == false`). A production launch on Base Mainnet would swap in an `ICustodian` adapter for a Safe multi-sig or an FCA-licensed EMI — no changes to the agreement contracts.

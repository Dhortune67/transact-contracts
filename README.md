# Transact Contracts

Non-custodial **pull-payment escrow** and **UK rental Tenancy Deposit Protection (TDP) compliance trigger**, written once for the EVM and deployable to any EVM L2.

Agreements (`FreelanceEscrow`, `RentalAgreement`) never hold user funds. Payouts sit behind a pluggable `ICustodian` adapter and are credited to a `claimable[token][account]` ledger that recipients withdraw themselves. There are no admin or pause keys in the escrow contracts. Unresolved disputes time out to a payer refund credit plus an on-chain `ReviewQueue` record. The rental flow records the statutory 30-day tenancy deposit protection duty in England (for assured periodic tenancies, which replaced assured shorthold tenancies on 1 May 2026) and in Wales (for occupation contracts), using the approved schemes (DPS / mydeposits / TDS), without ever taking custody of a tenancy deposit. Sources: [GOV.UK, Tenancy deposit protection](https://www.gov.uk/tenancy-deposit-protection); [GOV.UK, Private renting: Deposits](https://www.gov.uk/private-renting/deposits); [GOV.WALES, Deposits: guidance for tenants](https://www.gov.wales/deposits-guidance-tenants).

## Versions

- **v1** — commit [`04bc57b`](https://github.com/Dhortune67/transact-contracts/commit/04bc57b). This is still the $200 micro-bounty scope. No protocol fee.
- **v2** — this commit, tagged [`v2.0.0`](https://github.com/Dhortune67/transact-contracts/releases/tag/v2.0.0). Adds the 1% protocol fee, taken from the freelancer's share, rounded down, with no fee on refunds, immutable per factory. This is the target of the upcoming independent audit. v2 is deployed on the four test networks only. It is not on mainnet and has not been audited.

Fee rules are in [`docs/PROTOCOL_FEE.md`](docs/PROTOCOL_FEE.md).

## Supported Networks

The same v2 contracts are live on four public test networks (no real money). CREATE addresses on Arbitrum Sepolia, OP Sepolia and World Chain Sepolia match because they were deployed from the same account at the same nonces; each chain holds its own independent state. Base Sepolia was deployed at a different nonce, so its addresses differ. Test USDC is reused from the v1 deployments so existing test balances still work.

| Network | Chain ID | TransactFactory (v2) | ReviewQueue | MockCustodian | Test USDC | Treasury |
| --- | --- | --- | --- | --- | --- | --- |
| [Base Sepolia](https://sepolia.basescan.org/address/0xed7c027A014F83383F743A0b5AFC1D281196D437) | 84532 | [`0xed7c027A014F83383F743A0b5AFC1D281196D437`](https://sepolia.basescan.org/address/0xed7c027A014F83383F743A0b5AFC1D281196D437) | [`0x98e7783A3496f7e46dD3f18A9E51cc05F9369Ca5`](https://sepolia.basescan.org/address/0x98e7783A3496f7e46dD3f18A9E51cc05F9369Ca5) | [`0xB85E2f3e01150A0e2652179f3521921F5524290D`](https://sepolia.basescan.org/address/0xB85E2f3e01150A0e2652179f3521921F5524290D) | [`0x032073c007480215B8196D956C0023B6A2e10cA0`](https://sepolia.basescan.org/address/0x032073c007480215B8196D956C0023B6A2e10cA0) | [`0x3d2028896B01a5b761bA177a5159f0dcD8B85020`](https://sepolia.basescan.org/address/0x3d2028896B01a5b761bA177a5159f0dcD8B85020) |
| [Arbitrum Sepolia](https://sepolia.arbiscan.io/address/0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9) | 421614 | [`0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9`](https://sepolia.arbiscan.io/address/0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9) | [`0x38Fccc20789fBc3657C737CAE30755609afd370B`](https://sepolia.arbiscan.io/address/0x38Fccc20789fBc3657C737CAE30755609afd370B) | [`0xb9d81b9F523fb1177ED7CCb4F3EcFaD793916C75`](https://sepolia.arbiscan.io/address/0xb9d81b9F523fb1177ED7CCb4F3EcFaD793916C75) | [`0xf8615D641172E74EE0a754C9932e55DEb27772E3`](https://sepolia.arbiscan.io/address/0xf8615D641172E74EE0a754C9932e55DEb27772E3) | [`0x3d2028896B01a5b761bA177a5159f0dcD8B85020`](https://sepolia.arbiscan.io/address/0x3d2028896B01a5b761bA177a5159f0dcD8B85020) |
| [OP Sepolia](https://sepolia-optimism.etherscan.io/address/0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9) | 11155420 | [`0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9`](https://sepolia-optimism.etherscan.io/address/0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9) | [`0x38Fccc20789fBc3657C737CAE30755609afd370B`](https://sepolia-optimism.etherscan.io/address/0x38Fccc20789fBc3657C737CAE30755609afd370B) | [`0xb9d81b9F523fb1177ED7CCb4F3EcFaD793916C75`](https://sepolia-optimism.etherscan.io/address/0xb9d81b9F523fb1177ED7CCb4F3EcFaD793916C75) | [`0xf8615D641172E74EE0a754C9932e55DEb27772E3`](https://sepolia-optimism.etherscan.io/address/0xf8615D641172E74EE0a754C9932e55DEb27772E3) | [`0x3d2028896B01a5b761bA177a5159f0dcD8B85020`](https://sepolia-optimism.etherscan.io/address/0x3d2028896B01a5b761bA177a5159f0dcD8B85020) |
| [World Chain Sepolia](https://worldchain-sepolia.explorer.alchemy.com/address/0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9) | 4801 | [`0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9`](https://worldchain-sepolia.explorer.alchemy.com/address/0xF4f54b8FD5E09cE43b7C3ab89cCa0D8687aa7De9) | [`0x38Fccc20789fBc3657C737CAE30755609afd370B`](https://worldchain-sepolia.explorer.alchemy.com/address/0x38Fccc20789fBc3657C737CAE30755609afd370B) | [`0xb9d81b9F523fb1177ED7CCb4F3EcFaD793916C75`](https://worldchain-sepolia.explorer.alchemy.com/address/0xb9d81b9F523fb1177ED7CCb4F3EcFaD793916C75) | [`0xf8615D641172E74EE0a754C9932e55DEb27772E3`](https://worldchain-sepolia.explorer.alchemy.com/address/0xf8615D641172E74EE0a754C9932e55DEb27772E3) | [`0x3d2028896B01a5b761bA177a5159f0dcD8B85020`](https://worldchain-sepolia.explorer.alchemy.com/address/0x3d2028896B01a5b761bA177a5159f0dcD8B85020) |

Live testnet demo (no real money): [https://transact.transact-demo.workers.dev](https://transact.transact-demo.workers.dev)

v2 addresses are also recorded in [`deployments.v2.json`](deployments.v2.json). The earlier v1 (no fee) deployments remain in [`deployments.json`](deployments.json) and are unchanged. To deploy a v2 stack to another funded test network:

```bash
# put DEPLOYER_PRIVATE_KEY in a local gitignored .env
# TREASURY_ADDRESS is required on test networks (immutable per factory)
npm run status                          # read-only balances and v1 deployments
TREASURY_ADDRESS=0x... npm run deploy:v2:arbitrumSepolia  # or deploy:v2:opSepolia / deploy:v2:baseSepolia / deploy:v2:worldSepolia
```

## Quick start

```bash
npm ci
npx hardhat test
```

Expected result: **83/83 tests passing** (unit, protocol fee, adversarial DoS/reentrancy/fee-on-transfer, and randomised ETH/ERC-20 invariant sequences).

Optional static analysis (requires [Slither](https://github.com/crytic/slither)):

```bash
slither . --config-file slither.config.json
```

On this tree, Slither 0.11.6 reported **0 High, 0 unresolved Medium (2 Medium triaged as false positives)**. The triage is in [`docs/SLITHER_TRIAGE.md`](docs/SLITHER_TRIAGE.md).

## Audit / $200 micro-bounty scope

The $200 micro-bounty is pinned to commit [`04bc57b`](https://github.com/Dhortune67/transact-contracts/commit/04bc57b) (a contracts-only export of monorepo commit [`2cbe796`](https://github.com/Dhortune67/transact/commit/2cbe796)). That commit is v1 and has no protocol fee. **v2 is outside the bounty scope** and is the target of the upcoming independent audit.

**In scope for the v1 bounty**

- `FreelanceEscrow.sol`, `RentalAgreement.sol`, `ReviewQueue.sol`
- `TransactFactory.sol`, `FreelanceEscrowDeployer.sol`, `RentalAgreementDeployer.sol`
- `PaymentHelper.sol`
- Interfaces `ICustodian.sol`, `IReviewQueue.sol`
- Reference `MockCustodian.sol`

Please read [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) before reviewing.

A **$200 out-of-pocket micro-bounty** is offered for the first valid **critical** bug in the pull-payment / claimable-withdraw logic or a broken invariant in the test suite, in the v1 bounty commit only. Open a GitHub issue with a PoC, or DM the founder.

## Networks & tooling

- Target: any EVM L2 (ETH + standard ERC-20 / USDC). Live testnet deployments: Base Sepolia, Arbitrum Sepolia, OP Sepolia, World Chain Sepolia.
- Solidity `0.8.24`, Hardhat, OpenZeppelin contracts.
- Deployer keys, if you run `scripts/deploy-v2.js` or `scripts/deploy.js`, belong in a local `.env` (`DEPLOYER_PRIVATE_KEY`). That file is gitignored and is never committed. There is deliberately no mainnet network in the Hardhat config.

`MockCustodian` is a demo stand-in (`isLicensedProvider() == false`). A production launch would swap in an `ICustodian` adapter for a Safe multi-sig or an FCA-licensed EMI — no changes to the agreement contracts.

## Licensing

The v2.0.0 source files keep their existing MIT licence headers (`SPDX-License-Identifier: MIT`) unchanged, so the audited release can be reproduced exactly. Licensing for future versions will be decided separately.

OpenZeppelin Contracts are used under their MIT License.

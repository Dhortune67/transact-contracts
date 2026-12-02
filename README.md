# Transact Contracts

Non-custodial **pull-payment escrow** and **UK rental Tenancy Deposit Protection (TDP) compliance trigger**, written once for the EVM and deployable to any EVM L2.

Agreements (`FreelanceEscrow`, `RentalAgreement`) never hold user funds. Payouts sit behind a pluggable `ICustodian` adapter and are credited to a `claimable[token][account]` ledger that recipients withdraw themselves. There are no admin or pause keys in the escrow contracts. Unresolved disputes time out to a payer refund credit plus an on-chain `ReviewQueue` record. The rental flow records the statutory 30-day tenancy deposit protection duty in England (for assured periodic tenancies, which replaced assured shorthold tenancies on 1 May 2026) and in Wales (for occupation contracts), using the approved schemes (DPS / mydeposits / TDS), without ever taking custody of a tenancy deposit. Sources: [GOV.UK, Tenancy deposit protection](https://www.gov.uk/tenancy-deposit-protection); [GOV.UK, Private renting: Deposits](https://www.gov.uk/private-renting/deposits); [GOV.WALES, Deposits: guidance for tenants](https://www.gov.wales/deposits-guidance-tenants).

## Supported Networks

The same contracts are live on four public test networks (no real money). CREATE addresses on Arbitrum Sepolia, OP Sepolia and World Chain Sepolia match because they were deployed from the same account at the same nonces; each chain holds its own independent state.

| Network | Chain ID | TransactFactory | ReviewQueue | MockCustodian | Test USDC |
| --- | --- | --- | --- | --- | --- |
| [Base Sepolia](https://sepolia.basescan.org/address/0xAcC054ec2cf2d549fb5EeCc814d99644E02f90B8) | 84532 | [`0xAcC054ec2cf2d549fb5EeCc814d99644E02f90B8`](https://sepolia.basescan.org/address/0xAcC054ec2cf2d549fb5EeCc814d99644E02f90B8) | [`0x767b1D7392403B0e5A08568fF0C3ACA1e484dbCd`](https://sepolia.basescan.org/address/0x767b1D7392403B0e5A08568fF0C3ACA1e484dbCd) | [`0x0A5623778ea8d040b9C370495ED1461ca8c63461`](https://sepolia.basescan.org/address/0x0A5623778ea8d040b9C370495ED1461ca8c63461) | [`0x032073c007480215B8196D956C0023B6A2e10cA0`](https://sepolia.basescan.org/address/0x032073c007480215B8196D956C0023B6A2e10cA0) |
| [Arbitrum Sepolia](https://sepolia.arbiscan.io/address/0x0811719b9a7cB74274d5f342E11fbe8debD0b400) | 421614 | [`0x0811719b9a7cB74274d5f342E11fbe8debD0b400`](https://sepolia.arbiscan.io/address/0x0811719b9a7cB74274d5f342E11fbe8debD0b400) | [`0x8083368b8A20739f3f41a19897Ba2f8Fa8c999AF`](https://sepolia.arbiscan.io/address/0x8083368b8A20739f3f41a19897Ba2f8Fa8c999AF) | [`0x8ABa43E59cD7e84728Ee47cF902C2Ecc6ac52691`](https://sepolia.arbiscan.io/address/0x8ABa43E59cD7e84728Ee47cF902C2Ecc6ac52691) | [`0xf8615D641172E74EE0a754C9932e55DEb27772E3`](https://sepolia.arbiscan.io/address/0xf8615D641172E74EE0a754C9932e55DEb27772E3) |
| [OP Sepolia](https://sepolia-optimism.etherscan.io/address/0x0811719b9a7cB74274d5f342E11fbe8debD0b400) | 11155420 | [`0x0811719b9a7cB74274d5f342E11fbe8debD0b400`](https://sepolia-optimism.etherscan.io/address/0x0811719b9a7cB74274d5f342E11fbe8debD0b400) | [`0x8083368b8A20739f3f41a19897Ba2f8Fa8c999AF`](https://sepolia-optimism.etherscan.io/address/0x8083368b8A20739f3f41a19897Ba2f8Fa8c999AF) | [`0x8ABa43E59cD7e84728Ee47cF902C2Ecc6ac52691`](https://sepolia-optimism.etherscan.io/address/0x8ABa43E59cD7e84728Ee47cF902C2Ecc6ac52691) | [`0xf8615D641172E74EE0a754C9932e55DEb27772E3`](https://sepolia-optimism.etherscan.io/address/0xf8615D641172E74EE0a754C9932e55DEb27772E3) |
| [World Chain Sepolia](https://worldchain-sepolia.explorer.alchemy.com/address/0x0811719b9a7cB74274d5f342E11fbe8debD0b400) | 4801 | [`0x0811719b9a7cB74274d5f342E11fbe8debD0b400`](https://worldchain-sepolia.explorer.alchemy.com/address/0x0811719b9a7cB74274d5f342E11fbe8debD0b400) | [`0x8083368b8A20739f3f41a19897Ba2f8Fa8c999AF`](https://worldchain-sepolia.explorer.alchemy.com/address/0x8083368b8A20739f3f41a19897Ba2f8Fa8c999AF) | [`0x8ABa43E59cD7e84728Ee47cF902C2Ecc6ac52691`](https://worldchain-sepolia.explorer.alchemy.com/address/0x8ABa43E59cD7e84728Ee47cF902C2Ecc6ac52691) | [`0xf8615D641172E74EE0a754C9932e55DEb27772E3`](https://worldchain-sepolia.explorer.alchemy.com/address/0xf8615D641172E74EE0a754C9932e55DEb27772E3) |

Live testnet demo (no real money): [https://transact.transact-demo.workers.dev](https://transact.transact-demo.workers.dev)

Addresses are also recorded in [`deployments.json`](deployments.json). To deploy to another funded test network:

```bash
# put DEPLOYER_PRIVATE_KEY in a local gitignored .env
npm run status                  # read-only balances and deployments
npm run deploy:arbitrumSepolia  # or deploy:opSepolia / deploy:baseSepolia / deploy:worldSepolia
```

The Solidity sources in this repository are unchanged from the bounty-referenced commit [`04bc57b`](https://github.com/Dhortune67/transact-contracts/commit/04bc57b). This tree adds multi-chain Hardhat networks, a parameterised deploy script, and the live testnet addresses above.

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

## Networks & tooling

- Target: any EVM L2 (ETH + standard ERC-20 / USDC). Live testnet deployments: Base Sepolia, Arbitrum Sepolia, OP Sepolia, World Chain Sepolia.
- Solidity `0.8.24`, Hardhat, OpenZeppelin contracts.
- Deployer keys, if you run `scripts/deploy.js`, belong in a local `.env` (`DEPLOYER_PRIVATE_KEY`). That file is gitignored and is never committed. There is deliberately no mainnet network in the Hardhat config.

`MockCustodian` is a demo stand-in (`isLicensedProvider() == false`). A production launch would swap in an `ICustodian` adapter for a Safe multi-sig or an FCA-licensed EMI — no changes to the agreement contracts.

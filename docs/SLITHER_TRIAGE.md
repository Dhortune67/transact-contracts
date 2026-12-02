# Slither triage

Tool: `slither-analyzer` 0.11.6, `slither . --config-file slither.config.json` in this repository.
No findings are suppressed by config or annotation for the items below; they are reported by Slither and
triaged here.

## Result

| Tree | High | Medium | Notes |
|---|---|---|---|
| `transact-contracts@04bc57b` (v1 public bounty commit) | 0 | **2** | both `incorrect-equality` in `RentalAgreement.sol` |
| v2 (this tree, tag `v2.0.0`) | 0 | **2** | the same two; `RentalAgreement.sol` is unchanged and the fee changes add no new High/Medium |

(`locked-ether` does not appear because it is annotated `slither-disable-next-line` in source with justification,
see THREAT_MODEL.md section 8.1.)

## The two Medium findings

### `RentalAgreement.protectionDeadline()` and `RentalAgreement.reminderFrom()`: `incorrect-equality`

```solidity
uint64 start = depositReceivedAt != 0 ? depositReceivedAt : signedAt;
return start == 0 ? 0 : start + protectionPeriod;      // protectionDeadline

uint64 t = triggerAt();
return t == 0 ? 0 : t + protectionPeriod * REMINDER_NUMERATOR / REMINDER_DENOMINATOR;   // reminderFrom
```

**Verdict: false positive.** Slither's detector targets strict equality on balances or other values an attacker can
nudge by sending funds (the classic "force-send 1 wei to break `balance == x`" bug). Here:

- The compared values are `uint64` timestamps stored in `signedAt` / `depositReceivedAt`, not token or ETH balances.
- `0` is a sentinel for "the clock has not started". `signedAt` is written once, in `sign()`, from `block.timestamp`
  (never 0 on a live chain). `depositReceivedAt` is written once, in `confirmDepositReceived`, which rejects
  `receivedAt == 0` and `receivedAt > block.timestamp`.
- Nobody can make a started clock read 0 again, and nobody can make an unstarted clock read non-zero other than the
  tenant (`sign`) or the landlord (`confirmDepositReceived`), each of whom is already authorised to start it.
- The only consequence of the branch is a view value (0 deadline/reminder when not started). No funds move on it.

A `>`/`<` rewrite would be wrong (0 has to be treated specially), so no code change is proposed. We deliberately do not
add `slither-disable` annotations: `RentalAgreement.sol` is deployed on the test networks and in the bounty commit, and
editing its source would change its metadata hash and break source-matching for no security benefit.

## Accuracy of the public bounty claim

The bounty README says: "Slither 0.11.6 reported **0 High** and **0 unfixed Medium** findings", and the bounty
`THREAT_MODEL.md` section 8 lists these two as intentional sentinels. That wording is defensible, but the shorter
phrasing used in social posts ("0 Slither High/Mediums") is **not accurate as a raw tool count**: raw Slither output on
that commit has 2 Medium results. Accurate phrasing: "0 High, 0 unresolved Medium (2 Medium triaged as false positives,
documented in the threat model)". Recommend correcting the post text before it is published or reused.

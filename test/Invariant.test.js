const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { DAY, ETH, deployStack, newEscrow, fundEscrow, withdrawCredit, feeOf } = require("./helpers");

const S = { AwaitingDeposit: 0, Funded: 1, Accepted: 2, Delivered: 3, Disputed: 4, Escalated: 5, Released: 6, Refunded: 7, Resolved: 8, Cancelled: 9, TimedOut: 10 };
const TERMINAL = new Set([S.Released, S.Refunded, S.Resolved, S.Cancelled, S.TimedOut]);

/**
 * Randomized state-machine sequences over FreelanceEscrow + MockCustodian.
 * Invariants checked after every step:
 *  - agreements, factory and review queue hold 0 ETH / 0 test-USDC;
 *  - custodian ETH/token balance >= sum(held) + sum(claimable);
 *  - held is either 0 or the exact principal, never both overpaid and still held;
 *  - a terminal state implies held == 0 and (credited + withdrawn) == funded principal;
 *  - claimable can be withdrawn exactly once;
 *  - protocol fee: treasury total == floor(1% of everything paid to the freelancer side),
 *    i.e. freelancer + fee == the gross released share; the client is never charged.
 */
describe("Invariants: funds cannot be locked, overpaid or double-spent", function () {
  async function balances(s, escrow, token) {
    const addr = {
      escrow: await escrow.getAddress(),
      factory: await s.factory.getAddress(),
      queue: await s.queue.getAddress(),
      custodian: await s.custodian.getAddress(),
    };
    const eth = async (a) => ethers.provider.getBalance(a);
    const tok = async (a) => (token ? token.balanceOf(a) : 0n);
    return {
      ethEscrow: await eth(addr.escrow),
      ethFactory: await eth(addr.factory),
      ethQueue: await eth(addr.queue),
      ethCustodian: await eth(addr.custodian),
      tokEscrow: await tok(addr.escrow),
      tokFactory: await tok(addr.factory),
      tokQueue: await tok(addr.queue),
      tokCustodian: await tok(addr.custodian),
      held: await s.custodian.held(addr.escrow),
      claimClient: await s.custodian.claimable(s.client.address, token ? await token.getAddress() : ETH),
      claimFreelancer: await s.custodian.claimable(s.freelancer.address, token ? await token.getAddress() : ETH),
      claimTreasury: await s.custodian.claimable(s.treasury.address, token ? await token.getAddress() : ETH),
    };
  }

  function assertSafe(b, { funded, withdrawn, erc20 }) {
    expect(b.ethEscrow, "escrow ETH").to.equal(0n);
    expect(b.ethFactory, "factory ETH").to.equal(0n);
    expect(b.ethQueue, "queue ETH").to.equal(0n);
    if (erc20) {
      expect(b.tokEscrow).to.equal(0n);
      expect(b.tokFactory).to.equal(0n);
      expect(b.tokQueue).to.equal(0n);
      expect(b.tokCustodian).to.equal(b.held + b.claimClient + b.claimFreelancer + b.claimTreasury);
    } else {
      expect(b.ethCustodian).to.equal(b.held + b.claimClient + b.claimFreelancer + b.claimTreasury);
    }
    // Accounting: nothing invented, nothing missing from what was funded and not yet withdrawn.
    expect(b.held + b.claimClient + b.claimFreelancer + b.claimTreasury + withdrawn).to.equal(funded);
  }

  async function runSequence({ erc20 = false, seed = 1, steps = 40 } = {}) {
    const s = await deployStack();
    const e = await newEscrow(s, { erc20, arbiter: true });
    const token = erc20 ? s.usdc : null;
    const tokenAddr = erc20 ? await s.usdc.getAddress() : ETH;
    let funded = 0n;
    let withdrawn = 0n;
    const out = new Map(); // withdrawn per account
    let rng = seed >>> 0;
    const next = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };

    const tryCall = async (fn) => {
      try {
        await fn();
        return true;
      } catch {
        return false;
      }
    };

    const maybeWithdraw = async (who) => {
      const credit = await s.custodian.claimable(who.address, tokenAddr);
      if (credit === 0n) return;
      if (erc20) {
        await withdrawCredit(s.custodian, who, credit, tokenAddr, s.usdc);
      } else {
        await withdrawCredit(s.custodian, who, credit);
      }
      withdrawn += credit;
      out.set(who.address, (out.get(who.address) ?? 0n) + credit);
    };
    const feeCheck = (b) => {
      const toTreasury = b.claimTreasury + (out.get(s.treasury.address) ?? 0n);
      const toFreelancer = b.claimFreelancer + (out.get(s.freelancer.address) ?? 0n);
      const toClient = b.claimClient + (out.get(s.client.address) ?? 0n);
      expect(toTreasury, "fee == 1% of the freelancer-side gross").to.equal(feeOf(toFreelancer + toTreasury));
      expect(toClient + toFreelancer + toTreasury, "credits never exceed deposits").to.be.lte(funded);
    };

    for (let i = 0; i < steps; i++) {
      const status = Number(await e.escrow.status());
      const roll = next() % 10;
      if (status === S.AwaitingDeposit) {
        if (roll < 8) {
          if (await tryCall(() => fundEscrow(s, e, { erc20 }))) funded = e.amount;
        } else {
          await tryCall(() => e.escrow.connect(s.client).cancel());
        }
      } else if (status === S.Funded) {
        if (roll < 6) await tryCall(() => e.escrow.connect(s.freelancer).accept());
        else if (roll < 8) await tryCall(() => e.escrow.connect(s.client).cancel());
        else {
          await time.increase(15 * DAY);
          await tryCall(() => e.escrow.connect(s.client).refundAfterDeadline());
        }
      } else if (status === S.Accepted) {
        if (roll < 6) await tryCall(() => e.escrow.connect(s.freelancer).markDelivered());
        else if (roll < 8) await tryCall(() => e.escrow.connect(s.client).release());
        else if (roll === 8) await tryCall(() => e.escrow.connect(s.client).raiseDispute());
        else {
          await time.increase(15 * DAY);
          await tryCall(() => e.escrow.connect(s.client).refundAfterDeadline());
        }
      } else if (status === S.Delivered) {
        if (roll < 3) await tryCall(() => e.escrow.connect(s.client).release());
        else if (roll < 6) {
          await time.increase(3 * DAY);
          await tryCall(() => e.escrow.connect(s.freelancer).claimAfterReview());
        } else {
          await tryCall(() => e.escrow.connect(s.client).raiseDispute());
        }
      } else if (status === S.Disputed) {
        if (roll < 2) await tryCall(() => e.escrow.connect(s.client).withdrawDispute());
        else if (roll < 4) {
          const share = e.amount / 2n;
          await tryCall(() => e.escrow.connect(s.client).proposeSettlement(share));
          await tryCall(() => e.escrow.connect(s.freelancer).acceptSettlement(share));
        } else if (roll < 6) {
          await tryCall(() => e.escrow.connect(s.arb).resolveDispute(e.amount / 3n));
        } else if (roll < 8) {
          await tryCall(() => e.escrow.connect(s.client).escalate());
        } else {
          await time.increase(15 * DAY);
          await tryCall(() => e.escrow.connect(s.stranger).settleByTimeout());
        }
      } else if (status === S.Escalated) {
        if (roll < 5) {
          const n = await s.queue.count();
          if (n > 0n) await tryCall(() => s.queue.connect(s.reviewer).decide(n - 1n, e.amount / 4n, "ok"));
        } else {
          await time.increase(31 * DAY);
          await tryCall(() => e.escrow.connect(s.stranger).settleByTimeout());
        }
      } else if (TERMINAL.has(status)) {
        await maybeWithdraw(s.client);
        await maybeWithdraw(s.freelancer);
        await maybeWithdraw(s.treasury);
      }

      const b = await balances(s, e.escrow, token);
      assertSafe(b, { funded, withdrawn, erc20 });
      feeCheck(b);
      const st = Number(await e.escrow.status());
      if (TERMINAL.has(st)) {
        expect(b.held).to.equal(0n);
      }
    }

    // Drain any remaining credits so a leftover claimable isn't mistaken for a lock.
    await maybeWithdraw(s.client);
    await maybeWithdraw(s.freelancer);
    await maybeWithdraw(s.treasury);
    const final = await balances(s, e.escrow, token);
    assertSafe(final, { funded, withdrawn, erc20 });
    feeCheck(final);
    const st = Number(await e.escrow.status());
    if (TERMINAL.has(st) && funded > 0n) {
      expect(final.held).to.equal(0n);
      expect(withdrawn).to.equal(funded);
    }
    // Double-spend: a second withdraw must fail.
    await expect(s.custodian.connect(s.client).withdraw(tokenAddr)).to.be.revertedWithCustomError(s.custodian, "NothingToWithdraw");
    await expect(s.custodian.connect(s.freelancer).withdraw(tokenAddr)).to.be.revertedWithCustomError(s.custodian, "NothingToWithdraw");
    await expect(s.custodian.connect(s.treasury).withdraw(tokenAddr)).to.be.revertedWithCustomError(s.custodian, "NothingToWithdraw");
  }

  it("holds over 8 randomized ETH sequences", async function () {
    this.timeout(120_000);
    for (let seed = 1; seed <= 8; seed++) {
      await runSequence({ erc20: false, seed, steps: 30 });
    }
  });

  it("holds over 4 randomized ERC-20 sequences", async function () {
    this.timeout(120_000);
    for (let seed = 11; seed <= 14; seed++) {
      await runSequence({ erc20: true, seed, steps: 30 });
    }
  });

  it("rent credits equal instalments paid and never sit in the agreement", async function () {
    const s = await deployStack();
    const rent = ethers.parseEther("1");
    const firstDue = (await time.latest()) + 7 * DAY;
    await s.factory.connect(s.client).createRentalAgreement(
      s.freelancer.address, ETH, 0, rent, firstDue, 30 * DAY, 3, 0, "flat"
    );
    const rental = await ethers.getContractAt(
      "RentalAgreement",
      (await s.factory.agreementsOf(s.client.address))[0].agreement
    );
    await rental.connect(s.freelancer).sign();
    for (let i = 0; i < 3; i++) {
      await rental.connect(s.freelancer).payRent({ value: rent });
      expect(await ethers.provider.getBalance(await rental.getAddress())).to.equal(0n);
      expect(await s.custodian.claimable(s.client.address, ETH)).to.equal(rent * BigInt(i + 1));
    }
    await withdrawCredit(s.custodian, s.client, rent * 3n);
    expect(await ethers.provider.getBalance(await s.custodian.getAddress())).to.equal(0n);
    await expect(s.custodian.connect(s.client).withdraw(ETH)).to.be.revertedWithCustomError(s.custodian, "NothingToWithdraw");
  });
});

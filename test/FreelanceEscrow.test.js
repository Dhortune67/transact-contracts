const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { DAY, ETH, deployStack, newEscrow, fundEscrow, withdrawCredit, feeOf, netOf } = require("./helpers");

const S = { AwaitingDeposit: 0, Funded: 1, Accepted: 2, Delivered: 3, Disputed: 4, Escalated: 5, Released: 6, Refunded: 7, Resolved: 8, Cancelled: 9, TimedOut: 10 };

describe("FreelanceEscrow", function () {
  async function base(opts) {
    const stack = await deployStack();
    const e = await newEscrow(stack, opts);
    return { ...stack, ...e };
  }
  const native = () => base();
  const withReferee = () => base({ arbiter: true });
  const erc20 = () => base({ erc20: true });

  async function active(f) {
    await fundEscrow(f, f);
    await f.escrow.connect(f.freelancer).accept();
    return f;
  }
  async function delivered(f) {
    await active(f);
    await f.escrow.connect(f.freelancer).markDelivered();
    return f;
  }

  it("indexes the agreement for client, freelancer and referee", async function () {
    const { factory, client, freelancer, arb, escrow } = await loadFixture(withReferee);
    for (const u of [client, freelancer, arb]) {
      const list = await factory.agreementsOf(u.address);
      expect(list.length).to.equal(1);
      expect(list[0].agreement).to.equal(await escrow.getAddress());
    }
    expect(await factory.isAgreement(await escrow.getAddress())).to.equal(true);
  });

  it("rejects bad constructor params", async function () {
    const { client, freelancer, custodian, queue, treasury } = await loadFixture(native);
    const F = await ethers.getContractFactory("FreelanceEscrow");
    const now = await time.latest();
    const Z = ethers.ZeroAddress;
    const c = await custodian.getAddress(), q = await queue.getAddress();
    const mk = (cl, fr, ar, amt, dl, rp, dw) => F.deploy(cl, fr, ar, Z, amt, dl, rp, dw, "x", c, q, treasury.address);
    const rp = 3 * DAY, dw = DAY;
    await expect(mk(client.address, client.address, Z, 1, now + DAY, rp, dw)).to.be.revertedWithCustomError(F, "SameParty");
    await expect(mk(client.address, freelancer.address, Z, 0, now + DAY, rp, dw)).to.be.revertedWithCustomError(F, "ZeroAmount");
    await expect(mk(client.address, freelancer.address, Z, 1, now - 1, rp, dw)).to.be.revertedWithCustomError(F, "DeadlineTooSoon");
    await expect(mk(client.address, freelancer.address, client.address, 1, now + DAY, rp, dw)).to.be.revertedWithCustomError(F, "InvalidArbiter");
    await expect(mk(client.address, freelancer.address, Z, 1, now + DAY, rp, 0)).to.be.revertedWithCustomError(F, "DisputeWindowOutOfBounds");
    await expect(mk(client.address, freelancer.address, Z, 1, now + DAY, 0, dw)).to.be.revertedWithCustomError(F, "ReviewPeriodOutOfBounds");
  });

  it("happy path: fund (with the custodian), accept, deliver, release", async function () {
    const f = await loadFixture(native);
    const { client, freelancer, escrow, custodian, amount } = f;
    await expect(fundEscrow(f, f)).to.emit(escrow, "Funded");
    expect(await escrow.status()).to.equal(S.Funded);
    await escrow.connect(freelancer).accept();
    await escrow.connect(freelancer).markDelivered();
    await escrow.connect(client).release();
    await withdrawCredit(custodian, freelancer, netOf(amount));
    await withdrawCredit(custodian, f.treasury, feeOf(amount));
    expect(await escrow.status()).to.equal(S.Released);
    expect(await custodian.held(await escrow.getAddress())).to.equal(0);
  });

  it("only the custodian can mark the escrow funded", async function () {
    const { escrow, stranger } = await loadFixture(native);
    await expect(escrow.connect(stranger).onFunded()).to.be.revertedWithCustomError(escrow, "NotAllowed");
  });

  it("only the right parties can call each step", async function () {
    const f = await active(await loadFixture(native));
    const { client, freelancer, stranger, escrow } = f;
    await expect(escrow.connect(client).accept()).to.be.revertedWithCustomError(escrow, "NotAllowed");
    await expect(escrow.connect(client).markDelivered()).to.be.revertedWithCustomError(escrow, "NotAllowed");
    await expect(escrow.connect(freelancer).release()).to.be.revertedWithCustomError(escrow, "NotAllowed");
    await expect(escrow.connect(stranger).raiseDispute()).to.be.revertedWithCustomError(escrow, "NotAllowed");
  });

  it("client can cancel before funding, or for a refund before the freelancer signs", async function () {
    const a = await loadFixture(native);
    await a.escrow.connect(a.client).cancel();
    expect(await a.escrow.status()).to.equal(S.Cancelled);

    const f = await base();
    await fundEscrow(f, f);
    await f.escrow.connect(f.client).cancel();
    await withdrawCredit(f.custodian, f.client, f.amount);
    await expect(f.escrow.connect(f.freelancer).accept()).to.be.revertedWithCustomError(f.escrow, "BadStatus");
  });

  it("client cannot cancel after the freelancer signs", async function () {
    const f = await active(await loadFixture(native));
    await expect(f.escrow.connect(f.client).cancel()).to.be.revertedWithCustomError(f.escrow, "BadStatus");
  });

  it("refund on deadline expiry, but not before", async function () {
    const f = await active(await loadFixture(native));
    const { client, escrow, amount, deadline, freelancer, custodian } = f;
    await expect(escrow.connect(client).refundAfterDeadline()).to.be.revertedWithCustomError(escrow, "TooEarly");
    await time.increaseTo(deadline + 1);
    await expect(escrow.connect(freelancer).markDelivered()).to.be.revertedWithCustomError(escrow, "TooLate");
    await escrow.connect(client).refundAfterDeadline();
    await withdrawCredit(custodian, client, amount);
    expect(await escrow.status()).to.equal(S.Refunded);
  });

  it("no refund once work is delivered", async function () {
    const f = await delivered(await loadFixture(native));
    await time.increaseTo(f.deadline + 1);
    await expect(f.escrow.connect(f.client).refundAfterDeadline()).to.be.revertedWithCustomError(f.escrow, "BadStatus");
  });

  it("freelancer can claim after the review period if the client is silent", async function () {
    const f = await delivered(await loadFixture(native));
    const { freelancer, escrow, amount, custodian } = f;
    await expect(escrow.connect(freelancer).claimAfterReview()).to.be.revertedWithCustomError(escrow, "TooEarly");
    await time.increase(3 * DAY);
    await escrow.connect(freelancer).claimAfterReview();
    await withdrawCredit(custodian, freelancer, netOf(amount));
    await withdrawCredit(custodian, f.treasury, feeOf(amount));
  });

  it("works with an ERC-20 held by the custodian (test USDC)", async function () {
    const f = await loadFixture(erc20);
    const { client, freelancer, escrow, usdc, custodian, amount } = f;
    await fundEscrow(f, f, { erc20: true });
    expect(await usdc.balanceOf(await custodian.getAddress())).to.equal(amount);
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0);
    await escrow.connect(freelancer).accept();
    await escrow.connect(freelancer).markDelivered();
    await escrow.connect(client).release();
    await withdrawCredit(custodian, freelancer, netOf(amount), await usdc.getAddress(), usdc);
    await withdrawCredit(custodian, f.treasury, feeOf(amount), await usdc.getAddress(), usdc);
  });

  it("summary() returns the dashboard snapshot incl. custodian details", async function () {
    const f = await loadFixture(native);
    await fundEscrow(f, f);
    const s = await f.escrow.summary();
    expect(s.status).to.equal(S.Funded);
    expect(s.client).to.equal(f.client.address);
    expect(s.heldByCustodian).to.equal(f.amount);
    expect(s.custodianName).to.match(/stand-in/);
    expect(s.title).to.equal("Logo design");
  });

  describe("disputes never leave money stuck", function () {
    it("a dispute freezes release/claim and can be withdrawn by the raiser only", async function () {
      const f = await delivered(await loadFixture(native));
      const { client, freelancer, escrow, amount } = f;
      await expect(escrow.connect(client).raiseDispute()).to.emit(escrow, "DisputeRaised");
      expect(await escrow.status()).to.equal(S.Disputed);
      await expect(escrow.connect(client).release()).to.be.revertedWithCustomError(escrow, "BadStatus");
      await time.increase(5 * DAY);
      await expect(escrow.connect(freelancer).claimAfterReview()).to.be.revertedWithCustomError(escrow, "BadStatus");
      await expect(escrow.connect(freelancer).withdrawDispute()).to.be.revertedWithCustomError(escrow, "NotAllowed");
      await escrow.connect(client).withdrawDispute();
      expect(await escrow.status()).to.equal(S.Delivered);
      await escrow.connect(client).release();
      await withdrawCredit(f.custodian, freelancer, netOf(amount));
    });

    it("no referee: the parties can settle by propose + accept", async function () {
      const f = await delivered(await loadFixture(native));
      const { client, freelancer, escrow, amount, custodian } = f;
      await escrow.connect(freelancer).raiseDispute();
      const toF = (amount * 70n) / 100n;
      await expect(escrow.connect(client).proposeSettlement(amount + 1n)).to.be.revertedWithCustomError(escrow, "BadParams");
      await escrow.connect(client).proposeSettlement(toF);
      await expect(escrow.connect(client).acceptSettlement(toF)).to.be.revertedWithCustomError(escrow, "NotAllowed"); // proposer can't accept own
      await expect(escrow.connect(freelancer).acceptSettlement(toF + 1n)).to.be.revertedWithCustomError(escrow, "BadParams");
      await escrow.connect(freelancer).acceptSettlement(toF);
      await withdrawCredit(custodian, freelancer, netOf(toF));
      await withdrawCredit(custodian, client, amount - toF);
      await withdrawCredit(custodian, f.treasury, feeOf(toF));
      expect(await escrow.status()).to.equal(S.Resolved);
    });

    it("an optional referee can decide within the window, not after", async function () {
      const f = await delivered(await loadFixture(withReferee));
      const { client, freelancer, arb, escrow, amount, custodian } = f;
      await escrow.connect(client).raiseDispute();
      await expect(escrow.connect(client).resolveDispute(0)).to.be.revertedWithCustomError(escrow, "NotAllowed");
      await expect(escrow.connect(arb).resolveDispute(amount + 1n)).to.be.revertedWithCustomError(escrow, "BadParams");
      const toF = (amount * 60n) / 100n;
      await escrow.connect(arb).resolveDispute(toF);
      await withdrawCredit(custodian, freelancer, netOf(toF));
      await withdrawCredit(custodian, client, amount - toF);
      await withdrawCredit(custodian, f.treasury, feeOf(toF));
      expect(await escrow.status()).to.equal(S.Resolved);

      const g = await delivered(await withReferee());
      await g.escrow.connect(g.client).raiseDispute();
      await time.increase(15 * DAY);
      await expect(g.escrow.connect(g.arb).resolveDispute(0)).to.be.revertedWithCustomError(g.escrow, "TooLate");
    });

    it("DEFAULT TIMEOUT: with no referee and no action, anyone can send the money back to the payer", async function () {
      const f = await delivered(await loadFixture(native));
      const { client, freelancer, stranger, escrow, amount, custodian, queue } = f;
      await escrow.connect(freelancer).raiseDispute();
      await expect(escrow.connect(stranger).settleByTimeout()).to.be.revertedWithCustomError(escrow, "TooEarly");
      await time.increase(14 * DAY + 1);
      await expect(escrow.connect(freelancer).proposeSettlement(1)).to.be.revertedWithCustomError(escrow, "TooLate");
      await expect(escrow.connect(freelancer).escalate()).to.be.revertedWithCustomError(escrow, "TooLate");
      await escrow.connect(stranger).settleByTimeout();
      await withdrawCredit(custodian, client, amount);
      expect(await escrow.status()).to.equal(S.TimedOut);
      expect(await custodian.held(await escrow.getAddress())).to.equal(0);
      // ...and a manual follow-up case is opened automatically
      expect(await queue.count()).to.equal(1);
      const c = await queue.getCase(0);
      expect(c.agreement).to.equal(await escrow.getAddress());
      expect(c.kind).to.equal(1); // PostTimeout
      expect(c.status).to.equal(2); // TimedOut, awaiting manual follow-up
    });

    it("escalation hands the case to the human review queue; the reviewer's split is paid", async function () {
      const f = await delivered(await loadFixture(native));
      const { client, freelancer, reviewer, stranger, escrow, amount, custodian, queue } = f;
      await escrow.connect(client).raiseDispute();
      await expect(escrow.connect(stranger).escalate()).to.be.revertedWithCustomError(escrow, "NotAllowed");
      await expect(escrow.connect(freelancer).escalate()).to.emit(queue, "CaseOpened");
      expect(await escrow.status()).to.equal(S.Escalated);
      const c0 = await queue.getCase(0);
      expect(c0.status).to.equal(0); // Open
      expect(c0.openedBy).to.equal(freelancer.address);
      await expect(queue.connect(client).decide(0, 0, "x")).to.be.revertedWithCustomError(queue, "NotReviewer");
      await expect(escrow.connect(reviewer).resolveByReview(0)).to.be.revertedWithCustomError(escrow, "NotAllowed"); // only via the queue
      await expect(escrow.connect(stranger).settleByTimeout()).to.be.revertedWithCustomError(escrow, "TooEarly");
      const toF = (amount * 25n) / 100n;
      await expect(queue.connect(reviewer).decide(0, amount + 1n, "too much")).to.be.reverted;
      await queue.connect(reviewer).decide(0, toF, "Partial delivery");
      await withdrawCredit(custodian, freelancer, netOf(toF));
      await withdrawCredit(custodian, client, amount - toF);
      await withdrawCredit(custodian, f.treasury, feeOf(toF));
      expect(await escrow.status()).to.equal(S.Resolved);
      const c = await queue.getCase(0);
      expect(c.status).to.equal(1);
      expect(c.note).to.equal("Partial delivery");
      await expect(queue.connect(reviewer).decide(0, 0, "again")).to.be.revertedWithCustomError(queue, "BadStatus");
    });

    it("an escalated case the reviewer never decides also defaults to the payer after the review window", async function () {
      const f = await delivered(await loadFixture(native));
      const { client, freelancer, reviewer, stranger, escrow, amount, custodian, queue } = f;
      await escrow.connect(freelancer).raiseDispute();
      await escrow.connect(freelancer).escalate();
      await time.increase(30 * DAY - 10);
      await expect(escrow.connect(stranger).settleByTimeout()).to.be.revertedWithCustomError(escrow, "TooEarly");
      await time.increase(20);
      await escrow.connect(stranger).settleByTimeout();
      await withdrawCredit(custodian, client, amount);
      expect(await escrow.status()).to.equal(S.TimedOut);
      expect((await queue.getCase(0)).status).to.equal(2); // TimedOut
      await expect(queue.connect(reviewer).decide(0, 0, "late")).to.be.revertedWithCustomError(queue, "BadStatus");
      // reviewer can record follow-up, which moves no money
      await expect(queue.connect(client).recordFollowUp(0, "x")).to.be.revertedWithCustomError(queue, "NotReviewer");
      await queue.connect(reviewer).recordFollowUp(0, "Contacted both parties");
      expect((await queue.getCase(0)).status).to.equal(3);
    });

    it("settleByTimeout is only available in a dispute", async function () {
      const f = await delivered(await loadFixture(native));
      await expect(f.escrow.connect(f.stranger).settleByTimeout()).to.be.revertedWithCustomError(f.escrow, "BadStatus");
    });

    it("works the same with ERC-20 funds", async function () {
      const f = await loadFixture(erc20);
      await fundEscrow(f, f, { erc20: true });
      const { escrow, freelancer, client, stranger, usdc, amount } = f;
      await escrow.connect(freelancer).accept();
      await escrow.connect(freelancer).markDelivered();
      await escrow.connect(client).raiseDispute();
      await time.increase(14 * DAY + 1);
      await escrow.connect(stranger).settleByTimeout();
      await withdrawCredit(f.custodian, client, amount, await usdc.getAddress(), usdc);
    });
  });

  describe("review queue access", function () {
    it("users cannot open cases directly", async function () {
      const { queue, stranger } = await loadFixture(native);
      await expect(queue.connect(stranger).open(stranger.address, 0)).to.be.revertedWithCustomError(queue, "NotAgreement");
    });
  });
});

// Regression tests for the issue #3 dispute-clock loop and the issue #4
// settleByTimeout / ReviewQueue coupling.
//
// Placement: drop this file into the repo at test/DisputeClockRegression.test.js
// (it uses the existing test/helpers.js). MarkFailingQueue.sol goes to
// contracts/test/ (needed by the last test only).
//
// Status enum (FreelanceEscrow): AwaitingDeposit 0, Funded 1, Accepted 2,
// Delivered 3, Disputed 4, Escalated 5, Released 6, Refunded 7, Resolved 8,
// Cancelled 9, TimedOut 10.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { DAY, ETH, feeOf, netOf, deployStack, newEscrow, fundEscrow, withdrawCredit } = require("./helpers");

const HOUR = 3600;
const STATUS = { Delivered: 3, Disputed: 4, Escalated: 5, Released: 6, TimedOut: 10 };

async function deliveredEscrow(stack, opts) {
  const e = await newEscrow(stack, opts);
  await fundEscrow(stack, e);
  await e.escrow.connect(stack.freelancer).accept();
  await e.escrow.connect(stack.freelancer).markDelivered();
  return e;
}

describe("issue #3 regression: dispute loop must not defeat claimAfterReview", function () {
  it("in-window dispute cycles never move deliveredAt; post-maturity raises revert TooLate; claim matures on schedule", async function () {
    const stack = await deployStack();
    const { client, freelancer, treasury, custodian } = stack;
    const e = await deliveredEscrow(stack, { reviewPeriod: HOUR, disputeWindow: HOUR });
    const escrowAddr = await e.escrow.getAddress();
    const deliveredAt = await e.escrow.deliveredAt();

    // Segment A: three raise/withdraw cycles fully inside the 1-hour review
    // window (+10, +20, +30 minutes after delivery). Every raise succeeds,
    // and the delivery timestamp never moves — the hunk 1 fix: the clock is
    // written once, at delivery, so the loop cannot push the claim out.
    for (let i = 0; i < 3; i++) {
      await time.increase(10 * 60);
      await e.escrow.connect(client).raiseDispute();
      expect(Number(await e.escrow.status())).to.equal(STATUS.Disputed);
      expect(await e.escrow.deliveredAt()).to.equal(deliveredAt);
      await e.escrow.connect(client).withdrawDispute();
      expect(Number(await e.escrow.status())).to.equal(STATUS.Delivered);
      expect(await e.escrow.deliveredAt()).to.equal(deliveredAt);
    }

    // Segment B: once the review period has fully run (~+61 minutes), the
    // attack is stopped by the hunk 2 guard — a fresh dispute can no longer
    // be opened against a matured claim. The TooLate revert IS the expected
    // result here, not a failure.
    await time.increase(31 * 60);
    await expect(e.escrow.connect(client).raiseDispute())
      .to.be.revertedWithCustomError(e.escrow, "TooLate");
    expect(Number(await e.escrow.status())).to.equal(STATUS.Delivered);
    expect(await e.escrow.deliveredAt()).to.equal(deliveredAt);

    // Segment C: the matured claim executes on the original schedule and
    // pays out on the established path (99% freelancer / 1% treasury fee).
    // Before the fix, the segment A loop alone made every claim revert
    // TooEarly, forever.
    await e.escrow.connect(freelancer).claimAfterReview();
    expect(Number(await e.escrow.status())).to.equal(STATUS.Released);
    expect(await e.escrow.deliveredAt()).to.equal(deliveredAt);
    expect(await custodian.claimable(freelancer.address, ETH)).to.equal(netOf(e.amount));
    expect(await custodian.claimable(treasury.address, ETH)).to.equal(feeOf(e.amount));
    expect(await custodian.held(escrowAddr)).to.equal(0n);
    await withdrawCredit(custodian, freelancer, netOf(e.amount));
  });

  it("raiseDispute reverts TooLate once the review period has fully run", async function () {
    const stack = await deployStack();
    const { client, freelancer } = stack;
    const e = await deliveredEscrow(stack, { reviewPeriod: HOUR, disputeWindow: HOUR });

    await time.increase(HOUR + 60);
    await expect(e.escrow.connect(client).raiseDispute())
      .to.be.revertedWithCustomError(e.escrow, "TooLate");
    // The matured claim itself still works.
    await e.escrow.connect(freelancer).claimAfterReview();
    expect(Number(await e.escrow.status())).to.equal(STATUS.Released);
  });

  it("raiseDispute still works just before the review period expires", async function () {
    const stack = await deployStack();
    const { client, freelancer } = stack;
    const e = await deliveredEscrow(stack, { reviewPeriod: HOUR, disputeWindow: HOUR });

    await time.increase(HOUR - 300); // 5 minutes before maturity
    await e.escrow.connect(client).raiseDispute();
    expect(Number(await e.escrow.status())).to.equal(STATUS.Disputed);
    await e.escrow.connect(client).withdrawDispute();
    await time.increase(600); // now past maturity
    await e.escrow.connect(freelancer).claimAfterReview();
    expect(Number(await e.escrow.status())).to.equal(STATUS.Released);
  });

  it("the maturity guard does not affect disputes raised from Accepted (no delivery yet)", async function () {
    const stack = await deployStack();
    const { client } = stack;
    const e = await newEscrow(stack, { reviewPeriod: HOUR, disputeWindow: HOUR });
    await fundEscrow(stack, e);
    await e.escrow.connect(stack.freelancer).accept();
    await time.increase(10 * DAY); // far beyond any review period — but nothing delivered
    await e.escrow.connect(client).raiseDispute();
    expect(Number(await e.escrow.status())).to.equal(STATUS.Disputed);
  });

  it("control: undisturbed delivery -> claim flow is unchanged (net of 1% fee)", async function () {
    const stack = await deployStack();
    const { freelancer, treasury, custodian } = stack;
    const e = await deliveredEscrow(stack, {}); // defaults: reviewPeriod 3 days
    await time.increase(3 * DAY);
    await e.escrow.connect(freelancer).claimAfterReview();
    expect(await custodian.claimable(freelancer.address, ETH)).to.equal(netOf(e.amount));
    expect(await custodian.claimable(treasury.address, ETH)).to.equal(feeOf(e.amount));
    await withdrawCredit(custodian, freelancer, netOf(e.amount));
  });

  it("a genuine dispute raised in time still defaults to the payer if the reviewer stays silent", async function () {
    const stack = await deployStack();
    const { client, freelancer, custodian } = stack;
    const e = await deliveredEscrow(stack, { reviewPeriod: HOUR, disputeWindow: HOUR });
    await e.escrow.connect(freelancer).raiseDispute();
    await e.escrow.connect(freelancer).escalate();
    expect(Number(await e.escrow.status())).to.equal(STATUS.Escalated);
    await time.increase(30 * DAY + 60); // REVIEW_WINDOW
    await e.escrow.connect(client).settleByTimeout();
    expect(Number(await e.escrow.status())).to.equal(STATUS.TimedOut);
    expect(await custodian.claimable(client.address, ETH)).to.equal(e.amount); // refunds are fee-free
    expect(await custodian.claimable(freelancer.address, ETH)).to.equal(0n);
  });
});

describe("issue #4 regression (commit 2): settleByTimeout must not depend on the ReviewQueue", function () {
  async function directEscrow(stack, queueAddress) {
    const { client, freelancer, treasury, custodian } = stack;
    const amount = ethers.parseEther("1");
    const deadline = (await time.latest()) + 14 * DAY;
    const escrow = await (await ethers.getContractFactory("FreelanceEscrow")).deploy(
      client.address, freelancer.address, ethers.ZeroAddress, ethers.ZeroAddress,
      amount, deadline, HOUR, HOUR, "direct",
      await custodian.getAddress(), queueAddress, treasury.address
    );
    await custodian.connect(client).deposit(await escrow.getAddress(), { value: amount });
    await escrow.connect(freelancer).accept();
    await escrow.connect(freelancer).markDelivered();
    return { escrow, amount };
  }

  it("directly deployed escrow: timeout refund succeeds even though the queue rejects it", async function () {
    const stack = await deployStack();
    const { client, custodian, queue } = stack;
    // Wired to the factory's ReviewQueue, but NOT factory-registered:
    // queue.open() reverts NotAgreement for this escrow. Before commit 2,
    // settleByTimeout reverted as a whole and the principal stayed locked.
    const { escrow, amount } = await directEscrow(stack, await queue.getAddress());

    await escrow.connect(client).raiseDispute();
    // Escalation is intentionally unchanged: it reverts atomically and the
    // dispute simply stays open (no money moves, nothing can get stuck).
    await expect(escrow.connect(stack.freelancer).escalate())
      .to.be.revertedWithCustomError(queue, "NotAgreement");

    await time.increase(HOUR + 60); // dispute window over
    await escrow.connect(client).settleByTimeout(); // anyone could call this
    expect(Number(await escrow.status())).to.equal(STATUS.TimedOut);
    expect(await custodian.claimable(client.address, ETH)).to.equal(amount);
    expect(await custodian.held(await escrow.getAddress())).to.equal(0n);
    expect(await escrow.reviewCaseId()).to.equal(0n); // no case could be opened
  });

  it("escalated case: a failing markTimedOut cannot roll back the refund", async function () {
    const stack = await deployStack();
    const { client, custodian } = stack;
    // Stub queue whose open() succeeds but markTimedOut() always reverts.
    const stub = await (await ethers.getContractFactory("MarkFailingQueue")).deploy();
    const { escrow, amount } = await directEscrow(stack, await stub.getAddress());

    await escrow.connect(client).raiseDispute();
    await escrow.connect(client).escalate();
    expect(Number(await escrow.status())).to.equal(STATUS.Escalated);
    await time.increase(30 * DAY + 60); // REVIEW_WINDOW
    await escrow.connect(client).settleByTimeout();
    expect(Number(await escrow.status())).to.equal(STATUS.TimedOut);
    expect(await custodian.claimable(client.address, ETH)).to.equal(amount);
    expect(await custodian.held(await escrow.getAddress())).to.equal(0n);
  });
});

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { DAY, ETH, deployStack, newEscrow, fundEscrow, withdrawCredit, feeOf, netOf } = require("./helpers");

describe("Security regressions: dispute lifecycle bounds and TDP compliance integrity", function () {
  async function escrowFixture() {
    const s = await deployStack();
    const e = await newEscrow(s, { disputeWindow: 14 * DAY, reviewPeriod: 3 * DAY, deadlineLead: 7 * DAY });
    await fundEscrow(s, e);
    await e.escrow.connect(s.freelancer).accept();
    return { ...s, ...e };
  }

  it("blocks raiseDispute in Accepted after delivery deadline so non-delivering freelancer cannot stall refundAfterDeadline", async function () {
    const f = await loadFixture(escrowFixture);
    await time.increaseTo(f.deadline + 1);
    await expect(f.escrow.connect(f.freelancer).raiseDispute()).to.be.revertedWithCustomError(f.escrow, "TooLate");
    await expect(f.escrow.connect(f.client).raiseDispute()).to.be.revertedWithCustomError(f.escrow, "TooLate");
    await f.escrow.connect(f.client).refundAfterDeadline();
    await withdrawCredit(f.custodian, f.client, f.amount);
  });

  it("blocks raiseDispute in Delivered once reviewPeriod has elapsed so client cannot stall claimAfterReview", async function () {
    const f = await loadFixture(escrowFixture);
    await f.escrow.connect(f.freelancer).markDelivered();
    await time.increase(3 * DAY);
    await expect(f.escrow.connect(f.client).raiseDispute()).to.be.revertedWithCustomError(f.escrow, "TooLate");
    await f.escrow.connect(f.freelancer).claimAfterReview();
    await withdrawCredit(f.custodian, f.freelancer, netOf(f.amount));
    await withdrawCredit(f.custodian, f.treasury, feeOf(f.amount));
  });

  it("blocks withdrawDispute after disputeDeadline and prevents raise/withdraw looping", async function () {
    const f = await loadFixture(escrowFixture);
    await f.escrow.connect(f.freelancer).raiseDispute();
    await time.increase(14 * DAY + 1);
    await expect(f.escrow.connect(f.freelancer).withdrawDispute()).to.be.revertedWithCustomError(f.escrow, "TooLate");
    await f.escrow.connect(f.stranger).settleByTimeout();
    await withdrawCredit(f.custodian, f.client, f.amount);

    // Same party cannot loop raiseDispute -> withdrawDispute -> raiseDispute even within window
    const g = await escrowFixture();
    await g.escrow.connect(g.freelancer).markDelivered();
    await g.escrow.connect(g.client).raiseDispute();
    await time.increase(DAY);
    await g.escrow.connect(g.client).withdrawDispute();
    await expect(g.escrow.connect(g.client).raiseDispute()).to.be.revertedWithCustomError(g.escrow, "NotAllowed");
    // Client withdrawing does not reset deliveredAt: freelancer can claim once original reviewPeriod passes
    await time.increase(2 * DAY);
    await g.escrow.connect(g.freelancer).claimAfterReview();
    await withdrawCredit(g.custodian, g.freelancer, netOf(g.amount));
  });

  it("blocks acceptSettlement after disputeDeadline so expired offers cannot override settleByTimeout", async function () {
    const f = await loadFixture(escrowFixture);
    await f.escrow.connect(f.freelancer).markDelivered();
    await f.escrow.connect(f.client).raiseDispute();
    const offer = (f.amount * 80n) / 100n;
    await f.escrow.connect(f.client).proposeSettlement(offer);

    await time.increase(14 * DAY + 1);
    await expect(f.escrow.connect(f.freelancer).acceptSettlement(offer)).to.be.revertedWithCustomError(f.escrow, "TooLate");
    await f.escrow.connect(f.stranger).settleByTimeout();
    await withdrawCredit(f.custodian, f.client, f.amount);
  });

  it("clears settlementToFreelancer on withdrawDispute", async function () {
    const f = await loadFixture(escrowFixture);
    await f.escrow.connect(f.freelancer).markDelivered();
    await f.escrow.connect(f.client).raiseDispute();
    await f.escrow.connect(f.client).proposeSettlement(f.amount / 2n);
    await f.escrow.connect(f.client).withdrawDispute();
    expect(await f.escrow.settlementToFreelancer()).to.equal(0n);
  });

  it("prevents overdue landlord from resetting statutory TDP deadline via confirmDepositReceived", async function () {
    const s = await deployStack();
    const firstDue = (await time.latest()) + 7 * DAY;
    await s.factory.connect(s.client).createRentalAgreement(
      s.freelancer.address, ETH, ethers.parseEther("2"), ethers.parseEther("1"), firstDue, 30 * DAY, 3, 0, "Flat 2"
    );
    const [entry] = await s.factory.agreementsOf(s.freelancer.address);
    const rental = await ethers.getContractAt("RentalAgreement", entry.agreement);

    await rental.connect(s.freelancer).sign();
    const signedAt = await rental.signedAt();

    // Cannot push deadline past signedAt even while still Pending
    await time.increase(5 * DAY);
    await expect(rental.connect(s.client).confirmDepositReceived(signedAt + BigInt(DAY)))
      .to.be.revertedWithCustomError(rental, "BadParams");

    // Once Overdue, confirmDepositReceived is rejected and recordProtection remains flagged late
    await time.increase(30 * DAY);
    expect(await rental.protectionState()).to.equal(4n); // Overdue
    await expect(rental.connect(s.client).confirmDepositReceived(signedAt - BigInt(DAY)))
      .to.be.revertedWithCustomError(rental, "BadStatus");
    await expect(rental.connect(s.client).recordProtection(1, "DPS-LATE"))
      .to.emit(rental, "DepositProtected")
      .withArgs(1, "DPS-LATE", (v) => v > 0n, true);
    expect(await rental.protectionState()).to.equal(6n); // ProtectedLate
  });
});

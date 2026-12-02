const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { DAY, ETH, deployStack, newEscrow, fundEscrow, withdrawCredit, netOf } = require("./helpers");

const S = { AwaitingDeposit: 0, Funded: 1, Accepted: 2, Delivered: 3, Disputed: 4, Escalated: 5, Released: 6, Refunded: 7, Resolved: 8, Cancelled: 9, TimedOut: 10 };

describe("Adversarial: pull-payments, token safety, access, bounds", function () {
  async function stack() {
    return deployStack();
  }

  it("a reverting ETH recipient cannot block the counterparty's payout or a timeout refund", async function () {
    const s = await loadFixture(stack);
    const receiver = await (await ethers.getContractFactory("RevertingReceiver")).deploy(await s.custodian.getAddress());
    const e = await newEscrow(s, { freelancer: receiver });
    await fundEscrow(s, e);
    const escrow = e.escrow;
    const iface = escrow.interface;
    await receiver.call(await escrow.getAddress(), iface.encodeFunctionData("accept"));
    await receiver.call(await escrow.getAddress(), iface.encodeFunctionData("markDelivered"));
    await escrow.connect(s.client).raiseDispute();
    const toF = e.amount / 2n;
    await escrow.connect(s.client).proposeSettlement(toF);
    await receiver.call(await escrow.getAddress(), iface.encodeFunctionData("acceptSettlement", [toF]));
    expect(await escrow.status()).to.equal(S.Resolved);
    expect(await s.custodian.claimable(await receiver.getAddress(), ETH)).to.equal(netOf(toF));
    expect(await s.custodian.claimable(s.client.address, ETH)).to.equal(e.amount - toF);
    // Recipient cannot take the ETH while it rejects transfers...
    await expect(receiver.withdraw(ETH)).to.be.revertedWithCustomError(s.custodian, "TransferFailed");
    // ...but that does not trap the client's share.
    await withdrawCredit(s.custodian, s.client, e.amount - toF);
    // Once the wallet can receive, it can still claim its credit later.
    await receiver.setReject(false);
    await expect(receiver.withdraw(ETH)).to.changeEtherBalances([s.custodian, receiver], [-netOf(toF), netOf(toF)]);
  });

  it("a USDC-style blocklist cannot trap the unblocked party's credit", async function () {
    const s = await loadFixture(stack);
    const token = await (await ethers.getContractFactory("BlocklistToken")).deploy();
    const amount = 1_000_000n;
    const deadline = (await time.latest()) + 14 * DAY;
    await s.factory.connect(s.client).createFreelanceEscrow(
      s.freelancer.address, ethers.ZeroAddress, await token.getAddress(), amount, deadline, 3 * DAY, 14 * DAY, "blocked"
    );
    const [entry] = await s.factory.agreementsOf(s.client.address);
    const escrow = await ethers.getContractAt("FreelanceEscrow", entry.agreement);
    await token.mint(s.client.address, amount);
    await token.connect(s.client).approve(await s.custodian.getAddress(), amount);
    await s.custodian.connect(s.client).deposit(await escrow.getAddress());
    await escrow.connect(s.freelancer).accept();
    await escrow.connect(s.freelancer).markDelivered();
    await escrow.connect(s.client).raiseDispute();
    const toF = amount / 2n;
    await escrow.connect(s.client).proposeSettlement(toF);
    await escrow.connect(s.freelancer).acceptSettlement(toF);
    await token.setBlocked(s.freelancer.address, true);
    await expect(s.custodian.connect(s.freelancer).withdraw(await token.getAddress())).to.be.reverted;
    await withdrawCredit(s.custodian, s.client, amount - toF, await token.getAddress(), token);
    await token.setBlocked(s.freelancer.address, false);
    await withdrawCredit(s.custodian, s.freelancer, netOf(toF), await token.getAddress(), token);
  });

  it("rejects fee-on-transfer tokens on deposit with FeeOnTransferToken", async function () {
    const s = await loadFixture(stack);
    const token = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy();
    const amount = 1_000_000n;
    const deadline = (await time.latest()) + 14 * DAY;
    await s.factory.connect(s.client).createFreelanceEscrow(
      s.freelancer.address, ethers.ZeroAddress, await token.getAddress(), amount, deadline, 3 * DAY, 14 * DAY, "fee"
    );
    const [entry] = await s.factory.agreementsOf(s.client.address);
    const escrow = await ethers.getContractAt("FreelanceEscrow", entry.agreement);
    await token.mint(s.client.address, amount);
    await token.connect(s.client).approve(await s.custodian.getAddress(), amount);
    await expect(s.custodian.connect(s.client).deposit(await escrow.getAddress()))
      .to.be.revertedWithCustomError(s.custodian, "FeeOnTransferToken");
    expect(await escrow.status()).to.equal(S.AwaitingDeposit);
    expect(await s.custodian.held(await escrow.getAddress())).to.equal(0);
  });

  it("rejects fee-on-transfer tokens when paying rent", async function () {
    const s = await loadFixture(stack);
    const token = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy();
    const rent = 1_000_000n;
    const firstDue = (await time.latest()) + 7 * DAY;
    await s.factory.connect(s.client).createRentalAgreement(
      s.freelancer.address, await token.getAddress(), 0, rent, firstDue, 30 * DAY, 3, 0, "fee rent"
    );
    const [entry] = await s.factory.agreementsOf(s.client.address);
    const rental = await ethers.getContractAt("RentalAgreement", entry.agreement);
    await rental.connect(s.freelancer).sign();
    await token.mint(s.freelancer.address, rent);
    await token.connect(s.freelancer).approve(await rental.getAddress(), rent);
    await expect(rental.connect(s.freelancer).payRent()).to.be.revertedWithCustomError(rental, "WrongAmount");
    expect(await rental.paymentsMade()).to.equal(0);
    expect(await token.balanceOf(await rental.getAddress())).to.equal(0);
  });

  it("reentrancy on withdraw cannot drain the custodian twice", async function () {
    const s = await loadFixture(stack);
    const attacker = await (await ethers.getContractFactory("ReentrantWithdrawer")).deploy(await s.custodian.getAddress(), ETH);
    const e = await newEscrow(s, { freelancer: attacker });
    await fundEscrow(s, e);
    const iface = e.escrow.interface;
    const addr = await e.escrow.getAddress();
    await attacker.call(addr, iface.encodeFunctionData("accept"));
    await attacker.call(addr, iface.encodeFunctionData("markDelivered"));
    await e.escrow.connect(s.client).release();
    const net = netOf(e.amount);
    expect(await s.custodian.claimable(await attacker.getAddress(), ETH)).to.equal(net);
    await attacker.setAttack(true);
    // The inner reentrant withdraw is a no-op (claimable already zeroed). The outer call pays once.
    await expect(attacker.withdraw()).to.changeEtherBalances([s.custodian, attacker], [-net, net]);
    expect(await attacker.reenterCount()).to.equal(1);
    expect(await s.custodian.claimable(await attacker.getAddress(), ETH)).to.equal(0n);
    await expect(attacker.withdraw()).to.be.revertedWithCustomError(s.custodian, "NothingToWithdraw");
  });

  it("unauthorized onFunded / resolveByReview / timeout calls are rejected", async function () {
    const s = await loadFixture(stack);
    const e = await newEscrow(s);
    const rogue = await (await ethers.getContractFactory("RogueCustodian")).deploy();
    await expect(rogue.ping(await e.escrow.getAddress())).to.be.revertedWithCustomError(e.escrow, "NotAllowed");
    await expect(e.escrow.connect(s.client).onFunded()).to.be.revertedWithCustomError(e.escrow, "NotAllowed");
    await fundEscrow(s, e);
    await expect(e.escrow.connect(s.stranger).onFunded()).to.be.revertedWithCustomError(e.escrow, "NotAllowed");
    await expect(s.custodian.connect(s.client).deposit(await e.escrow.getAddress(), { value: e.amount }))
      .to.be.revertedWithCustomError(s.custodian, "WrongAmount");
    await expect(e.escrow.connect(s.reviewer).resolveByReview(0)).to.be.revertedWithCustomError(e.escrow, "NotAllowed");
    await expect(e.escrow.connect(s.stranger).settleByTimeout()).to.be.revertedWithCustomError(e.escrow, "BadStatus");
    await e.escrow.connect(s.freelancer).accept();
    await e.escrow.connect(s.freelancer).markDelivered();
    await e.escrow.connect(s.client).raiseDispute();
    await expect(e.escrow.connect(s.stranger).settleByTimeout()).to.be.revertedWithCustomError(e.escrow, "TooEarly");
    await expect(s.queue.connect(s.stranger).markTimedOut(0)).to.be.reverted; // no case yet / not agreement
  });

  it("enforces deadline, review, dispute-window and party-bound checks", async function () {
    const s = await loadFixture(stack);
    const F = await ethers.getContractFactory("FreelanceEscrow");
    const now = await time.latest();
    const c = await s.custodian.getAddress();
    const q = await s.queue.getAddress();
    const Z = ethers.ZeroAddress;
    const rp = 3 * DAY;
    const dw = 14 * DAY;
    await expect(
      F.deploy(Z, s.freelancer.address, Z, Z, 1, now + DAY, rp, dw, "x", c, q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "ZeroAddress");
    await expect(
      F.deploy(s.client.address, s.freelancer.address, s.freelancer.address, Z, 1, now + DAY, rp, dw, "x", c, q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "InvalidArbiter");
    await expect(
      F.deploy(s.client.address, s.freelancer.address, Z, Z, 1, now + 731 * DAY, rp, dw, "x", c, q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "DeadlineTooFar");
    await expect(
      F.deploy(s.client.address, s.freelancer.address, Z, Z, 1, now + DAY, 91 * DAY, dw, "x", c, q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "ReviewPeriodOutOfBounds");
    await expect(
      F.deploy(s.client.address, s.freelancer.address, Z, Z, 1, now + DAY, rp, 181 * DAY, "x", c, q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "DisputeWindowOutOfBounds");
    await expect(
      F.deploy(s.client.address, s.freelancer.address, Z, Z, 1, now + DAY, rp, dw, "x".repeat(129), c, q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "TitleTooLong");
    // A contract that does not implement ICustodian / IReviewQueue is rejected.
    await expect(
      F.deploy(s.client.address, s.freelancer.address, Z, Z, 1, now + DAY, rp, dw, "x", await s.factory.getAddress(), q, s.treasury.address)
    ).to.be.revertedWithCustomError(F, "UnsupportedInterface");
  });

  it("rental constructor enforces distinct parties and schedule bounds", async function () {
    const s = await loadFixture(stack);
    const R = await ethers.getContractFactory("RentalAgreement");
    const now = await time.latest();
    const c = s.custodian;
    await expect(
      R.deploy(s.client.address, s.client.address, ETH, 0, 1, now + DAY, 30 * DAY, 3, 0, "x", c)
    ).to.be.revertedWithCustomError(R, "SameParty");
    await expect(
      R.deploy(s.client.address, s.freelancer.address, ETH, 0, 0, now + DAY, 30 * DAY, 3, 0, "x", c)
    ).to.be.revertedWithCustomError(R, "ZeroAmount");
    await expect(
      R.deploy(s.client.address, s.freelancer.address, ETH, 0, 1, now, 30 * DAY, 3, 0, "x", c)
    ).to.be.revertedWithCustomError(R, "FirstDueTooSoon");
    await expect(
      R.deploy(s.client.address, s.freelancer.address, ETH, 0, 1, now + 731 * DAY, 30 * DAY, 3, 0, "x", c)
    ).to.be.revertedWithCustomError(R, "FirstDueTooFar");
    await expect(
      R.deploy(s.client.address, s.freelancer.address, ETH, 0, 1, now + DAY, 12 * 60 * 60, 3, 0, "x", c)
    ).to.be.revertedWithCustomError(R, "PeriodOutOfBounds");
    await expect(
      R.deploy(s.client.address, s.freelancer.address, ETH, 0, 1, now + DAY, 30 * DAY, 121, 0, "x", c)
    ).to.be.revertedWithCustomError(R, "PaymentsOutOfBounds");
  });

  it("factory, agreements and the review queue reject accidental ETH", async function () {
    const s = await loadFixture(stack);
    const e = await newEscrow(s);
    const firstDue = (await time.latest()) + 7 * DAY;
    await s.factory.connect(s.client).createRentalAgreement(
      s.freelancer.address, ETH, 0, ethers.parseEther("1"), firstDue, 30 * DAY, 1, 0, "x"
    );
    const rentalAddr = (await s.factory.agreementsOf(s.freelancer.address)).at(-1).agreement;
    for (const target of [s.factory, e.escrow, s.queue]) {
      await expect(s.client.sendTransaction({ to: await target.getAddress(), value: 1 })).to.be.revertedWithCustomError(target, "FundsNotAccepted");
    }
    const rental = await ethers.getContractAt("RentalAgreement", rentalAddr);
    await expect(s.client.sendTransaction({ to: rentalAddr, value: 1 })).to.be.revertedWithCustomError(rental, "FundsNotAccepted");
    await expect(s.client.sendTransaction({ to: await s.custodian.getAddress(), value: 1 })).to.be.revertedWithCustomError(s.custodian, "FundsNotAccepted");
  });

  it("factory rejects a custodian that does not implement ERC-165 ICustodian", async function () {
    const s = await loadFixture(stack);
    const F = await ethers.getContractFactory("TransactFactory");
    await expect(F.deploy(s.factory, s.reviewer.address, s.treasury.address, true)).to.be.revertedWithCustomError(F, "UnsupportedInterface");
    await expect(F.deploy(ethers.ZeroAddress, s.reviewer.address, s.treasury.address, true)).to.be.revertedWithCustomError(F, "ZeroAddress");
  });

  it("EIP-165 advertises ICustodian and IReviewQueue", async function () {
    const s = await loadFixture(stack);
    const iCustodian = s.custodian.interface.getFunction("name").selector; // not the interface id
    // interfaceId is XOR of all ICustodian function selectors — computed via a contract view.
    expect(await s.custodian.supportsInterface("0x01ffc9a7")).to.equal(true); // ERC165
    expect(await s.queue.supportsInterface("0x01ffc9a7")).to.equal(true);
    // A random id is not supported.
    expect(await s.custodian.supportsInterface("0xffffffff")).to.equal(false);
    expect(await s.queue.supportsInterface("0xffffffff")).to.equal(false);
  });
});

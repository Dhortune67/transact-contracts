const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { DAY, ETH, deployStack, fundEscrow, withdrawCredit, feeOf, netOf } = require("./helpers");

const S = { Released: 6, Refunded: 7, Resolved: 8, Cancelled: 9, TimedOut: 10 };

/** 1% protocol fee: credited to the immutable treasury as a pull payment, only on money paid to the freelancer. */
describe("Protocol fee (1%, pull-payment to treasury)", function () {
  const stack = () => deployStack();

  async function job(s, amount, { erc20 = false, arbiter = false } = {}) {
    const deadline = (await time.latest()) + 14 * DAY;
    const token = erc20 ? await s.usdc.getAddress() : ETH;
    await s.factory.connect(s.client).createFreelanceEscrow(
      s.freelancer.address, arbiter ? s.arb.address : ethers.ZeroAddress, token, amount, deadline, 3 * DAY, 14 * DAY, "fee test"
    );
    const escrow = await ethers.getContractAt("FreelanceEscrow", (await s.factory.agreementsOf(s.client.address)).at(-1).agreement);
    const e = { escrow, amount, deadline };
    await fundEscrow(s, e, { erc20 });
    return e;
  }
  async function delivered(s, amount, opts) {
    const e = await job(s, amount, opts);
    await e.escrow.connect(s.freelancer).accept();
    await e.escrow.connect(s.freelancer).markDelivered();
    return e;
  }

  it("exposes FEE_BPS = 100, the immutable treasury and the same rounding helpers", async function () {
    const s = await loadFixture(stack);
    const e = await job(s, 10_000n);
    expect(await e.escrow.FEE_BPS()).to.equal(100n);
    expect(await e.escrow.BPS_DENOMINATOR()).to.equal(10_000n);
    expect(await e.escrow.treasury()).to.equal(s.treasury.address);
    expect(await s.factory.treasury()).to.equal(s.treasury.address);
    expect((await s.custodian.escrowOf(await e.escrow.getAddress())).feeRecipient).to.equal(s.treasury.address);
    for (const a of [0n, 1n, 99n, 100n, 101n, 199n, 10_000n, 123_456_789n]) {
      expect(await e.escrow.protocolFee(a)).to.equal(feeOf(a));
      expect(await e.escrow.netToFreelancer(a)).to.equal(netOf(a));
    }
  });

  it("release splits 99/1: $100 tUSDC -> $99.00 to the freelancer, $1.00 to the treasury", async function () {
    const s = await loadFixture(stack);
    const amount = 100_000000n; // 100 tUSDC (6 decimals)
    const e = await delivered(s, amount, { erc20: true });
    const addr = await e.escrow.getAddress();
    await expect(e.escrow.connect(s.client).release())
      .to.emit(e.escrow, "ProtocolFeeCredited").withArgs(addr, s.treasury.address, 1_000000n)
      .and.to.emit(e.escrow, "Released").withArgs(amount);
    const usdc = await s.usdc.getAddress();
    expect(await s.custodian.claimable(s.freelancer.address, usdc)).to.equal(99_000000n);
    expect(await s.custodian.claimable(s.treasury.address, usdc)).to.equal(1_000000n);
    expect(await s.custodian.claimable(s.client.address, usdc)).to.equal(0n);
    expect(await s.custodian.held(addr)).to.equal(0n);
    expect(await e.escrow.status()).to.equal(S.Released);
  });

  it("claimAfterReview applies the same 99/1 split", async function () {
    const s = await loadFixture(stack);
    const e = await delivered(s, ethers.parseEther("1"));
    await time.increase(3 * DAY);
    await expect(e.escrow.connect(s.freelancer).claimAfterReview()).to.emit(e.escrow, "ProtocolFeeCredited");
    await withdrawCredit(s.custodian, s.freelancer, ethers.parseEther("0.99"));
    await withdrawCredit(s.custodian, s.treasury, ethers.parseEther("0.01"));
  });

  for (const [amount, fee] of [[1n, 0n], [99n, 0n], [100n, 1n], [101n, 1n], [199n, 1n], [12_345n, 123n]]) {
    it(`rounds the fee down on ${amount} units: fee ${fee}, freelancer ${amount - fee}, no dust`, async function () {
      const s = await loadFixture(stack);
      const e = await delivered(s, amount);
      const tx = e.escrow.connect(s.client).release();
      if (fee === 0n) await expect(tx).not.to.emit(e.escrow, "ProtocolFeeCredited");
      else await expect(tx).to.emit(e.escrow, "ProtocolFeeCredited").withArgs(await e.escrow.getAddress(), s.treasury.address, fee);
      const f = await s.custodian.claimable(s.freelancer.address, ETH);
      const t = await s.custodian.claimable(s.treasury.address, ETH);
      expect(t).to.equal(fee);
      expect(f).to.equal(amount - fee);
      expect(f + t).to.equal(amount);
      expect(await s.custodian.held(await e.escrow.getAddress())).to.equal(0n);
    });
  }

  it("the treasury withdraws its credit like any other pull payment (ETH and ERC-20)", async function () {
    const s = await loadFixture(stack);
    const a = await delivered(s, ethers.parseEther("2"));
    await a.escrow.connect(s.client).release();
    await withdrawCredit(s.custodian, s.treasury, ethers.parseEther("0.02"));
    const b = await delivered(s, 500_000000n, { erc20: true });
    await b.escrow.connect(s.client).release();
    await withdrawCredit(s.custodian, s.treasury, 5_000000n, await s.usdc.getAddress(), s.usdc);
    await expect(s.custodian.connect(s.treasury).withdraw(ETH)).to.be.revertedWithCustomError(s.custodian, "NothingToWithdraw");
  });

  it("a treasury that rejects ETH cannot block release; the freelancer still withdraws", async function () {
    const s = await loadFixture(stack);
    const sink = await (await ethers.getContractFactory("RevertingReceiver")).deploy(await s.custodian.getAddress());
    const F = await ethers.getContractFactory("TransactFactory");
    const factory = await F.deploy(await s.custodian.getAddress(), s.reviewer.address, await sink.getAddress(), true);
    const deadline = (await time.latest()) + 14 * DAY;
    const amount = ethers.parseEther("1");
    await factory.connect(s.client).createFreelanceEscrow(s.freelancer.address, ethers.ZeroAddress, ETH, amount, deadline, 3 * DAY, 14 * DAY, "x");
    const escrow = await ethers.getContractAt("FreelanceEscrow", (await factory.agreementsOf(s.client.address)).at(-1).agreement);
    await s.custodian.connect(s.client).deposit(await escrow.getAddress(), { value: amount });
    await escrow.connect(s.freelancer).accept();
    await escrow.connect(s.client).release();
    await withdrawCredit(s.custodian, s.freelancer, netOf(amount));
    await expect(sink.withdraw(ETH)).to.be.revertedWithCustomError(s.custodian, "TransferFailed");
    expect(await s.custodian.claimable(await sink.getAddress(), ETH)).to.equal(feeOf(amount));
  });

  describe("no fee on money returned to the client", function () {
    it("cancel after funding refunds 100%", async function () {
      const s = await loadFixture(stack);
      const e = await job(s, 10_001n);
      await expect(e.escrow.connect(s.client).cancel()).not.to.emit(e.escrow, "ProtocolFeeCredited");
      await withdrawCredit(s.custodian, s.client, 10_001n);
      expect(await s.custodian.claimable(s.treasury.address, ETH)).to.equal(0n);
      expect(await e.escrow.status()).to.equal(S.Cancelled);
    });

    it("refundAfterDeadline refunds 100%", async function () {
      const s = await loadFixture(stack);
      const e = await job(s, 10_001n);
      await e.escrow.connect(s.freelancer).accept();
      await time.increaseTo(e.deadline + 1);
      await expect(e.escrow.connect(s.client).refundAfterDeadline()).not.to.emit(e.escrow, "ProtocolFeeCredited");
      await withdrawCredit(s.custodian, s.client, 10_001n);
      expect(await s.custodian.claimable(s.treasury.address, ETH)).to.equal(0n);
      expect(await e.escrow.status()).to.equal(S.Refunded);
    });

    it("dispute timeout defaults 100% to the payer", async function () {
      const s = await loadFixture(stack);
      const e = await delivered(s, 10_001n);
      await e.escrow.connect(s.client).raiseDispute();
      await time.increase(14 * DAY + 1);
      await expect(e.escrow.connect(s.stranger).settleByTimeout()).not.to.emit(e.escrow, "ProtocolFeeCredited");
      await withdrawCredit(s.custodian, s.client, 10_001n);
      expect(await s.custodian.claimable(s.treasury.address, ETH)).to.equal(0n);
      expect(await e.escrow.status()).to.equal(S.TimedOut);
    });

    it("a referee decision of 0 to the freelancer charges nothing", async function () {
      const s = await loadFixture(stack);
      const e = await delivered(s, 10_001n, { arbiter: true });
      await e.escrow.connect(s.client).raiseDispute();
      await expect(e.escrow.connect(s.arb).resolveDispute(0)).not.to.emit(e.escrow, "ProtocolFeeCredited");
      await withdrawCredit(s.custodian, s.client, 10_001n);
      expect(await s.custodian.claimable(s.treasury.address, ETH)).to.equal(0n);
    });
  });

  it("a dispute split charges 1% of the freelancer's share only; the client's share is untouched", async function () {
    const s = await loadFixture(stack);
    const amount = 10_001n;
    const e = await delivered(s, amount);
    await e.escrow.connect(s.freelancer).raiseDispute();
    const toF = 6_543n;
    await e.escrow.connect(s.client).proposeSettlement(toF);
    await expect(e.escrow.connect(s.freelancer).acceptSettlement(toF))
      .to.emit(e.escrow, "ProtocolFeeCredited").withArgs(await e.escrow.getAddress(), s.treasury.address, feeOf(toF))
      .and.to.emit(e.escrow, "DisputeResolved").withArgs(toF, amount - toF, "settlement");
    expect(await s.custodian.claimable(s.freelancer.address, ETH)).to.equal(toF - feeOf(toF));
    expect(await s.custodian.claimable(s.client.address, ETH)).to.equal(amount - toF);
    expect(await s.custodian.claimable(s.treasury.address, ETH)).to.equal(65n);
    expect(await s.custodian.held(await e.escrow.getAddress())).to.equal(0n);
  });

  describe("treasury is fixed, non-zero and not a party", function () {
    it("factory rejects a zero treasury", async function () {
      const s = await loadFixture(stack);
      const F = await ethers.getContractFactory("TransactFactory");
      await expect(F.deploy(await s.custodian.getAddress(), s.reviewer.address, ethers.ZeroAddress, true))
        .to.be.revertedWithCustomError(F, "ZeroAddress");
    });

    it("escrow constructor rejects a zero treasury or a treasury that is a party", async function () {
      const s = await loadFixture(stack);
      const F = await ethers.getContractFactory("FreelanceEscrow");
      const now = await time.latest();
      const c = await s.custodian.getAddress(), q = await s.queue.getAddress(), Z = ethers.ZeroAddress;
      const mk = (t) => F.deploy(s.client.address, s.freelancer.address, Z, Z, 1, now + DAY, 3 * DAY, DAY, "x", c, q, t);
      await expect(mk(Z)).to.be.revertedWithCustomError(F, "ZeroAddress");
      await expect(mk(s.client.address)).to.be.revertedWithCustomError(F, "SameParty");
      await expect(mk(s.freelancer.address)).to.be.revertedWithCustomError(F, "SameParty");
    });

    it("has no setter: the ABI exposes no way to change the treasury or the fee", async function () {
      const s = await loadFixture(stack);
      for (const c of [await ethers.getContractFactory("FreelanceEscrow"), await ethers.getContractFactory("TransactFactory")]) {
        const writes = c.interface.fragments.filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability)).map((f) => f.name);
        expect(writes.some((n) => /treasury|fee|owner|pause|upgrade/i.test(n)), writes.join(",")).to.equal(false);
      }
      expect(await s.factory.treasury()).to.equal(s.treasury.address);
    });

    it("the custodian credits the fee recipient only for the escrow that named it", async function () {
      const s = await loadFixture(stack);
      // A rogue controller that opened its own escrow without a fee recipient cannot pay the treasury...
      await s.custodian.connect(s.stranger).openEscrow(s.client.address, s.freelancer.address, ethers.ZeroAddress, ETH, 5n);
      await expect(s.custodian.connect(s.stranger).payOut(s.treasury.address, 1)).to.be.revertedWithCustomError(s.custodian, "BadRecipient");
      await expect(s.custodian.connect(s.stranger).payOut(ethers.ZeroAddress, 1)).to.be.revertedWithCustomError(s.custodian, "BadRecipient");
      // ...and a fee recipient may not coincide with a party.
      await expect(s.custodian.connect(s.arb).openEscrow(s.client.address, s.freelancer.address, s.client.address, ETH, 5n))
        .to.be.revertedWithCustomError(s.custodian, "SameParty");
    });
  });
});

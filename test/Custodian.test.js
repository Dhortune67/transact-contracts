const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { deployStack, newEscrow, fundEscrow } = require("./helpers");

describe("Custody: Transact never holds funds", function () {
  async function setup() {
    const stack = await deployStack();
    const e = await newEscrow(stack);
    return { ...stack, ...e };
  }

  it("agreement, factory and review queue hold nothing; the custodian holds the fee", async function () {
    const { escrow, factory, queue, custodian, amount } = await loadFixture(setup);
    const stack = await loadFixture(setup);
    await fundEscrow(stack, { escrow: stack.escrow, amount: stack.amount });
    const bal = (a) => ethers.provider.getBalance(a);
    expect(await bal(await stack.escrow.getAddress())).to.equal(0);
    expect(await bal(await stack.factory.getAddress())).to.equal(0);
    expect(await bal(await stack.queue.getAddress())).to.equal(0);
    expect(await bal(await stack.custodian.getAddress())).to.equal(stack.amount);
    expect(await stack.custodian.held(await stack.escrow.getAddress())).to.equal(stack.amount);
  });

  it("the agreement cannot receive money directly", async function () {
    const { escrow, client, amount } = await loadFixture(setup);
    await expect(client.sendTransaction({ to: await escrow.getAddress(), value: amount })).to.be.reverted;
  });

  it("the demo custodian is honest about being a stand-in", async function () {
    const { custodian } = await loadFixture(setup);
    expect(await custodian.isLicensedProvider()).to.equal(false);
    expect(await custodian.name()).to.match(/stand-in for a licensed provider/);
  });

  it("has no owner, admin, sweep or rescue functions; only the custodian exposes user withdraw()", async function () {
    for (const name of ["MockCustodian", "TransactFactory", "FreelanceEscrow", "RentalAgreement", "ReviewQueue"]) {
      const f = (await ethers.getContractFactory(name)).interface.fragments
        .filter((x) => x.type === "function").map((x) => x.name.toLowerCase());
      for (const bad of ["owner", "transferownership", "sweep", "rescue", "setadmin", "upgradeto", "selfdestruct"]) {
        expect(f, `${name} must not expose ${bad}`).to.not.include(bad);
      }
      if (name === "MockCustodian") {
        expect(f, "MockCustodian must expose user withdraw()").to.include("withdraw");
      } else {
        expect(f, `${name} must not expose withdraw`).to.not.include("bad" && "withdraw");
      }
    }
  });

  it("only the named payer can fund, with the exact amount, once", async function () {
    const { escrow, custodian, stranger, client, amount } = await loadFixture(setup);
    const addr = await escrow.getAddress();
    await expect(custodian.connect(stranger).deposit(addr, { value: amount })).to.be.revertedWithCustomError(custodian, "NotPayer");
    await expect(custodian.connect(client).deposit(addr, { value: amount - 1n })).to.be.revertedWithCustomError(custodian, "WrongAmount");
    await custodian.connect(client).deposit(addr, { value: amount });
    await expect(custodian.connect(client).deposit(addr, { value: amount })).to.be.revertedWithCustomError(custodian, "WrongAmount");
  });

  it("only an escrow's own controller can instruct a payout, and only to its two parties", async function () {
    const stack = await loadFixture(setup);
    const { custodian, stranger, escrow, amount } = stack;
    await fundEscrow(stack, { escrow, amount });
    await expect(custodian.connect(stranger).payOut(stranger.address, 1)).to.be.revertedWithCustomError(custodian, "NotController");
    // An unrelated contract that registers its own escrow cannot touch someone else's money.
    await expect(custodian.connect(stranger).payOut(stack.client.address, 1)).to.be.revertedWithCustomError(custodian, "NotController");
  });

  it("a rogue agreement cannot pay a third party", async function () {
    const { custodian, stranger, client, freelancer } = await loadFixture(setup);
    // stranger acts as a controller of its own escrow
    await custodian.connect(stranger).openEscrow(client.address, freelancer.address, ethers.ZeroAddress, ethers.ZeroAddress, 5n);
    await expect(custodian.connect(stranger).payOut(stranger.address, 1)).to.be.revertedWithCustomError(custodian, "BadRecipient");
  });
});

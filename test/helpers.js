const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const DAY = 24 * 60 * 60;
const ETH = ethers.ZeroAddress;

async function deployStack({ demoMode = true } = {}) {
  const [client, freelancer, reviewer, stranger, arb, treasury] = await ethers.getSigners();
  const custodian = await (await ethers.getContractFactory("MockCustodian")).deploy();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const factory = await (await ethers.getContractFactory("TransactFactory")).deploy(await custodian.getAddress(), reviewer.address, treasury.address, demoMode);
  const queue = await ethers.getContractAt("ReviewQueue", await factory.reviewQueue());
  return { client, freelancer, reviewer, stranger, arb, treasury, custodian, usdc, factory, queue };
}

/** Creates a FreelanceEscrow through the factory. Returns the contract handle. */
async function newEscrow(stack, { arbiter = false, erc20 = false, disputeWindow = 14 * DAY, reviewPeriod = 3 * DAY, deadlineLead = 14 * DAY, title = "Logo design", freelancer: customFreelancer } = {}) {
  const { client, freelancer, arb, factory, usdc } = stack;
  const payee = customFreelancer ?? freelancer;
  const payeeAddr = typeof payee === "string" ? payee : (payee.address || await payee.getAddress());
  const amount = erc20 ? 500_000000n : ethers.parseEther("1");
  const deadline = (await time.latest()) + deadlineLead;
  await factory.connect(client).createFreelanceEscrow(
    payeeAddr,
    arbiter ? arb.address : ethers.ZeroAddress,
    erc20 ? await usdc.getAddress() : ethers.ZeroAddress, amount, deadline, reviewPeriod, disputeWindow, title
  );
  const list = await factory.agreementsOf(client.address);
  const escrow = await ethers.getContractAt("FreelanceEscrow", list[list.length - 1].agreement);
  return { escrow, amount, deadline };
}

/** Client funds the escrow directly with the custodian. */
async function fundEscrow(stack, e, { erc20 = false } = {}) {
  const { client, custodian, usdc } = stack;
  const addr = await e.escrow.getAddress();
  if (erc20) {
    await usdc.mint(client.address, e.amount);
    await usdc.connect(client).approve(await custodian.getAddress(), e.amount);
    return custodian.connect(client).deposit(addr);
  }
  return custodian.connect(client).deposit(addr, { value: e.amount });
}

/** Pull a claimable credit out of the custodian and assert the balance movement. */
async function withdrawCredit(custodian, account, amount, token = ETH, erc20) {
  expect(await custodian.claimable(account.address, token)).to.equal(amount);
  if (amount === 0n) return;
  if (token === ETH) {
    await expect(custodian.connect(account).withdraw(ETH)).to.changeEtherBalances([custodian, account], [-amount, amount]);
  } else {
    const before = await erc20.balanceOf(account.address);
    await custodian.connect(account).withdraw(token);
    expect(await erc20.balanceOf(account.address)).to.equal(before + amount);
  }
  expect(await custodian.claimable(account.address, token)).to.equal(0n);
}

/** Protocol fee, same rounding as the contract: floor(gross * 100 / 10000). */
const FEE_BPS = 100n;
const feeOf = (gross) => (gross * FEE_BPS) / 10000n;
const netOf = (gross) => gross - feeOf(gross);

module.exports = { DAY, ETH, FEE_BPS, feeOf, netOf, deployStack, newEscrow, fundEscrow, withdrawCredit };

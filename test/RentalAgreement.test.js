const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const { DAY, ETH, deployStack, withdrawCredit } = require("./helpers");

const MONTH = 30 * DAY;
const S = { AwaitingSignature: 0, Active: 1, Ended: 2, Cancelled: 3 };
const P = { NotRequired: 0, NotStarted: 1, Pending: 2, DueSoon: 3, Overdue: 4, Protected: 5, ProtectedLate: 6 };
const SCHEME = { None: 0, DPS: 1, MyDeposits: 2, TDS: 3 };

describe("RentalAgreement (deposit compliance, no custody)", function () {
  async function deploy({ erc20 = false, deposit, protectionPeriod = 0, demoMode = true } = {}) {
    const stack = await deployStack({ demoMode });
    const { client: landlord, freelancer: tenant, factory, usdc } = stack;
    const dep = deposit ?? (erc20 ? 1200_000000n : ethers.parseEther("2"));
    const rent = erc20 ? 1000_000000n : ethers.parseEther("1");
    const firstDue = (await time.latest()) + 7 * DAY;
    await factory.connect(landlord).createRentalAgreement(
      tenant.address, erc20 ? await usdc.getAddress() : ethers.ZeroAddress, dep, rent, firstDue, MONTH, 3, protectionPeriod, "Flat 2, 10 High St"
    );
    const [entry] = await factory.agreementsOf(tenant.address);
    const rental = await ethers.getContractAt("RentalAgreement", entry.agreement);
    if (erc20) {
      await usdc.mint(tenant.address, rent * 3n);
      await usdc.connect(tenant).approve(entry.agreement, rent * 3n);
    }
    return { ...stack, landlord, tenant, rental, deposit: dep, rent, firstDue };
  }
  const native = () => deploy();
  const token = () => deploy({ erc20: true });
  const noDeposit = () => deploy({ deposit: 0n });

  it("indexes the agreement for both parties", async function () {
    const { factory, landlord, tenant } = await loadFixture(native);
    expect((await factory.agreementsOf(landlord.address))[0].kind).to.equal(1n);
    expect((await factory.agreementsOf(tenant.address)).length).to.equal(1);
  });

  it("has no deposit custody: no deposit function, and it holds no money", async function () {
    const { rental, tenant, deposit } = await loadFixture(native);
    const names = rental.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    for (const gone of ["payDeposit", "returnDeposit", "reclaimDeposit"]) expect(names).to.not.include(gone);
    await rental.connect(tenant).sign();
    expect(await ethers.provider.getBalance(await rental.getAddress())).to.equal(0);
    await expect(tenant.sendTransaction({ to: await rental.getAddress(), value: deposit })).to.be.reverted;
  });

  it("tenant signs; protection clock starts at signing by default (30 days)", async function () {
    const { rental, tenant, landlord, stranger } = await loadFixture(native);
    expect(await rental.protectionState()).to.equal(P.NotStarted);
    await expect(rental.connect(stranger).sign()).to.be.revertedWithCustomError(rental, "NotAllowed");
    await expect(rental.connect(tenant).payRent({ value: 1 })).to.be.revertedWithCustomError(rental, "BadStatus");
    await rental.connect(tenant).sign();
    const signedAt = await rental.signedAt();
    expect(await rental.protectionDeadline()).to.equal(signedAt + BigInt(30 * DAY));
    expect(await rental.reminderFrom()).to.equal(signedAt + BigInt(23 * DAY));
    expect(await rental.protectionState()).to.equal(P.Pending);
    await expect(rental.connect(landlord).cancel()).to.be.revertedWithCustomError(rental, "BadStatus");
  });

  it("landlord can cancel before the tenant signs", async function () {
    const { rental, landlord, tenant } = await loadFixture(native);
    await rental.connect(landlord).cancel();
    await expect(rental.connect(tenant).sign()).to.be.revertedWithCustomError(rental, "BadStatus");
  });

  it("the 30 days can run from the date the landlord says they received the deposit", async function () {
    const { rental, tenant, landlord } = await loadFixture(native);
    await rental.connect(tenant).sign();
    const received = (await time.latest()) - 5 * DAY;
    await expect(rental.connect(tenant).confirmDepositReceived(received)).to.be.revertedWithCustomError(rental, "NotAllowed");
    await expect(rental.connect(landlord).confirmDepositReceived((await time.latest()) + 1000)).to.be.revertedWithCustomError(rental, "BadParams");
    await expect(rental.connect(landlord).confirmDepositReceived(received)).to.emit(rental, "DepositReceivedConfirmed");
    expect(await rental.protectionDeadline()).to.equal(BigInt(received + 30 * DAY));
    await expect(rental.connect(landlord).confirmDepositReceived(received)).to.be.revertedWithCustomError(rental, "BadStatus");
  });

  it("records the scheme and reference on time, and the tenant can acknowledge", async function () {
    const { rental, tenant, landlord, stranger } = await loadFixture(native);
    await rental.connect(tenant).sign();
    await expect(rental.connect(stranger).recordProtection(SCHEME.DPS, "DPS-1")).to.be.revertedWithCustomError(rental, "NotAllowed");
    await expect(rental.connect(landlord).recordProtection(SCHEME.None, "x")).to.be.revertedWithCustomError(rental, "BadParams");
    await expect(rental.connect(landlord).recordProtection(SCHEME.DPS, "")).to.be.revertedWithCustomError(rental, "BadParams");
    await expect(rental.connect(tenant).acknowledgeProtection()).to.be.revertedWithCustomError(rental, "BadStatus");
    await expect(rental.connect(landlord).recordProtection(SCHEME.MyDeposits, "MD-9988"))
      .to.emit(rental, "DepositProtected").withArgs(SCHEME.MyDeposits, "MD-9988", anyValue, false);
    expect(await rental.protectionState()).to.equal(P.Protected);
    expect(await rental.schemeReference()).to.equal("MD-9988");
    await expect(rental.connect(landlord).recordProtection(SCHEME.TDS, "again")).to.be.revertedWithCustomError(rental, "BadStatus");
    await rental.connect(tenant).acknowledgeProtection();
    expect(await rental.tenantAcknowledgedAt()).to.be.gt(0);
    await expect(rental.connect(tenant).acknowledgeProtection()).to.be.revertedWithCustomError(rental, "BadStatus");
  });

  it("moves Pending -> DueSoon (day 23) -> Overdue (after day 30)", async function () {
    const { rental, tenant } = await loadFixture(native);
    await rental.connect(tenant).sign();
    const t0 = await rental.signedAt();
    expect(await rental.triggerAt()).to.equal(t0);
    expect(await rental.protectionState()).to.equal(P.Pending);
    await time.increaseTo(t0 + BigInt(23 * DAY) - 5n);
    expect(await rental.protectionState()).to.equal(P.Pending);
    await time.increaseTo(t0 + BigInt(23 * DAY));
    expect(await rental.protectionState()).to.equal(P.DueSoon);
    await time.increaseTo(t0 + BigInt(30 * DAY));
    expect(await rental.protectionState()).to.equal(P.DueSoon); // the deadline day itself is still in time
    await time.increaseTo(t0 + BigInt(30 * DAY) + 1n);
    expect(await rental.protectionState()).to.equal(P.Overdue);
  });

  it("protecting during the reminder window is on time and not late", async function () {
    const { rental, tenant, landlord } = await loadFixture(native);
    await rental.connect(tenant).sign();
    await time.increase(25 * DAY);
    expect(await rental.protectionState()).to.equal(P.DueSoon);
    await expect(rental.connect(landlord).recordProtection(SCHEME.DPS, "DPS-25"))
      .to.emit(rental, "DepositProtected").withArgs(SCHEME.DPS, "DPS-25", anyValue, false);
    expect(await rental.protectionState()).to.equal(P.Protected);
  });

  it("goes overdue after 30 days, and a late record is flagged", async function () {
    const { rental, tenant, landlord } = await loadFixture(native);
    await rental.connect(tenant).sign();
    await time.increase(30 * DAY + 10);
    expect(await rental.protectionState()).to.equal(P.Overdue);
    await expect(rental.connect(landlord).recordProtection(SCHEME.TDS, "TDS-1"))
      .to.emit(rental, "DepositProtected").withArgs(SCHEME.TDS, "TDS-1", anyValue, true);
    expect(await rental.protectionState()).to.equal(P.ProtectedLate);
  });

  it("the landlord can record the prescribed information once, flagged late after the deadline", async function () {
    const { rental, tenant, landlord } = await loadFixture(native);
    await expect(rental.connect(landlord).recordPrescribedInfo()).to.be.revertedWithCustomError(rental, "BadStatus");
    await rental.connect(tenant).sign();
    await expect(rental.connect(tenant).recordPrescribedInfo()).to.be.revertedWithCustomError(rental, "NotAllowed");
    await expect(rental.connect(landlord).recordPrescribedInfo()).to.emit(rental, "PrescribedInfoRecorded").withArgs(anyValue, false);
    expect(await rental.prescribedInfoAt()).to.be.gt(0);
    await expect(rental.connect(landlord).recordPrescribedInfo()).to.be.revertedWithCustomError(rental, "BadStatus");
  });

  it("a late prescribed-information record is flagged late", async function () {
    const { rental, tenant, landlord } = await loadFixture(native);
    await rental.connect(tenant).sign();
    await time.increase(31 * DAY);
    await expect(rental.connect(landlord).recordPrescribedInfo()).to.emit(rental, "PrescribedInfoRecorded").withArgs(anyValue, true);
  });

  it("the summary carries the compliance data the UI needs", async function () {
    const { rental, tenant, landlord } = await loadFixture(native);
    await rental.connect(tenant).sign();
    await rental.connect(landlord).recordProtection(SCHEME.TDS, "TDS-77");
    const s = await rental.summary();
    expect(s.protectionPeriod).to.equal(30 * DAY);
    expect(s.reminderFrom).to.equal(s.signedAt + BigInt(23 * DAY));
    expect(s.protectionDeadline).to.equal(s.signedAt + BigInt(30 * DAY));
    expect(s.schemeReference).to.equal("TDS-77");
  });

  describe("demo period (test networks only)", function () {
    const demo = () => deploy({ protectionPeriod: 300 });

    it("a demo factory allows a shortened period; reminders are proportional (day 23 of 30)", async function () {
      const { rental, tenant } = await loadFixture(demo);
      expect(await rental.protectionPeriod()).to.equal(300);
      await rental.connect(tenant).sign();
      const t0 = await rental.signedAt();
      expect(await rental.protectionDeadline()).to.equal(t0 + 300n);
      expect(await rental.reminderFrom()).to.equal(t0 + 230n);
      await time.increaseTo(t0 + 231n);
      expect(await rental.protectionState()).to.equal(P.DueSoon);
      await time.increaseTo(t0 + 301n);
      expect(await rental.protectionState()).to.equal(P.Overdue);
    });

    it("a non-demo factory only ever allows the 30-day period", async function () {
      const stack = await deployStack({ demoMode: false });
      const { client, freelancer, factory } = stack;
      const firstDue = (await time.latest()) + DAY;
      const create = (p) => factory.connect(client).createRentalAgreement(freelancer.address, ethers.ZeroAddress, 1n, 1n, firstDue, MONTH, 2, p, "x");
      await expect(create(300)).to.be.revertedWithCustomError(factory, "BadProtectionPeriod");
      await create(0);
      await create(30 * DAY);
      const [entry] = await factory.agreementsOf(client.address);
      expect(await (await ethers.getContractAt("RentalAgreement", entry.agreement)).protectionPeriod()).to.equal(30 * DAY);
    });

    it("rejects absurd demo periods even on a demo factory", async function () {
      const { factory, client, freelancer } = await deployStack();
      const firstDue = (await time.latest()) + DAY;
      const create = (p) => factory.connect(client).createRentalAgreement(freelancer.address, ethers.ZeroAddress, 1n, 1n, firstDue, MONTH, 2, p, "x");
      await expect(create(10)).to.be.revertedWithCustomError(factory, "BadProtectionPeriod");
      await expect(create(31 * DAY)).to.be.revertedWithCustomError(factory, "BadProtectionPeriod");
    });
  });

  it("no deposit means no protection duty", async function () {
    const { rental, tenant, landlord } = await loadFixture(noDeposit);
    await rental.connect(tenant).sign();
    expect(await rental.protectionState()).to.equal(P.NotRequired);
    expect(await rental.protectionDeadline()).to.equal(0);
    await expect(rental.connect(landlord).recordProtection(SCHEME.DPS, "x")).to.be.revertedWithCustomError(rental, "BadStatus");
  });

  it("rent goes straight to the landlord and the schedule advances", async function () {
    const { rental, tenant, landlord, rent, firstDue } = await loadFixture(native);
    await rental.connect(tenant).sign();
    expect(await rental.nextDueDate()).to.equal(firstDue);
    const payouts = await ethers.getContractAt("MockCustodian", await rental.payouts());
    await expect(rental.connect(tenant).payRent({ value: rent })).to.emit(rental, "RentPaid").withArgs(1, rent, firstDue, false);
    await withdrawCredit(payouts, landlord, rent);
    expect(await rental.nextDueDate()).to.equal(firstDue + MONTH);
    await expect(rental.connect(tenant).payRent({ value: rent })).to.changeEtherBalances([payouts, rental, landlord], [rent, 0, 0]);
    await withdrawCredit(payouts, landlord, rent);
    await rental.connect(tenant).payRent({ value: rent });
    await withdrawCredit(payouts, landlord, rent);
    await expect(rental.connect(tenant).payRent({ value: rent })).to.be.revertedWithCustomError(rental, "AllPaid");
  });

  it("rejects the wrong rent amount", async function () {
    const { rental, tenant, rent } = await loadFixture(native);
    await rental.connect(tenant).sign();
    await expect(rental.connect(tenant).payRent({ value: rent - 1n })).to.be.revertedWithCustomError(rental, "WrongAmount");
  });

  it("tracks overdue instalments and flags late payment", async function () {
    const { rental, tenant, rent, firstDue } = await loadFixture(native);
    await rental.connect(tenant).sign();
    expect(await rental.instalmentsOverdue()).to.equal(0);
    await time.increaseTo(firstDue + MONTH + 1);
    expect(await rental.instalmentsOverdue()).to.equal(2);
    await expect(rental.connect(tenant).payRent({ value: rent })).to.emit(rental, "RentPaid").withArgs(1, rent, firstDue, true);
    const s = await rental.summary();
    expect(s.paymentsMade).to.equal(1);
    expect(s.overdue).to.equal(1);
  });

  it("the tenancy can be ended after the term", async function () {
    const { rental, tenant, landlord, firstDue, rent } = await loadFixture(native);
    await rental.connect(tenant).sign();
    for (let i = 0; i < 3; i++) await rental.connect(tenant).payRent({ value: rent });
    await expect(rental.connect(landlord).endAgreement()).to.be.revertedWithCustomError(rental, "TooEarly");
    await time.increaseTo(firstDue + 3 * MONTH);
    await rental.connect(landlord).endAgreement();
    expect(await rental.status()).to.equal(S.Ended);
  });

  it("works with an ERC-20 for rent (test USDC)", async function () {
    const { rental, tenant, landlord, usdc, rent } = await loadFixture(token);
    await rental.connect(tenant).sign();
    const payouts = await ethers.getContractAt("MockCustodian", await rental.payouts());
    for (let i = 0; i < 3; i++) await rental.connect(tenant).payRent();
    expect(await usdc.balanceOf(await rental.getAddress())).to.equal(0);
    await withdrawCredit(payouts, landlord, rent * 3n, await usdc.getAddress(), usdc);
  });
});



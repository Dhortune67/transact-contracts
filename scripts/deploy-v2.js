// v2 stack: FreelanceEscrow with the 1% protocol fee credited to an immutable TREASURY_ADDRESS.
// Deploys to ONE test network and records it in deployments.v2.json
// (keyed by chainId). The v1 file deployments.json is never read for writing, so every v1 address
// stays recorded exactly as it is.
//
//   TREASURY_ADDRESS=0x... npx hardhat run scripts/deploy-v2.js --network <baseSepolia|arbitrumSepolia|opSepolia|worldSepolia>
//   npx hardhat run scripts/deploy-v2.js                     # in-process hardhat: dry run + fee smoke test
//
// The stack: a NEW MockCustodian (v2 interface: openEscrow names the fee recipient) and a NEW
// TransactFactory(custodian, reviewer, treasury, demoMode=true). The chain's v1 test USDC is reused
// when it exists, so wallets keep their test balances; otherwise a MockUSDC is deployed.
// No admin, owner, pause or upgrade keys: the treasury is a constructor argument and cannot change.
//
// Safety: refuses non-test chains, requires TREASURY_ADDRESS on every non-local chain (non-zero,
// valid checksum/hex), refuses to overwrite an existing v2 entry unless FORCE=1, stops BEFORE sending
// anything if the deployer balance is too low, resumes a partial run from deployments-v2-progress/,
// and verifies the result on-chain before recording it.
// Env: TREASURY_ADDRESS (required off-local), REVIEWER_ADDRESS (default: deployer), FORCE=1.
const fs = require("fs");
const path = require("path");
const { ethers, network, artifacts } = require("hardhat");
const NETWORKS = require("../networks");

const VERSION = 2;
const TEST_CHAINS = { 31337: { label: "local" } };
for (const n of Object.values(NETWORKS)) TEST_CHAINS[n.chainId] = n;
const FACTORY_GAS = 9_500_000n; // TransactFactory incl. ReviewQueue + both deployers, measured on hardhat
const BUFFER = 13n; // tenths: 1.3x

const contractsRoot = path.join(__dirname, "..");
const monorepoGenerated = path.join(contractsRoot, "..", "frontend", "src", "generated");
const outDir = fs.existsSync(path.join(contractsRoot, "..", "frontend")) ? monorepoGenerated : contractsRoot;
const v1Path = path.join(outDir, "deployments.json");
const v2Path = path.join(outDir, "deployments.v2.json");
const progressDir = path.join(contractsRoot, "deployments-v2-progress");
const writeAbis = outDir === monorepoGenerated;
const readJson = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {});

async function readRetry(label, fn, tries = 8) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 1000 * (i + 1))); }
  }
  throw new Error(`Verification read failed (${label}): ${last?.shortMessage || last?.message || last}`);
}

function treasuryFromEnv(chainId, signers) {
  const raw = (process.env.TREASURY_ADDRESS || "").trim();
  if (!raw) {
    if (chainId === 31337) return signers[5].address; // local dev account #5
    throw new Error("TREASURY_ADDRESS is required on test networks (ideally a Safe at the same address on every chain)");
  }
  if (!ethers.isAddress(raw)) throw new Error(`TREASURY_ADDRESS is not a valid address: ${raw}`);
  const a = ethers.getAddress(raw);
  if (a === ethers.ZeroAddress) throw new Error("TREASURY_ADDRESS must not be the zero address");
  return a;
}

async function main() {
  const chainId = Number(network.config.chainId);
  if (!TEST_CHAINS[chainId]) throw new Error(`Refusing to deploy to chain ${chainId}: test networks only`);
  const signers = await ethers.getSigners();
  if (!signers.length) throw new Error("No deployer account configured (set DEPLOYER_PRIVATE_KEY in a local gitignored .env)");
  const deployer = signers[0];
  const inProcess = network.name === "hardhat"; // throwaway chain: smoke test, write nothing
  const local = chainId === 31337;
  const treasury = treasuryFromEnv(chainId, signers);
  const reviewer = local ? signers[2].address : process.env.REVIEWER_ADDRESS || deployer.address;
  if (treasury === reviewer) console.warn("Warning: the treasury is the same address as the reviewer.");

  const existing = readJson(v2Path)[chainId];
  if (existing && process.env.FORCE !== "1" && !local) {
    console.log(`Chain ${chainId} (${TEST_CHAINS[chainId].label}) already has a v2 deployment (factory ${existing.factory}). Set FORCE=1 to redeploy.`);
    return;
  }
  const provider = ethers.provider;
  const hasCode = async (a) => !!a && (await provider.getCode(a)) !== "0x";
  const v1 = readJson(v1Path)[chainId];
  const reuseUsdc = !local && v1?.testUsdc && (await hasCode(v1.testUsdc)) ? v1.testUsdc : null;

  // Partial-run resume (faucet ETH is scarce): addresses already sent on THIS chain for THIS treasury.
  const progressPath = path.join(progressDir, `${chainId}.json`);
  let progress = !local && fs.existsSync(progressPath) ? readJson(progressPath) : {};
  if (progress.treasury && progress.treasury !== treasury) progress = {}; // different treasury -> fresh factory
  const saveProgress = () => { if (!local) { fs.mkdirSync(progressDir, { recursive: true }); fs.writeFileSync(progressPath, JSON.stringify({ ...progress, treasury }, null, 2)); } };

  if (!local) {
    const fee = await provider.getFeeData();
    const unit = fee.gasPrice ?? fee.maxFeePerGas ?? 0n;
    const est = async (name, args = []) => provider.estimateGas({ ...(await (await ethers.getContractFactory(name)).getDeployTransaction(...args)), from: deployer.address });
    const cap = (g) => (g > 12_000_000n ? 12_000_000n : g);
    let gas = 0n;
    if (!(await hasCode(progress.custodian))) gas += cap(await est("MockCustodian"));
    if (!reuseUsdc && !(await hasCode(progress.testUsdc))) gas += cap(await est("MockUSDC"));
    if (!(await hasCode(progress.factory))) gas += FACTORY_GAS;
    const need = gas * unit * BUFFER / 10n;
    const have = await provider.getBalance(deployer.address);
    console.log(`Deployer ${deployer.address} balance: ${ethers.formatEther(have)} ETH (need about ${ethers.formatEther(need)} ETH)`);
    if (have < need || have === 0n) {
      console.error(`\nNot enough test ETH on ${TEST_CHAINS[chainId].label}. Fund ${deployer.address} (test ETH, no real value), then re-run.`);
      for (const f of TEST_CHAINS[chainId].faucets ?? []) console.error(`  faucet: ${f}`);
      process.exit(2);
    }
  }

  const feeOverrides = async (name, args) => {
    if (local) return {};
    const tx0 = await (await ethers.getContractFactory(name)).getDeployTransaction(...args);
    const fee = await provider.getFeeData();
    const block = await provider.getBlock("latest");
    const base = block.baseFeePerGas ?? fee.gasPrice ?? fee.maxFeePerGas ?? 0n;
    let maxFeePerGas = base * 125n / 100n;
    if (maxFeePerGas === 0n) maxFeePerGas = fee.gasPrice ?? 1n;
    let gasLimit = (await provider.estimateGas({ ...tx0, from: deployer.address })) * 11n / 10n;
    const have = await provider.getBalance(deployer.address);
    if (gasLimit * maxFeePerGas > have) {
      const unpadded = gasLimit * 10n / 11n;
      if (unpadded * maxFeePerGas <= have) gasLimit = unpadded;
      else if (gasLimit * base <= have) maxFeePerGas = have / gasLimit;
      else throw new Error(`Not enough ETH to send ${name}: need ~${ethers.formatEther(gasLimit * maxFeePerGas)} locked for gas, have ${ethers.formatEther(have)}`);
    }
    console.log(`  ${name}: gasLimit ${gasLimit}  maxFee ${ethers.formatUnits(maxFeePerGas, "gwei")} gwei`);
    return { gasLimit, maxFeePerGas, maxPriorityFeePerGas: 0n };
  };
  const deployOrReuse = async (key, name, args = []) => {
    if (await hasCode(progress[key])) { console.log(`  Reusing ${name} at ${progress[key]}`); return ethers.getContractAt(name, progress[key]); }
    const f = await ethers.getContractFactory(name);
    for (let attempt = 0; ; attempt++) {
      try {
        const c = await f.deploy(...args, await feeOverrides(name, args));
        const rec = await c.deploymentTransaction().wait();
        if (rec.status !== 1) throw new Error(`${name} deployment reverted`);
        progress[key] = await c.getAddress();
        saveProgress();
        console.log(`  ${name} deployed at ${progress[key]} (gas used ${rec.gasUsed})`);
        return c;
      } catch (e) {
        const msg = e.shortMessage || e.message || String(e);
        if (attempt < 2 && /max fee per gas less than block base fee|replacement underpriced|nonce/i.test(msg)) {
          console.log(`  ${name}: retrying after fee/nonce error: ${msg}`);
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw e;
      }
    }
  };

  const custodian = await deployOrReuse("custodian", "MockCustodian");
  let usdc;
  if (reuseUsdc) { usdc = await ethers.getContractAt("MockUSDC", reuseUsdc); console.log(`  Reusing v1 test USDC at ${reuseUsdc}`); }
  else usdc = await deployOrReuse("testUsdc", "MockUSDC");
  const factory = await deployOrReuse("factory", "TransactFactory", [await custodian.getAddress(), reviewer, treasury, true]);
  if (local && !inProcess) for (const s of signers.slice(0, 5)) await (await usdc.mint(s.address, 100_000n * 10n ** 6n)).wait();

  const record = {
    version: VERSION,
    chainId,
    factory: await factory.getAddress(),
    custodian: await custodian.getAddress(),
    reviewQueue: await readRetry("reviewQueue", () => factory.reviewQueue()),
    testUsdc: await usdc.getAddress(),
    reviewer,
    treasury,
    feeBps: 100,
    freelanceDeployer: await readRetry("freelanceDeployer", () => factory.freelanceDeployer()),
    rentalDeployer: await readRetry("rentalDeployer", () => factory.rentalDeployer()),
    deployedAt: new Date().toISOString(),
  };

  // On-chain verification before anything is recorded.
  for (const k of ["factory", "custodian", "reviewQueue", "testUsdc", "freelanceDeployer", "rentalDeployer"]) {
    if (!(await hasCode(record[k]))) throw new Error(`Verification failed: no code at ${k} ${record[k]}`);
  }
  if ((await readRetry("factory.treasury", () => factory.treasury())) !== treasury) throw new Error("Verification failed: factory treasury mismatch");
  if ((await readRetry("factory.custodian", () => factory.custodian())) !== record.custodian) throw new Error("Verification failed: factory custodian mismatch");
  if (!(await readRetry("demoMode", () => factory.demoMode()))) throw new Error("Verification failed: demoMode should be on for test networks");
  if ((await readRetry("queue.reviewer", async () => (await ethers.getContractAt("ReviewQueue", record.reviewQueue)).reviewer())) !== reviewer) throw new Error("Verification failed: reviewer mismatch");
  if ((await readRetry("claimable", () => custodian.claimable(treasury, record.testUsdc))) !== 0n) throw new Error("Verification failed: treasury claimable should start at 0");

  if (inProcess) {
    // Smoke test on the throwaway chain: a 100 tUSDC job releases 99 to the freelancer and 1 to the treasury.
    const client = signers[0];
    const other = signers[1];
    const amount = 100_000000n;
    await (await usdc.mint(client.address, amount)).wait();
    const deadline = (await provider.getBlock("latest")).timestamp + 7 * 86400;
    await (await factory.connect(client).createFreelanceEscrow(other.address, ethers.ZeroAddress, record.testUsdc, amount, deadline, 3600, 3600, "smoke")).wait();
    const job = await ethers.getContractAt("FreelanceEscrow", (await factory.agreementsOf(client.address)).at(-1).agreement);
    await (await usdc.connect(client).approve(record.custodian, amount)).wait();
    await (await custodian.connect(client).deposit(await job.getAddress())).wait();
    await (await job.connect(other).accept()).wait();
    await (await job.connect(client).release()).wait();
    const f = await custodian.claimable(other.address, record.testUsdc);
    const t = await custodian.claimable(treasury, record.testUsdc);
    if (f !== 99_000000n || t !== 1_000000n) throw new Error(`Smoke test failed: freelancer ${f}, treasury ${t}`);
    console.log(`Smoke test:      100 tUSDC job -> freelancer 99.00, treasury 1.00 (pull credits)`);
  } else {
    fs.mkdirSync(path.dirname(v2Path), { recursive: true });
    if (writeAbis) {
      const abi = async (n) => (await artifacts.readArtifact(n)).abi;
      fs.writeFileSync(path.join(outDir, "abis.json"), JSON.stringify({
        TransactFactory: await abi("TransactFactory"),
        FreelanceEscrow: await abi("FreelanceEscrow"),
        RentalAgreement: await abi("RentalAgreement"),
        MockCustodian: await abi("MockCustodian"),
        ReviewQueue: await abi("ReviewQueue"),
        MockUSDC: await abi("MockUSDC"),
      }, null, 2));
    }
    const fresh = readJson(v2Path);
    fresh[chainId] = record; // only this chain's v2 entry changes; deployments.json (v1) is untouched
    fs.writeFileSync(v2Path, JSON.stringify(fresh, null, 2));
    if (!local && fs.existsSync(progressPath)) fs.unlinkSync(progressPath);
  }

  const label = TEST_CHAINS[chainId].label;
  console.log(`Network:         ${label} (${chainId})  v${VERSION}${inProcess ? "  [in-process dry run, nothing written]" : ` -> ${path.relative(process.cwd(), v2Path)}`}`);
  console.log("TransactFactory:", record.factory);
  console.log("ReviewQueue:    ", record.reviewQueue);
  console.log("MockCustodian:  ", record.custodian, "(demo stand-in, not a licensed provider)");
  console.log("Test USDC:      ", record.testUsdc, reuseUsdc ? "(reused from v1)" : "");
  console.log("Treasury:       ", record.treasury, "(immutable, 1% = 100 bps of freelancer payouts)");
  console.log("Reviewer:       ", record.reviewer);
  const ex = TEST_CHAINS[chainId].explorer;
  if (ex) console.log("Explorer:       ", `${ex}/address/${record.factory}`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });

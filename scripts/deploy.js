// Deploys the v1 stack (no protocol fee) to ONE test network and records it in
// deployments.json (keyed by chainId; other chains' entries are never touched).
// On this v2 tree, new deployments must go through deploy-v2.js instead.
//
//   npx hardhat run scripts/deploy.js --network <localhost|baseSepolia|arbitrumSepolia|opSepolia|worldSepolia>
//
// The stack: MockCustodian, MockUSDC (test token), and TransactFactory, whose constructor creates the
// ReviewQueue, FreelanceEscrowDeployer and RentalAgreementDeployer.
// Safety: refuses non-test chains, refuses to overwrite an existing deployment unless FORCE=1,
// stops BEFORE sending anything if the deployer balance is too low, and verifies the result on-chain.
// Env: REVIEWER_ADDRESS (default: deployer), DRY_RUN=1 (deploy but write no files; hardhat network only).
const fs = require("fs");
const path = require("path");
const { ethers, network, artifacts } = require("hardhat");
const NETWORKS = require("../networks");

const TEST_CHAINS = { 31337: { label: "local" } };
for (const n of Object.values(NETWORKS)) TEST_CHAINS[n.chainId] = n;
// Rough gas for TransactFactory (incl. ReviewQueue + both deployers), measured on the hardhat network.
const FACTORY_GAS = 9_000_000n;
// Safety multiplier in tenths (13 = 1.3x) applied to the preflight cost estimate.
const BUFFER = 13n;

const contractsRoot = path.join(__dirname, "..");
const monorepoGenerated = path.join(contractsRoot, "..", "frontend", "src", "generated");
const outDir = fs.existsSync(path.join(contractsRoot, "..", "frontend")) ? monorepoGenerated : contractsRoot;
const depPath = path.join(outDir, "deployments.json");
const writeAbis = outDir === monorepoGenerated;

async function readRetry(label, fn, tries = 8) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 1000 * (i + 1))); }
  }
  throw new Error(`Verification read failed (${label}): ${last?.shortMessage || last?.message || last}`);
}

async function preflight(deployer, chainId) {
  const provider = ethers.provider;
  const fee = await provider.getFeeData();
  // maxFeePerGas is a ceiling; gasPrice is the more realistic unit price. Some L2s
  // (notably Arbitrum) also return 10x-inflated estimateGas figures, so cap each
  // estimate and use a modest buffer rather than 2x of an already-padded number.
  const unit = fee.gasPrice ?? fee.maxFeePerGas ?? 0n;
  const est = async (name) => provider.estimateGas(await (await ethers.getContractFactory(name)).getDeployTransaction().then((t) => ({ ...t, from: deployer.address })));
  const cap = (g) => (g > 12_000_000n ? 12_000_000n : g);
  const gas = cap(await est("MockCustodian")) + cap(await est("MockUSDC")) + FACTORY_GAS;
  const need = gas * unit * BUFFER / 10n; // BUFFER is in tenths, e.g. 13 = 1.3x
  const have = await provider.getBalance(deployer.address);
  const n = TEST_CHAINS[chainId];
  console.log(`Deployer ${deployer.address} balance: ${ethers.formatEther(have)} ETH (need about ${ethers.formatEther(need)} ETH)`);
  if (have === 0n || have < need) {
    console.error(`\nNot enough test ETH on ${n.label}. Fund ${deployer.address} (test ETH, no real value), then re-run.`);
    for (const f of n.faucets ?? []) console.error(`  faucet: ${f}`);
    process.exit(2);
  }
}

async function main() {
  const chainId = Number(network.config.chainId);
  if (!TEST_CHAINS[chainId]) throw new Error(`Refusing to deploy to chain ${chainId}: test networks only`);
  const signers = await ethers.getSigners();
  if (!signers.length) throw new Error("No deployer account configured (set DEPLOYER_PRIVATE_KEY in a local gitignored .env)");
  const deployer = signers[0];
  const dryRun = process.env.DRY_RUN === "1";
  if (dryRun && network.name !== "hardhat") throw new Error("DRY_RUN only works on the in-process hardhat network");

  const all = fs.existsSync(depPath) ? JSON.parse(fs.readFileSync(depPath, "utf8")) : {};
  if (all[chainId] && process.env.FORCE !== "1" && !dryRun && chainId !== 31337) {
    console.log(`Chain ${chainId} (${TEST_CHAINS[chainId].label}) already has a deployment (factory ${all[chainId].factory}). Set FORCE=1 to redeploy.`);
    return;
  }
  // This script records the v1 stack (no protocol fee). The contracts on this branch are v2
  // (TransactFactory takes a treasury), so new deployments must go through deploy-v2.js.
  if ((await ethers.getContractFactory("TransactFactory")).interface.deploy.inputs.length !== 3) {
    throw new Error("These contracts are v2 (1% protocol fee + treasury). Use scripts/deploy-v2.js (npm run deploy:v2:<network>) with TREASURY_ADDRESS; v1 records in deployments.json stay as they are.");
  }
  if (chainId !== 31337) await preflight(deployer, chainId);

  // Local: the third dev account acts as the independent reviewer. Testnet: REVIEWER_ADDRESS, else the deployer.
  const reviewer = chainId === 31337 ? signers[2].address : process.env.REVIEWER_ADDRESS || deployer.address;

  // CREATE addresses are deterministic from (deployer, nonce), so a partial run can be resumed.
  const atNonce = async (nonce) => {
    const addr = ethers.getCreateAddress({ from: deployer.address, nonce });
    return (await ethers.provider.getCode(addr)) !== "0x" ? addr : null;
  };
  const feeOverrides = async (name, args = []) => {
    const f = await ethers.getContractFactory(name);
    const tx0 = await f.getDeployTransaction(...args);
    const fee = await ethers.provider.getFeeData();
    const block = await ethers.provider.getBlock("latest");
    const base = block.baseFeePerGas ?? fee.gasPrice ?? fee.maxFeePerGas ?? 0n;
    // 25% headroom over the current base fee. Default maxFee (often 2x) can lock more ETH
    // than a faucet drip allows for the large TransactFactory bytecode on Arbitrum.
    let maxFeePerGas = base * 125n / 100n;
    if (maxFeePerGas === 0n) maxFeePerGas = fee.gasPrice ?? 1n;
    const maxPriorityFeePerGas = 0n;
    let gasLimit = await ethers.provider.estimateGas({ ...tx0, from: deployer.address });
    gasLimit = gasLimit * 11n / 10n;
    const have = await ethers.provider.getBalance(deployer.address);
    if (gasLimit * maxFeePerGas > have) {
      const unpadded = gasLimit * 10n / 11n;
      if (unpadded * maxFeePerGas <= have) gasLimit = unpadded;
      else if (gasLimit * base <= have) maxFeePerGas = have / gasLimit; // cap at what we can lock, at least base
      else throw new Error(`Not enough ETH to send ${name}: need ~${ethers.formatEther(gasLimit * maxFeePerGas)} locked for gas, have ${ethers.formatEther(have)}`);
    }
    console.log(`  ${name}: gasLimit ${gasLimit}  maxFee ${ethers.formatUnits(maxFeePerGas, "gwei")} gwei  lock ${ethers.formatEther(gasLimit * maxFeePerGas)} ETH`);
    return { gasLimit, maxFeePerGas, maxPriorityFeePerGas };
  };
  const deployNew = async (name, args = []) => {
    const f = await ethers.getContractFactory(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const c = await f.deploy(...args, await feeOverrides(name, args));
        await c.waitForDeployment();
        const rec = await c.deploymentTransaction().wait();
        if (rec.status !== 1) throw new Error(`${name} deployment reverted`);
        console.log(`  ${name} deployed at ${await c.getAddress()} (gas used ${rec.gasUsed})`);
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
  const startingNonce = await ethers.provider.getTransactionCount(deployer.address);
  let custodian, usdc, factory;
  const reusedCustodian = startingNonce >= 1 ? await atNonce(0) : null;
  if (reusedCustodian) { custodian = await ethers.getContractAt("MockCustodian", reusedCustodian); console.log(`  Reusing MockCustodian at ${reusedCustodian}`); }
  else custodian = await deployNew("MockCustodian");
  const nonceAfterCustodian = await ethers.provider.getTransactionCount(deployer.address);
  const reusedUsdc = nonceAfterCustodian >= 2 ? await atNonce(1) : null;
  if (reusedUsdc) { usdc = await ethers.getContractAt("MockUSDC", reusedUsdc); console.log(`  Reusing MockUSDC at ${reusedUsdc}`); }
  else usdc = await deployNew("MockUSDC");
  const nonceAfterUsdc = await ethers.provider.getTransactionCount(deployer.address);
  const reusedFactory = nonceAfterUsdc >= 3 ? await atNonce(2) : null;
  if (reusedFactory) { factory = await ethers.getContractAt("TransactFactory", reusedFactory); console.log(`  Reusing TransactFactory at ${reusedFactory}`); }
  else factory = await deployNew("TransactFactory", [await custodian.getAddress(), reviewer, true]);
  const receipt = factory.deploymentTransaction ? (await factory.deploymentTransaction()?.wait()) : { gasUsed: "n/a (reused)", status: 1 };
  if (chainId === 31337) for (const s of signers.slice(0, 5)) await (await usdc.mint(s.address, 100_000n * 10n ** 6n)).wait();

  const record = {
    chainId,
    factory: await factory.getAddress(),
    custodian: await custodian.getAddress(),
    reviewQueue: await readRetry("reviewQueue", () => factory.reviewQueue()),
    testUsdc: await usdc.getAddress(),
    reviewer,
    freelanceDeployer: await readRetry("freelanceDeployer", () => factory.freelanceDeployer()),
    rentalDeployer: await readRetry("rentalDeployer", () => factory.rentalDeployer()),
    deployedAt: new Date().toISOString(),
  };

  // On-chain verification before anything is recorded.
  const provider = ethers.provider;
  for (const [k, a] of Object.entries(record)) {
    if (["chainId", "reviewer", "deployedAt"].includes(k)) continue;
    if ((await provider.getCode(a)) === "0x") throw new Error(`Verification failed: no code at ${k} ${a}`);
  }
  if ((await readRetry("claimable", () => custodian.claimable(deployer.address, record.testUsdc))) !== 0n) throw new Error("Verification failed: claimable() should start at 0");
  if ((await readRetry("factory.custodian", () => factory.custodian())) !== record.custodian) throw new Error("Verification failed: factory custodian mismatch");
  if (!(await readRetry("demoMode", () => factory.demoMode()))) throw new Error("Verification failed: demoMode should be on for test networks");
  if ((await readRetry("queue.reviewer", async () => (await ethers.getContractAt("ReviewQueue", record.reviewQueue)).reviewer())) !== reviewer) throw new Error("Verification failed: reviewer mismatch");

  if (!dryRun) {
    fs.mkdirSync(path.dirname(depPath), { recursive: true });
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
    const fresh = fs.existsSync(depPath) ? JSON.parse(fs.readFileSync(depPath, "utf8")) : {};
    fresh[chainId] = record; // only this chain's entry changes
    fs.writeFileSync(depPath, JSON.stringify(fresh, null, 2));
  }

  const label = TEST_CHAINS[chainId].label;
  console.log(`Network:        ${label} (${chainId})${dryRun ? "  [dry run, nothing written]" : ""}`);
  console.log("TransactFactory:", record.factory, `(factory deploy gas ${receipt.gasUsed})`);
  console.log("ReviewQueue:    ", record.reviewQueue);
  console.log("MockCustodian:  ", record.custodian, "(demo stand-in, not a licensed provider)");
  console.log("Test USDC:      ", record.testUsdc);
  console.log("Deployers:      ", record.freelanceDeployer, record.rentalDeployer);
  console.log("Reviewer:       ", record.reviewer);
  console.log("Verified:        claimable() responds, bytecode present at every address");
  const ex = TEST_CHAINS[chainId].explorer;
  if (ex) console.log("Explorer:       ", `${ex}/address/${record.factory}`);
}

main().catch((e) => { console.error(e); process.exit(1); });

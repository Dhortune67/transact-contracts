// Deploys the Transact stack to a TEST network (local node or Base Sepolia) and writes
// ABIs + addresses for the frontend. Refuses to run on anything else.
const fs = require("fs");
const path = require("path");
const { ethers, network, artifacts } = require("hardhat");

const ALLOWED = { 31337: "local", 84532: "baseSepolia" };

async function main() {
  const chainId = Number(network.config.chainId);
  if (!ALLOWED[chainId]) throw new Error(`Refusing to deploy to chain ${chainId}: test networks only`);
  const signers = await ethers.getSigners();
  if (!signers.length) throw new Error("No deployer account configured");
  const deployer = signers[0];
  // Local: the third dev account acts as the independent reviewer. Testnet: the throwaway deployer does.
  const reviewer = chainId === 31337 ? signers[2].address : process.env.REVIEWER_ADDRESS || deployer.address;

  const custodian = await (await ethers.getContractFactory("MockCustodian")).deploy();
  await custodian.waitForDeployment();
  const factory = await (await ethers.getContractFactory("TransactFactory")).deploy(await custodian.getAddress(), reviewer, true /* demoMode: test networks only */);
  await factory.waitForDeployment();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  await usdc.waitForDeployment();
  if (chainId === 31337) for (const s of signers.slice(0, 5)) await (await usdc.mint(s.address, 100_000n * 10n ** 6n)).wait();

  const record = {
    chainId,
    factory: await factory.getAddress(),
    custodian: await custodian.getAddress(),
    reviewQueue: await factory.reviewQueue(),
    testUsdc: await usdc.getAddress(),
    reviewer,
    deployedAt: new Date().toISOString(),
  };

  const frontendDir = path.join(__dirname, "..", "..", "frontend", "src", "generated");
  const dir = fs.existsSync(path.join(__dirname, "..", "..", "frontend", "src"))
    ? frontendDir
    : path.join(__dirname, "..", "deployments");
  fs.mkdirSync(dir, { recursive: true });
  const abi = async (n) => (await artifacts.readArtifact(n)).abi;
  fs.writeFileSync(path.join(dir, "abis.json"), JSON.stringify({
    TransactFactory: await abi("TransactFactory"),
    FreelanceEscrow: await abi("FreelanceEscrow"),
    RentalAgreement: await abi("RentalAgreement"),
    MockCustodian: await abi("MockCustodian"),
    ReviewQueue: await abi("ReviewQueue"),
    MockUSDC: await abi("MockUSDC"),
  }, null, 2));
  const depPath = path.join(dir, "deployments.json");
  const all = fs.existsSync(depPath) ? JSON.parse(fs.readFileSync(depPath, "utf8")) : {};
  all[chainId] = record;
  fs.writeFileSync(depPath, JSON.stringify(all, null, 2));

  console.log(`Network:        ${ALLOWED[chainId]} (${chainId})`);
  console.log("TransactFactory:", record.factory);
  console.log("ReviewQueue:    ", record.reviewQueue);
  console.log("MockCustodian:  ", record.custodian, "(demo stand-in, not a licensed provider)");
  console.log("Test USDC:      ", record.testUsdc);
  console.log("Reviewer:       ", record.reviewer);
}

main().catch((e) => { console.error(e); process.exit(1); });

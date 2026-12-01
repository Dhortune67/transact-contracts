// Read-only: shows, for every test network, whether Transact is deployed and the deployer's balance.
//   npm run status        (from /workspace/transact/contracts)
// With --deploy it then runs the deploy script for every undeployed chain that is funded.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const contractsRoot = path.join(__dirname, "..");
require("dotenv").config({ path: path.join(contractsRoot, ".env") });
require("dotenv").config({ path: path.join(contractsRoot, "..", ".env") });
const NETWORKS = require("../networks");

const monorepoGenerated = path.join(contractsRoot, "..", "frontend", "src", "generated", "deployments.json");
const depPath = fs.existsSync(monorepoGenerated) ? monorepoGenerated : path.join(contractsRoot, "deployments.json");
const MIN_ETH = 0.0005; // coarse threshold; deploy.js does the exact preflight and refuses if short

async function main() {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) throw new Error("DEPLOYER_PRIVATE_KEY is not set in /workspace/transact/.env");
  const address = new ethers.Wallet(key).address;
  const deployments = JSON.parse(fs.readFileSync(depPath, "utf8"));
  const toDeploy = [];
  console.log(`Deployer: ${address}\n`);
  for (const [name, n] of Object.entries(NETWORKS)) {
    const provider = new ethers.JsonRpcProvider(process.env[n.rpcEnv] || n.rpc, n.chainId, { staticNetwork: true });
    let bal = null;
    try { bal = await provider.getBalance(address); } catch (e) { /* reported below */ }
    const dep = deployments[n.chainId];
    const balTxt = bal === null ? "RPC unreachable" : `${ethers.formatEther(bal)} ETH`;
    console.log(`${n.label} (${n.chainId}): ${dep ? `DEPLOYED factory ${dep.factory}` : "not deployed"} | balance ${balTxt}`);
    if (!dep) {
      if (bal !== null && Number(ethers.formatEther(bal)) >= MIN_ETH) toDeploy.push(name);
      else { for (const f of n.faucets) console.log(`   faucet: ${f}`); console.log(`   then:   npm run deploy:${name}`); }
    }
  }
  if (process.argv.includes("--deploy")) {
    for (const name of toDeploy) {
      console.log(`\n=== Deploying to ${name} ===`);
      const r = spawnSync("npx", ["hardhat", "run", "scripts/deploy.js", "--network", name], { stdio: "inherit", cwd: path.join(__dirname, "..") });
      if (r.status !== 0) console.log(`(${name} did not complete, exit ${r.status})`);
    }
    if (!toDeploy.length) console.log("\nNothing to deploy: no undeployed chain has funds.");
  } else if (toDeploy.length) console.log(`\nFunded and undeployed: ${toDeploy.join(", ")}. Run: npm run deploy:testnets`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });

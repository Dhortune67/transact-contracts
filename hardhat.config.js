require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config({ path: require("path").join(__dirname, ".env") });
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });

// The deployer key lives only in a local gitignored .env. Never print or commit it.
const key = process.env.DEPLOYER_PRIVATE_KEY;

const NETWORKS = require("./networks");

const live = Object.fromEntries(
  Object.entries(NETWORKS).map(([name, n]) => [
    name,
    { url: process.env[n.rpcEnv] || n.rpc, chainId: n.chainId, accounts: key ? [key] : [] },
  ])
);

/** Test networks only. There is deliberately no mainnet configuration. */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { viaIR: true, optimizer: { enabled: true, runs: 200 } },
  },
  networks: {
    hardhat: { chainId: 31337 },
    localhost: { url: "http://127.0.0.1:8545", chainId: 31337 },
    ...live,
  },
};

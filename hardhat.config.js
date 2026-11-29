require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config({ path: require("path").join(__dirname, ".env") });

// The deployer key lives ONLY in /workspace/transact/.env (gitignored). Never print or commit it.
const key = process.env.DEPLOYER_PRIVATE_KEY;

/** Test networks only. There is deliberately no mainnet configuration. */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { viaIR: true, optimizer: { enabled: true, runs: 200 } },
  },
  networks: {
    hardhat: { chainId: 31337 },
    localhost: { url: "http://127.0.0.1:8545", chainId: 31337 },
    baseSepolia: {
      url: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
      chainId: 84532,
      accounts: key ? [key] : [],
    },
  },
};

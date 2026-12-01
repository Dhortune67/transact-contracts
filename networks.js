// Single source of truth for the test networks Transact deploys to.
// Public RPCs are overridable through env vars (see .env.example-style names below).
// TEST NETWORKS ONLY: there is deliberately no mainnet entry.
module.exports = {
  baseSepolia: {
    chainId: 84532,
    label: "Base Sepolia",
    rpcEnv: "BASE_SEPOLIA_RPC_URL",
    rpc: "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    faucets: ["https://portal.cdp.coinbase.com/products/faucet", "https://www.alchemy.com/faucets/base-sepolia"],
  },
  arbitrumSepolia: {
    chainId: 421614,
    label: "Arbitrum Sepolia",
    rpcEnv: "ARBITRUM_SEPOLIA_RPC_URL",
    rpc: "https://sepolia-rollup.arbitrum.io/rpc",
    explorer: "https://sepolia.arbiscan.io",
    faucets: [
      "https://www.alchemy.com/faucets/arbitrum-sepolia",
      "https://faucet.quicknode.com/arbitrum/sepolia",
      "https://faucet.terrawallet.us/arbitrum-sepolia",
    ],
  },
  opSepolia: {
    chainId: 11155420,
    label: "OP Sepolia",
    rpcEnv: "OP_SEPOLIA_RPC_URL",
    rpc: "https://sepolia.optimism.io",
    explorer: "https://sepolia-optimism.etherscan.io",
    faucets: [
      "https://www.alchemy.com/faucets/optimism-sepolia",
      "https://faucet.quicknode.com/optimism/sepolia",
      "https://faucet.terrawallet.us/op-sepolia",
      "https://app.optimism.io/faucet",
    ],
  },
  worldSepolia: {
    // World Chain Sepolia, an OP Stack chain. Chain ID and RPC per https://docs.world.org/world-chain/quick-start/info
    chainId: 4801,
    label: "World Chain Sepolia",
    rpcEnv: "WORLD_SEPOLIA_RPC_URL",
    rpc: "https://worldchain-sepolia.g.alchemy.com/public",
    explorer: "https://worldchain-sepolia.explorer.alchemy.com",
    faucets: ["https://www.alchemy.com/faucets/world-chain-sepolia"],
  },
};

// Bridges Sepolia ETH to Base Sepolia via the official OP Stack L1StandardBridge (testnets only).
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const { ethers } = require("ethers");
const L1_RPC = process.env.SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const BRIDGE = "0xfd0Bf71F60660E2f608ed56e1659C450eB113120"; // docs.base.org: Base Sepolia L1StandardBridge (proxy)
const AMOUNT = process.argv[2] || "0.045";
(async () => {
  const provider = new ethers.JsonRpcProvider(L1_RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 11155111n) throw new Error("not Ethereum Sepolia");
  const w = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  console.log("from", w.address, "balance", ethers.formatEther(await provider.getBalance(w.address)));
  const bridge = new ethers.Contract(BRIDGE, ["function depositETH(uint32 _minGasLimit, bytes _extraData) payable"], w);
  const tx = await bridge.depositETH(200000, "0x", { value: ethers.parseEther(AMOUNT) });
  console.log("L1 deposit tx", tx.hash);
  const r = await tx.wait();
  console.log("status", r.status, "block", r.blockNumber);
})().catch((e) => { console.error("ERR", e.shortMessage || e.message); process.exit(1); });

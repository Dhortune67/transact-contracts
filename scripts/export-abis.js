// Writes ABIs from compiled artifacts. In this package they go to ./abis.json.
// Run after `npx hardhat compile`. Same shape the deploy scripts write.
const fs = require("fs");
const path = require("path");
const contractsRoot = path.join(__dirname, "..");
const monorepoOut = path.join(contractsRoot, "..", "frontend", "src", "generated", "abis.json");
const out = fs.existsSync(path.join(contractsRoot, "..", "frontend"))
  ? monorepoOut
  : path.join(contractsRoot, "abis.json");
const artifact = (n) =>
  JSON.parse(
    fs.readFileSync(
      path.join(
        contractsRoot,
        "artifacts",
        "contracts",
        n.startsWith("MockUSDC") ? "test" : "",
        `${n}.sol`,
        `${n}.json`
      ),
      "utf8"
    )
  ).abi;
const names = ["TransactFactory", "FreelanceEscrow", "RentalAgreement", "MockCustodian", "ReviewQueue", "MockUSDC"];
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(Object.fromEntries(names.map((n) => [n, artifact(n)])), null, 2));
console.log(`Wrote ${out}`);

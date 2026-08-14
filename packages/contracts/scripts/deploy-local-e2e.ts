import { ethers } from "hardhat";
import { writeFileSync } from "node:fs";

/**
 * Deploys the full contract suite AND the mock FTSO/FDC oracles to the
 * local Hardhat node, wiring PolicyEngine to the mocks (test mode) so
 * the full pipeline can be exercised end-to-end without needing the
 * real FlareContractRegistry (which only exists on live Flare
 * networks). Writes the resulting addresses to a JSON file the worker's
 * local E2E test reads.
 */
async function main() {
  const signers = await ethers.getSigners();
  const deployer = signers[0];
  const signerService = signers[1]; // plays AuthorizationManager's authorizedSigner (FCC_MODE=simulated)
  if (!deployer || !signerService) throw new Error("expected at least 2 signers");

  const MockFtsoV2 = await ethers.getContractFactory("MockFtsoV2");
  const ftso = await MockFtsoV2.deploy();
  await ftso.waitForDeployment();

  // Seed the canonical FLR/USD feed immediately so the very first intent
  // submitted right after startup (before the worker's local-only mock
  // feed refresher has run even once) doesn't get a spurious
  // STALE_PRICE_FEED denial from an unseeded (value=0, timestamp=0)
  // feed. The worker keeps this fresh going forward for every feed id
  // actually referenced by an active policy - see
  // apps/worker/src/jobs/refresh-mock-feeds.job.ts.
  const FLR_USD_FEED_ID = "0x01464c522f55534400000000000000000000000000";
  const latestBlock = await ethers.provider.getBlock("latest");
  await ftso.setFeed(FLR_USD_FEED_ID, 100_000_000, -8, latestBlock!.timestamp); // $1.00, 8 decimals

  const MockFdcVerification = await ethers.getContractFactory("MockFdcVerification");
  const fdc = await MockFdcVerification.deploy();
  await fdc.waitForDeployment();

  const PolicyEngine = await ethers.getContractFactory("PolicyEngine");
  const policyEngine = await PolicyEngine.deploy(await ftso.getAddress(), await fdc.getAddress());
  await policyEngine.waitForDeployment();

  const IntentRegistry = await ethers.getContractFactory("IntentRegistry");
  const intentRegistry = await IntentRegistry.deploy();
  await intentRegistry.waitForDeployment();

  const ProofRegistry = await ethers.getContractFactory("ProofRegistry");
  const proofRegistry = await ProofRegistry.deploy(await signerService.getAddress());
  await proofRegistry.waitForDeployment();

  const AuthorizationManager = await ethers.getContractFactory("AuthorizationManager");
  const authManager = await AuthorizationManager.deploy(
    await policyEngine.getAddress(),
    await signerService.getAddress(),
  );
  await authManager.waitForDeployment();

  const addresses = {
    ftso: await ftso.getAddress(),
    fdc: await fdc.getAddress(),
    policyEngine: await policyEngine.getAddress(),
    intentRegistry: await intentRegistry.getAddress(),
    proofRegistry: await proofRegistry.getAddress(),
    authorizationManager: await authManager.getAddress(),
    signerServicePrivateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", // Hardhat's well-known account #1
    signerServiceAddress: await signerService.getAddress(),
  };

  writeFileSync("/tmp/vessent-local-deploy.json", JSON.stringify(addresses, null, 2));
  console.log("Deployed for local E2E test:", addresses);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

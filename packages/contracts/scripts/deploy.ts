import { ethers } from "hardhat";

/**
 * Deploys the full Vessent contract suite to whatever network Hardhat
 * is pointed at (`--network coston2` for the real deployment target).
 *
 * Deployment order matters: AuthorizationManager's constructor takes
 * PolicyEngine's address, so PolicyEngine must exist first.
 *
 * On Coston2, PolicyEngine's constructor is called with the zero
 * address for both oracle overrides, which switches it to the
 * production path (`ContractRegistry.getFtsoV2()` /
 * `ContractRegistry.getFdcVerification()`, resolved live on every call)
 * rather than the test-only mock addresses used in the Hardhat test
 * suite.
 */
async function main() {
  const signers = await ethers.getSigners();
  const deployer = signers[0];
  if (!deployer) {
    throw new Error("No signer available - check DEPLOYER_PRIVATE_KEY in .env");
  }
  console.log(`Deploying with account: ${deployer.address}`);

  const network = await ethers.provider.getNetwork();
  console.log(`Target network: ${network.name} (chainId ${network.chainId})`);

  const ZERO = "0x0000000000000000000000000000000000000000";

  console.log("\nDeploying PolicyEngine (production mode: live ContractRegistry resolution)...");
  const PolicyEngine = await ethers.getContractFactory("PolicyEngine");
  const policyEngine = await PolicyEngine.deploy(ZERO, ZERO);
  await policyEngine.waitForDeployment();
  const policyEngineAddress = await policyEngine.getAddress();
  console.log(`PolicyEngine deployed to: ${policyEngineAddress}`);

  console.log("\nDeploying IntentRegistry...");
  const IntentRegistry = await ethers.getContractFactory("IntentRegistry");
  const intentRegistry = await IntentRegistry.deploy();
  await intentRegistry.waitForDeployment();
  const intentRegistryAddress = await intentRegistry.getAddress();
  console.log(`IntentRegistry deployed to: ${intentRegistryAddress}`);

  // Like AuthorizationManager's authorizedSigner below, the initial
  // authorized anchorer is the deployer's own address as a safe
  // placeholder, rotated via setAuthorizedAnchorer once the real
  // worker/signer-service address is known. Anchoring is restricted at
  // all (rather than left permissionless) to stop anyone from
  // front-running the legitimate anchor tx and permanently squatting an
  // intentId with a bogus proof hash.
  console.log("\nDeploying ProofRegistry...");
  const ProofRegistry = await ethers.getContractFactory("ProofRegistry");
  const proofRegistry = await ProofRegistry.deploy(deployer.address);
  await proofRegistry.waitForDeployment();
  const proofRegistryAddress = await proofRegistry.getAddress();
  console.log(`ProofRegistry deployed to: ${proofRegistryAddress}`);

  // The initial authorized signer is the deployer's own address as a
  // safe placeholder; in a real deployment this is immediately rotated
  // via setAuthorizedSigner to either the software-signer service's
  // address (FCC_MODE=simulated) or the address Flare's TeeExtensionRegistry
  // reports for the registered extension once that access is available.
  console.log("\nDeploying AuthorizationManager...");
  const AuthorizationManager = await ethers.getContractFactory("AuthorizationManager");
  const authManager = await AuthorizationManager.deploy(policyEngineAddress, deployer.address);
  await authManager.waitForDeployment();
  const authManagerAddress = await authManager.getAddress();
  console.log(`AuthorizationManager deployed to: ${authManagerAddress}`);

  console.log("\nDeployment complete. Add these to .env:");
  console.log(`POLICY_ENGINE_ADDRESS=${policyEngineAddress}`);
  console.log(`INTENT_REGISTRY_ADDRESS=${intentRegistryAddress}`);
  console.log(`PROOF_REGISTRY_ADDRESS=${proofRegistryAddress}`);
  console.log(`AUTHORIZATION_MANAGER_ADDRESS=${authManagerAddress}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

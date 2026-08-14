import { expect } from "chai";
import { ethers } from "hardhat";

function bytes32(input: string): string {
  return ethers.encodeBytes32String(input);
}

async function deployFixture() {
  const [admin, anchorer, attacker] = await ethers.getSigners();
  if (!admin || !anchorer || !attacker) {
    throw new Error("expected at least 3 signers in the test environment");
  }
  const Factory = await ethers.getContractFactory("ProofRegistry");
  const registry = await Factory.connect(admin).deploy(await anchorer.getAddress());
  await registry.waitForDeployment();
  return { admin, anchorer, attacker, registry };
}

describe("ProofRegistry", () => {
  it("anchors a proof hash and verifies it correctly", async () => {
    const { anchorer, registry } = await deployFixture();

    const intentId = bytes32("intent-1");
    const proofHash = ethers.keccak256(ethers.toUtf8Bytes("canonical-proof-json"));

    await registry.connect(anchorer).anchorProof(intentId, proofHash);

    expect(await registry.verify(intentId, proofHash)).to.equal(true);

    const tamperedHash = ethers.keccak256(ethers.toUtf8Bytes("tampered-proof-json"));
    expect(await registry.verify(intentId, tamperedHash)).to.equal(false);
  });

  it("rejects anchoring the same intentId twice", async () => {
    const { anchorer, registry } = await deployFixture();

    const intentId = bytes32("intent-1");
    const proofHash = ethers.keccak256(ethers.toUtf8Bytes("canonical-proof-json"));
    await registry.connect(anchorer).anchorProof(intentId, proofHash);

    await expect(
      registry.connect(anchorer).anchorProof(intentId, proofHash),
    ).to.be.revertedWithCustomError(registry, "ProofAlreadyAnchored");
  });

  it("rejects an anchor call from anyone other than the authorized anchorer (front-running/squatting fix)", async () => {
    const { attacker, registry } = await deployFixture();

    const intentId = bytes32("intent-1");
    const bogusHash = ethers.keccak256(ethers.toUtf8Bytes("attacker-supplied-garbage"));

    await expect(
      registry.connect(attacker).anchorProof(intentId, bogusHash),
    ).to.be.revertedWithCustomError(registry, "NotAuthorizedAnchorer");
    expect(await registry.recorded(intentId)).to.equal(false);
  });

  it("lets only the admin rotate the authorized anchorer", async () => {
    const { admin, attacker, registry } = await deployFixture();

    await expect(
      registry.connect(attacker).setAuthorizedAnchorer(await attacker.getAddress()),
    ).to.be.revertedWithCustomError(registry, "NotAdmin");

    await registry.connect(admin).setAuthorizedAnchorer(await attacker.getAddress());
    expect(await registry.authorizedAnchorer()).to.equal(await attacker.getAddress());
  });
});

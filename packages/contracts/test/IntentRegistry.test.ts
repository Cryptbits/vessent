import { expect } from "chai";
import { ethers } from "hardhat";

function bytes32(input: string): string {
  return ethers.encodeBytes32String(input);
}

describe("IntentRegistry", () => {
  it("registers an intent and rejects a duplicate intentId", async () => {
    const [client] = await ethers.getSigners();
    if (!client) throw new Error("no signer available");

    const Factory = await ethers.getContractFactory("IntentRegistry");
    const registry = await Factory.deploy();
    await registry.waitForDeployment();

    const intentId = bytes32("intent-1");
    await registry
      .connect(client)
      .registerIntent(intentId, bytes32("policy-1"), bytes32("nonce-1"), bytes32("hash-1"));

    const record = await registry.getIntent(intentId);
    expect(record.exists).to.equal(true);
    expect(record.client).to.equal(await client.getAddress());

    await expect(
      registry
        .connect(client)
        .registerIntent(intentId, bytes32("policy-1"), bytes32("nonce-2"), bytes32("hash-2")),
    ).to.be.revertedWithCustomError(registry, "IntentAlreadyExists");
  });

  it("rejects a reused nonce for the same policy/client even with a different intentId", async () => {
    const [client] = await ethers.getSigners();
    if (!client) throw new Error("no signer available");

    const Factory = await ethers.getContractFactory("IntentRegistry");
    const registry = await Factory.deploy();
    await registry.waitForDeployment();

    const policyId = bytes32("policy-1");
    const nonce = bytes32("shared-nonce");

    await registry
      .connect(client)
      .registerIntent(bytes32("intent-a"), policyId, nonce, bytes32("hash-a"));

    await expect(
      registry
        .connect(client)
        .registerIntent(bytes32("intent-b"), policyId, nonce, bytes32("hash-b")),
    ).to.be.revertedWithCustomError(registry, "NonceAlreadyUsed");
  });
});

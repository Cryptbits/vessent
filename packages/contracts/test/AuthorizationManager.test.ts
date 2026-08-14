import { expect } from "chai";
import { ethers } from "hardhat";

function bytes32(input: string): string {
  return ethers.encodeBytes32String(input);
}

const FEED_ID = "0x015553442f55534400000000000000000000000000" as const;

const emptyProof = {
  merkleProof: [] as string[],
  data: {
    attestationType: ethers.ZeroHash,
    sourceId: ethers.ZeroHash,
    votingRound: 0,
    lowestUsedTimestamp: 0,
    requestBody: {
      url: "",
      httpMethod: "",
      headers: "",
      queryParams: "",
      body: "",
      postProcessJq: "",
      abiSignature: "",
    },
    responseBody: { abiEncodedData: "0x" },
  },
};

async function deployFixture() {
  const [admin, owner, client, target, signerService, attacker] = await ethers.getSigners();
  if (!admin || !owner || !client || !target || !signerService || !attacker) {
    throw new Error("expected at least 6 signers in the test environment");
  }

  const MockFtsoV2 = await ethers.getContractFactory("MockFtsoV2");
  const ftso = await MockFtsoV2.deploy();
  await ftso.waitForDeployment();

  const MockFdcVerification = await ethers.getContractFactory("MockFdcVerification");
  const fdc = await MockFdcVerification.deploy();
  await fdc.waitForDeployment();

  const PolicyEngine = await ethers.getContractFactory("PolicyEngine");
  const policyEngine = await PolicyEngine.connect(admin).deploy(
    await ftso.getAddress(),
    await fdc.getAddress(),
  );
  await policyEngine.waitForDeployment();

  const AuthorizationManager = await ethers.getContractFactory("AuthorizationManager");
  const authManager = await AuthorizationManager.connect(admin).deploy(
    await policyEngine.getAddress(),
    await signerService.getAddress(),
  );
  await authManager.waitForDeployment();

  return { admin, owner, client, target, signerService, attacker, ftso, policyEngine, authManager };
}

describe("AuthorizationManager", () => {
  it("isApproved reflects PolicyEngine's real on-chain state, not any off-chain claim", async () => {
    const { owner, client, target, ftso, policyEngine, authManager } = await deployFixture();
    const policyId = bytes32("policy-1");

    await policyEngine
      .connect(owner)
      .createPolicy(
        policyId,
        ethers.parseUnits("500", 18),
        ethers.parseUnits("5000", 18),
        3600,
        false,
        ethers.ZeroHash,
        bytes32("v1"),
        [FEED_ID],
        [await target.getAddress()],
        [await client.getAddress()],
      );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp);

    const nonce = bytes32("nonce-1");

    // Before the intent is ever evaluated, isApproved must be false -
    // there is nothing for a relayer to lie about yet.
    expect(await authManager.isApproved(policyId, await client.getAddress(), nonce)).to.equal(
      false,
    );

    await policyEngine.connect(client).evaluateAndAuthorize(
      {
        intentId: bytes32("intent-1"),
        policyId,
        nonce,
        feedId: FEED_ID,
        assetAmount: ethers.parseUnits("10", 18),
        assetDecimals: 18,
        target: await target.getAddress(),
      },
      emptyProof,
    );

    expect(await authManager.isApproved(policyId, await client.getAddress(), nonce)).to.equal(true);
  });

  it("isApproved is false for a nonce that was consumed by a DENIAL, not an approval", async () => {
    // This is the regression test for a real bug found in review: the
    // original AuthorizationManager.isApproved() read PolicyEngine's
    // `usedNonces`, which is set true on both an approval AND a
    // denial (denials still consume the nonce to block replay). That
    // meant a denied intent incorrectly read as "approved". The
    // previous version of this file never exercised a denial here,
    // which is exactly how the bug shipped unnoticed.
    const { owner, client, target, attacker, ftso, policyEngine, authManager } =
      await deployFixture();
    const policyId = bytes32("policy-denied-not-approved");

    await policyEngine
      .connect(owner)
      .createPolicy(
        policyId,
        ethers.parseUnits("500", 18),
        ethers.parseUnits("5000", 18),
        3600,
        false,
        ethers.ZeroHash,
        bytes32("v1"),
        [FEED_ID],
        [await target.getAddress()],
        [await client.getAddress()],
      );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp);

    const nonce = bytes32("nonce-denied-not-approved");

    await policyEngine.connect(client).evaluateAndAuthorize(
      {
        intentId: bytes32("intent-denied-not-approved"),
        policyId,
        nonce,
        feedId: FEED_ID,
        assetAmount: ethers.parseUnits("10", 18),
        assetDecimals: 18,
        target: await attacker.getAddress(), // not on the allow-list -> denial, not approval
      },
      emptyProof,
    );

    expect(await authManager.isApproved(policyId, await client.getAddress(), nonce)).to.equal(
      false,
    );
  });

  it("only the authorized signer may record an execution, and only for a genuinely approved intent", async () => {
    const { owner, client, target, attacker, signerService, ftso, policyEngine, authManager } =
      await deployFixture();
    const policyId = bytes32("policy-2");

    await policyEngine
      .connect(owner)
      .createPolicy(
        policyId,
        ethers.parseUnits("500", 18),
        ethers.parseUnits("5000", 18),
        3600,
        false,
        ethers.ZeroHash,
        bytes32("v1"),
        [FEED_ID],
        [await target.getAddress()],
        [await client.getAddress()],
      );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp);

    const nonce = bytes32("nonce-2");
    const intentId = bytes32("intent-2");

    // An attacker (not the authorized signer) cannot record execution
    // even for an intent that was never approved, and even if they
    // somehow knew a plausible-looking commitment.
    await expect(
      authManager
        .connect(attacker)
        .recordExecution(intentId, policyId, await client.getAddress(), nonce, bytes32("tx")),
    ).to.be.revertedWithCustomError(authManager, "NotAuthorizedSigner");

    // The real signer service also cannot record execution for an
    // intent that PolicyEngine never actually approved - this is the
    // Fix #4 guarantee: it independently checks on-chain state itself.
    await expect(
      authManager
        .connect(signerService)
        .recordExecution(intentId, policyId, await client.getAddress(), nonce, bytes32("tx")),
    ).to.be.revertedWithCustomError(authManager, "IntentNotApproved");

    // Once genuinely approved on-chain, the authorized signer can record it.
    await policyEngine.connect(client).evaluateAndAuthorize(
      {
        intentId,
        policyId,
        nonce,
        feedId: FEED_ID,
        assetAmount: ethers.parseUnits("10", 18),
        assetDecimals: 18,
        target: await target.getAddress(),
      },
      emptyProof,
    );

    await authManager
      .connect(signerService)
      .recordExecution(intentId, policyId, await client.getAddress(), nonce, bytes32("tx"));

    expect(await authManager.executed(intentId)).to.equal(true);

    // And it cannot be executed twice.
    await expect(
      authManager
        .connect(signerService)
        .recordExecution(intentId, policyId, await client.getAddress(), nonce, bytes32("tx-2")),
    ).to.be.revertedWithCustomError(authManager, "AlreadyExecuted");
  });

  it("lets only the admin rotate the authorized signer", async () => {
    const { admin, attacker, signerService, authManager } = await deployFixture();

    await expect(
      authManager.connect(attacker).setAuthorizedSigner(await attacker.getAddress()),
    ).to.be.revertedWithCustomError(authManager, "NotAdmin");

    await authManager.connect(admin).setAuthorizedSigner(await attacker.getAddress());
    expect(await authManager.authorizedSigner()).to.equal(await attacker.getAddress());
    expect(await authManager.authorizedSigner()).to.not.equal(await signerService.getAddress());
  });
});

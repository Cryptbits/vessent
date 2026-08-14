import { expect } from "chai";
import { ethers } from "hardhat";

const FEED_ID = "0x015553442f55534400000000000000000000000000" as const; // arbitrary 21-byte feed id

function bytes32(input: string): string {
  return ethers.encodeBytes32String(input);
}

async function deployFixture() {
  const [admin, owner, client, target, otherTarget] = await ethers.getSigners();
  if (!admin || !owner || !client || !target || !otherTarget) {
    throw new Error("expected at least 5 signers in the test environment");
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

  return { admin, owner, client, target, otherTarget, ftso, fdc, policyEngine };
}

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

describe("PolicyEngine", () => {
  it("creates a policy and stores allowed feeds/targets", async () => {
    const { owner, client, target, policyEngine } = await deployFixture();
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

    const policy = await policyEngine.getPolicy(policyId);
    expect(policy.owner).to.equal(await owner.getAddress());
    expect(policy.maxTradeSizeUsd18).to.equal(ethers.parseUnits("500", 18));
    expect(await policyEngine.allowedFeeds(policyId, FEED_ID)).to.equal(true);
    expect(await policyEngine.allowedTargets(policyId, await target.getAddress())).to.equal(true);
  });

  it("approves an intent within policy bounds and atomically decrements the budget", async () => {
    const { owner, client, target, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-approve");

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
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp); // price = 1.00 USD

    const params = {
      intentId: bytes32("intent-1"),
      policyId,
      nonce: bytes32("nonce-1"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("100", 18), // 100 tokens
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    const tx = await policyEngine.connect(client).evaluateAndAuthorize(params, emptyProof);
    const receipt = await tx.wait();

    const approvedEvent = receipt!.logs
      .map((l) => {
        try {
          return policyEngine.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "IntentApproved");

    expect(approvedEvent).to.not.be.undefined;
    expect(approvedEvent!.args.usdValue18).to.equal(ethers.parseUnits("100", 18));

    const policy = await policyEngine.getPolicy(policyId);
    expect(policy.remainingBudgetUsd18).to.equal(ethers.parseUnits("4900", 18));
  });

  it("denies (without reverting) an intent that exceeds the per-trade max size", async () => {
    const { owner, client, target, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-oversize");

    await policyEngine.connect(owner).createPolicy(
      policyId,
      ethers.parseUnits("500", 18), // max $500/trade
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

    const params = {
      intentId: bytes32("intent-oversize"),
      policyId,
      nonce: bytes32("nonce-oversize"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("5000", 18), // way over the $500 cap
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    const tx = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(params, emptyProof);
    expect(tx[0]).to.equal(false); // approved === false
    expect(ethers.decodeBytes32String(tx[1])).to.equal("EXCEEDS_MAX_TRADE_SIZE");

    // Confirm it truly did not revert by also sending it as a real tx.
    const realTx = await policyEngine.connect(client).evaluateAndAuthorize(params, emptyProof);
    const receipt = await realTx.wait();
    expect(receipt!.status).to.equal(1);

    const deniedEvent = receipt!.logs
      .map((l) => {
        try {
          return policyEngine.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "IntentDenied");
    expect(deniedEvent).to.not.be.undefined;
  });

  it("denies an intent targeting a disallowed address", async () => {
    const { owner, client, target, otherTarget, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-target");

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

    const params = {
      intentId: bytes32("intent-target"),
      policyId,
      nonce: bytes32("nonce-target"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await otherTarget.getAddress(), // not on the allow-list
    };

    const [approved, reason] = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(params, emptyProof);
    expect(approved).to.equal(false);
    expect(ethers.decodeBytes32String(reason)).to.equal("TARGET_NOT_ALLOWED");
  });

  it("fails closed on a stale price feed", async () => {
    const { owner, client, target, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-stale");

    await policyEngine.connect(owner).createPolicy(
      policyId,
      ethers.parseUnits("500", 18),
      ethers.parseUnits("5000", 18),
      4, // 4 second staleness window
      false,
      ethers.ZeroHash,
      bytes32("v1"),
      [FEED_ID],
      [await target.getAddress()],
      [await client.getAddress()],
    );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp - 1000); // way stale

    const params = {
      intentId: bytes32("intent-stale"),
      policyId,
      nonce: bytes32("nonce-stale"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    const [approved, reason] = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(params, emptyProof);
    expect(approved).to.equal(false);
    expect(ethers.decodeBytes32String(reason)).to.equal("STALE_PRICE_FEED");
  });

  it("reverts (does not merely deny) on a replayed nonce - this is an attack, not a business outcome", async () => {
    const { owner, client, target, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-replay");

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

    const params = {
      intentId: bytes32("intent-replay"),
      policyId,
      nonce: bytes32("nonce-replay"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    await policyEngine.connect(client).evaluateAndAuthorize(params, emptyProof);

    await expect(
      policyEngine.connect(client).evaluateAndAuthorize(params, emptyProof),
    ).to.be.revertedWithCustomError(policyEngine, "NonceAlreadyUsed");
  });

  it("denies once the cumulative budget is exhausted, even for an otherwise-valid intent", async () => {
    const { owner, client, target, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-budget");

    await policyEngine.connect(owner).createPolicy(
      policyId,
      ethers.parseUnits("1000", 18),
      ethers.parseUnits("100", 18), // small total budget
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

    const firstParams = {
      intentId: bytes32("intent-budget-1"),
      policyId,
      nonce: bytes32("nonce-budget-1"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("90", 18), // spends 90 of 100
      assetDecimals: 18,
      target: await target.getAddress(),
    };
    await policyEngine.connect(client).evaluateAndAuthorize(firstParams, emptyProof);

    const secondParams = {
      ...firstParams,
      intentId: bytes32("intent-budget-2"),
      nonce: bytes32("nonce-budget-2"),
      assetAmount: ethers.parseUnits("50", 18), // only 10 left - should deny
    };
    const [approved, reason] = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(secondParams, emptyProof);
    expect(approved).to.equal(false);
    expect(ethers.decodeBytes32String(reason)).to.equal("EXCEEDS_REMAINING_BUDGET");
  });

  it("evaluates a real FDC-verified external condition and denies when it does not match", async () => {
    const { owner, client, target, ftso, fdc, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-fdc");

    const requestBody = {
      url: "https://example.com/market-status",
      httpMethod: "GET",
      headers: "{}",
      queryParams: "{}",
      body: "{}",
      postProcessJq: ".open",
      abiSignature: "bool",
    };
    const commitment = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["string", "string", "string"],
        [requestBody.url, requestBody.postProcessJq, requestBody.abiSignature],
      ),
    );

    await policyEngine.connect(owner).createPolicy(
      policyId,
      ethers.parseUnits("500", 18),
      ethers.parseUnits("5000", 18),
      3600,
      true, // requires external condition
      commitment,
      bytes32("v1"),
      [FEED_ID],
      [await target.getAddress()],
      [await client.getAddress()],
    );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp);

    const proofWithMatchingRequest = {
      ...emptyProof,
      data: { ...emptyProof.data, requestBody },
    };

    const params = {
      intentId: bytes32("intent-fdc"),
      policyId,
      nonce: bytes32("nonce-fdc"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    // FDC has not marked this proof as valid yet -> cryptographic check fails -> denied.
    const [approvedBefore, reasonBefore] = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(params, proofWithMatchingRequest);
    expect(approvedBefore).to.equal(false);
    expect(ethers.decodeBytes32String(reasonBefore)).to.equal("FDC_CONDITION_FALSE");

    // Now mark it valid on the mock verifier and confirm it passes.
    await fdc.setValid(requestBody, true);
    const [approvedAfter] = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(params, proofWithMatchingRequest);
    expect(approvedAfter).to.equal(true);
  });

  it("denies a cryptographically valid FDC proof that does not match this policy's committed condition", async () => {
    const { owner, client, target, ftso, fdc, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-fdc-mismatch");

    const committedRequest = {
      url: "https://example.com/market-status",
      httpMethod: "GET",
      headers: "{}",
      queryParams: "{}",
      body: "{}",
      postProcessJq: ".open",
      abiSignature: "bool",
    };
    const commitment = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["string", "string", "string"],
        [committedRequest.url, committedRequest.postProcessJq, committedRequest.abiSignature],
      ),
    );

    await policyEngine
      .connect(owner)
      .createPolicy(
        policyId,
        ethers.parseUnits("500", 18),
        ethers.parseUnits("5000", 18),
        3600,
        true,
        commitment,
        bytes32("v1"),
        [FEED_ID],
        [await target.getAddress()],
        [await client.getAddress()],
      );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp);

    // An attacker supplies a DIFFERENT, but genuinely FDC-valid, request/proof.
    const unrelatedRequest = { ...committedRequest, url: "https://evil.example.com/anything" };
    await fdc.setValid(unrelatedRequest, true);

    const params = {
      intentId: bytes32("intent-fdc-mismatch"),
      policyId,
      nonce: bytes32("nonce-fdc-mismatch"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };
    const proofWithUnrelatedRequest = {
      ...emptyProof,
      data: { ...emptyProof.data, requestBody: unrelatedRequest },
    };

    const [approved, reason] = await policyEngine
      .connect(client)
      .evaluateAndAuthorize.staticCall(params, proofWithUnrelatedRequest);
    expect(approved).to.equal(false);
    expect(ethers.decodeBytes32String(reason)).to.equal("FDC_CONDITION_FALSE");
  });

  it("lets only the policy owner revoke it", async () => {
    const { owner, client, target, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-revoke");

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

    await expect(policyEngine.connect(client).revokePolicy(policyId)).to.be.revertedWithCustomError(
      policyEngine,
      "NotPolicyOwner",
    );

    await policyEngine.connect(owner).revokePolicy(policyId);
    const policy = await policyEngine.getPolicy(policyId);
    expect(policy.active).to.equal(false);
  });

  it("reverts when a caller not authorized for this policy tries to evaluate against it (drain-the-budget fix)", async () => {
    const { owner, target, otherTarget, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-unauthorized-client");

    await policyEngine.connect(owner).createPolicy(
      policyId,
      ethers.parseUnits("500", 18),
      ethers.parseUnits("5000", 18),
      3600,
      false,
      ethers.ZeroHash,
      bytes32("v1"),
      [FEED_ID],
      [await target.getAddress()],
      [], // no clients authorized
    );

    const params = {
      intentId: bytes32("intent-unauthorized"),
      policyId,
      nonce: bytes32("nonce-unauthorized"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    // `otherTarget` was never authorized as a client of this policy -
    // without the fix, this call would have been evaluated (and could
    // have spent the policy's budget) despite having nothing to do with
    // the policy owner.
    await expect(
      policyEngine.connect(otherTarget).evaluateAndAuthorize(params, emptyProof),
    ).to.be.revertedWithCustomError(policyEngine, "ClientNotAuthorized");
  });

  it("lets the policy owner authorize and revoke clients", async () => {
    const { owner, client, target, otherTarget, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-client-mgmt");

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
        [],
      );

    const block = await ethers.provider.getBlock("latest");
    await ftso.setFeed(FEED_ID, 100_000_000, -8, block!.timestamp);

    // Only the owner may authorize a client.
    await expect(
      policyEngine.connect(client).authorizeClient(policyId, await otherTarget.getAddress()),
    ).to.be.revertedWithCustomError(policyEngine, "NotPolicyOwner");

    await policyEngine.connect(owner).authorizeClient(policyId, await otherTarget.getAddress());
    expect(await policyEngine.authorizedClients(policyId, await otherTarget.getAddress())).to.equal(
      true,
    );

    const params = {
      intentId: bytes32("intent-client-mgmt"),
      policyId,
      nonce: bytes32("nonce-client-mgmt"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };
    const [approved] = await policyEngine
      .connect(otherTarget)
      .evaluateAndAuthorize.staticCall(params, emptyProof);
    expect(approved).to.equal(true);

    await policyEngine.connect(owner).revokeClient(policyId, await otherTarget.getAddress());
    expect(await policyEngine.authorizedClients(policyId, await otherTarget.getAddress())).to.equal(
      false,
    );
    await expect(
      policyEngine.connect(otherTarget).evaluateAndAuthorize(params, emptyProof),
    ).to.be.revertedWithCustomError(policyEngine, "ClientNotAuthorized");
  });

  it("only marks approvedNonces on a genuine approval, never on a denial (isApproved conflation fix)", async () => {
    const { owner, client, target, otherTarget, ftso, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-approved-nonce-fix");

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

    const deniedParams = {
      intentId: bytes32("intent-approved-nonce-fix"),
      policyId,
      nonce: bytes32("nonce-approved-nonce-fix"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await otherTarget.getAddress(), // not allowed -> denial
    };

    await policyEngine.connect(client).evaluateAndAuthorize(deniedParams, emptyProof);

    // The nonce IS consumed (replay protection applies even to a denial)...
    expect(
      await policyEngine.usedNonces(policyId, await client.getAddress(), deniedParams.nonce),
    ).to.equal(true);
    // ...but it must NOT read as approved. This is the exact bug that
    // let AuthorizationManager.isApproved() return true for a denied
    // intent when it read `usedNonces` instead of `approvedNonces`.
    expect(
      await policyEngine.approvedNonces(policyId, await client.getAddress(), deniedParams.nonce),
    ).to.equal(false);
  });

  it("refunds attached native value on a denial reached before the fee-charging oracle call", async () => {
    const { owner, client, target, policyEngine } = await deployFixture();
    const policyId = bytes32("policy-refund");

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

    await policyEngine.connect(owner).revokePolicy(policyId); // forces the POLICY_INACTIVE early-return path

    const params = {
      intentId: bytes32("intent-refund"),
      policyId,
      nonce: bytes32("nonce-refund"),
      feedId: FEED_ID,
      assetAmount: ethers.parseUnits("10", 18),
      assetDecimals: 18,
      target: await target.getAddress(),
    };

    const valueSent = ethers.parseEther("1");
    const balanceBefore = await ethers.provider.getBalance(await client.getAddress());

    const tx = await policyEngine
      .connect(client)
      .evaluateAndAuthorize(params, emptyProof, { value: valueSent });
    const receipt = await tx.wait();
    const gasCost = receipt!.gasUsed * receipt!.gasPrice;

    const balanceAfter = await ethers.provider.getBalance(await client.getAddress());
    // Only gas should have been spent - the attached ETH should have
    // come straight back rather than being stranded in the contract.
    expect(balanceBefore - balanceAfter).to.equal(gasCost);
    expect(await ethers.provider.getBalance(await policyEngine.getAddress())).to.equal(0);
  });
});

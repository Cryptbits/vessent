import { expect } from "chai";
import { ethers } from "hardhat";

describe("VessentVersion (Phase 1 toolchain check)", () => {
  it("deploys and reports phase 1", async () => {
    const Factory = await ethers.getContractFactory("VessentVersion");
    const contract = await Factory.deploy();
    await contract.waitForDeployment();

    expect(await contract.version()).to.equal("1");
    expect(await contract.NETWORK_TARGET()).to.equal("coston2");
  });

  it("emits Deployed on construction", async () => {
    const signers = await ethers.getSigners();
    const deployer = signers[0];
    if (!deployer) throw new Error("no signer available in test environment");

    const Factory = await ethers.getContractFactory("VessentVersion");
    const contract = await Factory.deploy();
    const deployTx = contract.deploymentTransaction();
    if (!deployTx) throw new Error("deployment transaction unavailable");
    const receipt = await deployTx.wait();
    if (!receipt) throw new Error("deployment receipt unavailable");

    const log = receipt.logs[0];
    if (!log) throw new Error("expected at least one log in deployment receipt");
    const event = contract.interface.parseLog(log);

    expect(event?.name).to.equal("Deployed");
    expect(event?.args[0]).to.equal(deployer.address);
  });
});

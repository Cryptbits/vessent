import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config({ path: "../../.env" });

const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.27",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      // Needed after adding the authorizedClients allow-list: createPolicy
      // now has enough local variables/loops that the legacy codegen hits
      // "stack too deep". viaIR uses a different, slightly slower-to-
      // compile pipeline that doesn't have that limitation; behavior of
      // the compiled bytecode is unaffected.
      viaIR: true,
      evmVersion: "cancun", // per blueprint / Flare general skill: Flare EVM uses cancun
    },
  },
  networks: {
    hardhat: {},
    coston2: {
      url: process.env.FLARE_RPC_URL ?? "https://coston2-api.flare.network/ext/C/rpc",
      chainId: 114,
      accounts: DEPLOYER_PRIVATE_KEY ? [DEPLOYER_PRIVATE_KEY] : [],
    },
    songbird: {
      url: "https://songbird-api.flare.network/ext/C/rpc",
      chainId: 19,
      accounts: DEPLOYER_PRIVATE_KEY ? [DEPLOYER_PRIVATE_KEY] : [],
    },
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

export default config;

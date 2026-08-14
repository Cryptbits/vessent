import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

declare module "fastify" {
  interface FastifyInstance {
    /**
     * Read-only chain access for the API process. Deliberately has no
     * signer/private key - every write to a contract happens in the
     * worker (see apps/worker/src/blockchain), never in an HTTP request
     * handler. This exists only so the dashboard can verify a proof's
     * hash against what's actually anchored on-chain (Fix #9) without
     * round-tripping through the worker.
     */
    chainReader: {
      verifyProofOnChain(intentId: string, proofHash: string): Promise<boolean>;
    };
  }
}

function loadAbi(name: string): ethers.InterfaceAbi {
  // Reuses the same compiled ABI artifacts the worker checks in, rather
  // than duplicating a second copy - see apps/worker/src/blockchain/abis.
  const workerAbisDir = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "worker",
    "src",
    "blockchain",
    "abis",
  );
  return JSON.parse(readFileSync(path.join(workerAbisDir, `${name}.json`), "utf8"));
}

export default fp(
  async function chainReaderPlugin(app: FastifyInstance) {
    if (!app.vessentEnv.PROOF_REGISTRY_ADDRESS) {
      app.log.warn(
        "PROOF_REGISTRY_ADDRESS not configured - on-chain proof verification is disabled",
      );
      app.decorate("chainReader", {
        verifyProofOnChain: async () => false,
      });
      return;
    }

    const provider = new ethers.JsonRpcProvider(app.vessentEnv.FLARE_RPC_URL);
    const proofRegistry = new ethers.Contract(
      app.vessentEnv.PROOF_REGISTRY_ADDRESS,
      loadAbi("ProofRegistry"),
      provider,
    );

    app.decorate("chainReader", {
      async verifyProofOnChain(intentId: string, proofHash: string): Promise<boolean> {
        const intentIdBytes32 = ethers.keccak256(ethers.toUtf8Bytes(intentId));
        try {
          return await proofRegistry.getFunction("verify")(intentIdBytes32, proofHash);
        } catch (err) {
          app.log.warn({ err, intentId }, "on-chain proof verification call failed");
          return false;
        }
      },
    });
  },
  { name: "chain-reader-plugin", dependencies: ["env-plugin"] },
);

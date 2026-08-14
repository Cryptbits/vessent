// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {IWeb2Json} from "@flarenetwork/flare-periphery-contracts/coston2/IWeb2Json.sol";

/// @title MockFdcVerification
/// @notice Test-only stand-in for Flare's live FdcVerification contract.
///         A real FDC round takes ~90s to finalize and cannot run inside
///         a Hardhat test; this mock lets tests toggle whether a given
///         proof should verify as valid, so PolicyEngine's downstream
///         logic (commitment matching, decision branching) can be
///         exercised deterministically and instantly.
contract MockFdcVerification {
    mapping(bytes32 => bool) private validProofHashes;

    /// @notice Marks the proof matching this exact request body as
    ///         verifiable, keyed the same way PolicyEngine keys its
    ///         commitment, so a test can simulate "this specific FDC
    ///         attestation came back true".
    function setValid(IWeb2Json.RequestBody calldata requestBody, bool isValid) external {
        bytes32 key = keccak256(
            abi.encode(requestBody.url, requestBody.postProcessJq, requestBody.abiSignature)
        );
        validProofHashes[key] = isValid;
    }

    function verifyWeb2Json(IWeb2Json.Proof calldata _proof) external view returns (bool _proved) {
        bytes32 key = keccak256(
            abi.encode(
                _proof.data.requestBody.url,
                _proof.data.requestBody.postProcessJq,
                _proof.data.requestBody.abiSignature
            )
        );
        return validProofHashes[key];
    }
}

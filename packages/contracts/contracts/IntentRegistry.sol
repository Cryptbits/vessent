// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

/// @title IntentRegistry
/// @notice Records the existence of a submitted intent on-chain,
///         independent of whether PolicyEngine goes on to approve or
///         deny it. This gives the audit trail (blueprint §2 Step 13) an
///         on-chain anchor for "this intent was submitted at this time
///         by this client", separate from the authorization decision
///         itself, which lives in PolicyEngine's events.
contract IntentRegistry {
    struct IntentRecord {
        bytes32 policyId;
        address client;
        bytes32 nonce;
        bytes32 intentHash; // keccak256 commitment to the full off-chain intent payload
        uint64 submittedAt;
        bool exists;
    }

    mapping(bytes32 => IntentRecord) public intents; // intentId => record
    mapping(bytes32 => mapping(address => mapping(bytes32 => bool))) public usedNonces;

    event IntentRegistered(
        bytes32 indexed intentId,
        bytes32 indexed policyId,
        address indexed client,
        bytes32 intentHash,
        uint64 submittedAt
    );

    error IntentAlreadyExists(bytes32 intentId);
    error NonceAlreadyUsed(bytes32 policyId, address client, bytes32 nonce);

    function registerIntent(
        bytes32 intentId,
        bytes32 policyId,
        bytes32 nonce,
        bytes32 intentHash
    ) external {
        if (intents[intentId].exists) revert IntentAlreadyExists(intentId);
        if (usedNonces[policyId][msg.sender][nonce]) {
            revert NonceAlreadyUsed(policyId, msg.sender, nonce);
        }

        usedNonces[policyId][msg.sender][nonce] = true;
        intents[intentId] = IntentRecord({
            policyId: policyId,
            client: msg.sender,
            nonce: nonce,
            intentHash: intentHash,
            submittedAt: uint64(block.timestamp),
            exists: true
        });

        emit IntentRegistered(intentId, policyId, msg.sender, intentHash, uint64(block.timestamp));
    }

    function getIntent(bytes32 intentId) external view returns (IntentRecord memory) {
        return intents[intentId];
    }
}

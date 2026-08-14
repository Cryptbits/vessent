// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

/// @title ProofRegistry
/// @notice Anchors the hash of each AuthorizationProof on-chain. The
///         off-chain system stores the full proof JSON (see
///         packages/db ProofRepository); this contract stores only its
///         hash, so anyone - including the dashboard rendering "verified"
///         badges - can detect if a DB operator silently edited a
///         historical proof after the fact (blueprint Fix #9).
contract ProofRegistry {
    address public admin;
    /// @dev Without this gate, `anchorProof` was fully permissionless:
    ///      since `recorded[intentId]` can only ever be set once, anyone
    ///      watching the mempool could front-run the legitimate anchor
    ///      transaction with a bogus hash for a predictable/observed
    ///      intentId, permanently corrupting that intent's "verified"
    ///      badge with no way to ever correct it. Mirrors
    ///      AuthorizationManager's authorizedSigner pattern.
    address public authorizedAnchorer;

    mapping(bytes32 => bytes32) public proofHashes; // intentId => keccak256(canonical proof JSON)
    mapping(bytes32 => bool) public recorded;

    event ProofAnchored(bytes32 indexed intentId, bytes32 proofHash, uint64 anchoredAt);
    event AuthorizedAnchorerUpdated(address indexed previousAnchorer, address indexed newAnchorer);

    error ProofAlreadyAnchored(bytes32 intentId);
    error NotAdmin(address caller);
    error NotAuthorizedAnchorer(address caller);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin(msg.sender);
        _;
    }

    constructor(address _initialAuthorizedAnchorer) {
        admin = msg.sender;
        authorizedAnchorer = _initialAuthorizedAnchorer;
        emit AuthorizedAnchorerUpdated(address(0), _initialAuthorizedAnchorer);
    }

    function setAuthorizedAnchorer(address newAnchorer) external onlyAdmin {
        address previous = authorizedAnchorer;
        authorizedAnchorer = newAnchorer;
        emit AuthorizedAnchorerUpdated(previous, newAnchorer);
    }

    function anchorProof(bytes32 intentId, bytes32 proofHash) external {
        if (msg.sender != authorizedAnchorer) revert NotAuthorizedAnchorer(msg.sender);
        if (recorded[intentId]) revert ProofAlreadyAnchored(intentId);
        recorded[intentId] = true;
        proofHashes[intentId] = proofHash;
        emit ProofAnchored(intentId, proofHash, uint64(block.timestamp));
    }

    function verify(bytes32 intentId, bytes32 expectedHash) external view returns (bool) {
        return recorded[intentId] && proofHashes[intentId] == expectedHash;
    }
}

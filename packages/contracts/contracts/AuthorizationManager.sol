// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {PolicyEngine} from "./PolicyEngine.sol";

/// @title AuthorizationManager
/// @notice The on-chain counterpart the confidential execution layer
///         (a Flare Confidential Compute extension, or - while FCC
///         extension access is still rolling out - its clearly-labeled
///         software stand-in, see FCC_MODE in the environment config)
///         calls into before signing anything on an approved intent's
///         behalf.
///
///         This is the direct fix for the architecture gap identified in
///         the blueprint (Fix #4: "FCC extension trusting the relayer's
///         claim that policy passed"): `isApproved` reads PolicyEngine's
///         own on-chain event/state directly, so the signer never has to
///         trust an off-chain relayer's word for whether an intent was
///         authorized. A compromised relayer can lie to this contract
///         all it wants; it cannot make `isApproved` return true for an
///         intent PolicyEngine did not actually approve.
///
///         Only the registered `authorizedSigner` may call
///         `recordExecution`, mirroring Flare's documented
///         TeeExtensionRegistry / InstructionSender pattern, where a
///         registered extension is the sole permitted caller for a given
///         instruction pathway. Today, with FCC extension access only
///         just opening up, `authorizedSigner` is our software-based
///         signer service; the constructor and `setAuthorizedSigner`
///         make swapping in the real TEE-extension-controlled address a
///         one-line change with no other contract logic affected.
contract AuthorizationManager {
    PolicyEngine public immutable policyEngine;
    address public admin;
    address public authorizedSigner;

    /// @dev Set once execution is broadcast for an approved intent, so
    ///      the same approval can never be executed twice even if the
    ///      signer is called again for the same intentId.
    mapping(bytes32 => bool) public executed;

    event AuthorizedSignerUpdated(address indexed previousSigner, address indexed newSigner);
    event ExecutionRecorded(bytes32 indexed intentId, bytes32 indexed txCommitment, uint64 recordedAt);

    error NotAdmin(address caller);
    error NotAuthorizedSigner(address caller);
    error IntentNotApproved(bytes32 intentId);
    error AlreadyExecuted(bytes32 intentId);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin(msg.sender);
        _;
    }

    modifier onlyAuthorizedSigner() {
        if (msg.sender != authorizedSigner) revert NotAuthorizedSigner(msg.sender);
        _;
    }

    constructor(address _policyEngine, address _initialAuthorizedSigner) {
        policyEngine = PolicyEngine(_policyEngine);
        admin = msg.sender;
        authorizedSigner = _initialAuthorizedSigner;
        emit AuthorizedSignerUpdated(address(0), _initialAuthorizedSigner);
    }

    function setAuthorizedSigner(address newSigner) external onlyAdmin {
        address previous = authorizedSigner;
        authorizedSigner = newSigner;
        emit AuthorizedSignerUpdated(previous, newSigner);
    }

    /// @notice Independently checks whether `policyId`'s current
    ///         on-chain policy state indicates a given nonce was
    ///         consumed via an approved evaluation. Combined with the
    ///         `onlyAuthorizedSigner` guard on `recordExecution`, this
    ///         is what makes execution unforgeable by a compromised
    ///         off-chain relayer: the signer service calls this VIEW
    ///         function itself and gets a real on-chain answer, not a
    ///         relayer-supplied claim.
    function isApproved(
        bytes32 policyId,
        address client,
        bytes32 nonce
    ) public view returns (bool) {
        return policyEngine.approvedNonces(policyId, client, nonce);
    }

    /// @notice Called by the authorized signer immediately after it
    ///         signs and the transaction is broadcast, so `executed`
    ///         reflects reality for the audit trail and to prevent
    ///         double-execution of the same approval.
    function recordExecution(
        bytes32 intentId,
        bytes32 policyId,
        address client,
        bytes32 nonce,
        bytes32 txCommitment
    ) external onlyAuthorizedSigner {
        if (executed[intentId]) revert AlreadyExecuted(intentId);
        if (!isApproved(policyId, client, nonce)) revert IntentNotApproved(intentId);

        executed[intentId] = true;
        emit ExecutionRecorded(intentId, txCommitment, uint64(block.timestamp));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {ContractRegistry} from "@flarenetwork/flare-periphery-contracts/coston2/ContractRegistry.sol";
import {FtsoV2Interface} from "@flarenetwork/flare-periphery-contracts/coston2/FtsoV2Interface.sol";
import {IFdcVerification} from "@flarenetwork/flare-periphery-contracts/coston2/IFdcVerification.sol";
import {IWeb2Json} from "@flarenetwork/flare-periphery-contracts/coston2/IWeb2Json.sol";

/// @title PolicyEngine
/// @notice The on-chain rulebook a policy owner defines for a client
///         (an AI agent, a payroll job, a treasury automation...) to
///         operate under. This is the "policy" half of Vessent's
///         authorization pipeline (Technical Implementation Blueprint
///         §2 Steps 5-7): it resolves live FTSO pricing, optionally
///         verifies an FDC-attested external condition, and atomically
///         enforces a cumulative USD spending budget in the same
///         transaction as the approval decision.
/// @dev Production networks resolve the price oracle and FDC verifier
///      via Flare's documented ContractRegistry pattern
///      (`ContractRegistry.getFtsoV2()` / `ContractRegistry.getFdcVerification()`),
///      exactly as shown in Flare's official FTSO/FDC integration guides.
///      Those registry lookups only resolve against the real
///      FlareContractRegistry singleton, which does not exist on a bare
///      local Hardhat network, so this contract also accepts optional
///      override addresses (zero address = use the registry) purely so
///      the same contract code can be exercised against mock oracles in
///      tests without any behavioral difference in the production path.
contract PolicyEngine {
    // ---------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------

    struct Policy {
        address owner;
        uint256 maxTradeSizeUsd18; // per-intent ceiling, 18-decimal fixed point USD
        uint256 remainingBudgetUsd18; // cumulative budget, decremented atomically on approval
        uint32 priceStalenessSeconds;
        bool requiresExternalCondition;
        bytes32 externalConditionCommitment; // keccak256 commitment to the expected FDC request body
        bytes32 versionHash;
        bool active;
    }

    /// @dev Bundled to avoid a "stack too deep" error in evaluateAndAuthorize.
    struct EvaluateParams {
        bytes32 intentId;
        bytes32 policyId;
        bytes32 nonce;
        bytes21 feedId;
        uint256 assetAmount;
        uint8 assetDecimals;
        address target;
    }

    // ---------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------

    address public immutable admin;
    address public priceOracleOverride;
    address public fdcVerificationOverride;

    mapping(bytes32 => Policy) public policies;
    mapping(bytes32 => mapping(address => bool)) public allowedTargets; // policyId => target => allowed
    mapping(bytes32 => mapping(bytes21 => bool)) public allowedFeeds; // policyId => feedId => allowed
    mapping(bytes32 => mapping(address => bool)) public authorizedClients; // policyId => client => may call evaluateAndAuthorize
    mapping(bytes32 => mapping(address => mapping(bytes32 => bool))) public usedNonces; // policyId => client => nonce => used (approved OR denied)
    /// @dev Set true ONLY on an actual approval, never on denial. This is
    ///      the fix for a real bug: AuthorizationManager.isApproved used
    ///      to read `usedNonces`, which is also true after a DENIAL (the
    ///      nonce is consumed either way to block replay) - so a denied
    ///      intent's nonce incorrectly looked "approved" to any caller
    ///      checking `usedNonces` alone. `approvedNonces` is the single
    ///      source of truth for "this specific (policy, client, nonce)
    ///      was genuinely authorized".
    mapping(bytes32 => mapping(address => mapping(bytes32 => bool))) public approvedNonces;

    // ---------------------------------------------------------------
    // Events - every approval AND denial is logged; a denial is a
    // first-class, evidence-backed outcome per the blueprint, never a
    // silently discarded revert.
    // ---------------------------------------------------------------

    event PolicyCreated(bytes32 indexed policyId, address indexed owner, bytes32 versionHash);
    event PolicyRevoked(bytes32 indexed policyId, address indexed owner);
    event ClientAuthorized(bytes32 indexed policyId, address indexed client);
    event ClientRevoked(bytes32 indexed policyId, address indexed client);
    event IntentApproved(
        bytes32 indexed intentId,
        bytes32 indexed policyId,
        address indexed client,
        uint256 usdValue18,
        uint256 remainingBudgetUsd18
    );
    event IntentDenied(
        bytes32 indexed intentId,
        bytes32 indexed policyId,
        address indexed client,
        bytes32 reasonCode
    );

    // ---------------------------------------------------------------
    // Errors - reserved for genuine attacks/misuse (replay, unauthorized
    // access), never for an ordinary policy check failing. See
    // evaluateAndAuthorize for why that distinction matters.
    // ---------------------------------------------------------------

    error NotPolicyOwner(bytes32 policyId, address caller);
    error PolicyNotFound(bytes32 policyId);
    error PolicyAlreadyExists(bytes32 policyId);
    error NonceAlreadyUsed(bytes32 policyId, address client, bytes32 nonce);
    error NotAdmin(address caller);
    /// @dev evaluateAndAuthorize is a standalone permissionless contract
    ///      call - anyone can call it directly against a deployed policy,
    ///      bypassing the API/worker entirely. Without an allow-list, any
    ///      address could submit throwaway intents against someone
    ///      else's policy and burn through its remainingBudgetUsd18. This
    ///      error enforces that only clients the policy owner explicitly
    ///      authorized may consume that policy's budget at all.
    error ClientNotAuthorized(bytes32 policyId, address client);
    error RefundFailed(address to, uint256 amount);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin(msg.sender);
        _;
    }

    constructor(address _priceOracleOverride, address _fdcVerificationOverride) {
        admin = msg.sender;
        priceOracleOverride = _priceOracleOverride;
        fdcVerificationOverride = _fdcVerificationOverride;
    }

    // ---------------------------------------------------------------
    // Registry resolution
    // ---------------------------------------------------------------

    function _priceOracle() internal view returns (FtsoV2Interface) {
        if (priceOracleOverride != address(0)) return FtsoV2Interface(priceOracleOverride);
        return ContractRegistry.getFtsoV2();
    }

    function _fdcVerification() internal view returns (IFdcVerification) {
        if (fdcVerificationOverride != address(0)) return IFdcVerification(fdcVerificationOverride);
        return ContractRegistry.getFdcVerification();
    }

    /// @notice Lets the admin repoint the override addresses (e.g. after
    ///         a Coston2 FDC verifier upgrade) without redeploying.
    ///         Passing the zero address switches back to live
    ///         ContractRegistry resolution.
    function setOverrides(address _priceOracleOverride, address _fdcVerificationOverride)
        external
        onlyAdmin
    {
        priceOracleOverride = _priceOracleOverride;
        fdcVerificationOverride = _fdcVerificationOverride;
    }

    // ---------------------------------------------------------------
    // Policy lifecycle
    // ---------------------------------------------------------------

    function createPolicy(
        bytes32 policyId,
        uint256 maxTradeSizeUsd18,
        uint256 initialBudgetUsd18,
        uint32 priceStalenessSeconds,
        bool requiresExternalCondition,
        bytes32 externalConditionCommitment,
        bytes32 versionHash,
        bytes21[] calldata feedIds,
        address[] calldata targets,
        address[] calldata clients
    ) external {
        if (policies[policyId].owner != address(0)) revert PolicyAlreadyExists(policyId);

        policies[policyId] = Policy({
            owner: msg.sender,
            maxTradeSizeUsd18: maxTradeSizeUsd18,
            remainingBudgetUsd18: initialBudgetUsd18,
            priceStalenessSeconds: priceStalenessSeconds,
            requiresExternalCondition: requiresExternalCondition,
            externalConditionCommitment: externalConditionCommitment,
            versionHash: versionHash,
            active: true
        });

        for (uint256 i = 0; i < feedIds.length; i++) {
            allowedFeeds[policyId][feedIds[i]] = true;
        }
        for (uint256 i = 0; i < targets.length; i++) {
            allowedTargets[policyId][targets[i]] = true;
        }
        for (uint256 i = 0; i < clients.length; i++) {
            authorizedClients[policyId][clients[i]] = true;
            emit ClientAuthorized(policyId, clients[i]);
        }

        emit PolicyCreated(policyId, msg.sender, versionHash);
    }

    /// @notice Lets the policy owner add another authorized client (e.g.
    ///         rotating to a new signer address) without redeploying or
    ///         recreating the policy.
    function authorizeClient(bytes32 policyId, address client) external {
        Policy storage policy = policies[policyId];
        if (policy.owner == address(0)) revert PolicyNotFound(policyId);
        if (policy.owner != msg.sender) revert NotPolicyOwner(policyId, msg.sender);
        authorizedClients[policyId][client] = true;
        emit ClientAuthorized(policyId, client);
    }

    /// @notice Lets the policy owner revoke a previously authorized
    ///         client (e.g. a compromised signer) without touching
    ///         anything else about the policy.
    function revokeClient(bytes32 policyId, address client) external {
        Policy storage policy = policies[policyId];
        if (policy.owner == address(0)) revert PolicyNotFound(policyId);
        if (policy.owner != msg.sender) revert NotPolicyOwner(policyId, msg.sender);
        authorizedClients[policyId][client] = false;
        emit ClientRevoked(policyId, client);
    }

    function revokePolicy(bytes32 policyId) external {
        Policy storage policy = policies[policyId];
        if (policy.owner == address(0)) revert PolicyNotFound(policyId);
        if (policy.owner != msg.sender) revert NotPolicyOwner(policyId, msg.sender);
        policy.active = false;
        emit PolicyRevoked(policyId, msg.sender);
    }

    // ---------------------------------------------------------------
    // Authorization
    // ---------------------------------------------------------------

    /// @notice The core authorization check. Reads a live FTSO price,
    ///         optionally verifies an FDC-attested external condition,
    ///         and - only if every check passes - atomically decrements
    ///         the policy's remaining budget in the SAME transaction as
    ///         the approval (this is Fix #6 from the blueprint: doing
    ///         the check and the decrement in one atomic call is what
    ///         prevents two concurrent intents from both reading
    ///         "under budget" before either writes).
    ///
    ///         Deliberately does NOT revert on an ordinary policy
    ///         failure (stale price, oversized trade, disallowed
    ///         target/feed, failed external condition) - the blueprint
    ///         is explicit that a denial is a first-class, evidence-
    ///         backed outcome, not an error state, so it must still
    ///         produce a return value and an event a caller can build a
    ///         proof from. It DOES revert on nonce reuse, because that
    ///         is a replay attack, not a legitimate business outcome.
    /// @param fdcProof Ignored when policy.requiresExternalCondition is
    ///        false; callers may pass an empty proof struct in that case.
    function evaluateAndAuthorize(
        EvaluateParams calldata params,
        IWeb2Json.Proof calldata fdcProof
    ) external payable returns (bool approved, bytes32 reasonCode) {
        Policy storage policy = policies[params.policyId];
        if (policy.owner == address(0)) revert PolicyNotFound(params.policyId);

        // A caller not explicitly authorized for this policy is not a
        // legitimate business outcome to "deny" - this contract is
        // permissionlessly callable by anyone on a public network, so
        // without this check any address could spend down someone
        // else's policy budget directly, bypassing the API/worker.
        if (!authorizedClients[params.policyId][msg.sender]) {
            revert ClientNotAuthorized(params.policyId, msg.sender);
        }

        // Replay protection is a defense-in-depth backstop here - the
        // primary enforcement is the DB-layer unique constraint
        // (blueprint Fix #2). A collision reaching the contract at all
        // means that backstop was bypassed, which is attack-shaped, so
        // it reverts rather than returning a denial.
        if (usedNonces[params.policyId][msg.sender][params.nonce]) {
            revert NonceAlreadyUsed(params.policyId, msg.sender, params.nonce);
        }
        usedNonces[params.policyId][msg.sender][params.nonce] = true;

        if (!policy.active) {
            _refundValue();
            emit IntentDenied(params.intentId, params.policyId, msg.sender, "POLICY_INACTIVE");
            return (false, "POLICY_INACTIVE");
        }

        if (!allowedTargets[params.policyId][params.target]) {
            _refundValue();
            emit IntentDenied(params.intentId, params.policyId, msg.sender, "TARGET_NOT_ALLOWED");
            return (false, "TARGET_NOT_ALLOWED");
        }

        if (!allowedFeeds[params.policyId][params.feedId]) {
            _refundValue();
            emit IntentDenied(params.intentId, params.policyId, msg.sender, "UNSUPPORTED_FEED");
            return (false, "UNSUPPORTED_FEED");
        }

        (uint256 feedValue, int8 feedDecimals, uint64 feedTimestamp) =
            _priceOracle().getFeedById{value: msg.value}(params.feedId);

        // FTSO returns a unix timestamp, not a block number - comparing
        // against block.timestamp (also a unix timestamp) is the
        // technically correct staleness check. An earlier draft of the
        // architecture doc called this "priceStalenessBlocks", which
        // would have compared incompatible units; corrected here.
        if (block.timestamp > feedTimestamp && block.timestamp - feedTimestamp > policy.priceStalenessSeconds) {
            emit IntentDenied(params.intentId, params.policyId, msg.sender, "STALE_PRICE_FEED");
            return (false, "STALE_PRICE_FEED");
        }

        uint256 usdValue18 = _toUsd18(params.assetAmount, params.assetDecimals, feedValue, feedDecimals);

        if (usdValue18 > policy.maxTradeSizeUsd18) {
            emit IntentDenied(params.intentId, params.policyId, msg.sender, "EXCEEDS_MAX_TRADE_SIZE");
            return (false, "EXCEEDS_MAX_TRADE_SIZE");
        }

        if (policy.requiresExternalCondition) {
            bool conditionOk = _verifyExternalCondition(policy, fdcProof);
            if (!conditionOk) {
                emit IntentDenied(params.intentId, params.policyId, msg.sender, "FDC_CONDITION_FALSE");
                return (false, "FDC_CONDITION_FALSE");
            }
        }

        if (usdValue18 > policy.remainingBudgetUsd18) {
            // Distinct from EXCEEDS_MAX_TRADE_SIZE (checked above): that
            // one means "too big for a single trade", this one means
            // "policy is out of cumulative budget" - conflating them
            // into one reason code (as an earlier version of this
            // contract did) undermines the whole point of an
            // evidence-backed denial, since the proof would misreport
            // *why* the intent was actually rejected.
            emit IntentDenied(params.intentId, params.policyId, msg.sender, "EXCEEDS_REMAINING_BUDGET");
            return (false, "EXCEEDS_REMAINING_BUDGET");
        }

        // Atomic decrement in the same transaction as the approval
        // (Fix #6) - no separate read-then-write step exists for an
        // attacker (or an unlucky race) to land between.
        policy.remainingBudgetUsd18 -= usdValue18;
        approvedNonces[params.policyId][msg.sender][params.nonce] = true;

        emit IntentApproved(
            params.intentId,
            params.policyId,
            msg.sender,
            usdValue18,
            policy.remainingBudgetUsd18
        );
        return (true, bytes32(0));
    }

    /// @dev Returns any native value the caller attached to this call
    ///      back to them. Needed on denial paths reached BEFORE the fee-
    ///      charging price oracle call - without this, any msg.value a
    ///      caller optimistically attached (e.g. to cover the FTSO fee)
    ///      would otherwise be silently stranded in this contract
    ///      forever, since it has no separate withdraw/rescue function.
    function _refundValue() internal {
        if (msg.value == 0) return;
        (bool ok, ) = msg.sender.call{value: msg.value}("");
        if (!ok) revert RefundFailed(msg.sender, msg.value);
    }

    /// @notice Returns true only if the FDC proof both cryptographically
    ///         verifies AND matches the specific condition this policy
    ///         committed to at creation time - a valid-but-unrelated FDC
    ///         proof must not be accepted.
    function _verifyExternalCondition(
        Policy storage policy,
        IWeb2Json.Proof calldata fdcProof
    ) internal view returns (bool) {
        bool cryptographicallyValid = _fdcVerification().verifyWeb2Json(fdcProof);
        if (!cryptographicallyValid) return false;

        bytes32 actualCommitment = keccak256(
            abi.encode(
                fdcProof.data.requestBody.url,
                fdcProof.data.requestBody.postProcessJq,
                fdcProof.data.requestBody.abiSignature
            )
        );
        return actualCommitment == policy.externalConditionCommitment;
    }

    /// @dev Converts an asset amount into 18-decimal fixed-point USD.
    ///      MVP-scope note: uses a direct `assetAmount * feedValue`
    ///      multiplication rather than a full-precision mulDiv. For the
    ///      trade sizes this policy engine is meant to gate (bounded by
    ///      maxTradeSizeUsd18, itself a sane USD ceiling), this does not
    ///      overflow in practice, but a production deployment handling
    ///      arbitrary large integer amounts should replace this with
    ///      OpenZeppelin's Math.mulDiv for overflow-safe full precision.
    function _toUsd18(
        uint256 assetAmount,
        uint8 assetDecimals,
        uint256 feedValue,
        int8 feedDecimals
    ) internal pure returns (uint256 usd18) {
        int256 exp = int256(18) + int256(feedDecimals) - int256(uint256(assetDecimals));
        uint256 product = assetAmount * feedValue;
        if (exp >= 0) {
            usd18 = product * (10 ** uint256(exp));
        } else {
            usd18 = product / (10 ** uint256(-exp));
        }
    }

    function getPolicy(bytes32 policyId) external view returns (Policy memory) {
        return policies[policyId];
    }
}

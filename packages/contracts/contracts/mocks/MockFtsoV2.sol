// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

/// @title MockFtsoV2
/// @notice Test-only stand-in for Flare's live FtsoV2Interface, used
///         because the real FlareContractRegistry singleton does not
///         exist on a local Hardhat network. Matches
///         FtsoV2Interface.getFeedById's exact selector (name + payable
///         + parameter/return types) so PolicyEngine's interface cast
///         resolves to this mock identically to how it would resolve to
///         the real deployed contract on Coston2.
contract MockFtsoV2 {
    struct FeedData {
        uint256 value;
        int8 decimals;
        uint64 timestamp;
    }

    mapping(bytes21 => FeedData) private feeds;
    address public immutable owner;

    constructor() {
        owner = msg.sender;
    }

    function setFeed(bytes21 feedId, uint256 value, int8 decimals, uint64 timestamp) external {
        feeds[feedId] = FeedData(value, decimals, timestamp);
    }

    function getFeedById(
        bytes21 _feedId
    ) external payable returns (uint256 _value, int8 _decimals, uint64 _timestamp) {
        FeedData memory feed = feeds[_feedId];
        return (feed.value, feed.decimals, feed.timestamp);
    }
}

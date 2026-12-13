// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {euint32} from "@fhevm/solidity/lib/FHE.sol";

/// @notice Interface used by PotionPanicRealms to hand a settled match's seasonal allocation
///         and encrypted season points to the season contract.
interface IPotionPanicSeasons {
    /// @param startedAt   activation timestamp of the match; selects the receiving seasons
    /// @param players     funded human participants of the match (never NPCs)
    /// @param points      encrypted season points per player (same order); caller must have granted ACL
    /// @param weeklyAmount  token units already transferred to the season contract for the weekly track
    /// @param monthlyAmount token units already transferred to the season contract for the monthly track
    function recordMatch(
        uint40 startedAt,
        address[] calldata players,
        euint32[] calldata points,
        uint64 weeklyAmount,
        uint64 monthlyAmount
    ) external;
}

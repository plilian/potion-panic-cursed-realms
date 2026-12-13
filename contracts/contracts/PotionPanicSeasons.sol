// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint32, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPotionPanicSeasons} from "./IPotionPanicSeasons.sol";

/**
 * @title Potion Panic seasons: weekly + monthly player reward pools with confidential rankings.
 *
 * - Funded only by the seasonal allocation of settled funded matches (no platform money, no fee).
 * - Two concurrent tracks: kind 0 = "weekly", kind 1 = "monthly". Their lengths are immutable per
 *   deployment (7 d / 30 d in production; short accelerated lengths for demos and tests).
 * - Each player's season score is an encrypted sum of per-match points (loot-derived, capped per match,
 *   only the first `maxCountedMatches` matches count; at least `minMatches` required to rank).
 * - After a season ends, anyone ranks it in bounded batches: an encrypted top-3 is maintained with
 *   FHE comparisons/selects; only the three winning positions are decrypted (with KMS proof).
 * - Winners pull their own rewards. Unclaimed rewards and seasons with no eligible player roll over to
 *   the next season of the same track. Rules are immutable, so active seasons can never be changed.
 */
contract PotionPanicSeasons is IPotionPanicSeasons, ZamaEthereumConfig, ReentrancyGuardTransient {
    uint8 public constant WEEKLY = 0;
    uint8 public constant MONTHLY = 1;
    uint8 public constant TOP = 3;

    IERC7984 public immutable token;
    address public immutable realms;
    uint40 public immutable genesis;
    uint32 public immutable weeklyLength;
    uint32 public immutable monthlyLength;
    uint32 public immutable rankingDelay; // wait after season end so in-flight matches settle first
    uint8 public immutable minMatches;
    uint16 public immutable maxCountedWeekly;
    uint16 public immutable maxCountedMonthly;
    uint32 public immutable claimWindowSeasons; // unclaimed rewards roll over after this many seasons

    struct Season {
        uint64 pool; // total tokens attributed to this season (incl. rollovers in)
        uint64 paid;
        uint64 rolledOut;
        uint32 cursor; // ranking progress
        uint32 eligible;
        bool rankingStarted;
        bool rankingDone;
        bool published;
        uint8 claimedMask;
        address[3] winners;
        uint64[3] rewards;
    }

    struct PlayerSeason {
        euint32 points;
        uint16 matches;
        bool listed;
    }

    mapping(uint8 => mapping(uint32 => Season)) internal _seasons;
    mapping(uint8 => mapping(uint32 => address[])) internal _participants;
    mapping(uint8 => mapping(uint32 => mapping(address => PlayerSeason))) internal _players;
    mapping(uint8 => mapping(uint32 => euint32[3])) internal _topKey;
    mapping(uint8 => mapping(uint32 => euint32[3])) internal _topIdx; // 1-based participant index, 0 = empty

    uint256 public totalReceived;
    uint256 public totalPaid;

    event MatchRecorded(uint8 indexed kind, uint32 indexed seasonId, uint64 amount, uint256 players);
    event RankingProgress(uint8 indexed kind, uint32 indexed seasonId, uint32 cursor, uint32 eligible);
    event RankingReady(uint8 indexed kind, uint32 indexed seasonId, bytes32[] handles);
    event WinnersPublished(uint8 indexed kind, uint32 indexed seasonId, address[3] winners, uint64[3] rewards);
    event RolledOver(uint8 indexed kind, uint32 indexed fromSeason, uint32 indexed toSeason, uint64 amount);
    event RewardClaimed(uint8 indexed kind, uint32 indexed seasonId, address indexed winner, uint64 amount);

    error NotRealms();
    error BadState();
    error BadArgument();
    error NotWinner();

    constructor(
        IERC7984 token_,
        address realms_,
        uint32 weeklyLength_,
        uint32 monthlyLength_,
        uint32 rankingDelay_,
        uint8 minMatches_,
        uint16 maxCountedWeekly_,
        uint16 maxCountedMonthly_,
        uint32 claimWindowSeasons_
    ) {
        if (weeklyLength_ == 0 || monthlyLength_ < weeklyLength_ || minMatches_ == 0 || claimWindowSeasons_ == 0)
            revert BadArgument();
        token = token_;
        realms = realms_;
        genesis = uint40(block.timestamp);
        weeklyLength = weeklyLength_;
        monthlyLength = monthlyLength_;
        rankingDelay = rankingDelay_;
        minMatches = minMatches_;
        maxCountedWeekly = maxCountedWeekly_;
        maxCountedMonthly = maxCountedMonthly_;
        claimWindowSeasons = claimWindowSeasons_;
    }

    // ------------------------------------------------------------------ time

    function lengthOf(uint8 kind) public view returns (uint32) {
        return kind == WEEKLY ? weeklyLength : monthlyLength;
    }

    function seasonAt(uint8 kind, uint256 timestamp) public view returns (uint32) {
        if (timestamp < genesis) return 0;
        return uint32((timestamp - genesis) / lengthOf(kind));
    }

    function currentSeason(uint8 kind) public view returns (uint32) {
        return seasonAt(kind, block.timestamp);
    }

    function seasonBounds(uint8 kind, uint32 id) public view returns (uint40 start, uint40 end) {
        start = uint40(genesis + uint256(id) * lengthOf(kind));
        end = uint40(start + lengthOf(kind));
    }

    /// @dev A match contributes to the season containing its activation time. If that season already
    ///      started ranking (match settled very late), it goes to the next open season of the track.
    function _receivingSeason(uint8 kind, uint256 startedAt) internal view returns (uint32 id) {
        id = seasonAt(kind, startedAt);
        while (_seasons[kind][id].rankingStarted) id++;
    }

    // ------------------------------------------------------------------ recording

    function recordMatch(
        uint40 startedAt,
        address[] calldata players,
        euint32[] calldata points,
        uint64 weeklyAmount,
        uint64 monthlyAmount
    ) external override {
        if (msg.sender != realms) revert NotRealms();
        if (players.length != points.length) revert BadArgument();
        totalReceived += uint256(weeklyAmount) + monthlyAmount;
        _record(WEEKLY, startedAt, players, points, weeklyAmount, maxCountedWeekly);
        _record(MONTHLY, startedAt, players, points, monthlyAmount, maxCountedMonthly);
    }

    function _record(
        uint8 kind,
        uint40 startedAt,
        address[] calldata players,
        euint32[] calldata points,
        uint64 amount,
        uint16 maxCounted
    ) internal {
        uint32 id = _receivingSeason(kind, startedAt);
        Season storage s = _seasons[kind][id];
        s.pool += amount;
        for (uint256 i = 0; i < players.length; i++) {
            PlayerSeason storage p = _players[kind][id][players[i]];
            if (!p.listed) {
                p.listed = true;
                _participants[kind][id].push(players[i]);
            }
            if (p.matches >= maxCounted) continue; // anti-grinding: extra matches add nothing
            p.matches++;
            euint32 total = FHE.add(p.points, points[i]);
            FHE.allowThis(total);
            FHE.allow(total, players[i]);
            p.points = total;
        }
        emit MatchRecorded(kind, id, amount, players.length);
    }

    // ------------------------------------------------------------------ ranking

    /// @notice Permissionless, bounded-gas ranking step. Call repeatedly until done.
    function rankBatch(uint8 kind, uint32 id, uint32 maxCount) external {
        if (kind > MONTHLY || maxCount == 0) revert BadArgument();
        (, uint40 end) = seasonBounds(kind, id);
        if (block.timestamp < uint256(end) + rankingDelay) revert BadState();
        Season storage s = _seasons[kind][id];
        if (s.rankingDone) revert BadState();
        s.rankingStarted = true;
        address[] storage list = _participants[kind][id];
        euint32[3] storage topKey = _topKey[kind][id];
        euint32[3] storage topIdx = _topIdx[kind][id];
        uint32 stop = s.cursor + maxCount;
        if (stop > list.length) stop = uint32(list.length);
        for (uint32 i = s.cursor; i < stop; i++) {
            PlayerSeason storage p = _players[kind][id][list[i]];
            if (p.matches < minMatches) continue;
            s.eligible++;
            _insert(topKey, topIdx, FHE.add(p.points, 1), FHE.asEuint32(i + 1));
        }
        s.cursor = stop;
        emit RankingProgress(kind, id, stop, s.eligible);
        if (stop < list.length) return;

        s.rankingDone = true;
        uint32 n = s.eligible < TOP ? s.eligible : TOP;
        if (n == 0) {
            // nobody qualified: the whole pool rolls into the next season of this track
            s.published = true;
            _rollover(kind, id, s.pool);
            return;
        }
        bytes32[] memory handles = new bytes32[](n);
        for (uint256 k = 0; k < n; k++) {
            FHE.makePubliclyDecryptable(topIdx[k]);
            handles[k] = FHE.toBytes32(topIdx[k]);
        }
        emit RankingReady(kind, id, handles);
    }

    /// @dev Insert (key, idx) into an encrypted descending top-3. Strict comparison: on equal keys the
    ///      earlier participant (first to record a match this season) keeps the higher rank.
    function _insert(euint32[3] storage topKey, euint32[3] storage topIdx, euint32 key, euint32 idx) internal {
        euint32 k0 = topKey[0];
        euint32 k1 = topKey[1];
        euint32 k2 = topKey[2];
        euint32 i0 = topIdx[0];
        euint32 i1 = topIdx[1];
        euint32 i2 = topIdx[2];
        ebool g0 = FHE.gt(key, k0);
        ebool g1 = FHE.gt(key, k1);
        ebool g2 = FHE.gt(key, k2);
        euint32 nk2 = FHE.select(g1, k1, FHE.select(g2, key, k2));
        euint32 ni2 = FHE.select(g1, i1, FHE.select(g2, idx, i2));
        euint32 nk1 = FHE.select(g0, k0, FHE.select(g1, key, k1));
        euint32 ni1 = FHE.select(g0, i0, FHE.select(g1, idx, i1));
        euint32 nk0 = FHE.select(g0, key, k0);
        euint32 ni0 = FHE.select(g0, idx, i0);
        FHE.allowThis(nk0);
        FHE.allowThis(nk1);
        FHE.allowThis(nk2);
        FHE.allowThis(ni0);
        FHE.allowThis(ni1);
        FHE.allowThis(ni2);
        topKey[0] = nk0;
        topKey[1] = nk1;
        topKey[2] = nk2;
        topIdx[0] = ni0;
        topIdx[1] = ni1;
        topIdx[2] = ni2;
    }

    /// @notice Anyone may relay the KMS-signed decryption of the top positions.
    function publishWinners(uint8 kind, uint32 id, uint32[] calldata positions, bytes calldata decryptionProof) external {
        Season storage s = _seasons[kind][id];
        if (!s.rankingDone || s.published) revert BadState();
        uint32 n = s.eligible < TOP ? s.eligible : TOP;
        if (positions.length != n) revert BadArgument();
        bytes32[] memory handles = new bytes32[](n);
        bytes memory clear;
        for (uint256 k = 0; k < n; k++) {
            handles[k] = FHE.toBytes32(_topIdx[kind][id][k]);
            clear = bytes.concat(clear, abi.encode(positions[k]));
        }
        FHE.checkSignatures(handles, clear, decryptionProof);

        uint16[3] memory curve = n == 1 ? [uint16(10000), 0, 0] : n == 2
            ? [uint16(6500), 3500, 0]
            : [uint16(5000), 3000, 2000];
        address[] storage list = _participants[kind][id];
        uint64 distributed;
        for (uint256 k = 0; k < n; k++) {
            if (positions[k] == 0 || positions[k] > list.length) revert BadArgument();
            s.winners[k] = list[positions[k] - 1];
            s.rewards[k] = uint64((uint256(s.pool) * curve[k]) / 10000);
            distributed += s.rewards[k];
        }
        s.rewards[0] += s.pool - distributed; // rounding remainder to the champion
        s.published = true;
        emit WinnersPublished(kind, id, s.winners, s.rewards);
    }

    function claim(uint8 kind, uint32 id) external nonReentrant {
        Season storage s = _seasons[kind][id];
        if (!s.published) revert BadState();
        (, uint40 end) = seasonBounds(kind, id);
        if (block.timestamp > uint256(end) + uint256(claimWindowSeasons) * lengthOf(kind)) revert BadState();
        for (uint8 k = 0; k < TOP; k++) {
            if (s.winners[k] != msg.sender || (s.claimedMask & (1 << k)) != 0 || s.rewards[k] == 0) continue;
            s.claimedMask |= uint8(1 << k);
            s.paid += s.rewards[k];
            totalPaid += s.rewards[k];
            euint64 amt = FHE.asEuint64(s.rewards[k]);
            FHE.allowTransient(amt, address(token));
            token.confidentialTransfer(msg.sender, amt);
            emit RewardClaimed(kind, id, msg.sender, s.rewards[k]);
            return;
        }
        revert NotWinner();
    }

    /// @notice After the claim window, unclaimed rewards roll into the current season of the same track.
    function sweepUnclaimed(uint8 kind, uint32 id) external {
        Season storage s = _seasons[kind][id];
        if (!s.published) revert BadState();
        (, uint40 end) = seasonBounds(kind, id);
        if (block.timestamp <= uint256(end) + uint256(claimWindowSeasons) * lengthOf(kind)) revert BadState();
        uint64 left = s.pool - s.paid - s.rolledOut;
        if (left == 0) revert BadState();
        for (uint8 k = 0; k < TOP; k++) s.claimedMask |= uint8(1 << k);
        _rollover(kind, id, left);
    }

    function _rollover(uint8 kind, uint32 fromId, uint64 amount) internal {
        uint32 to = currentSeason(kind);
        if (to <= fromId) to = fromId + 1;
        while (_seasons[kind][to].rankingStarted) to++;
        _seasons[kind][fromId].rolledOut += amount;
        _seasons[kind][to].pool += amount;
        emit RolledOver(kind, fromId, to, amount);
    }

    // ------------------------------------------------------------------ views

    function getSeason(
        uint8 kind,
        uint32 id
    )
        external
        view
        returns (
            uint64 pool,
            uint64 paid,
            uint64 rolledOut,
            uint32 participantCount,
            uint32 cursor,
            uint32 eligible,
            bool rankingDone,
            bool published,
            address[3] memory winners,
            uint64[3] memory rewards
        )
    {
        Season storage s = _seasons[kind][id];
        return (
            s.pool,
            s.paid,
            s.rolledOut,
            uint32(_participants[kind][id].length),
            s.cursor,
            s.eligible,
            s.rankingDone,
            s.published,
            s.winners,
            s.rewards
        );
    }

    function playerSeason(uint8 kind, uint32 id, address player) external view returns (euint32 points, uint16 matches) {
        PlayerSeason storage p = _players[kind][id][player];
        return (p.points, p.matches);
    }

    function topHandles(uint8 kind, uint32 id) external view returns (euint32[3] memory) {
        return _topIdx[kind][id];
    }

    function participants(uint8 kind, uint32 id) external view returns (address[] memory) {
        return _participants[kind][id];
    }
}

// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint32, euint64, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IPotionPanicSeasons} from "./IPotionPanicSeasons.sol";

/**
 * @title Potion Panic: Cursed Realms: confidential realm state, scoring and prize escrow.
 *
 * One realm = one 4-slot match (humans + NPC fillers). Real-time movement and combat run on an
 * authoritative game server; this contract holds the state that must stay *secret but verifiable*:
 *
 *  - Encrypted monster profiles (the Hollow Warden 4, the two elites 5-6): weakness, resistance and
 *    the Warden's ward are drawn with FHE randomness the first time anyone hexes the target.
 *    Nobody (players, server, deployer) holds decryption rights on them.
 *  - Hex Flasks: a player submits an encrypted element. FHE compares it with the encrypted profile
 *    and publishes ONLY the outcome tier; nobody learns which element was thrown.
 *  - Sealed chest loot and encrypted carried essence; kills transfer the victim's sealed satchel.
 *  - Confidential scoring: encrypted argmax picks the prize winner (funded, extracted humans only)
 *    and the arena winner (anyone, NPCs included). Only the winning slot index is decrypted.
 *  - ERC-7984 confidential-token escrow with verified deposits, zero platform fee, pull claims,
 *    refunds and a seasonal allocation forwarded to PotionPanicSeasons.
 *
 * Trust boundary: the game server ("attestor") signs gameplay facts (roster, "player X is at chest Y",
 * "player X may hex target Z", final kill/extraction log). It can NOT read or choose any encrypted
 * value, can NOT move funds, and if it disappears funded realms become refundable after a timeout.
 */
contract PotionPanicRealms is ZamaEthereumConfig, ReentrancyGuardTransient, Ownable2Step {
    using ECDSA for bytes32;
    using MessageHashUtils for bytes32;

    // ------------------------------------------------------------------ constants
    uint8 public constant SLOTS = 4; // competing wizard slots per realm
    uint8 public constant BOSS = 4; // entity id of the central boss
    uint8 public constant ENTITIES = 7; // 0-3 wizard slots, 4 boss, 5-6 elites (hex targets: 4-6)
    uint8 public constant CHESTS = 12;
    uint8 public constant NONE = 255;
    uint8 public constant BOSS_HEX_LIMIT = 3; // per player
    uint32 public constant SEASON_POINT_CAP = 150; // per-match cap on loot-derived season points
    uint32 public constant EXTRACT_POINTS = 25;
    uint32 public constant WIN_POINTS = 50;
    uint256 public constant MAX_SESSION_BUDGET = 0.05 ether;
    uint16 public constant MAX_SESSION_ACTIONS = 64;
    uint40 public constant FINALIZE_GRACE = 30 minutes; // after scheduled end, before a stale realm can be cancelled
    uint40 public constant PUBLISH_GRACE = 2 hours; // after finalize, before an undecrypted realm can be cancelled
    uint256 public constant MAX_EVENTS = 64;

    uint8 internal constant KIND_HEX = 1;
    uint8 internal constant KIND_CHEST = 2;
    uint8 internal constant EV_KILL = 1;
    uint8 internal constant EV_CHEST = 2;
    uint8 internal constant EV_BOSS = 3;

    bytes32 public constant ROSTER_TYPEHASH =
        keccak256(
            "PotionPanicRoster(uint256 chainId,address realms,bytes32 realmId,address[4] players,uint8 humanMask,uint64 entry,uint32 duration,uint40 joinDeadline)"
        );
    bytes32 public constant ACTION_TYPEHASH =
        keccak256(
            "PotionPanicAction(uint256 chainId,address realms,bytes32 realmId,uint8 kind,uint8 slot,uint8 target,uint32 actionId,uint40 deadline)"
        );
    bytes32 public constant REPORT_TYPEHASH =
        keccak256("PotionPanicReport(uint256 chainId,address realms,bytes32 realmId,uint8 extractedMask,bytes events)");

    // ------------------------------------------------------------------ types
    enum Status {
        None,
        Funding, // funded realm waiting for verified deposits
        Active, // match running; confidential actions allowed
        Finalizing, // report applied, waiting for verified winner decryption
        Settled, // results verified; prize/season allocations made
        Refunding, // funded realm where no eligible human extracted: every deposit refundable
        Cancelled // funding failed / timed out / server failure: every deposit refundable
    }

    struct Realm {
        Status status;
        uint8 humanMask; // slots occupied by humans
        uint8 joinedMask; // humans that joined on-chain
        uint8 confirmedMask; // deposits verified by KMS-signed decryption
        uint8 extractedMask; // from the final report
        uint8 prizeWinner; // NONE until settled
        uint8 arenaWinner; // NONE until settled
        uint8 claimedMask; // prize/refund claimed per slot
        uint16 chestMask; // chests sealed loot already generated
        uint16 winnerBps; // snapshot of allocation rules at creation
        uint16 weeklyBps;
        uint32 duration;
        uint40 joinDeadline;
        uint40 startedAt;
        uint40 finalizedAt;
        uint64 entry; // token base units per funded human (0 = free realm)
        uint64 prizeAmount; // set at settlement
        address attestor; // snapshot of the attestor key at creation
        address[4] players; // wallet per slot (zero = NPC or guest)
        address[4] sessionKeys;
    }

    struct Profile {
        bool init;
        euint8 weakness;
        euint8 resistance;
        euint8 ward; // boss only
        ebool wardBroken; // boss only
    }

    struct Session {
        address owner;
        bytes32 realmId;
        uint40 expiry;
        uint16 actionsLeft;
    }

    // ------------------------------------------------------------------ storage
    IERC7984 public immutable token;
    IPotionPanicSeasons public seasons;
    address public attestor;
    uint16 public winnerBps;
    uint16 public weeklyBps; // monthly = 10000 - winner - weekly
    uint64 public maxEntry;

    mapping(bytes32 => Realm) internal _realms;
    mapping(bytes32 => mapping(uint8 => Profile)) internal _profiles;
    mapping(bytes32 => mapping(uint8 => euint32)) internal _carried;
    mapping(bytes32 => mapping(uint8 => euint64)) internal _deposits;
    mapping(bytes32 => mapping(uint8 => ebool)) internal _depositOk;
    mapping(bytes32 => mapping(uint8 => euint32)) internal _finalScore;
    mapping(bytes32 => mapping(uint8 => euint32)) internal _seasonPoints;
    mapping(bytes32 => euint8) internal _prizeWinnerEnc;
    mapping(bytes32 => euint8) internal _arenaWinnerEnc;
    mapping(bytes32 => mapping(uint16 => uint8)) public hexCount; // (slot << 8 | target) => uses
    mapping(bytes32 => mapping(uint32 => bool)) public actionUsed;
    mapping(bytes32 => mapping(uint32 => euint8)) internal _hexResult;
    mapping(address => Session) public sessions;

    /// @notice Public, fee-free accounting of confirmed deposits (token base units).
    struct Ledger {
        uint256 confirmedDeposits;
        uint256 prizeAllocated;
        uint256 seasonAllocated;
        uint256 refundAllocated;
        uint256 prizePaid;
        uint256 refundPaid;
    }
    Ledger public ledger;

    // ------------------------------------------------------------------ events
    event RealmCreated(bytes32 indexed realmId, uint8 humanMask, uint64 entry, uint32 duration);
    event PlayerJoined(bytes32 indexed realmId, uint8 slot, address indexed player, address sessionKey);
    event DepositSubmitted(bytes32 indexed realmId, uint8 slot, bytes32 okHandle);
    event DepositVerified(bytes32 indexed realmId, uint8 slot, bool ok);
    event RealmActivated(bytes32 indexed realmId, uint40 startedAt);
    event HexCast(bytes32 indexed realmId, uint32 indexed actionId, uint8 slot, uint8 target, bytes32 resultHandle);
    event ChestOpened(bytes32 indexed realmId, uint8 chestId, uint8 slot);
    event RealmFinalized(bytes32 indexed realmId, uint8 extractedMask, bytes32 prizeHandle, bytes32 arenaHandle);
    event RealmSettled(bytes32 indexed realmId, uint8 prizeWinner, uint8 arenaWinner, uint64 prize, uint64 seasonShare);
    event RealmRefunding(bytes32 indexed realmId);
    event RealmCancelled(bytes32 indexed realmId, uint8 reason);
    event PrizeClaimed(bytes32 indexed realmId, address indexed winner, uint64 amount);
    event RefundClaimed(bytes32 indexed realmId, address indexed player, uint8 slot);
    event SessionRevoked(address indexed sessionKey);
    event ConfigChanged(address attestor, uint16 winnerBps, uint16 weeklyBps, uint64 maxEntry);

    // ------------------------------------------------------------------ errors
    error BadSignature();
    error BadState();
    error NotParticipant();
    error AlreadyUsed();
    error Expired();
    error LimitReached();
    error BadArgument();
    error TransferFailed();

    constructor(
        IERC7984 token_,
        address attestor_,
        uint16 winnerBps_,
        uint16 weeklyBps_,
        uint64 maxEntry_
    ) Ownable(msg.sender) {
        token = token_;
        _setConfig(attestor_, winnerBps_, weeklyBps_, maxEntry_);
    }

    // ================================================================== admin (future realms only)

    /// @notice One-time wiring of the season contract (deploy order: realms -> seasons -> setSeasons).
    function setSeasons(IPotionPanicSeasons seasons_) external onlyOwner {
        if (address(seasons) != address(0) || address(seasons_) == address(0)) revert BadState();
        seasons = seasons_;
    }

    /// @notice Changes apply only to realms created afterwards (each realm snapshots its rules).
    ///         There is no function that can move escrowed or seasonal funds.
    function setConfig(address attestor_, uint16 winnerBps_, uint16 weeklyBps_, uint64 maxEntry_) external onlyOwner {
        _setConfig(attestor_, winnerBps_, weeklyBps_, maxEntry_);
    }

    function _setConfig(address attestor_, uint16 winnerBps_, uint16 weeklyBps_, uint64 maxEntry_) internal {
        if (attestor_ == address(0) || uint256(winnerBps_) + weeklyBps_ > 10000 || winnerBps_ < 5000) revert BadArgument();
        attestor = attestor_;
        winnerBps = winnerBps_;
        weeklyBps = weeklyBps_;
        maxEntry = maxEntry_;
        emit ConfigChanged(attestor_, winnerBps_, weeklyBps_, maxEntry_);
    }

    // ================================================================== joining

    /**
     * @notice Join (and lazily create) a realm from the server-signed roster.
     * @dev For funded realms this pulls `entry` confidential tokens (the caller must have made this
     *      contract an ERC-7984 operator) and publishes only an encrypted "deposit ok" boolean.
     *      Optionally registers a restricted session key and forwards `msg.value` to it as a gas
     *      budget so in-match actions need no wallet pop-ups.
     */
    function joinRealm(
        bytes32 realmId,
        address[4] calldata players,
        uint8 humanMask,
        uint64 entry,
        uint32 duration,
        uint40 joinDeadline,
        bytes calldata rosterSig,
        uint8 slot,
        address sessionKey,
        uint40 sessionExpiry
    ) external payable nonReentrant {
        Realm storage r = _realms[realmId];
        if (r.status == Status.None) {
            _createRealm(realmId, players, humanMask, entry, duration, joinDeadline, rosterSig);
        } else {
            // the roster is immutable once created; the caller must present the same one
            if (keccak256(abi.encode(players)) != keccak256(abi.encode(r.players))) revert BadArgument();
        }
        if (slot >= SLOTS || r.players[slot] != msg.sender || (r.humanMask & (1 << slot)) == 0) revert NotParticipant();
        if ((r.joinedMask & (1 << slot)) != 0) revert AlreadyUsed();
        if (block.timestamp > r.joinDeadline) revert Expired();
        if (r.status != Status.Funding && r.status != Status.Active) revert BadState();
        if (r.status == Status.Active && r.entry == 0 && block.timestamp > r.startedAt + r.duration) revert Expired();
        r.joinedMask |= uint8(1 << slot);

        if (sessionKey != address(0)) {
            if (sessionKey == msg.sender || sessions[sessionKey].owner != address(0)) revert BadArgument();
            if (sessionExpiry <= block.timestamp || sessionExpiry > block.timestamp + 2 hours) revert BadArgument();
            if (msg.value > MAX_SESSION_BUDGET) revert BadArgument();
            sessions[sessionKey] = Session(msg.sender, realmId, sessionExpiry, MAX_SESSION_ACTIONS);
            r.sessionKeys[slot] = sessionKey;
        } else if (msg.value != 0) {
            revert BadArgument();
        }

        if (r.entry > 0) {
            euint64 amount = FHE.asEuint64(r.entry);
            FHE.allowTransient(amount, address(token));
            euint64 transferred = token.confidentialTransferFrom(msg.sender, address(this), amount);
            FHE.allowThis(transferred);
            FHE.allow(transferred, msg.sender);
            _deposits[realmId][slot] = transferred;
            ebool ok = FHE.eq(transferred, r.entry);
            FHE.allowThis(ok);
            FHE.makePubliclyDecryptable(ok);
            _depositOk[realmId][slot] = ok;
            emit DepositSubmitted(realmId, slot, FHE.toBytes32(ok));
        }
        emit PlayerJoined(realmId, slot, msg.sender, sessionKey);

        if (msg.value > 0) {
            (bool sent, ) = sessionKey.call{value: msg.value}("");
            if (!sent) revert TransferFailed();
        }
    }

    function _createRealm(
        bytes32 realmId,
        address[4] calldata players,
        uint8 humanMask,
        uint64 entry,
        uint32 duration,
        uint40 joinDeadline,
        bytes calldata rosterSig
    ) internal {
        bytes32 digest = keccak256(
            abi.encode(
                ROSTER_TYPEHASH,
                block.chainid,
                address(this),
                realmId,
                players,
                humanMask,
                entry,
                duration,
                joinDeadline
            )
        ).toEthSignedMessageHash();
        if (digest.recover(rosterSig) != attestor) revert BadSignature();
        if (humanMask == 0 || humanMask >= 16 || duration < 60 || duration > 30 minutes) revert BadArgument();
        if (joinDeadline < block.timestamp || joinDeadline > block.timestamp + 1 hours) revert Expired();
        uint8 humans;
        for (uint8 i = 0; i < SLOTS; i++) {
            bool human = (humanMask & (1 << i)) != 0;
            if (!human && players[i] != address(0)) revert BadArgument();
            if (human) {
                humans++;
                for (uint8 j = 0; j < i; j++) if (players[i] != address(0) && players[j] == players[i]) revert BadArgument();
            }
            if (entry > 0 && human && players[i] == address(0)) revert BadArgument();
        }
        if (entry > 0) {
            if (humans < 2 || entry > maxEntry || address(seasons) == address(0)) revert BadArgument();
        }
        Realm storage r = _realms[realmId];
        r.players = players;
        r.humanMask = humanMask;
        r.entry = entry;
        r.duration = duration;
        r.joinDeadline = joinDeadline;
        r.attestor = attestor;
        r.winnerBps = winnerBps;
        r.weeklyBps = weeklyBps;
        r.prizeWinner = NONE;
        r.arenaWinner = NONE;
        emit RealmCreated(realmId, humanMask, entry, duration);
        if (entry == 0) {
            r.status = Status.Active;
            r.startedAt = uint40(block.timestamp);
            emit RealmActivated(realmId, r.startedAt);
        } else {
            r.status = Status.Funding;
        }
    }

    /// @notice Anyone may relay the KMS-signed decryption of a deposit check.
    function confirmDeposit(bytes32 realmId, uint8 slot, bool ok, bytes calldata decryptionProof) external {
        Realm storage r = _realms[realmId];
        if (r.status != Status.Funding || slot >= SLOTS) revert BadState();
        if ((r.joinedMask & (1 << slot)) == 0 || (r.confirmedMask & (1 << slot)) != 0) revert BadState();
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(_depositOk[realmId][slot]);
        FHE.checkSignatures(handles, abi.encode(ok), decryptionProof);
        emit DepositVerified(realmId, slot, ok);
        if (!ok) {
            _cancel(realmId, 1);
            return;
        }
        r.confirmedMask |= uint8(1 << slot);
        ledger.confirmedDeposits += r.entry;
        if (r.confirmedMask == r.humanMask) {
            r.status = Status.Active;
            r.startedAt = uint40(block.timestamp);
            emit RealmActivated(realmId, r.startedAt);
        }
    }

    /// @notice Funding did not complete before the join deadline: everyone who deposited is refundable.
    function cancelFunding(bytes32 realmId) external {
        Realm storage r = _realms[realmId];
        if (r.status != Status.Funding || block.timestamp <= r.joinDeadline) revert BadState();
        _cancel(realmId, 2);
    }

    /// @notice Server failure / never-finalized or never-published realm: refunds instead of locking funds.
    function cancelStale(bytes32 realmId) external {
        Realm storage r = _realms[realmId];
        bool staleActive = r.status == Status.Active &&
            block.timestamp > uint256(r.startedAt) + r.duration + FINALIZE_GRACE;
        bool stalePublish = r.status == Status.Finalizing && block.timestamp > uint256(r.finalizedAt) + PUBLISH_GRACE;
        if (!staleActive && !stalePublish) revert BadState();
        _cancel(realmId, staleActive ? 3 : 4);
    }

    function _cancel(bytes32 realmId, uint8 reason) internal {
        Realm storage r = _realms[realmId];
        // confirmed deposits move from "escrow" to "refund allocated"; unconfirmed encrypted deposits are
        // refunded with their actual (possibly zero) encrypted amount and never entered the public ledger.
        ledger.refundAllocated += uint256(r.entry) * _popcount(r.confirmedMask);
        r.status = Status.Cancelled;
        emit RealmCancelled(realmId, reason);
    }

    // ================================================================== sessions

    function revokeSession(address sessionKey) external {
        Session storage s = sessions[sessionKey];
        if (s.owner != msg.sender && sessionKey != msg.sender) revert NotParticipant();
        s.expiry = 0;
        s.actionsLeft = 0;
        emit SessionRevoked(sessionKey);
    }

    /// @dev msg.sender must be the slot's wallet or a live session key bound to this realm & wallet.
    function _authorizeActor(bytes32 realmId, Realm storage r, uint8 slot) internal {
        if (slot >= SLOTS || (r.joinedMask & (1 << slot)) == 0) revert NotParticipant();
        address owner_ = r.players[slot];
        if (msg.sender == owner_) return;
        Session storage s = sessions[msg.sender];
        if (s.owner != owner_ || s.realmId != realmId) revert NotParticipant();
        if (block.timestamp > s.expiry) revert Expired();
        if (s.actionsLeft == 0) revert LimitReached();
        s.actionsLeft--;
    }

    function _verifyAction(
        bytes32 realmId,
        Realm storage r,
        uint8 kind,
        uint8 slot,
        uint8 target,
        uint32 actionId,
        uint40 deadline,
        bytes calldata sig
    ) internal {
        if (r.status != Status.Active) revert BadState();
        if (block.timestamp > deadline) revert Expired();
        if (actionUsed[realmId][actionId]) revert AlreadyUsed();
        bytes32 digest = keccak256(
            abi.encode(ACTION_TYPEHASH, block.chainid, address(this), realmId, kind, slot, target, actionId, deadline)
        ).toEthSignedMessageHash();
        if (digest.recover(sig) != r.attestor) revert BadSignature();
        actionUsed[realmId][actionId] = true;
    }

    function _allowCarried(bytes32 realmId, Realm storage r, uint8 slot, euint32 v) internal {
        FHE.allowThis(v);
        if (r.players[slot] != address(0)) FHE.allow(v, r.players[slot]);
        if (r.sessionKeys[slot] != address(0)) FHE.allow(v, r.sessionKeys[slot]);
        _carried[realmId][slot] = v;
    }

    // ================================================================== confidential gameplay

    function _profile(bytes32 realmId, uint8 target) internal returns (Profile storage p) {
        p = _profiles[realmId][target];
        if (p.init) return p;
        p.init = true;
        euint8 w = FHE.randEuint8(4);
        // resistance = weakness + (1..3) mod 4, offset drawn independently => learning one trait
        // narrows but never determines the other. A 16-bit draw keeps the mod-3 bias below 0.002 %.
        euint8 offset = FHE.add(FHE.asEuint8(FHE.rem(FHE.randEuint16(), 3)), 1);
        euint8 res = FHE.rem(FHE.add(w, offset), 4);
        FHE.allowThis(w);
        FHE.allowThis(res);
        p.weakness = w;
        p.resistance = res;
        if (target == BOSS) {
            euint8 ward = FHE.randEuint8(4); // independent of weakness
            ebool broken = FHE.asEbool(false);
            FHE.allowThis(ward);
            FHE.allowThis(broken);
            p.ward = ward;
            p.wardBroken = broken;
        }
    }

    /**
     * @notice Throw a Hex Flask at an encrypted target.
     * @param spell encrypted uint8 element: 0 Ember, 1 Frost, 2 Venom, 3 Arcane (higher bits ignored)
     * @dev Publicly decryptable output: the tier only: 0 resisted, 1 normal, 2 critical,
     *      3 Warden ward shattered. Nothing else is revealed, not even the element.
     */
    function castHex(
        bytes32 realmId,
        uint8 slot,
        uint8 target,
        uint32 actionId,
        uint40 deadline,
        bytes calldata attestation,
        externalEuint8 spell,
        bytes calldata inputProof
    ) external returns (bytes32 resultHandle) {
        Realm storage r = _realms[realmId];
        _authorizeActor(realmId, r, slot);
        _verifyAction(realmId, r, KIND_HEX, slot, target, actionId, deadline, attestation);
        if (target < BOSS || target >= ENTITIES) revert BadArgument(); // monsters only: Warden + elites
        uint16 key = (uint16(slot) << 8) | target;
        uint8 used = hexCount[realmId][key];
        if (used >= (target == BOSS ? BOSS_HEX_LIMIT : 1)) revert LimitReached();
        hexCount[realmId][key] = used + 1;

        Profile storage p = _profile(realmId, target);
        euint8 s = FHE.fromExternal(spell, inputProof);
        euint8 element = FHE.and(s, 3);

        euint8 tier = FHE.select(
            FHE.eq(element, p.weakness),
            FHE.asEuint8(2),
            FHE.select(FHE.eq(element, p.resistance), FHE.asEuint8(0), FHE.asEuint8(1))
        );
        if (target == BOSS) {
            ebool shatter = FHE.and(FHE.eq(element, p.ward), FHE.not(p.wardBroken));
            ebool broken = FHE.or(p.wardBroken, shatter);
            FHE.allowThis(broken);
            p.wardBroken = broken;
            tier = FHE.select(shatter, FHE.asEuint8(3), tier);
        }
        euint8 result = tier;
        FHE.allowThis(result);
        FHE.makePubliclyDecryptable(result);
        _hexResult[realmId][actionId] = result;
        resultHandle = FHE.toBytes32(result);
        emit HexCast(realmId, actionId, slot, target, resultHandle);
    }

    /// @notice Open a chest the server attests this player reached first. Loot is generated now,
    ///         encrypted, and only the opener (and their session key) can decrypt their carried total.
    function openChest(
        bytes32 realmId,
        uint8 slot,
        uint8 chestId,
        uint32 actionId,
        uint40 deadline,
        bytes calldata attestation
    ) external {
        Realm storage r = _realms[realmId];
        _authorizeActor(realmId, r, slot);
        _verifyAction(realmId, r, KIND_CHEST, slot, chestId, actionId, deadline, attestation);
        _grantChest(realmId, r, slot, chestId, true);
    }

    function _grantChest(bytes32 realmId, Realm storage r, uint8 slot, uint8 chestId, bool strict) internal {
        if (chestId >= CHESTS || slot >= SLOTS) revert BadArgument();
        uint16 bit = uint16(1) << chestId;
        if ((r.chestMask & bit) != 0) {
            if (strict) revert AlreadyUsed();
            return;
        }
        r.chestMask |= bit;
        euint32 value = FHE.add(FHE.asEuint32(FHE.randEuint8(16)), 8); // 8..23
        ebool rare = FHE.eq(FHE.randEuint8(16), 0); // 1/16 rare relic
        value = FHE.add(value, FHE.select(rare, FHE.asEuint32(48), FHE.asEuint32(0)));
        _allowCarried(realmId, r, slot, FHE.add(_carried[realmId][slot], value));
        emit ChestOpened(realmId, chestId, slot);
    }

    // ================================================================== finalization & scoring

    /**
     * @notice Apply the server-signed end-of-match report and compute encrypted winners.
     * @param events packed 3-byte records in chronological order:
     *        [1, victim, killer] kill (killer 255 = environment: satchel lost)
     *        [2, slot, chestId]  chest opened (applied only if its loot was not generated on-chain yet)
     *        [3, slot, 0]        boss slain by slot (sealed relic)
     * @dev Permissionless: any participant (usually via session key) can submit it and pay the gas.
     */
    function finalize(bytes32 realmId, uint8 extractedMask, bytes calldata events, bytes calldata reportSig) external {
        Realm storage r = _realms[realmId];
        if (r.status != Status.Active) revert BadState();
        if (extractedMask >= 16 || events.length % 3 != 0 || events.length / 3 > MAX_EVENTS) revert BadArgument();
        bytes32 digest = keccak256(
            abi.encode(REPORT_TYPEHASH, block.chainid, address(this), realmId, extractedMask, keccak256(events))
        ).toEthSignedMessageHash();
        if (digest.recover(reportSig) != r.attestor) revert BadSignature();

        for (uint256 i = 0; i < events.length; i += 3) {
            uint8 kind = uint8(events[i]);
            uint8 a = uint8(events[i + 1]);
            uint8 b = uint8(events[i + 2]);
            if (kind == EV_KILL) {
                if (a >= SLOTS || a == b) revert BadArgument();
                euint32 loot = _carried[realmId][a];
                if (b < SLOTS) _allowCarried(realmId, r, b, FHE.add(_carried[realmId][b], loot));
                _allowCarried(realmId, r, a, FHE.asEuint32(0));
            } else if (kind == EV_CHEST) {
                _grantChest(realmId, r, a, b, false);
            } else if (kind == EV_BOSS) {
                if (a >= SLOTS) revert BadArgument();
                euint32 relic = FHE.add(FHE.asEuint32(FHE.randEuint8(64)), 60); // 60..123
                _allowCarried(realmId, r, a, FHE.add(_carried[realmId][a], relic));
            } else {
                revert BadArgument();
            }
        }

        r.extractedMask = extractedMask;
        r.finalizedAt = uint40(block.timestamp);
        uint8 prizeMask = r.entry > 0 ? (extractedMask & r.confirmedMask) : 0;

        // final scores: carried essence of extracted wizards; random low byte = fair tie-break
        euint32[4] memory keys;
        for (uint8 i = 0; i < SLOTS; i++) {
            if ((extractedMask & (1 << i)) == 0) continue;
            euint32 score = FHE.min(_carried[realmId][i], uint32(0xFFFFFF));
            FHE.allowThis(score);
            if (r.players[i] != address(0)) FHE.allow(score, r.players[i]);
            _finalScore[realmId][i] = score;
            keys[i] = FHE.add(FHE.shl(score, 8), FHE.asEuint32(FHE.randEuint8()));
        }
        // season points for funded humans (extraction required to earn loot points)
        if (r.entry > 0) {
            for (uint8 i = 0; i < SLOTS; i++) {
                if ((r.confirmedMask & (1 << i)) == 0) continue;
                euint32 pts = (prizeMask & (1 << i)) != 0
                    ? FHE.add(FHE.min(_finalScore[realmId][i], SEASON_POINT_CAP), EXTRACT_POINTS)
                    : FHE.asEuint32(0);
                FHE.allowThis(pts);
                FHE.allow(pts, r.players[i]);
                _seasonPoints[realmId][i] = pts;
            }
        }

        (bool needPrize, uint8 prizeSlot) = _argmax(realmId, keys, prizeMask, true);
        (bool needArena, uint8 arenaSlot) = _argmax(realmId, keys, extractedMask, false);
        r.prizeWinner = prizeSlot;
        r.arenaWinner = arenaSlot;

        emit RealmFinalized(
            realmId,
            extractedMask,
            needPrize ? FHE.toBytes32(_prizeWinnerEnc[realmId]) : bytes32(0),
            needArena ? FHE.toBytes32(_arenaWinnerEnc[realmId]) : bytes32(0)
        );
        if (needPrize || needArena) {
            r.status = Status.Finalizing;
        } else {
            _settle(realmId, r);
        }
    }

    /// @dev Encrypted argmax over `mask`. With 0 or 1 candidates the answer is public already, so no
    ///      decryption is requested (returns need=false and the slot). Otherwise stores the encrypted
    ///      index, makes ONLY it publicly decryptable and returns need=true.
    function _argmax(
        bytes32 realmId,
        euint32[4] memory keys,
        uint8 mask,
        bool prize
    ) internal returns (bool need, uint8 slot) {
        uint8 n = _popcount(mask);
        if (n == 0) return (false, NONE);
        euint32 best;
        euint8 idx;
        bool first = true;
        for (uint8 i = 0; i < SLOTS; i++) {
            if ((mask & (1 << i)) == 0) continue;
            if (first) {
                best = keys[i];
                idx = FHE.asEuint8(i);
                slot = i;
                first = false;
                continue;
            }
            ebool better = FHE.gt(keys[i], best);
            best = FHE.select(better, keys[i], best);
            idx = FHE.select(better, FHE.asEuint8(i), idx);
        }
        if (n == 1) return (false, slot);
        FHE.allowThis(idx);
        FHE.makePubliclyDecryptable(idx);
        if (prize) _prizeWinnerEnc[realmId] = idx;
        else _arenaWinnerEnc[realmId] = idx;
        return (true, NONE);
    }

    /// @notice Anyone may relay the KMS-signed decryption of the winner indices.
    function publishResults(
        bytes32 realmId,
        uint8 prizeWinner_,
        uint8 arenaWinner_,
        bytes calldata decryptionProof
    ) external nonReentrant {
        Realm storage r = _realms[realmId];
        if (r.status != Status.Finalizing) revert BadState();
        bool needPrize = FHE.isInitialized(_prizeWinnerEnc[realmId]);
        bool needArena = FHE.isInitialized(_arenaWinnerEnc[realmId]);
        bytes32[] memory handles = new bytes32[]((needPrize ? 1 : 0) + (needArena ? 1 : 0));
        bytes memory clear;
        uint256 k;
        if (needPrize) {
            handles[k++] = FHE.toBytes32(_prizeWinnerEnc[realmId]);
            clear = abi.encode(prizeWinner_);
        }
        if (needArena) {
            handles[k++] = FHE.toBytes32(_arenaWinnerEnc[realmId]);
            clear = bytes.concat(clear, abi.encode(arenaWinner_));
        }
        FHE.checkSignatures(handles, clear, decryptionProof);
        if (needPrize) {
            if (prizeWinner_ >= SLOTS || (r.extractedMask & r.confirmedMask & (1 << prizeWinner_)) == 0) revert BadArgument();
            r.prizeWinner = prizeWinner_;
        }
        if (needArena) {
            if (arenaWinner_ >= SLOTS || (r.extractedMask & (1 << arenaWinner_)) == 0) revert BadArgument();
            r.arenaWinner = arenaWinner_;
        }
        _settle(realmId, r);
    }

    function _settle(bytes32 realmId, Realm storage r) internal {
        if (r.entry == 0) {
            r.status = Status.Settled;
            emit RealmSettled(realmId, NONE, r.arenaWinner, 0, 0);
            return;
        }
        if (r.prizeWinner == NONE) {
            // no funded human extracted: everyone gets their deposit back, nothing goes to seasons
            r.status = Status.Refunding;
            ledger.refundAllocated += uint256(r.entry) * _popcount(r.confirmedMask);
            emit RealmRefunding(realmId);
            return;
        }
        uint64 pool = r.entry * _popcount(r.confirmedMask);
        uint64 prize = uint64((uint256(pool) * r.winnerBps) / 10000);
        uint64 weekly = uint64((uint256(pool) * r.weeklyBps) / 10000);
        uint64 monthly = pool - prize - weekly; // remainder: nothing is lost to rounding
        r.prizeAmount = prize;
        r.status = Status.Settled;
        ledger.prizeAllocated += prize;
        ledger.seasonAllocated += uint256(weekly) + monthly;

        uint8 n = _popcount(r.confirmedMask);
        address[] memory ps = new address[](n);
        euint32[] memory pts = new euint32[](n);
        uint8 k;
        for (uint8 i = 0; i < SLOTS; i++) {
            if ((r.confirmedMask & (1 << i)) == 0) continue;
            euint32 p = _seasonPoints[realmId][i];
            if (i == r.prizeWinner) p = FHE.add(p, WIN_POINTS);
            FHE.allowThis(p);
            FHE.allow(p, address(seasons));
            ps[k] = r.players[i];
            pts[k] = p;
            k++;
        }
        if (weekly + monthly > 0) {
            euint64 amt = FHE.asEuint64(weekly + monthly);
            FHE.allowTransient(amt, address(token));
            token.confidentialTransfer(address(seasons), amt);
        }
        seasons.recordMatch(r.startedAt, ps, pts, weekly, monthly);
        emit RealmSettled(realmId, r.prizeWinner, r.arenaWinner, prize, weekly + monthly);
    }

    // ================================================================== claims (pull, user-funded)

    function claimPrize(bytes32 realmId) external nonReentrant {
        Realm storage r = _realms[realmId];
        if (r.status != Status.Settled || r.prizeWinner == NONE) revert BadState();
        uint8 w = r.prizeWinner;
        if (r.players[w] != msg.sender) revert NotParticipant();
        if ((r.claimedMask & (1 << w)) != 0) revert AlreadyUsed();
        r.claimedMask |= uint8(1 << w);
        ledger.prizePaid += r.prizeAmount;
        euint64 amt = FHE.asEuint64(r.prizeAmount);
        FHE.allowTransient(amt, address(token));
        token.confidentialTransfer(msg.sender, amt);
        emit PrizeClaimed(realmId, msg.sender, r.prizeAmount);
    }

    function claimRefund(bytes32 realmId, uint8 slot) external nonReentrant {
        Realm storage r = _realms[realmId];
        if (r.status != Status.Refunding && r.status != Status.Cancelled) revert BadState();
        if (slot >= SLOTS || r.players[slot] != msg.sender || (r.joinedMask & (1 << slot)) == 0) revert NotParticipant();
        if (r.entry == 0) revert BadState();
        if ((r.claimedMask & (1 << slot)) != 0) revert AlreadyUsed();
        r.claimedMask |= uint8(1 << slot);
        if ((r.confirmedMask & (1 << slot)) != 0) ledger.refundPaid += r.entry;
        euint64 amt = _deposits[realmId][slot]; // the actual encrypted amount that was transferred in
        FHE.allowTransient(amt, address(token));
        token.confidentialTransfer(msg.sender, amt);
        emit RefundClaimed(realmId, msg.sender, slot);
    }

    // ================================================================== views

    function getRealm(
        bytes32 realmId
    )
        external
        view
        returns (
            Status status,
            uint8 humanMask,
            uint8 joinedMask,
            uint8 confirmedMask,
            uint8 extractedMask,
            uint8 prizeWinner,
            uint8 arenaWinner,
            uint8 claimedMask,
            uint64 entry,
            uint64 prizeAmount,
            uint40 startedAt,
            uint32 duration,
            uint40 joinDeadline,
            uint16 chestMask
        )
    {
        Realm storage r = _realms[realmId];
        return (
            r.status,
            r.humanMask,
            r.joinedMask,
            r.confirmedMask,
            r.extractedMask,
            r.prizeWinner,
            r.arenaWinner,
            r.claimedMask,
            r.entry,
            r.prizeAmount,
            r.startedAt,
            r.duration,
            r.joinDeadline,
            r.chestMask
        );
    }

    function getPlayers(bytes32 realmId) external view returns (address[4] memory players, address[4] memory keys) {
        Realm storage r = _realms[realmId];
        return (r.players, r.sessionKeys);
    }

    function getRules(bytes32 realmId) external view returns (uint16, uint16, address, uint40) {
        Realm storage r = _realms[realmId];
        return (r.winnerBps, r.weeklyBps, r.attestor, r.finalizedAt);
    }

    /// @notice Encrypted handles a participant may decrypt with their own key (user decryption).
    function carriedHandle(bytes32 realmId, uint8 slot) external view returns (euint32) {
        return _carried[realmId][slot];
    }

    function finalScoreHandle(bytes32 realmId, uint8 slot) external view returns (euint32) {
        return _finalScore[realmId][slot];
    }

    function seasonPointsHandle(bytes32 realmId, uint8 slot) external view returns (euint32) {
        return _seasonPoints[realmId][slot];
    }

    /// @notice Publicly decryptable handles (hex outcomes, deposit checks, winner indices).
    function hexResultHandle(bytes32 realmId, uint32 actionId) external view returns (euint8) {
        return _hexResult[realmId][actionId];
    }

    function depositOkHandle(bytes32 realmId, uint8 slot) external view returns (ebool) {
        return _depositOk[realmId][slot];
    }

    function winnerHandles(bytes32 realmId) external view returns (euint8 prize, euint8 arena) {
        return (_prizeWinnerEnc[realmId], _arenaWinnerEnc[realmId]);
    }

    /// @notice Encrypted profile handles are exposed for transparency (anyone can see they exist and
    ///         that no one is allowed to decrypt them); the ACL grants access to this contract only.
    function profileHandles(bytes32 realmId, uint8 target) external view returns (bool init, euint8 w, euint8 res, euint8 ward) {
        Profile storage p = _profiles[realmId][target];
        return (p.init, p.weakness, p.resistance, p.ward);
    }

    function _popcount(uint8 x) internal pure returns (uint8 c) {
        while (x != 0) {
            c += x & 1;
            x >>= 1;
        }
    }

    receive() external payable {
        revert BadArgument();
    }
}

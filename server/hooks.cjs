/*
 * Chain-integration hooks for the authoritative match server.
 * The default implementations are no-ops so the game runs without any blockchain.
 * The Zama/Sepolia layer replaces these functions (mutate this object or call
 * server.setHooks({...})). All hooks are called synchronously from the server
 * loop; long work must be made asynchronous by the hook itself.
 *
 * Room object (read-mostly):
 *   room.id, room.code, room.mode ('quick'|'solo'|'private'|'prize'), room.engineMode ('practice'|'verified'),
 *   room.state ('forming'|'funding'|'active'|'ended'|'cancelled'),
 *   room.members[i] = { token, slot, name, hero, wallet }   (slot = wizard slot / chain entity id)
 *   room.game  (engine state; never send it to clients: use Arena.view)
 *   room.begin()                      start a 'funding' room (prize)
 *   room.cancel(reason)               cancel a forming/funding room
 *   room.applyHexResult(actionId, code)                resolve a verified hex flask
 *   room.applyHexByte(actionId, byte)                  same, from the publicly decrypted tier byte
 *   room.broadcast(msg) / room.sendTo(slot, msg)       push custom messages ({t:'chain', ...}) to clients
 */
module.exports = {
  /** Called for {t:'auth', ...} client messages. Return a checksummed wallet address to mark the session authenticated, or null. May return a Promise. */
  authenticate(session, msg) { return null; },
  /** Which engine mode a room uses. 'verified' means no hidden values in the engine. */
  engineModeFor(room) { return room.mode === 'prize' ? 'verified' : 'practice'; },
  onRoomCreated(room) {},
  /**
   * A prize roster (>= 2 wallet-authenticated humans) is ready.
   * Return true to start immediately, 'pending' to wait for room.begin()/room.cancel(), false to cancel.
   */
  onPrizeRosterFormed(room) { return false; },
  onMatchStart(room) {},
  /** Every engine event created during a tick (includes private events such as hexRequest: do not broadcast). */
  onEngineEvents(room, events) {},
  /** Final report: Arena.report(game) + per-slot connection info. */
  onMatchEnd(room, report) {},
  /** Custom client messages of the form {t:'chain', ...}. reply(obj) sends to that client. */
  onClientMessage(session, msg, reply) {},
  /**
   * HTTP requests under /api/ (any method). Return true (or a Promise resolving to true)
   * when the hook has answered; otherwise the server replies 404 (/api/ is never served from disk).
   * helpers = { json(res, status, data), securityHeaders(extraHeaders) }.
   */
  onHttpRequest(req, res, url, helpers) { return false; },
};

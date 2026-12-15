// The bridge-side manager for the remote Claude workspace. Owns the live ClaudeSession
// instances (one per web "session"), routes the tunnel's WS_IN actions to them, streams
// their WS_OUT output back up, and handles workspace management (new folder / new repo,
// list, trusted-mode, delete). Reads the subscription token from .secrets.
//
// Everything here is Node builtins + git + the SDK session — no OS-specific assumptions,
// so it runs the same on the Windows work machine now and the Linux box after migration.
import { join, resolve, sep } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

/* THE VERSION THIS ENGINE ACTUALLY LOADED. The web is served by the relay and the engine runs on the
 * work machine; they are deployed and restarted SEPARATELY, so the two can differ at any moment — and
 * when they do, the failure is silent and confusing rather than loud. It happened tonight: a browser
 * shipped with the auto-continue loop REMOVED (the server owns it now) met an engine that did not yet
 * have that loop, so the feature belonged to nobody and simply stopped, with nothing on screen saying
 * why. Stamping this on the state frame lets the client refuse to send and SAY SO instead of guessing.
 */
export const ENGINE_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || ""; }
  catch { return ""; }
})();
import { ClaudeSession, emptyUsage, toMode, isMode } from "./claudeSession.mjs";
import { WS_CONTROL_ACTIONS } from "./protocol.mjs";
import { autoDecide, autoNextText, AUTO_CAP, AUTO_DELAY_MS } from "./autoContinue.mjs";
import {
  readClaudeKeys, keyFingerprint, usageExhaustion, pickActiveKeyIndex, pickKeyIndex, KEY_MODES,
  addClaudeKey, removeClaudeKeyAt, renameClaudeKeyAt, replaceClaudeKeyTokenAt, reorderClaudeKey,
  serializeClaudeKeys, KEYS_FILE,
} from "./claudeKeys.mjs";
import { readKeyMode, writeKeyMode } from "./claudeKeyMode.mjs";
import * as store from "./workspaceStore.mjs";
import { workspaceDir } from "./storage.mjs";
import { listWorktrees, createWorktree, removeWorktree, needsInstall, resolveWorktreeDir } from "./worktrees.mjs";
import { omniModelChoices, fetchOmniModels, omniProviderOf } from "./omniRoute.mjs";
import { windowTail, windowAround, windowAroundTurn, countTurns } from "./conversationWindow.mjs";
import { shapeContextUsage } from "./contextUsage.mjs";
import { conversationStats, shouldRoll, shouldRollSdk, splitForRoll, buildSeedText, segmentRef, ROLL_DEFAULTS } from "./conversationRoll.mjs";
import { archiveSegment, migrateLegacyRootSegments, readIndex, recallByNumber, recallByQuery, SEG_DIR } from "./conversationArchive.mjs";
import { buildPriorArtContext } from "./priorArt.mjs";
import { openDb as openKnowledgeDb, listDecisions, listFacts } from "./knowledgeStore.mjs";
import { generateHandoff, resolveHandoff } from "./wrapHandoff.mjs";
import { oneShotQuery } from "./oneShotQuery.mjs";

const TOKEN_FILE = "claude-oauth-token.txt";
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;   // a new folder/repo name — no separators, no ..
// Multi-key failover's mid-turn usage-limit detector (see _onEvent). TWO separate patterns, matched
// against TWO separate kinds of text, deliberately not one loose pattern for both:
//
//   SDK_LIMIT_RE   — against GENUINELY structured SDK/transport diagnostic text: a thrown exception's
//                    `.message`, or the SDK's own `result.errors` array — but even here, generic terms
//                    ALONE are not safe. `errors`/`.message` only need the whole TURN to be flagged
//                    `is_error`, which can happen for reasons that have nothing to do with Claude's own
//                    account limit — e.g. a tool call hit an external service's rate limit (this user's
//                    work is blockchain/RPC-heavy: real "429"/"rate limit"/"too many requests" text from
//                    a chain RPC endpoint or an unrelated API is entirely ordinary there). So this now
//                    requires EITHER an Anthropic-specific error-type token (`rate_limit_error`,
//                    `overloaded_error` — the literal `error.type` values the Anthropic API itself
//                    returns, which an unrelated service's own error body would not happen to contain),
//                    OR a generic term appearing near the word "anthropic" — not a bare generic term on
//                    its own.
//
//                    REGRESSION, round two: `result.resultText` (`msg.result`, a plain string) used to
//                    be bundled into this same loose bucket on the theory that it's "SDK text, not
//                    conversation" too — but it is NOT: the SDK populates `result` with the turn's own
//                    final output text, including on a perfectly SUCCESSFUL turn, which means it can
//                    carry the exact same free-form content `ev.text` does. Reported live, on an Ultra
//                    plan with no 5-hour limit at all: a chained-transaction/TTL discussion ("Serial was
//                    the conservative default against rate-limiting") landed in `resultText` and matched
//                    `rate.?limit` there, marking a perfectly healthy key exhausted — the exact same
//                    false-positive class the first round of this fix addressed for `ev.text`, just
//                    reached through the one field that round left in the loose bucket by mistake.
//                    `resultText` now goes through the SAME tight check as assistant text (below).
//
//   ASSISTANT_LIMIT_RE — against the MODEL'S OWN reply text (`ev.text` on an `assistant` event, and now
//                    also `resultText` on a `result` event — see above). This is free-form and NOT safe to match
//                    loosely: a live incident (reported, with a screenshot) showed this engine running
//                    an agent doing Pact/blockchain smart-contract work — "GAS (limit)", "STOA FEE",
//                    rate-limit handling in ordinary API code — whose own entirely normal replies kept
//                    containing words like "limit", "rate", "quota", "hit the ... limit" in a
//                    completely unrelated (blockchain gas / HTTP API) sense. The old single loose
//                    regex (matching `hit (your|the)\b.*\blimit\b` with an unbounded `.*`) fired on
//                    that ordinary technical prose, marked a perfectly healthy key "exhausted" for a
//                    full hour, repeatedly — explaining "the engine is switching like crazy, when
//                    clearly Bytales has usage."
//
//                    Every REAL limit-hit notice observed (multiple screenshots, over weeks) follows
//                    ONE fixed template and nothing else: "You've hit your {session|weekly|5-hour}
//                    limit · resets HH:MM (Timezone)" or the same with an em-dash — and is the ENTIRE
//                    reply, not a sentence inside a longer one. So this matches the exact template AND
//                    requires the reply to be short (a real notice is one line; a long reply that
//                    merely QUOTES or DISCUSSES that exact phrase — e.g. this very codebase's own
//                    CHANGELOG/test files, which now contain that literal sentence as a worked example
//                    — is excluded by length alone, not by trying to out-clever free-form text).
const SDK_LIMIT_RE = /rate_limit_error|overloaded_error|\banthropic\b[^\n]{0,60}\b(rate.?limit|usage limit|quota exceeded|429|too many requests)\b|\b(rate.?limit|usage limit|quota exceeded|429|too many requests)\b[^\n]{0,60}\banthropic\b/i;
const ASSISTANT_LIMIT_RE = /you.?ve hit your (session|weekly|5.?-?hour)\s*limit\b[^\n]{0,60}\breset/i;
const ASSISTANT_LIMIT_MAX_LEN = 160;   // every real notice observed is well under this; a long reply never is
function looksLikeUsageLimitNotice(text) {
  const t = String(text || "").trim();
  return t.length > 0 && t.length <= ASSISTANT_LIMIT_MAX_LEN && ASSISTANT_LIMIT_RE.test(t);
}

// How many trailing transcript messages a resync/open sends by DEFAULT. The web only renders the last
// ~20 turns (WS_TURN_RENDER_CAP), so shipping a whole multi-hundred-KB history on every reload/reconnect
// just to show the tail is what makes a big conversation take 5–20s to appear on a mobile connection. Send
// the tail; the client fetches the rest (`full: true`) only when the reader clicks "Show earlier".
const WS_RESYNC_MSG_CAP = 250;
// Cap a transcript to its last WS_RESYNC_MSG_CAP messages unless `full`; report whether it was truncated
// (so the client knows there's more to fetch) and the true total. Also report `promptOffset` /
// `responseOffset` — how many user / assistant messages precede the returned window — so the client can label
// every prompt/response with its ABSOLUTE position (P#/R#) in the whole conversation, counting the ones that
// weren't shipped. 0/0 when nothing was withheld.
// A well-formed `aroundTurn` arg: `{ kind: "prompt"|"response"|"user"|"assistant", number: N }`.
// Anything else is IGNORED (falls through to `around`/`limit`) rather than erroring — a windowing
// option is not worth failing an open over.
function validAroundTurn(t) {
  return t !== null && typeof t === "object" && Number.isFinite(Number(t.number));
}
function capTranscript(transcript, { full = false, limit, around, aroundTurn } = {}) {
  const arr = transcript || [];
  // `promptTotal`/`responseTotal` are how many P#/R# turns the WHOLE conversation holds. `transcriptTotal`
  // is a ROW count and rows include tool output, so it can never answer "turn 137 of 600" or validate a
  // typed turn number before firing a request — these can. Always present, on every window mode.
  const turns = countTurns(arr);
  const totals = { transcriptTotal: arr.length, promptTotal: turns.promptOffset, responseTotal: turns.responseOffset };
  // PRECEDENCE, fixed and echoed back as `windowMode` so the client never has to guess which of its
  // options was honoured: full > aroundTurn > around > limit (tail).
  if (full) return { transcript: arr, transcriptTruncated: false, ...totals, promptOffset: 0, responseOffset: 0, windowMode: "full" };
  // `aroundTurn` (a P#/R# TURN NUMBER) and `around` (a ROW INDEX) → a BAND centred there (jump-to-#N
  // without loading the whole history). Otherwise `limit` → the last N rows (the "Show earlier" growing
  // tail). All delegate to the shared, unit-tested conversationWindow module so Core, Pact (and later
  // DMP) window identically.
  //
  // `aroundTurn` exists because the turn-number → row-index mapping is only computable where the FULL
  // transcript is — here. A client can only map turns it has already loaded, and the whole point of
  // jump-to-#N is reaching one it hasn't, so leaving it client-side forced an interpolate-then-bisect
  // SEARCH (multiple round-trips). This collapses it to one exact hop.
  if (validAroundTurn(aroundTurn)) {
    const w = windowAroundTurn(arr, { kind: aroundTurn.kind, number: aroundTurn.number },
      { before: WS_RESYNC_MSG_CAP, after: WS_RESYNC_MSG_CAP });
    return { transcript: w.transcript, transcriptTruncated: w.truncatedBefore || w.truncatedAfter, ...totals,
      promptOffset: w.promptOffset, responseOffset: w.responseOffset, windowStart: w.start, windowEnd: w.end,
      windowMode: "aroundTurn", clamped: w.clamped,
      // Everything the client needs to say "showing #5, the last prompt — #500 doesn't exist (yet)"
      // instead of silently rendering the wrong band.
      turn: { kind: w.turn.kind, number: w.turn.number, resolved: w.turn.resolved, index: w.turn.index,
        found: w.turn.reason === "exact", reason: w.turn.reason, count: w.turn.count } };
  }
  if (typeof around === "number" && around >= 0) {
    const w = windowAround(arr, around, { before: WS_RESYNC_MSG_CAP, after: WS_RESYNC_MSG_CAP });
    return { transcript: w.transcript, transcriptTruncated: w.truncatedBefore || w.truncatedAfter, ...totals,
      promptOffset: w.promptOffset, responseOffset: w.responseOffset, windowStart: w.start, windowEnd: w.end,
      windowMode: "around", clamped: w.clamped };
  }
  const n = (typeof limit === "number" && limit > 0) ? Math.floor(limit) : WS_RESYNC_MSG_CAP;
  const w = windowTail(arr, n);
  // NOTE: `windowStart`/`windowEnd` are deliberately NOT emitted here. CONTRACT §4 documents their
  // PRESENCE as the "this is a band, not the tail" discriminator and the client helper keys off exactly
  // that, so adding them to a tail response would be a breaking change. `windowMode` is the new,
  // unambiguous discriminator; for the tail, `windowStart` is exactly `transcriptTotal - transcript.length`
  // (`scoped` picks the SOURCE array, it never filters rows out of a window — see CONTRACT §4).
  return { transcript: w.transcript, transcriptTruncated: w.truncatedBefore, ...totals,
    promptOffset: w.promptOffset, responseOffset: w.responseOffset, windowMode: "tail" };
}

// Same hard cap the HTTP layer enforces on the way in (dashboard/server.mjs and relay/server.mjs's
// readBody). Re-checked HERE, in _saveImage, because a prompt riding the WS tunnel (relay →
// bridge) arrives as an already-parsed `data` object via handleIn() — it never passes through
// either HTTP server's body-read path at all, so THAT cap alone would leave this route
// completely uncapped. Compared against the base64 STRING length (not the decoded bytes), so the
// check runs before Buffer.from ever allocates the decoded buffer.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BASE64_LEN = Math.ceil(MAX_IMAGE_BYTES * 4 / 3);
// Matches Claude Code's own attachment limit — checked here too (not just the client's own cap
// on how many it lets you pick) since a prompt riding the WS tunnel skips the client entirely.
const MAX_IMAGES_PER_PROMPT = 5;
// A prompt accepted this soon after a "deepwork" phase ended is landing right as that backgrounded
// activity was wrapping up — real chance its own leftover output is still in flight and arrives
// interleaved with (or instead of) a reply to THIS new prompt. Reported directly: the busy
// indicator briefly showed idle, a prompt was sent and accepted, then more unrelated-looking
// output arrived and the sent prompt seemed to vanish. Flagged for the web (turn.deepWorkRisk),
// not silently treated as an ordinary turn — see ClaudeSession's _lastDeepWorkEndedAt.
const DEEP_WORK_RISK_GRACE_MS = 10_000;
// SERVER-SIDE PROMPT MEMPOOL — a message sent while a turn is in flight used to live ONLY in the
// browser that sent it (a JS array + a localStorage backup), relying on that SAME browser still
// being connected when the turn finished to ever actually send it. Reported live: queued a message
// (with an attached image) on one computer, the turn finished while that computer was away/offline,
// and nothing sent — "orange or red messages must be captured and already sent to claudstermind...
// kept in a cache pool... when the turn ends claudstermind run it itself." The engine now IS that
// cache pool: `s._queue` on the live ClaudeSession, captured (images saved to disk immediately, same
// as an ordinary accepted prompt) the INSTANT it arrives, broadcast to every connected device so the
// orange bubble shows up everywhere, and drained automatically by the engine itself once the current
// turn ends — no particular browser needs to be alive for any of that. See `_prompt`'s busy branch,
// `_drainQueue`, and `_unqueue`.
const MAX_QUEUE_PER_SESSION = 20;
// ===== WS MERGE QUEUED TURNS — pure helper (sliced for unit tests; see lib/workspace.test.mjs)
// Several messages queued during one long turn are dispatched as ONE merged prompt when it drains —
// not N separate turns — so the later ones land with the earlier ones' context, not in isolation.
// Mirrors the client's PRE-EXISTING pactMergeQueued/Core drainQueue behavior exactly (same "\n\n"
// join), now the server's own job instead of whichever browser happened to still be connected.
export function mergeQueuedTurns(items, imgCap) {
  const list = Array.isArray(items) ? items : [];
  const text = list.map((i) => (i && i.text) || "").join("\n\n");
  const allImgs = list.flatMap((i) => (i && i.imgs) || []);
  const allSaved = list.flatMap((i) => (i && i.savedImages) || []);
  const cap = Number.isFinite(imgCap) ? imgCap : Infinity;
  return { text, imgs: allImgs.slice(0, cap), savedImages: allSaved.slice(0, cap), overflow: allImgs.length > cap };
}
// The wire-facing view of a queue item — never the raw base64 (that only ever needs to reach the
// SDK, once, from inside this process; broadcasting it repeatedly to every device on every change
// would be pure waste, and the saved ref is already enough for a client to render the image, the
// same way it renders one on an already-SENT turn). */
export function sanitizeQueueItem(item) {
  return { id: item.id, text: item.text, images: item.savedImages || [], at: item.at, by: item.by || null };
}
// ===== end WS MERGE QUEUED TURNS pure helper =====
const TREE_SKIP = new Set(["node_modules", ".git", ".next", "dist", "build", ".turbo", ".vite", ".pnpm-store", "_Archive", ".bee", ".wasp", "iosevka-src"]);

/** Walk the workspace into a nested folder tree, flagging folders that ARE repositories.
 *  A folder is a repository iff it holds a `.iz.md` marker (an explicit, git-ignored opt-in) —
 *  NOT merely a `.git` (which over-counts vendored/embedded/nested checkouts). Bounded depth
 *  + a skip-list keep it cheap and cross-platform (fs/path only). */
export const REPO_MARKER = ".iz.md";

/** Per-repo collected raw-conversation volume from a `.claude/workspace` transcript dir.
 *  Reused by the bridge stream AND the snapshot (so the Brain shows it on both surfaces).
 *  Delegates to the store, which reads both the new per-workspace layout and legacy files. */
export function readDataSizes(transcriptDir) {
  return store.dataSizes(transcriptDir);
}
export function walkTree(dir, name, depth = 0, maxDepth = 5) {
  const node = { name, isRepo: existsSync(join(dir, REPO_MARKER)), children: [] };
  if (depth >= maxDepth) return node;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return node; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".") || TREE_SKIP.has(e.name)) continue;
    node.children.push(walkTree(join(dir, e.name), e.name, depth + 1, maxDepth));
  }
  node.children.sort((a, b) => (b.isRepo - a.isRepo) || a.name.localeCompare(b.name));
  return node;
}

/** The subscription token minted by `claude setup-token`, or null. */
export function readClaudeToken(secretsDir) {
  try { const t = readFileSync(join(secretsDir, TOKEN_FILE), "utf8").trim(); return t || null; }
  catch { return null; }
}

export class WorkspaceManager {
  /**
   * @param {{root, secretsDir, send, sdkQuery?, model?, listRepos?, transcriptDir?}} o
   *   send(kind, sessionKey|null, data)  — push a WS_OUT frame up the tunnel
   *   listRepos() → [{name, localPath, org}]  — the repos the web may target
   */
  constructor(o = {}) {
    this.root = o.root;
    this.secretsDir = o.secretsDir;
    /* The auto-continue pause, injectable so the server-loop tests do not have to wait eight real
       seconds per round. Production passes nothing and gets AUTO_DELAY_MS. */
    this.autoDelayMs = Number.isFinite(o.autoDelayMs) ? o.autoDelayMs : undefined;
    /* AUTO-CONTINUE STATE, KEYED BY SESSION — not stored on the session object. A session is
       ephemeral: it ends, it is cleaned up, a new one is built for the next prompt. The round count
       is not ephemeral — it is the ceiling's memory, and the whole point of a ceiling is that it
       cannot be forgotten by walking away. Hanging it on `s` meant every teardown silently granted a
       fresh batch, and reported as "the number of automatic rounds is still not kept". */
    this.autoState = new Map();
    // Pluggable output sinks: every currently-registered sink gets every `send(kind, sessionKey,
    // data)` call, so the same session's events can reach more than one transport (local SSE,
    // the outbound tunnel, …) at once. `o.send` — the historical single hard-wired broadcast —
    // becomes just the first registered sink, so passing exactly one keeps today's behavior
    // byte-identical.
    this._sinks = new Set();
    if (typeof o.send === "function") this.addSink(o.send);
    // Each sink call is individually guarded: a throw from ONE sink (e.g. a dead tunnel socket, a
    // broken SSE write) must never stop delivery to the OTHER sinks, and must never propagate out
    // of `send()` into its caller — `_prompt`'s very first call is `this.send(...)` for the "user"
    // echo, BEFORE it ever dispatches to the SDK (`s.prompt`/`s.start()`); an unguarded throw there
    // would skip the turn entirely. Same swallow-and-continue precedent as the dashboard's own
    // `wsBroadcast`.
    this.send = (kind, sessionKey, data) => {
      for (const fn of this._sinks) { try { fn(kind, sessionKey, data); } catch {} }
    };
    this.sdkQuery = o.sdkQuery;                       // undefined → ClaudeSession uses the real SDK
    this.model = o.model || null;
    this.listRepos = o.listRepos || (() => []);
    this.transcriptDir = o.transcriptDir || (this.root ? join(this.root, ".claude", "workspace") : null);
    // Where Claude Code keeps its OWN session logs — the files `--resume` reads. Injectable so a test
    // can point it at a store it controls (and so a machine that keeps them elsewhere can be told,
    // rather than guessed at). See _sdkStoreVisible for why "not found here" is never assumed to
    // mean "does not exist".
    this.sdkProjectsDir = o.sdkProjectsDir || join(process.env.HOME || "", ".claude", "projects");
    this.sessions = new Map();                        // sessionKey → ClaudeSession
    this.pendingPerms = new Map();                    // requestId → resolve
    this.defaultMode = "default";                     // permission mode a NEW session starts in
    this._modelsCache = null;                         // last successful models list — see _models()
    // Multi-key OAuth: last-known plan usage per key NAME → { limits, exhaustedUntil, at }. Drives the
    // automatic fall-through to the next key when one's 5h/weekly limit runs out (see _activeKey/_prompt).
    this._keyUsage = {};
    // The persisted mode choice (fallback | equal) + equal-mode rotation cursor — see lib/claudeKeyMode.mjs
    // for why this lives in .secrets/ rather than routing.json. Loaded once at construction (= at engine
    // start/restart); every write (_setKeyMode, _pickKeyForSpawn advancing the cursor) re-persists it so a
    // later restart resumes the rotation where it left off instead of re-starting everyone at key 0.
    const km = readKeyMode(this.secretsDir);
    this._keyMode = km.mode;
    this._keyCursor = km.cursor;
  }

  /** The OAuth key a NEW session WOULD run under right now, without allocating/advancing anything — a pure
   *  peek used by activeTokenInfo()/_keysUsage() to report "what's active" to the UI. In fallback mode this
   *  is simply the first non-exhausted key; in equal mode it's whichever key the rotation cursor currently
   *  points at. For an ACTUAL spawn (which must advance the cursor exactly once per session created, see
   *  pickKeyIndex's own doc comment), use _pickKeyForSpawn() instead — never call this and assume the
   *  cursor moved. null when no keys are configured. */
  _activeKey() {
    const keys = readClaudeKeys(this.secretsDir);
    if (!keys.length) return null;
    const { index } = pickKeyIndex(keys, this._keyUsage, Date.now(), this._keyMode, this._keyCursor);
    return index >= 0 ? keys[index] : null;
  }

  /** The OAuth key a BRAND-NEW session should spawn onto. Same selection as _activeKey() but — in equal
   *  mode — this is the one call site allowed to ADVANCE and PERSIST the rotation cursor, because a real
   *  session is actually about to consume that slot. Calling this twice for the same spawn would skip a
   *  key; calling _activeKey() instead for a mere status check would never rotate at all. Fallback mode's
   *  cursor never moves (pickKeyIndex reports it unchanged), so persisting it there is a harmless no-op. */
  _pickKeyForSpawn() {
    const keys = readClaudeKeys(this.secretsDir);
    if (!keys.length) return null;
    const { index, nextCursor } = pickKeyIndex(keys, this._keyUsage, Date.now(), this._keyMode, this._keyCursor);
    if (index < 0) return null;
    if (nextCursor !== this._keyCursor) {
      this._keyCursor = nextCursor;
      try { writeKeyMode(this.secretsDir, { mode: this._keyMode, cursor: this._keyCursor }); } catch {}
    }
    return keys[index];
  }

  /** Re-check every LIVE session's key against what the current best pick is, and seamlessly move it
   *  if that differs from what it's actually running on — BOTH directions: away from a key that just
   *  became exhausted (failover), AND — in fallback mode — back to a higher-priority key that just
   *  recovered (fail-BACK, once its usage window resets). Zero manual restart either way. Called after
   *  anything that can change exhaustion state (a usage-limits poll, an explicit exhaustion mark) AND
   *  right before every prompt dispatch (_prompt), so a conversation that's been idle for hours gets
   *  re-evaluated against the CURRENT clock the moment it's used again, not left on a stale pick from
   *  whenever it last ran. Deliberately does NOT use _pickKeyForSpawn — reconciling existing sessions
   *  must never itself consume a round-robin slot. */
  _reconcileKeyFailover() {
    const keys = readClaudeKeys(this.secretsDir);
    if (!keys.length) return;
    const now = Date.now();
    // Live incident, 2026-10-18: once EVERY key is confirmed exhausted, there is no genuinely better
    // key left to move to — only a "which one happens to have a marginally earlier exhaustedUntil"
    // guess between two equally-dead options, each freshly re-marked with a NEW now+1h cooldown every
    // time it's retried. That guess flip-flops (the key marked most recently always looks "later",
    // so the OTHER one always looks "sooner" by comparison) and was producing a pointless extra
    // A→B→A... switch marker for a session that has correctly already given up — cosmetic, since
    // _scheduleKeyRetry's own allExhausted guard already stops any further REAL attempt, but it read
    // as "still switching" and is exactly what was reported. Leave the session on whichever key it's
    // already on; the next genuine attempt (a new human message, or a key's cooldown lapsing) re-
    // evaluates fresh.
    if (this._allKeysExhausted()) return;
    for (const s of this.sessions.values()) {
      if (!s || !s.keyName) continue;
      // BUG, reported live: Bytales exhausts → session moves to awp → awp ALSO exhausts → (time
      // passes, Bytales' window resets) → the user's next message still ran on awp, because this loop
      // used to ONLY react to "my own key is now blocked" — it never asked "is there now a
      // HIGHER-PRIORITY key available again that I should move BACK to". A session that had already
      // failed over had no way to un-fail-over once the key it left behind recovered; only a full
      // engine restart (which re-reads a clean slate) ever "fixed" it, which is exactly what forced
      // the manual systemctl restart this bug report is about.
      //
      // Equal mode's per-SESSION rotation (see _pickKeyForSpawn) is deliberately sticky — an existing
      // conversation must NOT get yanked just because the round-robin cursor moved on for brand-new
      // ones elsewhere, so it still only re-evaluates once its OWN key is confirmed blocked. Fallback
      // mode has no such stickiness to protect: its entire contract is "always the most-preferred
      // available key", so it re-evaluates unconditionally, every call — which is what lets it snap
      // BACK to a recovered higher-priority key, not just away from a freshly-dead one.
      if (this._keyMode === "equal") {
        const mine = keys.find((k) => k.name === s.keyName);
        const mineBlocked = !!(mine && this._keyUsage[mine.name] && this._keyUsage[mine.name].exhaustedUntil > now);
        if (!mineBlocked) continue;   // this session's own key is still fine — nothing to do
      }
      const { index } = pickKeyIndex(keys, this._keyUsage, now, this._keyMode, this._keyCursor);
      if (index < 0) continue;
      const next = keys[index];
      if (next.token === s.token) continue;
      const from = s.keyName;
      s.setKey(next.token, next.name);
      // "I need a way to see in the conversation ... what token the conversation is running on, to also
      // have feedback for me to see what's being used for a given prompt" — a persisted, durable marker
      // AT THE POINT of the switch, same pattern as the existing "compacted"/"wrapped" rows: it survives
      // a reload/resync (unlike a toast), shows exactly where in the history the handover happened, and
      // needs no client-side polling to discover. `_persist` is called explicitly (not left to the next
      // turn's own result-flush) because this can fire while the session is IDLE (a usage-limits poll,
      // not a mid-turn error) — there may be no upcoming result event to piggyback the flush on.
      const at = Date.now();
      s.transcript?.push({ kind: "keySwitch", from, to: next.name, at });
      this.send("event", s.key, { kind: "keySwitch", from, to: next.name, at });
      this._persist(s);
      this.send("state", s.key, { session: this.sessionSummary(s) });   // live key-name badge updates NOW, not on the next turn
    }
  }

  /** The automatic half of seamless failover: resend the last prompt on `s`'s new key, with no action
   *  from the user. Called once the turn that hit the limit has fully settled (see _onEvent's
   *  `_pendingKeyRetry` handling) — never while a turn is still in flight.
   *
   *  Deferred one macrotask (setTimeout 0): this is called from deep inside the SAME synchronous call
   *  stack that is still processing _onEvent for the turn that just finished; retryLastPrompt()
   *  ultimately calls back into the session's own respawn machinery (_requestRespawn), and giving the
   *  current call stack a chance to fully unwind first is the same defensive instinct every other
   *  respawn trigger in this file already follows.
   *
   *  Capped at the number of configured keys: each attempt either lands on a working key (the retry
   *  succeeds and _keyRetryCount resets to 0 — see _onEvent) or exhausts one more, so trying more times
   *  than there are keys could only ever mean every key is down and the engine is now resending into a
   *  wall. Without this cap, an account where ALL keys are exhausted would retry forever, burning a
   *  turn (and the user's patience) every time — the exact runaway-loop shape this codebase treats as
   *  seriously as the stuck-turn/auto-continue ceilings elsewhere. */
  _scheduleKeyRetry(s) {
    // Belt AND suspenders with the counter cap below: if every key is ALREADY confirmed exhausted
    // (both marked, not merely unknown), don't even schedule — we already know this retry would just
    // burn another real API call to re-learn what we were just told. The counter cap below still
    // matters as the fallback for the case this engine hasn't observed BOTH keys fail YET (e.g. the
    // very first retry, when only the key just tried is confirmed — the other is still an optimistic
    // guess, same as fallback mode's ordinary first-touch behavior).
    if (this._allKeysExhausted()) return;
    const keys = readClaudeKeys(this.secretsDir);
    s._keyRetryCount = (s._keyRetryCount || 0) + 1;
    if (s._keyRetryCount > Math.max(1, keys.length)) return;
    setTimeout(() => {
      if (this.sessions.get(s.key) !== s) return;   // the pane was closed / the session replaced since this was scheduled
      try { s.retryLastPrompt(); } catch {}
    }, 0);
  }

  /** True only when EVERY configured key is CONFIRMED exhausted right now — a real _markKeyExhausted/
   *  _recordKeyUsage mark for each one, never an absence of data. False (not blocking) when there's no
   *  multi-key store at all (a legacy single-token setup, or no keys configured) — this check has
   *  nothing to say about a machine it can't see into. Backs the prompt-dispatch circuit breaker
   *  (_prompt) and the seamless-retry guard (_scheduleKeyRetry) — one source of truth for "is there
   *  any point even trying right now", read by both call sites instead of each re-deriving it. */
  _allKeysExhausted() {
    const keys = readClaudeKeys(this.secretsDir);
    if (!keys.length) return false;
    const now = Date.now();
    return keys.every((k) => { const u = this._keyUsage[k.name]; return !!(u && u.exhaustedUntil && u.exhaustedUntil > now); });
  }

  /** The earliest moment any configured key is expected to free up — for the circuit breaker's error
   *  message ("the soonest resets HH:MM"). null if that can't be determined. */
  _soonestKeyReset() {
    const keys = readClaudeKeys(this.secretsDir);
    const whens = keys.map((k) => this._keyUsage[k.name]?.exhaustedUntil).filter((v) => typeof v === "number");
    return whens.length ? Math.min(...whens) : null;
  }

  /** Legacy alias — `trusted` is now just the bypassPermissions mode. */
  get trustedDefault() { return this.defaultMode === "bypassPermissions"; }

  /** Register an output sink `(kind, sessionKey, data) => void` — every future `send(...)` call
   *  fans out to it, alongside any other currently-registered sinks. */
  addSink(fn) { if (typeof fn === "function") this._sinks.add(fn); }
  /** Unregister a sink previously passed to `addSink` — a no-op if it isn't registered. */
  removeSink(fn) { this._sinks.delete(fn); }

  hasToken() { return readClaudeKeys(this.secretsDir).length > 0 || !!readClaudeToken(this.secretsDir); }

  /** The `{ token, keyName }` a NEW session should run under — same resolution _prompt uses (the first
   *  non-exhausted multi-key entry, falling back to the legacy single-token file). Pulled out so a caller
   *  that needs a token WITHOUT going through _prompt's full repo/worktree machinery (the OmniRoute model
   *  test tool — see testModel below) doesn't have to duplicate the failover logic. `token` is null when
   *  the machine has none configured at all. */
  activeTokenInfo() {
    const activeKey = this._activeKey();
    return { token: activeKey ? activeKey.token : readClaudeToken(this.secretsDir), keyName: activeKey ? activeKey.name : null };
  }

  /** Resolve a workspace-relative path to an absolute dir, refusing any escape past root. */
  resolveDir(localPath) {
    if (typeof localPath !== "string") return null;
    const r = resolve(this.root);
    const abs = resolve(this.root, localPath.replace(/^_Claude[\\/]/, ""));
    if (abs !== r && !abs.startsWith(r + sep)) return null;
    return abs;
  }

  sessionSummary(s) {
    const rawBg = s.backgroundTasks ? [...s.backgroundTasks.values()] : [];
    const panel = typeof s.backgroundPanel === "function" ? s.backgroundPanel() : null;
    // `background` is the RAW SDK live set and carries no lifecycle status of its own, so a client
    // rendering that path was showing an ASSUMPTION ("running") rather than data. Stamp each row with
    // the status the reducer actually tracks (it folds taskStarted/taskDone too), matched by id.
    // Purely additive — the array, its order and every existing field are untouched.
    const statusById = new Map((panel?.agents || []).map((a) => [a.id, a.status]));
    const bg = rawBg.map((t) => (t && t.id != null && statusById.has(t.id)
      ? { ...t, status: t.status ?? statusById.get(t.id) }
      // In the authoritative live set but not in the shaped panel (a stub engine with no
      // backgroundPanel(), or an id the reducer never saw): being in the live set IS the evidence
      // that it is running, so that is the honest default rather than a guess.
      : (t && typeof t === "object" ? { ...t, status: t.status ?? "running" } : t)));
    /* THE LOOP'S OWN STATE, so every device shows the same truth about a sweep that is running
       without any of them. `at` is when the next prompt is due — the browser renders its countdown
       from this rather than owning a clock of its own. */
    const auto = s.auto || this.autoState.get(s.key) || null;
    return { sessionKey: s.key, cwd: s.cwd, repo: s.repoLabel || null, status: s.status,
      auto: auto ? { on: !!auto.on, count: auto.count | 0, cap: auto.cap | 0,
                     at: auto.at || 0, text: auto.text || "", reason: auto.reason || "" } : null,
      worktree: s.worktree || "main", workspaceId: s.workspaceId || (s.repoLabel ? store.workspaceId(s.repoLabel, s.worktree || "main") : null),
      sessionId: s.sessionId, mode: s.mode, trusted: s.trusted, usage: s.usage,
      // Authoritative turn timing so a reloaded / re-entered client shows REAL elapsed + REAL silence, not a
      // clock restarted from when it re-noticed the busy state (see claudeSession turnStartedAt/lastActivityAt).
      turnStartedAt: s.turnStartedAt ?? null, lastActivityAt: s.lastActivityAt ?? null,
      // Agent-spawned background work running independently of the chat turn — so a reconnecting /
      // not-locally-open client still sees "hidden work is running" (see claudeSession.mjs).
      // `background` stays the RAW live array every existing client already reads; `backgroundPanel`
      // is the shaped panel model (count / running / per-agent label+elapsed+tokens / fleet total)
      // the background-agents panel renders from. Additive on purpose — changing `background`'s type
      // would break the current renderers.
      backgroundCount: bg.length, background: bg,
      backgroundPanel: panel,
      // Multi-key OAuth: which configured key (by NAME, never the token) this conversation is CURRENTLY
      // running on — the live-badge counterpart to the "Claude Tokens Rollup" admin page. Usage
      // PERCENTAGE still can't be surfaced (the token format doesn't expose it), but "which one, right
      // now, for this conversation" can be, and this is the one field that makes that visible per-pane
      // instead of only in the admin-wide Usage tab. null for a machine with no multi-key store at all
      // (the legacy single-token file never gets a keyName — see _prompt's new-session branch).
      keyName: s.keyName || null,
      // The server-side mempool (see `_prompt`'s busy branch / `_drainQueue`) — every device shows
      // the SAME pending-while-busy messages, sanitized (no raw image bytes; see sanitizeQueueItem).
      queue: Array.isArray(s._queue) ? s._queue.map(sanitizeQueueItem) : [] };
  }

  /** Entry point for a WS_IN frame from the tunnel. */
  handleIn(kind, sessionKey, data = {}) {
    switch (kind) {
      case "prompt": return this._prompt(sessionKey, data || {});
      case "permission": return this._permission(data || {});
      case "stop": return this._stop(sessionKey);
      case "control": return this._control(data || {});
      default: return;
    }
  }

  _prompt(sessionKey, { repo, worktree, text, trusted, mode, model, effort, fastMode, resume, fresh, scoped, by: from, image, images }) {
    if (!sessionKey || !text || !String(text).trim()) return;
    // CIRCUIT BREAKER — live incident, 2026-10-18: when EVERY configured key is already known-exhausted
    // (confirmed, not guessed — see _allKeysExhausted), dispatching this prompt anyway is a GUARANTEED
    // failure: whichever key gets picked will answer with the same "you've hit your limit" reply, which
    // (by design, see _onEvent's mid-turn detector) re-marks that key exhausted and may trigger another
    // automatic retry — and if whatever is SENDING these prompts (a human retrying, an autonomous
    // workflow that doesn't recognize a limit reply as a stop condition, this engine's own seamless
    // retry) keeps doing that regardless of outcome, the result is exactly what was reported: dozens of
    // real API turns burned in minutes, switching back and forth, going nowhere. Refusing HERE — before
    // any subprocess spawns, before any real API call happens — costs nothing and stops it at the root,
    // no matter which of those sources is doing the resending. The seamless-retry path itself already
    // has its own version of this same check (_scheduleKeyRetry); this one additionally covers a BRAND
    // NEW session and any OTHER prompt arriving through the normal control channel.
    if (this._allKeysExhausted()) {
      const soonest = this._soonestKeyReset();
      return this.send("event", sessionKey, { kind: "error",
        message: "Every configured Claude key is currently rate-limited." + (soonest ? ` The soonest resets ${new Date(soonest).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : "") + " Not sending — this would just hit the same limit again." });
    }
    // Reported live: a conversation left idle for hours (both keys exhausted, waited for a reset) kept
    // running on the SAME key it had failed over to, even once the HIGHER-PRIORITY key it originally
    // left had long since recovered — only a manual engine restart "fixed" it. _reconcileKeyFailover
    // is otherwise only triggered reactively (after a turn's own usage poll, or an exhaustion mark),
    // so an idle session's key was never re-evaluated until it happened to run again — by which point
    // _prompt was already about to dispatch it onto the stale pick. Running it HERE, before any
    // session lookup/dispatch below, means every prompt — to a conversation idle five seconds or five
    // hours — is always sent on today's actual best key, not whatever it was last left running on.
    this._reconcileKeyFailover();
    // Each pane carries its OWN mode; `trusted` is the older boolean form of the same thing.
    // Neither given → the workspace default.
    const wanted = isMode(mode) ? mode : (typeof trusted === "boolean" ? toMode(trusted) : null);
    // `images` (an array, up to MAX_IMAGES_PER_PROMPT) is the current shape; the older singular
    // `image` field still works too — normalized to a one-item array — since it costs nothing to
    // keep accepting it and every existing caller/test uses it.
    const imgs = (Array.isArray(images) ? images : (images ? [images] : (image ? [image] : []))).filter(Boolean);
    if (imgs.length > MAX_IMAGES_PER_PROMPT) {
      return this.send("event", sessionKey, { kind: "error",
        message: `Too many images attached (${imgs.length}) — up to ${MAX_IMAGES_PER_PROMPT} per message.` });
    }
    let s = this.sessions.get(sessionKey);
    // A finished/errored session can't accept more input (its SDK query has ended) — drop
    // it so a fresh one starts under the same key instead of silently swallowing the prompt.
    if (s && (s._ended || s.status === "error" || s.status === "ended")) { this._resolvePendingFor(sessionKey, "deny"); this.sessions.delete(sessionKey); s = null; }
    // A live session still pinned to a worktree that was REMOVED out-of-band (e.g. merged + deleted by another
    // agent, so the dashboard's own worktree-remove cleanup never ran), or a tab that MIGRATED to a different
    // worktree, keeps its ORIGINAL cwd. Reusing it would launch claude in a checkout that no longer exists
    // ("Path … does not exist") or the wrong one. When the caller now wants a different worktree than where
    // this IDLE session runs, or that session's cwd has vanished, retire it so the new-session path below
    // re-resolves the correct cwd and continues the conversation there — exactly as migrating a not-yet-live
    // tab already does. (A BUSY turn is left alone; it's refused with `busy` in the existing-session branch.)
    /* A HUMAN SEND RESETS THE CEILING — it exists to stop a runaway ROBOT, not to ration you — and
       it cancels any pending round, because whatever the loop was about to say is superseded by what
       you actually said. `by: "auto"` is the loop's own send and does neither.
       THIS MUST SIT ABOVE THE SESSION BRANCHES. Placed inside the new-session branch it ran only for
       a conversation that did not exist yet, which is the one case where there is no ceiling to
       reset — so it silently never fired for any real send. */
    if (from !== "auto") {
      const sNow = this.sessions.get(sessionKey);
      if (sNow && sNow.auto) { sNow.auto.count = 0; this._autoCancel(sNow); }
    }
    if (s && !s._ended && s.status !== "thinking" && s.status !== "awaiting-permission" && s.status !== "deepwork"
        && ((worktree || "main") !== (s.worktree || "main") || (s.cwd && !existsSync(s.cwd)))) {
      this._resolvePendingFor(sessionKey, "deny");
      try { s.stop(); } catch {}
      this.sessions.delete(sessionKey);
      s = null;
    }
    if (!s) {
      // A named (non-main) worktree runs in ITS OWN checkout under .worktrees/, never the main
      // repo directory — resolveWorktreeDir refuses to silently fall back to main for a missing/
      // removed worktree, because doing so would defeat the entire point of an isolated worktree
      // (this used to be exactly the bug: cwd resolution ignored `worktree` and every worktree
      // pane actually ran in the main checkout the whole time, unnoticed because the conversation
      // history — grouped by repo+worktree — still LOOKED correctly separated).
      const cwd = resolveWorktreeDir(this.root, repo, worktree);
      if (!cwd || !existsSync(cwd)) {
        const label = worktree && worktree !== "main" ? `${repo}@${worktree}` : repo;
        const message = worktree && worktree !== "main"
          ? `Worktree "${worktree}" not found for ${repo} — it may have been removed. Pick "main" or create a new worktree.`
          : `Not a valid workspace path: ${label}`;
        return this.send("event", sessionKey, { kind: "error", message });
      }
      // Run under the active OAuth key — in fallback mode the first non-exhausted key, in equal mode the
      // next key in the round-robin (this is the one call that may ADVANCE the rotation, see
      // _pickKeyForSpawn's own doc comment). Fall back to the legacy single-token file if no key store
      // exists. Tag the session with the key's name so its usage lands on the right account in
      // _usageLimits, and so later mid-conversation failover (_reconcileKeyFailover) can find it again.
      const activeKey = this._pickKeyForSpawn();
      const token = activeKey ? activeKey.token : readClaudeToken(this.secretsDir);
      const keyName = activeKey ? activeKey.name : null;
      if (!token) return this.send("event", sessionKey, { kind: "error", message: "No Claude token on the machine — run `claude setup-token` and save it to .secrets/claude-oauth-token.txt (or add keys to .secrets/claude-oauth-keys.csv)." });
      // A Pact chat (scoped) is ONE continuous conversation identified by its session key; migrating it to a
      // worktree changes only WHERE ITS AGENT RUNS (the cwd resolved above), never where its history is
      // stored. Persisting under repo@<worktree> instead SPLIT a migrated conversation's saved turns across
      // repo@main (pre-migration) and repo@<worktree> (post-migration) — same key, two files — which
      // findSession/resync can't reunite, so a tab that lost its binding fell back to showing only the
      // pre-migration half (the "my migrated tabs reverted" bug). Keep scoped persistence at the canonical
      // repo@main; a Core pane keeps repo@<worktree> as its actual conversation identity.
      const workspaceId = scoped ? store.workspaceId(repo, "main") : store.workspaceId(repo, worktree || "main");
      // Save (and validate) the attached images, if any, BEFORE any session is created or
      // registered — an unrecognized mediaType (in ANY of them) throws here and the whole prompt
      // attempt fails with nothing partially created: no session in `this.sessions`, no
      // transcript turn, no JSONL record, no stray file — not even for images earlier in the
      // batch than the bad one (see `_saveImages`'s validate-before-writing-any pass).
      const savedImages = imgs.length ? this._saveImages(workspaceId, imgs) : [];
      // Auto-resume when the caller sent no explicit `resume` and this isn't a brand-new (`fresh`) turn.
      // The rule depends on the surface, and is the STRUCTURAL fix for "SWP answered as Master":
      //   • `scoped` (a Pact chat tab — MANY independent conversations share one workspace id) → resume
      //     ONLY this sessionKey's OWN saved session. NEVER the workspace's latest session, which is a
      //     SIBLING (e.g. Master) — auto-resuming that is exactly what bled Master/AQP context into the
      //     SWP tab. If this conversation has no real saved session of its own, start blank.
      //   • else (the Core cockpit — one ongoing conversation per repo, keyed by the workspace id) →
      //     the workspace's latest session, so a new pane continues the repo's real context.
      let autoResume = null;
      if (!fresh) {
        if (scoped) {
          const own = this.transcriptDir ? store.findSession(this.transcriptDir, sessionKey) : null;
          autoResume = own && own.realSessionId ? own.realSessionId : null;   // Claude's own id for THIS tab, never a sibling's / the key
        } else {
          autoResume = this._latestWorkspaceRow(workspaceId)?.sessionId || null;
        }
      }
      const rawResumeId = resume || autoResume || null;
      // Last-line defense, right at the point of consumption: NEVER hand the SDK a resume value equal to
      // this workspace's own id OR this pane's own sessionKey. Neither is ever a real Claude session id —
      // the workspace id is `repo@worktree`, and the sessionKey is a per-conversation uuid the STORE
      // falls back to as "sessionId" when a session was interrupted before Claude stamped its real id.
      // Both broke prompts hard ("--resume ... is not a UUID", or "No conversation found with session ID:
      // <key>") regardless of source (client-sent `resume`, or the auto-resume lookup above).
      let resumeId = rawResumeId && rawResumeId !== workspaceId && rawResumeId !== sessionKey ? rawResumeId : null;
      // …and one more, which the checks above cannot catch: an id that is perfectly well-formed and
      // simply is not there any more. The SDK's own session logs live outside this app and can be
      // pruned, moved, or lost with a project dir; `--resume` on a missing one exits immediately with
      // "No conversation found with session ID: …" and produces no turn at all. That is a DEAD
      // conversation — every prompt fails, forever, and (before the `turnError` row above) silently.
      //
      // The durable history is OURS, in the transcript; the SDK file is only the model's warm window.
      // So a missing one is not fatal: drop it, start a fresh window, and SAY so, rather than
      // resuming into nothing. `_sdkSessionFile` is the same lookup the cold-load cue below already
      // does — it was being asked "how big is it?" a few lines later without ever asking "is it
      // there?".
      let _resumeLost = null;
      if (resumeId && this._sdkStoreVisible() && !this._sdkSessionFile(resumeId)) { _resumeLost = resumeId; resumeId = null; }
      s = new ClaudeSession({
        key: sessionKey, cwd, token, keyName, model: model || this.model,
        effort: effort || undefined, fastMode: !!fastMode,
        resume: resumeId,   // continue a saved conversation with full prior context
        mode: wanted || this.defaultMode,
        sdkQuery: this.sdkQuery,
        onEvent: (key, ev) => this._onEvent(key, ev),
        onPermission: (key, req) => this._ask(key, req),
      });
      s.repoLabel = repo;
      s.worktree = worktree || "main";
      s.workspaceId = workspaceId;
      if (resumeId) s.sessionId = resumeId;
      // Seed the pane's DISPLAYED transcript. Three cases, by the CALLER'S intent (it can't be inferred
      // from the key — a Core pane and a Pact tab can both carry a uuid key):
      //   • `fresh` (Pact "new chat") → blank. Many conversations share ONE workspace id in Pact, so a
      //     merged seed would dump EVERY other conversation (Master + every audit tab) into a brand-new
      //     tab — the "new chat picked up Master" bug.
      //   • `scoped` (a Pact tab continuing its OWN saved conversation) → just that session's turns,
      //     never the workspace merge, which would re-flood it with every other chat.
      //   • default (Core cockpit pane — one conversation per repo) → the full merged workspace history,
      //     so what's shown agrees with the SDK context just resumed (key-scoped fallback when empty).
      if (fresh) {
        s.transcript = [];
      } else if (scoped) {
        s.transcript = this._readSavedTranscript(sessionKey);
      } else {
        s.transcript = this.transcriptDir ? store.readWorkspace(this.transcriptDir, workspaceId) : [];
        if (!s.transcript.length) s.transcript = this._readSavedTranscript(sessionKey);
      }
      s._persistedCount = s.transcript.length;
      this.sessions.set(sessionKey, s);
      const turn = { role: "user", text, at: Date.now() };
      if (savedImages.length) turn.images = savedImages;
      // Stamp the worktree this turn actually ran in (non-main only). Now that a Pact conversation persists in
      // ONE stable place regardless of worktree, this is the durable record of WHERE it ran — the client
      // recovers a lost worktree binding from it, and reconstructs the migration marker(s) from the
      // main→worktree transitions, even if the IDE-state layout (which used to be the only home for either)
      // is dropped or corrupted.
      if (worktree && worktree !== "main") turn.worktree = worktree;
      s.transcript.push(turn);
      // Persist the prompt the INSTANT it's accepted — do NOT wait for the turn to finish. Persistence
      // otherwise only flushes at a turn boundary ("result" / stop), so a prompt whose turn never
      // reaches one — the user hits Stop and the SDK interrupt hangs, the process is restarted/killed,
      // or a mid-turn crash — was only ever in memory and vanished from the DISPLAY mirror on the next
      // reload, even though Claude's own session log kept it. Reloading history then couldn't bring it
      // back (the mirror, not the SDK log, is what the UI replays). Writing it here closes that window.
      this._persist(s);
      // Echo the accepted user turn to EVERY subscriber (with the sender id), so a second terminal
      // sharing this session renders the prompt live — not just Claude's reply. The sender skips
      // its own echo via `by`. `images`/`workspaceId` ride along too — confirmed in production an
      // image was otherwise saved to disk and persisted on the turn, but never told to ANY live
      // listener, so it silently vanished from the UI the instant the compose box cleared, even
      // though it was fully attached to the prompt Claude actually received.
      this.send("event", sessionKey, { kind: "user", text, at: turn.at, by: from || null, images: savedImages, workspaceId });
      // Ch.2.3b — the "you already solved this" prior-art check (EXOCORTEX-VISION §6.2), fired
      // at TASK START: a genuinely brand-new conversation (never a resume — a resumed session
      // already carries its own context, so checking prior art again would just be noise).
      // Fail-open: any failure here must never skip or alter the actual prompt below it.
      if (!resumeId) {
        try {
          const priorArt = buildPriorArtContext({ transcriptDir: this.transcriptDir, workspaceId, query: text });
          if (priorArt) this.send("event", sessionKey, { kind: "priorArt", ...priorArt, at: Date.now() });
        } catch {}
      }
      s.prompt(text, savedImages.length ? imgs : undefined);
      // Cold-load cue: a first prompt into a NOT-live conversation cold-loads the whole SDK session file here; on a
      // big one that's a one-time multi-minute grind (until the auto-roll trims it). Tell the client it's LOADING
      // (not stuck), with the size; the first real output flips it to "done" (see _onEvent's loadingHistoryDone).
      if (_resumeLost) {
        const at = Date.now();
        const msg = "The previous window for this conversation is no longer on disk (session "
          + String(_resumeLost).slice(0, 8) + "…), so this turn starts a fresh one. Your transcript above is intact; "
          + "the agent just does not carry the earlier window's own context into this turn.";
        s.transcript?.push({ kind: "turnError", message: msg, subtype: "resume-missing", at });
        this.send("event", sessionKey, { kind: "turnError", message: msg, subtype: "resume-missing", at });
      }
      const _coldBytes = resumeId ? this._sdkSessionBytes(resumeId) : 0;
      // Surface the "Loading conversation history (X MB)…" cue (size + live elapsed, shared by Pact and
      // Core) for any resume big enough to be a noticeable wait. Was 25 MB — so high that the sessions
      // people actually ran (2–10 MB) re-streamed with NO cue at all, reading as a frozen "Working…" with
      // no explanation. With the roll now bounding sessions at ROLL_SDK_MAX_BYTES (4 MB), a 2 MB floor
      // surfaces the slow half of a session's life without flashing on a just-rolled (~150 KB) one.
      if (_coldBytes > 2 * 1024 * 1024) { s._coldLoadAt = Date.now(); s._coldLoadBytes = _coldBytes; this.send("event", sessionKey, { kind: "loadingHistory", bytes: _coldBytes }); }
      s.start();
      this.send("state", sessionKey, { session: this.sessionSummary(s) });
    } else {
      // Single-writer turn lock. A Claude session is turn-based: it can only work one prompt at
      // a time. With two terminals on the same session, a second prompt sent mid-turn would
      // interleave into the same agent. "deepwork" counts too: the SDK's query is still actively
      // producing content for a backgrounded task even though the visible turn already ended (see
      // claudeSession.mjs) — accepting a new prompt here would push it into `_input()` while that
      // same generator is still mid-flight, exactly the interleaving this lock exists to prevent.
      //
      // MEMPOOL, not a refusal: this used to just reply `busy` and drop the prompt entirely,
      // leaning on the SENDER'S OWN browser to notice, hold it locally, and resend it once idle —
      // exactly the architecture that lost a message when that one browser went offline before the
      // turn finished. Now the engine itself captures it (images saved to disk immediately, same as
      // any accepted prompt — see `_saveImages` just below) and holds it on the session, broadcasts
      // it to every connected device as a `queued` event (so the orange bubble shows up everywhere,
      // not just on the browser that sent it), and drains it itself once the turn ends (see
      // `_drainQueue`, called from `_onEvent`'s `result` handling) — no particular browser needs to
      // be alive for any of that.
      if (s.status === "thinking" || s.status === "awaiting-permission" || s.status === "deepwork") {
        s._queue = s._queue || [];
        if (s._queue.length >= MAX_QUEUE_PER_SESSION) {
          return this.send("event", sessionKey, { kind: "error",
            message: `Too many messages already queued for this turn (max ${MAX_QUEUE_PER_SESSION}) — wait for it to finish before sending more.` });
        }
        const savedImages = imgs.length ? this._saveImages(s.workspaceId, imgs) : [];
        const item = { id: randomUUID(), text, imgs, savedImages, at: Date.now(), by: from || null };
        s._queue.push(item);
        this.send("event", sessionKey, { kind: "queued", item: sanitizeQueueItem(item), queue: s._queue.map(sanitizeQueueItem) });
        return;
      }
      if (wanted) s.setMode(wanted);
      // A model/effort/fast-mode switch picked mid-conversation (the selector matching Claude
      // Code Desktop's own) — previously `model` only ever applied at NEW-session creation; an
      // already-running pane had no way to switch models at all. Applied here the same way
      // `wanted` (mode) is: only when the caller actually asked for a change.
      if (model && model !== s.model) s.setModel(model);
      if (effort !== undefined && effort !== s.effort) s.setEffort(effort || undefined);
      if (fastMode !== undefined && !!fastMode !== s.fastMode) s.setFastMode(!!fastMode);
      // Same nothing-partial guarantee as the new-session path above: a bad mediaType (in ANY of
      // the images) throws here, before the turn is pushed or the session's prompt() is called.
      const savedImages = imgs.length ? this._saveImages(s.workspaceId, imgs) : [];
      this._sendIntoSession(s, sessionKey, { text, imgs, savedImages, by: from });
    }
  }

  /** The common tail of accepting a user turn into an ALREADY-LIVE, idle session: push the
   *  transcript row, persist, broadcast the `user` echo + fresh `state`, and hand it to the SDK.
   *  Shared by an ordinary prompt arriving while idle (above) and a queue drain onto a session that
   *  JUST went idle (`_drainQueue`) — one implementation, so the two paths can't quietly diverge.
   *  `imgs` is the RAW `{ mediaType, base64Data }` array the SDK needs; `savedImages` is the
   *  already-durable `{ path, hash, mediaType }` refs the transcript/broadcast carry — the caller
   *  has ALREADY called `_saveImages` (immediately, never deferred) in both cases. */
  _sendIntoSession(s, sessionKey, { text, imgs, savedImages, by }) {
    const turn = { role: "user", text, at: Date.now() };
    if (savedImages.length) turn.images = savedImages;
    if (s.worktree && s.worktree !== "main") turn.worktree = s.worktree;   // durable record of where this turn ran (see the new-session path)
    // status is genuinely NOT busy right here (the caller only reaches this once idle) — but
    // "genuinely idle" and "genuinely, durably done" aren't the same thing when the idle moment
    // followed a deepwork phase within the last DEEP_WORK_RISK_GRACE_MS.
    const deepWorkRisk = !!(s._lastDeepWorkEndedAt && (Date.now() - s._lastDeepWorkEndedAt) < DEEP_WORK_RISK_GRACE_MS);
    if (deepWorkRisk) turn.deepWorkRisk = true;
    s.transcript.push(turn);
    this._persist(s);   // persist-on-send: survive an interrupt/crash/restart before the turn's own result flush
    this.send("event", sessionKey, { kind: "user", text, at: turn.at, by: by || null, images: savedImages, workspaceId: s.workspaceId, deepWorkRisk: deepWorkRisk || undefined });
    s.prompt(text, imgs.length ? imgs : undefined);
    this.send("state", sessionKey, { session: this.sessionSummary(s) });
  }

  /** Cancel one message still sitting in the mempool — the server-side counterpart of the existing
   *  "× remove" button, now a real round-trip so cancelling is visible/durable on every device
   *  instead of a local-only array splice. A no-op (never an error) for an id that's already gone —
   *  the turn may have drained it, or another device may have cancelled it, in the moment before
   *  this request landed; either way the OUTCOME (that item no longer pending) is already true. */
  _unqueue(sessionKey, id) {
    const s = this.sessions.get(sessionKey);
    if (!s || !Array.isArray(s._queue) || !id) return;
    const before = s._queue.length;
    s._queue = s._queue.filter((q) => q.id !== id);
    if (s._queue.length === before) return;   // nothing actually removed — still fine, just nothing to announce
    this.send("event", sessionKey, { kind: "queueUpdated", queue: s._queue.map(sanitizeQueueItem) });
  }

  /** Once a turn genuinely ends with nothing else about to resend onto it (see the caller's own
   *  `_pendingKeyRetry` branch, which this must never race — a seamless key-failover retry and a
   *  queue drain both want to be the ONE thing that fires next), dispatch whatever queued while it
   *  was busy, merged into one prompt exactly as the client used to merge several (see
   *  `mergeQueuedTurns`) — now the engine's own next turn, not something any particular browser has
   *  to be alive to trigger. Returns true iff it actually drained something — `s.status` does NOT
   *  flip back to "thinking" synchronously from the `s.prompt()` call inside `_sendIntoSession`
   *  (that only happens once `_input()`'s own generator resumes and dequeues it, on a LATER tick),
   *  so the caller needs this to know a new turn genuinely just started before it can safely run its
   *  own "is this session truly idle now" checks (see `_onEvent`'s `_closeWhenIdle` handling). */
  _drainQueue(s, sessionKey) {
    if (!s._queue || !s._queue.length) return false;
    const items = s._queue; s._queue = [];
    const merged = mergeQueuedTurns(items, MAX_IMAGES_PER_PROMPT);
    this.send("event", sessionKey, { kind: "queueDrained", ids: items.map((q) => q.id) });
    this._sendIntoSession(s, sessionKey, { text: merged.text, imgs: merged.imgs, savedImages: merged.savedImages, by: items[items.length - 1].by || null });
    return true;
  }

  /** Decode + persist an attached image (`{ mediaType, base64Data }`, base64 STRING as it arrives
   *  over the wire) via the store, returning the compact reference a JSONL turn keeps (`{ path,
   *  hash, mediaType }`) — never the raw base64. An oversized base64Data is rejected BEFORE
   *  Buffer.from ever decodes it (the HTTP layer's size cap never runs for a prompt arriving over
   *  the WS tunnel — see MAX_IMAGE_BYTES above). Bad/unrecognized mediaType propagates
   *  `store.saveImage`'s rejection untouched, with nothing written. */
  _saveImage(workspaceId, image) {
    if (typeof image.base64Data === "string" && image.base64Data.length > MAX_IMAGE_BASE64_LEN) {
      throw new Error(`_saveImage: image exceeds the ${MAX_IMAGE_BYTES}-byte cap`);
    }
    const buffer = Buffer.from(image.base64Data, "base64");
    const { path, hash } = store.saveImage(this.transcriptDir, workspaceId, buffer, image.mediaType);
    return { path, hash, mediaType: image.mediaType };
  }

  /** Save a whole batch of attached images (up to MAX_IMAGES_PER_PROMPT) atomically: every
   *  image's mediaType is checked BEFORE any of them touch disk, so a bad image later in the
   *  list can't leave an earlier, perfectly valid image's file stranded on disk with no
   *  corresponding turn record — the same "nothing partial" guarantee `_saveImage` gives a
   *  single image, extended across the whole batch. Size (MAX_IMAGE_BASE64_LEN) is still only
   *  checked per-image inside `_saveImage` itself, same as before — an oversized image throws at
   *  its own turn in the `.map`, no earlier saves in the batch are undone (SDK-cwd-local disk
   *  files, not a transaction we can roll back — this is the same trade-off `_saveImage` alone
   *  already made for the oversized case, just not yet exercised by a batch). */
  _saveImages(workspaceId, images) {
    for (const image of images) {
      if (!store.IMAGE_EXT[image.mediaType]) throw new Error(`_saveImage: unrecognized mediaType "${image.mediaType}"`);
    }
    return images.map((image) => this._saveImage(workspaceId, image));
  }

  /** Did the CURRENT turn ANSWER — produce text the reader actually got? Cleared when the turn ends,
   *  so the verdict is always about this turn and never inherited from the last one.
   *
   *  This is what separates "the turn failed" from "the SDK had a remark about a turn that worked",
   *  and it used to count `tool_use` and `tool_result` as well — despite asking, in this very
   *  comment, whether the turn produced anything THE USER CAN SEE. Tool calls are the engine talking
   *  to itself. So a turn that ran four tools, never answered, and then ended with `is_error`
   *  counted as a working turn with a remark: a quiet beige ENGINE NOTE under a prompt that never
   *  got a reply. That is exactly the "the prompts are stuck" report this classification exists for,
   *  wearing the disguise meant for successful turns.
   *
   *  Whitespace is not an answer either — an `assistant` frame carrying only tool-use blocks arrives
   *  with empty text, which is the same claim by another route. */
  _noteTurnOutput(s, ev) {
    if (!s || !ev) return;
    if ((ev.kind === "assistant" || ev.kind === "assistant_delta") && String(ev.text || "").trim()) s._turnReply = true;
  }

  _onEvent(sessionKey, ev) {
    const s = this.sessions.get(sessionKey);
    // Set true below if a "result" triggers a queue drain — see that branch's own comment, and the
    // _closeWhenIdle check near the bottom that reads it.
    let justDrained = false;
    // Captured BEFORE anything below can mutate it: the key that was ACTUALLY running when this event's
    // content was generated. The usage-limit detector a few lines down can — in the very same call, for
    // the very same event — call _markKeyExhausted → _reconcileKeyFailover → s.setKey(), which changes
    // s.keyName synchronously. A limit-notice `assistant` event stamped with s.keyName read AFTER that
    // runs would lie: it would carry the NEW key, as if the new key had produced the very reply saying
    // the OLD one was out of road. Everything that attributes "which key produced THIS event" must use
    // this snapshot, not a later read of s.keyName.
    const keyNameAtEvent = s ? s.keyName : null;
    this._noteTurnOutput(s, ev);
    // Cold-load DONE: the first REAL SDK event (not our own "status") from a session that was cold-loading a big
    // history means the load finished and output is flowing — tell the client to flip "Loading…" → "✓ loaded".
    //
    // The `status` filter exists because our own synthetic "thinking" status is emitted BEFORE any SDK output,
    // so it must not be mistaken for the load finishing. A TERMINAL outcome is different: if the cold load
    // FAILS, the session may end without ever producing output, and `{ kind: "status", status: "ended" }` is
    // then the only event that will ever arrive — skipping it left the "Loading history…" cue stuck ON forever,
    // the exact stuck-cue class the lookingUp/recall pair was careful about. Flush on a terminal event too,
    // with `ok: false` so the client renders "load failed", not "✓ loaded".
    if (s && s._coldLoadAt && ev) {
      const terminal = ev.kind === "error" || (ev.kind === "status" && (ev.status === "ended" || ev.status === "error"));
      if (terminal || ev.kind !== "status") {
        this.send("event", sessionKey, { kind: "loadingHistoryDone", ms: Date.now() - s._coldLoadAt, bytes: s._coldLoadBytes || 0, ok: !terminal });
        s._coldLoadAt = null;
      }
    }
    // Multi-key failover: a turn that hit the account's rate/usage limit marks THIS key exhausted so the
    // NEXT turn (or, via _reconcileKeyFailover inside _markKeyExhausted, THIS still-live session) falls
    // over to the next key. The per-turn usage_EXPERIMENTAL check (_usageLimits) is the primary,
    // reset-accurate signal; this is the "catch it the instant it happens" fallback.
    //
    // REGRESSION FIX: this used to check ONLY `ev.kind === "error"` — but that is a genuine thrown/stream
    // exception (see the `catch` at the bottom of start()'s loop in claudeSession.mjs), which is NOT how a
    // subscription usage-limit hit actually arrives on the stream. Observed live: Claude's own reply IS
    // the limit notice ("You've hit your weekly limit — resets 5pm (Europe/Berlin)"), delivered as an
    // ORDINARY, non-error `assistant` message, followed by a perfectly normal successful `result`. A failed
    // turn the SDK itself flags is a third shape again — an ordinary-looking `result` frame with
    // `isError: true` and no exception anywhere on the stream (see the `result` handling below — that is
    // the exact same "looks fine, isn't" shape this comment block already had to explain once for display
    // purposes). Checking only `kind === "error"` meant this entire detector was silently dead for the one
    // case — a subscription plan's weekly/5-hour cap — this feature was built for.
    if (s && ev && s.keyName) {
      // Two text sources get the TIGHT, short-notice-only check (see ASSISTANT_LIMIT_RE's doc comment):
      // `ev.text` (an `assistant` event — the model's own reply) AND `ev.resultText` (a `result` event's
      // `.result` string — the SDK populates this with the turn's own final output text too, success or
      // not, so it is just as much free-form conversation as `ev.text` and must not get the loose match).
      // Only `ev.errors` (the SDK's own structured error list) and a genuine thrown exception's
      // `ev.message` are actually SDK-generated diagnostic text, never conversation — those alone get
      // the broader SDK_LIMIT_RE.
      const assistantLikeText = ev.kind === "assistant" ? ev.text : ev.kind === "result" ? ev.resultText : null;
      const sdkDiagText = ev.kind === "error" ? ev.message
        : ev.kind === "result" ? (ev.errors || []).filter(Boolean).join(" ")
        : null;
      const hitLimit = (assistantLikeText && looksLikeUsageLimitNotice(assistantLikeText))
        || (sdkDiagText && SDK_LIMIT_RE.test(sdkDiagText));
      if (hitLimit) {
        this._markKeyExhausted(s.keyName);
        // SEAMLESS RETRY — "automatically detect, automatically switch, automatically resend my last
        // prompt, so I never have to do anything." Arm it here; it actually fires once this TURN has
        // fully settled (see the `ev.kind === "result"` block below), never mid-stream — respawning
        // while a turn the SDK itself still considers in-flight would cut it off, not merely redirect
        // it. `assistant` means the limit notice IS a normal, still-in-progress turn (its own `result`
        // hasn't arrived yet) — the flag just waits for that same turn's result, a few lines down,
        // which runs in this SAME `_onEvent` call when `ev.kind` is already "result".
        //
        // EXCLUDED on purpose: a genuine `kind === "error"` (an actual thrown/stream exception, see
        // claudeSession.mjs's catch block) leaves the SESSION ITSELF `_ended`, not merely the turn —
        // retryLastPrompt() is a deliberate no-op on an ended session (resending into a dead process
        // does nothing), and reviving it needs this engine's full _prompt() machinery (repo/worktree/
        // model — none of which _onEvent has on hand), not a bare resend. That rarer case still gets
        // the key-exhausted mark and reconciliation above; it just needs your next typed message to
        // actually spawn the fresh session, same as before this feature existed.
        if (ev.kind !== "error") s._pendingKeyRetry = true;
      } else if (ev.kind === "assistant" && String(ev.text || "").trim()) {
        s._keyRetryCount = 0;   // a genuinely successful reply on this key resets the retry-storm guard
      }
    }
    if (s) {
      // Stamp `at` ONCE and put it on both the persisted turn AND the forwarded event. Clients need this
      // `at` live (not only after a reload) to key a bookmark to the response — and because a later resync
      // REPLACES the message list with the server's transcript, the live `at` must be the SAME value that
      // gets persisted, or the bookmark would orphan on the next resync. (Before: only the persisted turn
      // got an `at`, so a freshly-finished reply had none and its ☆ bookmark button silently did nothing.)
      // `keyName`: which configured OAuth key actually produced THIS reply — stamped on the row at the
      // moment it's known (s.keyName is whichever key the session is CURRENTLY running on), so a reply
      // generated right before a mid-conversation key switch correctly carries the OLD key, and the
      // next reply (generated after s.setKey() has already run) correctly carries the NEW one. This is
      // the per-turn "which key answered this" feedback — the alternative to inferring it only from the
      // (now rarer, exhaustion-only) keySwitch marker.
      if (ev.kind === "assistant" && ev.text) { const at = Date.now(); s.transcript?.push({ role: "assistant", text: ev.text, at, keyName: keyNameAtEvent }); ev = { ...ev, at, keyName: keyNameAtEvent }; }
      // COMPACTION IS A TRANSCRIPT EVENT, not just a notification. Two real bugs came from it being
      // only the latter:
      //  1. `/compact` produces no assistant reply, so the prompt that ran it stayed the trailing
      //     UNANSWERED user turn — which is exactly the shape both clients use to recognise an
      //     INTERRUPTED prompt. A successful compaction therefore painted itself dark blue with
      //     ▶ resume / ✕ discard buttons ("the compacting prompt looked like it didn't process").
      //  2. There was no mark in the conversation saying where the window was summarised — only a
      //     line in the activity rail, which is transient, per-client, and gone on reload ("the
      //     compaction bar didn't come, like it was supposed to").
      // Recording it as a row fixes both at once, durably: it persists with the turn, so it survives
      // a reload and shows on every device, and it terminates the trailing-unanswered scan.
      // Stamped with the same `at` on the row AND the forwarded event (see the assistant case above)
      // so a client that renders it live and a client that renders it after a resync agree.
      if (ev.kind === "compacted") {
        const at = Date.now();
        s.transcript?.push({ kind: "compacted", trigger: ev.trigger || "manual",
                             preTokens: ev.preTokens ?? null, postTokens: ev.postTokens ?? null, at });
        ev = { ...ev, at };
      }
      // A turn is durably flushed to the JSONL store the instant it completes — BEFORE the "result"
      // event is broadcast below. So stamping `persisted: true` on that event is accurate: by the
      // time any client sees the result, the turn is already safely on disk. This is what backs the
      // web's "✓ Saved — safe to close" signal.
      if (ev.kind === "result") {
        // A FAILED TURN MUST SAY SO. The SDK ends a broken turn with an ordinary `result` frame
        // carrying `is_error` — no assistant text, no exception, nothing on the stream that looks
        // wrong. Everything downstream treated it as a completed turn, so the pane went quiet and
        // idle and the prompt simply appeared "stuck", with no reply and no explanation, forever.
        // Observed on AncientPantheon/constructors/Khronoton: two prompts in a row died this way
        // ("No conversation found with session ID: …") and the transcript recorded zero errors.
        //
        // Recorded as a durable transcript ROW for the same reason compaction and wrapping are: it
        // is something the reader has to know happened, and a cue that fades is no use to someone
        // coming back to a pane that looks merely empty.
        //
        // A FAILED TURN IS ONE THAT PRODUCED NOTHING — not merely one whose result carries
        // `is_error`. The SDK also flags results that are DIAGNOSTICS about a turn that worked fine:
        // observed live, `[ede_diagnostic] result_type=user last_content_type=n/a
        // stop_reason=tool_use`, on a turn that had just streamed 21,039 output tokens and finished.
        // It arrives with the SAME `subtype: "error_during_execution"` as a genuinely dead turn, so
        // the subtype cannot tell them apart — but what the turn DID can, and that is also the only
        // definition that matches the report this exists for ("the prompts are stuck": no reply at
        // all, ever). Shouting TURN FAILED over a turn that answered is the same class of lie as
        // staying silent over one that did not.
        /* Output TOKENS were once accepted as proof too, and they are the same loophole by another
           name: tool calls burn them. A count says work happened, not that the reader got anything. */
        const gaveAnswer = !!s._turnReply;
        if (ev.isError) {
          const why = (Array.isArray(ev.errors) && ev.errors.join("; ")) || ev.subtype || "the turn ended with an error";
          const at = Date.now();
          if (gaveAnswer) {
            // Still worth surfacing — it just belongs in the activity log, not as a permanent red
            // bar across a conversation that carried on perfectly well.
            this.send("event", sessionKey, { kind: "warning", message: "Engine diagnostic: " + why });
          } else {
            s.transcript?.push({ kind: "turnError", message: why, subtype: ev.subtype || null, at });
            this.send("event", sessionKey, { kind: "turnError", message: why, subtype: ev.subtype || null, at });
          }
        }
        s._turnReply = false;   // this turn is over either way — the next one is judged on its own
        // Stamp the SDK's turn duration onto this turn's assistant reply BEFORE it's flushed, so the
        // "Thought for …" label survives a reload (the persisted transcript carries it). The newest
        // assistant turn is the one this result concludes.
        if (ev.durationMs != null && Array.isArray(s.transcript)) {
          for (let i = s.transcript.length - 1; i >= 0; i--) { const m = s.transcript[i]; if (m && m.role === "assistant") { m.durationMs = ev.durationMs; break; } }
        }
        this._persist(s); ev = { ...ev, persisted: true };
        this._maybeRoll(s);   // once a conversation is big enough, roll it onto a fresh tiny SDK session (fast resume, forever)
        // Auto-record this key's plan usage at EVERY turn-end (not only when a client asks), so the
        // Usage tab always reflects the latest and proactive percentage-based failover has fresh data.
        // The SDK query is still open here (streaming-input session), so getUsageLimits() works. Fire
        // and forget — a null/unavailable answer is recorded too, so the tab can say so honestly.
        if (s.keyName) {
          s.getUsageLimits().then((limits) => { this._recordKeyUsage(s.keyName, limits); this._sendKeysUsage(); }).catch(() => {});
          // Also record the account identity (email/subscription) this key is tied to, so the Usage tab
          // can name it — best-effort, gated by the same profile scope as usage (often absent for a
          // setup-token, so this may be a no-op, but subscriptionType/tokenSource can still come through).
          s.getAccountInfo().then((info) => { if (info) { this._recordKeyAccount(s.keyName, info); this._sendKeysUsage(); } }).catch(() => {});
        }
        // This turn — the one that hit the limit — has now fully settled (persisted, usage recorded).
        // Safe to resend: nothing is in flight to interrupt anymore. Covers BOTH the deferred case
        // (the limit notice arrived as an ordinary `assistant` reply a few events ago, armed above) and
        // the immediate case (THIS `result` itself is the one that just matched the limit regex).
        // A key-retry and a queue drain both want to be the ONE thing that fires next onto this now-
        // idle session — never both (that would be the exact interleaving the single-writer lock
        // exists to prevent). The retry wins: it's resending the turn that just failed, which is a
        // narrower, more urgent claim on "what happens next" than a queued message is — the queue
        // stays put and drains after THAT retry's own eventual real result instead.
        if (s._pendingKeyRetry) { s._pendingKeyRetry = false; this._scheduleKeyRetry(s); }
        else justDrained = this._drainQueue(s, sessionKey);
      }
    }
    this.send("event", sessionKey, ev);
    // Graceful close: a pane closed while this session was mid-turn asked to let it FINISH rather
    // than interrupt it (see `_control` delete). Now that the turn has genuinely concluded (idle,
    // ended, or errored) and its output is persisted, clean the session up. Without this the
    // finished-in-the-background session would linger forever (memory + a live claude subprocess).
    //
    // `justDrained` matters here: `_drainQueue`'s `s.prompt()` call does NOT flip `s.status` back to
    // "thinking" synchronously — that only happens once `_input()`'s own generator actually resumes
    // and dequeues it, on a LATER tick. Without this flag, a drain that just fired would still read
    // `s.status === "idle"` RIGHT HERE and close the session out from under the turn it just started.
    if (s && s._closeWhenIdle && !justDrained && (s.status === "idle" || s.status === "ended" || s.status === "error")) {
      s._closeWhenIdle = false;
      this._persist(s);
      try { s.stop(); } catch {}
      this.sessions.delete(sessionKey);
      this._sendSessions();   // authoritative snapshot without the now-gone session
      return;
    }
    // A status transition (or a turn completing) changes the "which conversations are live / working
    // right now" picture. Broadcast a compact sessions snapshot so EVERY client's live-conversation
    // stats + History "active" marks stay fresh — a plain event only reaches a client that has that
    // exact session open in a pane, so cross-client visibility needs this explicit push. A change in
    // background work (spawned workflows/tasks) matters the same way — and especially when the chat
    // is idle, since that's the only signal that hidden work is running.
    /* A TURN ENDING IS THE LOOP'S HEARTBEAT. Re-evaluated on `status` too, not only on `result`:
       a turn can end by going idle without a terminal result (a stop, a failed turn), and a loop that
       only listened for `result` would sit disarmed for good after one of those. */
    if (ev.kind === "status" || ev.kind === "result") this._autoReschedule(sessionKey);
    if (ev.kind === "status" || ev.kind === "result" || ev.kind === "background") this._sendSessions();
  }

  /** Broadcast just the live-sessions snapshot (lighter than the full `_sendList`, which also
   *  re-sends repos + config). Keeps every client's "N conversations · M working · K clients"
   *  readout and the History active-marks in step as sessions come, go, and change status. */
  _sendSessions() {
    // `engineVersion` rides every session snapshot: it is the one frame every client is guaranteed to
    // receive, so no extra round-trip is needed to learn what the engine is running.
    this.send("state", null, { engineVersion: ENGINE_VERSION,
                               sessions: [...this.sessions.values()].map((x) => this.sessionSummary(x)) });
  }

  _ask(sessionKey, req) {
    return new Promise((resolvePerm) => {
      // Keep tool+input alongside the resolver so a client that RECONNECTS mid-prompt (reload / PWA reopen /
      // relay flap) can have the prompt RE-SENT (see _resendPendingPerms). Without this a turn blocked inside
      // canUseTool stayed blocked forever with no UI to answer it — "stuck for hours, reload is the same."
      this.pendingPerms.set(req.requestId, { resolve: resolvePerm, sessionKey, tool: req.tool, input: req.input });
      this.send("permission", sessionKey, { requestId: req.requestId, tool: req.tool, input: req.input });
    });
  }
  /** Re-emit every still-pending permission prompt for a session — called when a client (re)attaches, so a
   *  turn blocked awaiting a decision gets its Approve/Deny UI back and can be unblocked instead of hanging. */
  _resendPendingPerms(sessionKey) {
    for (const [requestId, p] of this.pendingPerms) {
      if (p.sessionKey === sessionKey) this.send("permission", sessionKey, { requestId, tool: p.tool, input: p.input });
    }
  }
  _permission({ requestId, decision }) {
    const r = this.pendingPerms.get(requestId);
    if (r) { this.pendingPerms.delete(requestId); r.resolve(decision === "allow" ? "allow" : "deny"); }
  }
  /** Settle (default-deny) any permission prompts still awaiting for a session, so their
   *  resolvers never leak when the session is stopped/deleted/ended mid-prompt. */
  _resolvePendingFor(sessionKey, decision = "deny") {
    for (const [id, p] of this.pendingPerms) {
      if (p.sessionKey === sessionKey) { this.pendingPerms.delete(id); try { p.resolve(decision); } catch {} }
    }
  }

  /* ===== AUTO-CONTINUE — THE SERVER-SIDE LOOP =========================================== *
   * It used to run in the browser, which meant it ran only while a browser was awake and looking at
   * it: a locked phone froze the timers and the sweep stopped until you came back, when it fired at
   * once. Here it runs where the session lives, so it keeps going with every client closed.
   *
   * That is also what makes it dangerous, and the shape below is the answer to that:
   *   - ONE timer per session, always cleared before another is set. Two timers is two prompts, and
   *     this codebase has already shipped that bug twice from the client side.
   *   - The ceiling is enforced HERE, on the count this object owns. A client cannot raise it by
   *     sending a number; it can only ask for the loop to be on.
   *   - Every path that means "a human took over" — a typed prompt, Stop, closing the session —
   *     cancels the schedule, and Stop switches the loop off outright rather than merely pausing it.
   *   - Every decision comes from lib/autoContinue.mjs, which is pure and tested; nothing here
   *     decides anything, it only schedules what that function already decided.
   */
  /** The durable auto-continue record for a conversation, created on first use. Sessions come and go
   *  around it; this is what makes the count survive a teardown. */
  _autoFor(sessionKey) {
    let a = this.autoState.get(sessionKey);
    if (!a) { a = { on: false, hold: false, count: 0, cap: AUTO_CAP, at: 0, text: "", reason: "" };
              this.autoState.set(sessionKey, a); }
    return a;
  }
  _autoCancel(s) {
    if (s && s._autoTimer) { clearTimeout(s._autoTimer); s._autoTimer = null; }
    if (s && s.auto) s.auto.at = 0;
  }
  /** Re-evaluate a session's loop. Idempotent: safe to call on every event, which is exactly how a
   *  missed re-arm stops being possible. */
  _autoReschedule(sessionKey) {
    const s = this.sessions.get(sessionKey);
    if (!s) return;
    /* USE the record; never CREATE one here. `_autoFor` materialises `{ on: false, … }`, and this runs
       on every status and result — so creating one would publish "auto-continue: off" for every
       session that has never used it. A client adopts what the engine reports, so that would reach in
       and switch the toggle OFF, and (since the browser now writes down what it adopts) make it
       stick. Absence must stay absence: it is how the engine says "I have no opinion". */
    const rec = this.autoState.get(sessionKey);
    if (!rec) return;
    s.auto = rec;
    this._autoCancel(s);
    const busy = s.status === "thinking" || s.status === "deepwork" || s.status === "awaiting-permission";
    const d = autoDecide({ on: s.auto.on, hold: s.auto.hold, busy, transcript: s.transcript || [],
                           count: s.auto.count, cap: s.auto.cap, at: 0, now: Date.now(),
                           delayMs: this.autoDelayMs ?? AUTO_DELAY_MS });
    s.auto.reason = d.reason;
    if (!d.arm) { s.auto.at = 0; this._sendSessions(); return; }
    s.auto.at = d.at;
    // The text is resolved AT SEND time, not now: a turn may still be flushing rows, and continuing
    // from a suggestion that has since been superseded repeats work.
    s._autoTimer = setTimeout(() => this._autoFire(sessionKey), Math.max(0, d.at - Date.now()));
    if (s._autoTimer.unref) s._autoTimer.unref();   // never hold the process open for a countdown
    this._sendSessions();
  }
  /** The moment of truth. Re-checks everything — the world may have moved during the wait. */
  _autoFire(sessionKey) {
    const s = this.sessions.get(sessionKey);
    if (!s || !s.auto) return;
    s._autoTimer = null;
    const busy = s.status === "thinking" || s.status === "deepwork" || s.status === "awaiting-permission";
    const d = autoDecide({ on: s.auto.on, hold: s.auto.hold, busy, transcript: s.transcript || [],
                           count: s.auto.count, cap: s.auto.cap, at: s.auto.at, now: Date.now(),
                           delayMs: this.autoDelayMs ?? AUTO_DELAY_MS });
    if (!d.fire) { s.auto.reason = d.reason; return this._autoReschedule(sessionKey); }
    // COUNT BEFORE SENDING. If the send throws, the round is still spent — an error that left the
    // count untouched would retry forever, which is the one failure mode a ceiling exists to prevent.
    s.auto.count += 1;
    s.auto.at = 0;
    const text = autoNextText(s.transcript || []);
    s.auto.text = text;
    this._prompt(sessionKey, { text, by: "auto" });
    this._sendSessions();
  }

  async _stop(sessionKey) {
    const s = this.sessions.get(sessionKey);
    if (!s) return;
    // The web "Stop" button — interrupt the CURRENT turn (Claude Code's ■ stop) but KEEP the
    // conversation alive so the user can immediately send another prompt. Settle any pending
    // permission FIRST so the SDK can unwind (canUseTool is blocked awaiting the web decision).
    /* STOP SWITCHES THE LOOP OFF, it does not pause it. Someone reached for the brake on a sweep
       running by itself; re-arming eight seconds later and carrying on would be the single most
       alarming thing this feature could do. Turning it back on is one tap and grants a fresh batch. */
    {
      const s0 = this.sessions.get(sessionKey);
      if (s0 && s0.auto) { s0.auto.on = false; s0.auto.reason = "stopped"; this._autoCancel(s0); }
    }
    this._resolvePendingFor(sessionKey, "deny");
    // ACKNOWLEDGE THE CLICK IMMEDIATELY. The interrupt below can take up to 6s (a wedged stream burns the
    // full timeout), and the old code only emitted state AFTER it — so for those seconds the UI still showed
    // "thinking" and the ■ Stop button looked dead ("I pressed stop and nothing happened; it stopped later").
    // This frame is the receipt: the client flips to a "■ stopping…" state right away, so the press is always
    // visibly registered even when the underlying interrupt is slow. The authoritative idle state still
    // follows below once the interrupt actually lands (or times out).
    this.send("event", sessionKey, { kind: "stopping", at: Date.now() });
    // NEVER let a genuinely-hung turn make Stop itself hang: a stalled SDK stream can make s.interrupt()
    // (which awaits this._q.interrupt()) block forever, so the old bare `await s.interrupt()` meant the ■ Stop
    // button never returned and the reader couldn't unstick a wedged turn. Race it against a timeout so _stop
    // ALWAYS returns, then force the displayed status to idle so the UI un-sticks regardless. If the underlying
    // subprocess is truly wedged (a stalled `for await` never re-checks _respawn), a fresh prompt re-spawns the
    // session; the guaranteed hard kill remains the engine reload. See the stuck-turn incident (44+ min hang).
    await Promise.race([
      Promise.resolve().then(() => s.interrupt()).catch(() => {}),
      new Promise((r) => setTimeout(r, 6000)),
    ]);
    if (s.status !== "idle" && s.status !== "ended" && s.status !== "error") s.status = "idle";
    this._persist(s);   // save whatever completed before the interrupt
    this.send("state", sessionKey, { session: this.sessionSummary(s) });
  }

  _control({ action, args = {} }) {
    if (!WS_CONTROL_ACTIONS.includes(action)) return;
    switch (action) {
      case "autoContinue": {
        /* The client may turn the loop ON or OFF and may say "someone is typing here" (`hold`). It
           may NOT set the count or the ceiling: those are the server's, and a loop whose limit is
           whatever the last client claimed has no limit at all. */
        const key = args.sessionKey;
        if (!key) return;
        /* THE RECORD IS PER CONVERSATION, not per session — so this works before the first prompt and
           after a session has been torn down. Without that, a client re-asserting its restored state
           into a freshly-restarted engine was silently dropped ("if (!s) return"), and the toggle sat
           there reading ON with no loop behind it. */
        const a = this._autoFor(key);
        if ("on" in args) {
          const on = !!args.on;
          /* Switching ON grants a fresh batch — the ceiling is per batch and a human flipping the
             switch IS the decision it waits for. `assert` is a client saying "this is what I already
             had", which must NOT be read as that decision, or every reconnect would silently hand out
             another ten rounds. */
          if (on && !a.on && !args.assert) a.count = 0;
          a.on = on;
        }
        if ("hold" in args) a.hold = !!args.hold;
        /* ▷ CONTINUE — the ceiling waits for a human, and this is that human saying so. It grants the
           NEXT batch by clearing the count; it cannot raise the cap, so every grant is the same size
           and an unattended loop can still never run further than one batch per deliberate act. */
        if (args.grant) { a.count = 0; a.on = true; }
        const s = this.sessions.get(key);
        if (s) s.auto = a;
        return this._autoReschedule(key);
      }
      case "setTrusted": return this._setMode({ mode: toMode(!!args.value) });
      case "setMode": return this._setMode(args);
      case "list": return this._sendList();
      case "delete": {
        for (const key of [].concat(args.sessionKeys || args.sessionKey || [])) {
          const s = this.sessions.get(key);
          if (!s) continue;
          // Closing a pane whose session is MID-TURN: don't interrupt and lose the in-flight reply
          // (the old behavior, and the "sometimes the last prompts get lost" report). Instead let
          // the turn finish and persist, then _onEvent cleans the session up once it's idle. Denying
          // any pending permission prompt frees a turn that was blocked waiting for input this now-
          // closed pane will never provide, so it can still reach a conclusion. An already-idle (or
          // ended/errored) session has no work to preserve — stop + persist + delete it right away.
          const busy = s.status === "thinking" || s.status === "awaiting-permission" || s.status === "deepwork";
          this._resolvePendingFor(key, "deny");
          if (busy) { s._closeWhenIdle = true; continue; }
          try { s.stop(); } catch {}
          this._persist(s);   // turns since the last result would otherwise be lost with the session
          this.sessions.delete(key);
        }
        return this._sendList();
      }
      case "newFolder": return this._create("newFolder", args);
      case "newRepo": return this._create("newRepo", args);
      case "tree": return this._sendTree();
      case "history": return this._sendHistory(args.repo);
      case "sessions": return this._sendSessionList(args.repo);
      case "sessionOpen": return this._openSession(args);
      case "sessionDelete": return this._deleteSession(args);
      case "open": return this._openTranscript(args.sessionKey, { scoped: !!args.scoped, full: !!args.full, limit: args.limit, around: args.around, aroundTurn: args.aroundTurn, have: args.have });
      // `have` rides along: the client's "this is what I already hold", which lets _resync answer a
      // watchdog poll without re-sending the transcript. This dispatcher hand-picks fields rather
      // than spreading `args`, so a new one is invisible until it is named here — which is exactly
      // how the first cut of this shipped a server that accepted `have` and never received one.
      case "resync": return this._resync(args.sessionKey, { scoped: !!args.scoped, full: !!args.full, limit: args.limit, around: args.around, aroundTurn: args.aroundTurn, have: args.have });
      case "dataSizes": return this._sendDataSizes();
      case "search": return this._sendSearch(args.query, args.repo);
      case "workspacesOn": return this._sendWorkspacesOn(args.repo);
      case "worktrees": return this._sendWorktrees(args.repo);
      case "worktreeAdd": return this._worktreeAdd(args.repo, args.name);
      case "worktreeRemove": return this._worktreeRemove(args.repo, args.name);
      case "setModel": return this.sessions.get(args.sessionKey)?.setModel(args.model || undefined);
      case "setEffort": return this.sessions.get(args.sessionKey)?.setEffort(args.effort || undefined);
      case "setFastMode": return this.sessions.get(args.sessionKey)?.setFastMode(!!args.enabled);
      case "setAutoWrap": return this.sessions.get(args.sessionKey)?.setAutoWrap(args.enabled !== false);
      case "models": return this._models(args.sessionKey);
      case "contextUsage": return this._contextUsage(args.sessionKey);
      case "usageLimits": return this._usageLimits(args.sessionKey);
      case "keysUsage": return this._sendKeysUsage();
      // Admin "Claude Tokens Rollup": manage the OAuth key list and the fallback⇄equal mode. All route
      // through the same global POST security gate as every other control action (sameOrigin +
      // canExecute, in dashboard/server.mjs) — no separate HTTP endpoint needed for any of this.
      case "setKeyMode": return this._setKeyMode(args);
      case "addKey": return this._addKey(args);
      case "removeKey": return this._removeKey(args);
      case "renameKey": return this._renameKey(args);
      case "replaceKeyToken": return this._replaceKeyToken(args);
      case "reorderKey": return this._reorderKey(args);
      case "recall": return this._recall(args);
      case "wrapPreview": return this._sendWrapPreview(args.sessionKey);
      case "wrapNow": return this._sendWrapNow(args.sessionKey, { handoffOverride: args.handoffOverride });
      case "prepareHandoff": return this._prepareHandoff(args.sessionKey);
      case "unqueue": return this._unqueue(args.sessionKey, args.id);
      default: return;
    }
  }

  /** The model catalog for the selector — display name, description, effort/fast-mode support
   *  (see the SDK's ModelInfo). This is a property of a RUNNING `claude` subprocess, not knowable
   *  before one exists, so: prefer `sessionKey`'s own live session; fall back to ANY other live
   *  session (the catalog is tied to the CLI build/account, not the specific conversation, so
   *  borrowing one is valid); fall back to the last successful answer (`_modelsCache`) so a brand
   *  new pane with no session yet still sees a populated selector; empty only on a machine that
   *  has never yet had a single live session answer this. */
  _models(sessionKey) {
    const s = (sessionKey && this.sessions.get(sessionKey)) || [...this.sessions.values()][0] || null;
    // No OmniRoute key ⇒ Claude-only, exactly the original synchronous behavior (nothing new, no fetch).
    if (!process.env.OMNIROUTE_KEY) {
      if (!s) return this.send("state", sessionKey, { models: this._modelsCache || [] });
      s.getSupportedModels().then((models) => {
        if (models.length) this._modelsCache = models;
        this.send("state", sessionKey, { models: models.length ? models : (this._modelsCache || []) });
      });
      return;
    }
    // OmniRoute configured ⇒ merge its LIVE catalog (your Claude abo via cc/*, plus free/other models), fetched
    // from /v1/models (cached), falling back to the static list on any failure. Async — an added lane, never Claude's.
    const omniP = fetchOmniModels(process.env).catch(() => omniModelChoices(process.env));
    if (!s) { omniP.then((omni) => this.send("state", sessionKey, { models: [...(this._modelsCache || []), ...omni] })); return; }
    Promise.all([s.getSupportedModels(), omniP]).then(([models, omni]) => {
      if (models.length) this._modelsCache = models;
      const base = models.length ? models : (this._modelsCache || []);
      this.send("state", sessionKey, { models: [...base, ...omni] });
    });
  }

  /** Point-in-time model catalog for callers that can't ride the WS "control" round-trip _models()
   *  streams over (e.g. a plain REST endpoint) — the OmniRoute model test tool's "pick any model" list.
   *  Same sourcing as _models (a live session's real catalog, falling back to the warm _modelsCache;
   *  OmniRoute's live catalog merged in when configured) but RETURNED as `{ anthropic, omni }` instead of
   *  pushed to a sink. Never throws — an unreachable OmniRoute gateway just yields an empty `omni`. */
  async modelCatalogSnapshot() {
    const s = [...this.sessions.values()][0] || null;
    let anthropic = this._modelsCache || [];
    if (s) {
      const live = await s.getSupportedModels().catch(() => []);
      if (live.length) { this._modelsCache = live; anthropic = live; }
    }
    const omni = process.env.OMNIROUTE_KEY
      ? await fetchOmniModels(process.env).catch(() => omniModelChoices(process.env))
      : [];
    return { anthropic, omni };
  }

  /** Fire ONE prompt against a brand-new, throwaway ClaudeSession PINNED to `model` — the OmniRoute model
   *  test tool's core primitive ("does this model actually answer, end to end?"). Deliberately independent
   *  of `this.sessions`/any repo or Pact history: never registered, never resumed, never reused, torn down
   *  the moment it settles or times out. This is the ONLY correct way to test a model — an existing
   *  session's `setModel()` does NOT actually re-route providers (the base URL/auth token is fixed at
   *  ClaudeSession spawn — see claudeSession.mjs _buildOptions' comment — a live session only picks up a
   *  new lane on its NEXT prompt at the earliest, never synchronously), so reusing or retargeting a shared
   *  session would silently keep testing whatever provider it already spawned on. Resolves
   *  `{ ok, model, provider, reply, latencyMs, error }` — never throws, even on a hard SDK/network failure
   *  (the raw message lands in `error`, never a generic "failed"). */
  async testModel({ model, promptText, timeoutMs = 45000 } = {}) {
    const mdl = String(model || "").trim();
    const text = String(promptText || "").trim();
    const provider = omniProviderOf(mdl);
    const started = Date.now();
    if (!mdl) return { ok: false, model: mdl, provider, reply: "", latencyMs: 0, error: "No model given." };
    if (!text) return { ok: false, model: mdl, provider, reply: "", latencyMs: 0, error: "No prompt given." };
    const { token, keyName } = this.activeTokenInfo();
    if (!token) return { ok: false, model: mdl, provider, reply: "", latencyMs: 0, error: "No Claude token on the machine — run `claude setup-token` and save it (see .secrets/)." };

    const replyParts = [];
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    const session = new ClaudeSession({
      key: "modeltest-" + randomUUID(), cwd: this.root, model: mdl, token, keyName,
      sdkQuery: this.sdkQuery,
      onEvent: (_key, ev) => {
        if (ev.kind === "assistant" && ev.text) replyParts.push(ev.text);
        else if (ev.kind === "result") settle({ kind: "result", ev });
        else if (ev.kind === "error") settle({ kind: "error", ev });
      },
      // Deny any tool use outright (never wired to a real approval UI) — a test session only needs the
      // model to answer in text; denying is safe and keeps this from ever touching real files/commands.
      onPermission: async () => "deny",
    });
    session.prompt(text);
    session.start();
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ kind: "timeout" }), Math.max(1, timeoutMs)));
    const outcome = await Promise.race([settled, timeout]);
    try { await session.stop(); } catch {}
    const latencyMs = Date.now() - started;
    const reply = replyParts.join("");
    if (outcome.kind === "timeout") return { ok: false, model: mdl, provider, reply, latencyMs, error: `Timed out after ${timeoutMs}ms with no result.` };
    if (outcome.kind === "error") return { ok: false, model: mdl, provider, reply, latencyMs, error: String(outcome.ev.message || "Session error.") };
    if (outcome.ev.isError) return { ok: false, model: mdl, provider, reply, latencyMs, error: String(outcome.ev.resultText || outcome.ev.subtype || "The model reported an error result.") };
    return { ok: true, model: mdl, provider, reply, latencyMs, error: null };
  }

  /** Context-window usage for ONE live session — inherently per-conversation, so (unlike
   *  _models/_usageLimits) there's no meaningful fallback to another session when this one isn't
   *  live: null just means "nothing to show yet". */
  _contextUsage(sessionKey) {
    const s = sessionKey ? this.sessions.get(sessionKey) : null;
    // `contextBreakdown` is ALWAYS an object, on every path — the popover renders `ok: false` as
    // "unavailable" rather than as "0% used", and a missing key would be indistinguishable from a
    // zeroed one at the client. `usage` (the raw SDK response) is kept for the compact badge and may
    // be null. See docs/work/agentic-chat-engine/CONTRACT.md §1.
    // `live` is the fact the client could not otherwise know, and NOT knowing it is why three separate
    // readouts ("model not reported yet", "context: no reading yet", a model picker naming only
    // aliases) all read as malfunctions when they were describing one ordinary state. A conversation
    // that is OPEN but has never been prompted has no `claude` process at all — `s.start()` is only
    // ever called from _prompt — so there is genuinely no model, no context reading and no model
    // catalogue to report. That is very different from "a process is running and has not answered
    // yet", and the UI has to be able to tell them apart to say either one honestly.
    if (!s) return this.send("event", sessionKey, { kind: "contextUsage", live: false, usage: null, contextBreakdown: shapeContextUsage(null) });
    s.getContextUsage().then((usage) => this.send("event", sessionKey, { kind: "contextUsage", live: true, usage, contextBreakdown: shapeContextUsage(usage) }));
  }

  /** Manual wrap, part 1: send back what committing would archive, without touching anything. */
  _sendWrapPreview(sessionKey) {
    this.send("event", sessionKey, { kind: "wrapPreview", preview: this.wrapPreview(sessionKey) });
  }

  /** Manual wrap, part 2: actually do it. `ok:false` (e.g. "too-light") means the client offered
   *  Wrap on a conversation with nothing to roll yet — reported back rather than silently ignored,
   *  so the confirm dialog can say why instead of just closing as if it worked. `handoffOverride`
   *  (Ch.2.5c) is the dialog's editable handoff textarea, forwarded through to `manualRoll`
   *  verbatim — see its own doc comment for what happens to it. */
  _sendWrapNow(sessionKey, { handoffOverride } = {}) {
    const result = this.manualRoll(sessionKey, { handoffOverride });
    this.send("event", sessionKey, { kind: "wrapResult", ok: result.ok, reason: result.reason || null });
  }

  /** Ch.2.5b — draft the REAL handoff EARLY (the client's 60%-of-context mark,
   *  ChatShell.wrapReadiness's `manualAt`), long before a roll actually has to happen, and cache
   *  it on the session for `_performRoll` to consult. OFF THE ROLL'S CRITICAL PATH BY
   *  CONSTRUCTION: this is fire-and-forget (the caller never awaits it) and only ever WRITES
   *  `s._handoffCache` — `_performRoll` itself never calls `generate`, so a roll can never stall
   *  on this, exactly the no-stall property `lib/wrapHandoff.mjs` was built to preserve. A failed
   *  or still-running generation simply leaves the cache as `resolveHandoff` already expects:
   *  `null`/stale means "fall back to the mechanical summary", not an error.
   *
   *  `generate` reuses the SAME `sdkQuery`/cwd/token the LIVE session already runs under (via
   *  lib/oneShotQuery.mjs) — no new auth or process-spawn surface, and tool use is always denied
   *  (a handoff draft has no business running Bash/Edit). This is this slice's answer to
   *  "which model, which session" — lib/wrapHandoff.mjs's `generateHandoff` deliberately left
   *  that choice to its caller. */
  _prepareHandoff(sessionKey) {
    const s = this.sessions.get(sessionKey);
    if (!s || !Array.isArray(s.transcript) || s._handoffGenerating) return;
    const from = this._rollFrom(s);
    const slice = s.transcript.slice(from);
    const { head } = splitForRoll(slice, ROLL_DEFAULTS.tailTurns);
    if (!head.length) return;   // nothing to draft yet — same "too light" guard as wrapPreview/manualRoll

    this._seedRollState(s);
    // PREVIEW of the segment number _performRoll will claim for real — read-only, does not touch
    // s._segmentCount. Accurate as long as no OTHER roll completes between this call and the
    // eventual real one; if one does, the cached handoff's "where to recall from" pointer may be
    // off by one segment — a cosmetic inaccuracy in the generated prose, not a correctness bug in
    // the cache mechanism itself (resolveHandoff's freshness window still bounds how stale a cache
    // entry may be before it's discarded).
    const previewSourceRef = segmentRef(s.key, (s._segmentCount || 0) + 1);
    // `currentTurns` here is a scalar "how far into this since-last-roll window are we" — just
    // the row count. NOT `countTurns()` (that returns a {promptOffset, responseOffset} object,
    // the wrong shape for `isHandoffFresh`'s arithmetic — caught by this slice's own tests).
    const currentTurns = slice.length;

    let decisions = [], facts = [];
    try {
      if (s.workspaceId) {
        const kdb = openKnowledgeDb(workspaceDir(this.transcriptDir, s.workspaceId));
        if (kdb) {
          try { decisions = listDecisions(kdb, {}); facts = listFacts(kdb, {}); }
          finally { kdb.close(); }
        }
      }
    } catch { /* decisions/facts are additive context only — never block drafting without them */ }

    const generate = (prompt) => oneShotQuery(this.sdkQuery, {
      cwd: s.cwd, token: s.token, model: s.model, fastMode: true, prompt,
    });

    s._handoffGenerating = true;
    generateHandoff({ rows: head, decisions, facts, sourceRef: previewSourceRef, currentTurns, generate })
      .then((result) => { if (result) s._handoffCache = result; })   // null (failed/empty) -> leave any existing cache exactly as-is
      .catch(() => {})   // generateHandoff itself never throws/rejects — belt-and-suspenders only
      .finally(() => { s._handoffGenerating = false; });
  }

  /** claude.ai plan rate-limit utilization — account-wide, not per-conversation, so (like
   *  _models) any live session can answer it; EXPERIMENTAL per the SDK's own naming, see
   *  ClaudeSession.getUsageLimits(). */
  _usageLimits(sessionKey) {
    const s = (sessionKey && this.sessions.get(sessionKey)) || [...this.sessions.values()][0] || null;
    if (!s) return this.send("event", sessionKey, { kind: "usageLimits", limits: null });
    s.getUsageLimits().then((limits) => {
      this._recordKeyUsage(s.keyName, limits);   // remember this account's usage + whether it's now exhausted
      this._reconcileKeyFailover();               // ...and move any live session sitting on a now-exhausted key
      this.send("event", sessionKey, { kind: "usageLimits", limits });
      this._sendKeysUsage();                      // let the Usage tab reflect the new per-key state
    });
  }

  /** Record a key's last-known plan usage (from usage_EXPERIMENTAL) and whether it's exhausted — the
   *  input the automatic failover reads. `limits.rate_limits` at ≥100% marks the key blocked until reset.
   *
   *  REGRESSION FIX (live incident, 2026-10-18 — "the engine is switching like crazy", two keys
   *  ping-ponging dozens of times a minute): this call fires automatically after EVERY turn (see the
   *  "auto-record this key's plan usage at every turn-end" call in _onEvent), racing against
   *  _markKeyExhausted — which _onEvent's mid-turn detector calls SYNCHRONOUSLY, moments earlier in the
   *  very same turn, from an ACTUAL observed "you've hit your limit" reply. The old code unconditionally
   *  wrote `exhaustedUntil: ex.exhausted ? ex.until : null` — and for a `claude setup-token`-minted key
   *  (confirmed: EVERY key on this machine), `rate_limits_available` is always false, `rl` is always
   *  null, `usageExhaustion(null)` is always `{exhausted:false}` — so this call ALWAYS cleared the mark
   *  _markKeyExhausted had just set, mere milliseconds earlier, from the real reply. The next retry then
   *  saw an apparently-healthy key, tried it again, hit the same real limit, got marked exhausted again,
   *  got cleared again — forever, alternating between whichever key was tried most recently (its OWN
   *  mark was always the freshest, so the fallback-mode "pick whichever looks freed soonest" logic kept
   *  flipping which one looked better). Fixed: only let REAL, AVAILABLE data move the exhaustion verdict
   *  — when the SDK can't report usage at all, leave whatever _markKeyExhausted already determined from
   *  the actual conversation alone, rather than guessing "not exhausted" from the absence of evidence. */
  _recordKeyUsage(keyName, limits) {
    if (!keyName) return;
    const rl = limits && limits.rate_limits;
    const ex = usageExhaustion(rl);
    // `available` is the SDK's rate_limits_available: false for API-key/Bedrock/Vertex auth or a token
    // missing the plan-usage scope (rate_limits is then null). We record it so the Usage tab can say
    // "unavailable for this key" instead of the misleading "no usage yet" — the data will never arrive.
    const available = !!(limits && limits.rate_limits_available);
    const prev = this._keyUsage[keyName] || {};
    const exhaustedUntil = available ? (ex.exhausted ? ex.until : null) : (prev.exhaustedUntil ?? null);
    this._keyUsage[keyName] = { ...prev, limits: limits || null, available, exhaustedUntil, at: Date.now() };
  }

  /** Record the Claude account identity a key authenticates as (email/subscription/token source), for
   *  the Usage tab's per-key label. Merged into the same _keyUsage record so it survives a usage refresh. */
  _recordKeyAccount(keyName, info) {
    if (!keyName || !info) return;
    const prev = this._keyUsage[keyName] || {};
    this._keyUsage[keyName] = { ...prev, account: {
      email: info.email || null, organization: info.organization || null,
      subscriptionType: info.subscriptionType || null, tokenSource: info.tokenSource || null,
    } };
  }

  /** Mark a key exhausted right now (e.g. a turn hit a rate-limit error before usage reflected 100%) so
   *  the NEXT turn fails over. Blocks until the key's known 5-hour reset, or a 1-hour cooldown if unknown. */
  _markKeyExhausted(keyName) {
    if (!keyName) return;
    const prev = this._keyUsage[keyName] || {};
    const knownReset = prev.limits?.rate_limits?.five_hour?.resets_at ? new Date(prev.limits.rate_limits.five_hour.resets_at).getTime() : null;
    this._keyUsage[keyName] = { ...prev, exhaustedUntil: Math.max(knownReset || 0, Date.now() + 60 * 60 * 1000), at: Date.now() };
    this._reconcileKeyFailover();   // move any live session sitting on this now-exhausted key — the seamless part
    this._sendKeysUsage();
  }

  /** The multi-key store's live state for the Usage tab AND the Admin "Claude Tokens Rollup" page: each
   *  key's name + fingerprint (never the raw token) + last-known usage + whether it's active (the
   *  failover/rotation pick) or currently exhausted. Kept as a bare ARRAY, unchanged shape from before
   *  this feature — the existing Usage tab (app.js) does `Array.isArray(m.data.keysUsage)` and silently
   *  stops rendering on anything else, so this must stay wire-compatible; the mode is sent as a SIBLING
   *  field on the state frame instead (see _sendKeysUsage) rather than folded into this return value. */
  _keysUsage() {
    const keys = readClaudeKeys(this.secretsDir);
    const now = Date.now();
    const { index: activeIdx } = pickKeyIndex(keys, this._keyUsage, now, this._keyMode, this._keyCursor);
    return keys.map((k, i) => {
      const u = this._keyUsage[k.name] || null;
      const exhausted = !!(u && u.exhaustedUntil && now < u.exhaustedUntil);
      return { name: k.name, fingerprint: keyFingerprint(k.token), active: i === activeIdx, exhausted,
        checked: !!(u && u.at), available: !!(u && u.available), account: (u && u.account) || null,
        exhaustedUntil: (u && u.exhaustedUntil) || null, limits: (u && u.limits) || null, at: (u && u.at) || null };
    });
  }
  /** `keyMode`: the sibling field the new Admin "Claude Tokens Rollup" page reads to render its
   *  fallback⇄equal toggle without a second round-trip; existing listeners that only look at
   *  `keysUsage` are unaffected by its presence. */
  _sendKeysUsage() { this.send("state", null, { keysUsage: this._keysUsage(), keyMode: this._keyMode }); }

  /** Read the raw key-store CSV into a mutable list, run `edit` (one of the pure helpers from
   *  claudeKeys.mjs) over it, and — if it returned a new array (not null, meaning the edit was
   *  refused, e.g. a duplicate token) — write it back and refresh every listener. Every Admin
   *  "Claude Tokens Rollup" write action reduces to this one read-edit-write-refresh shape. */
  _editKeys(edit) {
    const keys = readClaudeKeys(this.secretsDir);
    const next = edit(keys);
    if (!next || next === keys) return false;
    writeFileSync(join(this.secretsDir, KEYS_FILE), serializeClaudeKeys(next), { mode: 0o600 });
    this._sendKeysUsage();
    return true;
  }

  /** Add a new OAuth key (raw token + display name) to the store. Refused (no-op) if the token is
   *  already present under another name — see addClaudeKey's own doc comment. */
  _addKey({ token, name }) { return this._editKeys((keys) => addClaudeKey(keys, token, name)); }

  /** Remove the key at `index` (priority-order position, matching what the Admin page displays). */
  _removeKey({ index }) { return this._editKeys((keys) => removeClaudeKeyAt(keys, Number(index))); }

  /** Rename the key at `index` — display name only, never the token. */
  _renameKey({ index, name }) { return this._editKeys((keys) => renameClaudeKeyAt(keys, Number(index), name)); }

  /** Replace the TOKEN at `index` (the slot/name/position stay put) — e.g. a re-minted OAuth token
   *  for an account that's already configured. */
  _replaceKeyToken({ index, token }) { return this._editKeys((keys) => replaceClaudeKeyTokenAt(keys, Number(index), token)); }

  /** Move the key at `from` to `to` — priority order IS array order, so this is how fallback mode's
   *  preference is reprioritized from the Admin page (drag-to-reorder). */
  _reorderKey({ from, to }) { return this._editKeys((keys) => reorderClaudeKey(keys, Number(from), Number(to))); }

  /** Switch between fallback (drain key N before touching N+1) and equal (round-robin every new
   *  session across all non-exhausted keys) — the Admin page's mode toggle. Persisted immediately so
   *  it survives an engine restart; does NOT itself touch any live session (mode only governs where
   *  the NEXT brand-new session spawns — see _pickKeyForSpawn — and, via _reconcileKeyFailover,
   *  where an existing session's key moves to once it's actually exhausted). An unrecognized mode
   *  string is ignored (same validation writeKeyMode itself applies, so this can never persist
   *  something readKeyMode would then reject on the next restart). */
  _setKeyMode({ mode }) {
    if (!KEY_MODES.includes(mode)) return false;
    this._keyMode = mode;
    try { writeKeyMode(this.secretsDir, { mode: this._keyMode, cursor: this._keyCursor }); } catch {}
    this._sendKeysUsage();
    return true;
  }

  /** Set the permission mode for ONE session (`sessionKey`) or, with no key, the workspace
   *  default — which also re-modes every live session, the old global-toggle behaviour. */
  _setMode({ sessionKey, mode }) {
    if (!isMode(mode)) return;
    if (sessionKey) this.sessions.get(sessionKey)?.setMode(mode);
    else { this.defaultMode = mode; for (const s of this.sessions.values()) s.setMode(mode); }
    return this._sendList();
  }

  /** The workspaces LIVE on a given repo right now — one per distinct worktree with an active
   *  session. This is what lets a second terminal ask "what's already running on Mnemosyne?"
   *  and choose to join one or start a new worktree, instead of blindly starting a disconnected
   *  session. Grouped by worktree; each entry names the session key a terminal would attach to. */
  _sendWorkspacesOn(repo) {
    const live = [];
    for (const s of this.sessions.values()) {
      if (repo && s.repoLabel !== repo) continue;
      live.push({
        workspaceId: s.workspaceId || (s.repoLabel ? store.workspaceId(s.repoLabel, s.worktree || "main") : null),
        repo: s.repoLabel || null, worktree: s.worktree || "main",
        sessionKey: s.key, status: s.status, mode: s.mode,
      });
    }
    this.send("state", null, { workspacesOn: live, workspacesOnRepo: repo || null });
  }

  /** The checkouts of a repo — main plus any worktrees — each flagged if it still needs an
   *  `npm install` before its dev server can run. This is what backs "start a new worktree". */
  _sendWorktrees(repo) {
    const list = (listWorktrees(this.root, repo) || []).map((w) => ({
      name: w.name, branch: w.branch || null, isMain: !!w.isMain,
      needsInstall: needsInstall(w.path),
    }));
    this.send("state", null, { worktrees: list, worktreesRepo: repo || null });
  }

  _worktreeAdd(repo, name) {
    const r = createWorktree(this.root, repo, name);
    if (!r.ok) {
      /* SAY WHY, THEN PUBLISH THE TRUTH. The commonest refusal is "a worktree named X already
         exists — pick it from the list instead of creating it", and this used to `return` before
         the list was sent. So the message pointed at a dropdown that did not contain X, which is
         precisely the dead end that was reported: the worktree was on disk, absent from the list,
         and the only route to it refused with an instruction that could not be followed. */
      this.send("event", null, { kind: "error", message: r.error || "Could not create the worktree." });
      this._sendWorktrees(repo);
      return;
    }
    this.send("event", null, { kind: "created", what: "worktree", path: `${repo}@${name}` });
    // A fresh worktree usually can't run its dev server until dependencies are installed — say so
    // rather than auto-installing (a Next.js install is minutes).
    if (needsInstall(r.dir)) this.send("event", null, { kind: "note", message: `Worktree "${name}" created — run \`npm install\` in it before its dev server will start.` });
    // A reattached worktree with genuinely diverged history — createWorktree already refused to
    // silently discard it; surface that here so it's not a silent surprise the next time someone
    // works in it.
    if (r.staleWarning) this.send("event", null, { kind: "note", message: r.staleWarning });
    this._sendWorktrees(repo);
  }

  _worktreeRemove(repo, name) {
    const r = removeWorktree(this.root, repo, name);
    if (!r.ok) return this.send("event", null, { kind: "error", message: r.error || "Could not remove the worktree." });
    this.send("event", null, { kind: "removed", what: "worktree", path: `${repo}@${name}` });
    this._sendWorktrees(repo);
  }

  _sendTree() {
    const root = resolve(this.root);
    const tree = walkTree(root, (root.split(/[\\/]/).filter(Boolean).pop() || "workspace"), 0);
    this.send("state", null, { tree });
  }

  /** Per-repo collected raw-conversation volume — the learning-loop substrate accumulated so far.
   *  Aggregates every saved transcript under `.claude/workspace/` by repo. */
  _sendDataSizes() { this.send("state", null, { dataSizes: readDataSizes(this.transcriptDir) }); }

  /** Full-text search across saved conversations (optionally one repo). Returns matches with a
   *  snippet around the first hit, so history is findable, not just listable. */
  _sendSearch(query, repo) {
    const out = store.searchSessions(this.transcriptDir, query, repo || null);
    this.send("state", null, { search: out, searchQuery: query || "" });
  }

  /** The saved raw transcript for one session key (empty if none / unreadable). Reads the new
   *  per-workspace store first, then the legacy flat file — so a same-key restart keeps history. */
  _readSavedTranscript(key) {
    if (!this.transcriptDir) return [];
    const found = store.findSession(this.transcriptDir, key);
    if (found && Array.isArray(found.transcript)) {
      // Drop store bookkeeping fields from replayed turns; keep only conversation content.
      return found.transcript.map(({ workspaceId, ...turn }) => turn);
    }
    return [];
  }

  /** Does this repo+worktree actually exist as a real checkout right now? "main" always does
   *  (it's the repo itself). Used to flag history rows whose worktree has since been removed —
   *  see _sendHistory. */
  _worktreeExists(repo, worktree, cache) {
    if (!worktree || worktree === "main") return true;
    if (!cache.has(repo)) cache.set(repo, new Set((listWorktrees(this.root, repo) || []).map((w) => w.name)));
    return cache.get(repo).has(worktree);
  }

  /** One row per WORKSPACE (repo+worktree), newest first — every past session file for that
   *  workspace aggregated into a single summary — so a "new chat" on a worktree that already has
   *  history doesn't show up as a second, disconnected-looking row. Each row is flagged
   *  `missingWorktree: true` when its worktree no longer exists on disk (removed, or this box
   *  never had it) — a real, permanent past conversation, just one whose checkout is gone, so the
   *  web can show it as historical-only rather than implying it can be casually continued (see
   *  the "resume a missing worktree" control action, which offers to recreate it instead). */
  _sendHistory(repo) {
    const rows = store.listWorkspaces(this.transcriptDir);
    const scoped = repo ? rows.filter((w) => w.repo === repo) : rows;
    const cache = new Map();   // repo -> Set(existing worktree names) — one `git worktree list` per repo, not per row
    const out = scoped.map((w) => ({ ...w, missingWorktree: !this._worktreeExists(w.repo, w.worktree, cache) }));
    this.send("state", null, { history: out, historyRepo: repo || null });
  }

  /** One row PER SAVED SESSION for a repo (newest first) — unlike `_sendHistory`, which aggregates a
   *  whole repo@worktree into a single row. This is what backs the Pact chat's history panel, where
   *  every past chat is its own listed, resumable, renameable, deletable entry. Each row carries
   *  `sessionId` (the file/lookup key = the chat tab's key) AND `realSessionId` (the SDK id `resume`
   *  needs to continue that specific conversation with full context). */
  _sendSessionList(repo) {
    const rows = store.listSessions(this.transcriptDir, { repo: repo || null });
    this.send("state", null, { pactSessions: rows, pactSessionsRepo: repo || null });
  }

  /** Rehydrate ONE saved session's transcript (for the history panel's Resume / Load-into-box).
   *  Reads that single session file by (workspaceId, sessionId) — NOT the whole-workspace merge
   *  `_openTranscript` does — so the chat box shows exactly that conversation. Echoed back on the
   *  `sessionId` key the client opened the tab under. */
  _openSession({ repo, worktree, sessionId, full = false }) {
    if (!sessionId) return;
    const wid = store.workspaceId(repo, worktree || "main");
    const found = store.readSession(this.transcriptDir, wid, sessionId);
    if (!found) return this.send("event", sessionId, { kind: "error", message: "That conversation could not be opened." });
    const transcript = (found.transcript || []).map(({ workspaceId: _w, ...turn }) => turn);
    // Ship only the TAIL by default (the same cap resync/open use). A big saved conversation — a Pact Master
    // tab's history was 2.2 MB on disk — otherwise transfers whole through the tunnel on every page load, which
    // is the multi-second blank-chat wait on mobile. The client renders far less than 250 messages anyway and
    // fetches older ones on demand ("Show earlier", full:true).
    this.send("transcript", sessionId, { sessionKey: sessionId, sessionId: found.sessionId || sessionId,
      workspaceId: wid, repo: found.repo, worktree: found.worktree, usage: found.usage || null, ...capTranscript(transcript, { full }) });
  }

  /** Delete one saved session (the history panel's per-row Delete). Tears down any live session on
   *  that key first, then removes the JSONL, then re-sends the per-session list so the panel updates. */
  _deleteSession({ repo, worktree, sessionId }) {
    if (!sessionId) return;
    const s = this.sessions.get(sessionId);
    if (s) { this._resolvePendingFor(sessionId, "deny"); try { s.stop(); } catch {} this.sessions.delete(sessionId); }
    store.deleteSession(this.transcriptDir, store.workspaceId(repo, worktree || "main"), sessionId);
    return this._sendSessionList(repo);
  }

  /** The most-recently-updated recorded row for a workspace id, or null when it has no saved
   *  history yet. Used to auto-seed `options.resume` for a fresh pane. */
  _latestWorkspaceRow(workspaceId) {
    if (!this.transcriptDir) return null;
    return store.listWorkspaces(this.transcriptDir).find((w) => w.workspaceId === workspaceId) || null;
  }

  /** The best-known CURRENT state of a session: live in-memory state (`s.transcript`/`s.status`/
   *  `s.usage`, updated turn-by-turn as events happen — see `_onEvent`) if a session for this key
   *  is still running, else whatever's durably saved. This distinction matters because persistence
   *  only flushes at turn boundaries (`_persist`, on "result"/stop) — a disk-only read can lag live
   *  state by up to a whole in-flight turn. That gap is exactly what silently "lost" a just-sent
   *  prompt (and its still-forming or just-finished reply): a pane is torn down and rebuilt from
   *  scratch every time its section is reopened (the web client's `restorePanes()`), which used to
   *  always re-read from disk only — invisible for as long as a turn hadn't been persisted yet.
   *  Returns null when nothing is known about this key at all (never opened here, no live session,
   *  no saved file). `sessionKey` may be a workspace id (what history rows carry) or a legacy/
   *  per-session key; either form resolves to its workspace id in the disk-fallback path. */
  _liveOrSavedState(sessionKey, { scoped = false, full = false, limit, around, aroundTurn } = {}) {
    const live = this.sessions.get(sessionKey);
    if (live) {
      return { sessionId: live.sessionId, repo: live.repoLabel || null, worktree: live.worktree || "main",
        workspaceId: live.workspaceId || sessionKey, usage: live.usage, status: live.status,
        turnStartedAt: live.turnStartedAt ?? null, lastActivityAt: live.lastActivityAt ?? null,   // authoritative clock for the reconnecting client
        // The mempool — a reconnecting / second device must see the SAME queued-while-busy messages
        // a `state`/`queued` broadcast already showed anyone connected at the time (see sessionSummary).
        queue: Array.isArray(live._queue) ? live._queue.map(sanitizeQueueItem) : [],
        ...capTranscript(live.transcript, { full, limit, around, aroundTurn }) };
    }
    const direct = this._latestWorkspaceRow(sessionKey);           // sessionKey IS a workspace id
    const bySession = direct ? null : store.findSession(this.transcriptDir, sessionKey);
    const workspaceId = direct ? sessionKey : bySession?.workspaceId;
    if (!workspaceId) {
      /* A CONVERSATION THAT DOES NOT EXIST YET IS NOT A CONVERSATION THAT FAILED. A fresh multi-chat
         slot — `repo@main#2`, created by ticking multi-chat and adding a chat — has no live session,
         no saved workspace row and no saved session, so this returned null and the caller answered
         **"That conversation could not be opened."** in red, over an empty transcript, for every new
         chat before its first prompt. Opening a new conversation is the most ordinary thing there is.
         An id that PARSES as a workspace id (`repo@worktree`, optionally `#slot`) is a legitimate
         empty conversation; anything else — a stale uuid from a dead link, say — really is unknown,
         and still says so. */
      if (!String(sessionKey || "").includes("@")) return null;
      const fresh = store.parseWorkspaceId(sessionKey);
      return { sessionId: null, repo: fresh.repo, worktree: fresh.worktree, workspaceId: sessionKey,
               usage: null, status: "idle", ...capTranscript([], { full, limit, around, aroundTurn }) };
    }
    const row = direct || this._latestWorkspaceRow(workspaceId);
    const { repo, worktree } = store.parseWorkspaceId(workspaceId);
    // Which transcript to replay on a resync / reopen of a NON-live session:
    //   • `scoped` AND resolved to one specific saved session (`bySession`) → replay ONLY that session.
    //     This is the Pact chat model (many conversations share a workspace id, each tab is its own
    //     session file). Merging the whole workspace here is exactly what re-flooded a resynced Pact tab
    //     (e.g. after a daemon restart dropped it from live) with Master + every other chat.
    //   • else → the whole merged workspace history (Core cockpit — one ongoing conversation per repo).
    // Strip store bookkeeping from replayed turns; keep only conversation content.
    const transcript = ((scoped && bySession)
      ? (bySession.transcript || [])
      : (this.transcriptDir ? store.readWorkspace(this.transcriptDir, workspaceId) : [])
    ).map(({ workspaceId: _w, ...turn }) => turn);
    return { sessionId: row?.sessionId ?? bySession?.sessionId ?? null, repo: row?.repo ?? repo,
      worktree: row?.worktree ?? worktree, workspaceId, usage: bySession?.usage ?? null, status: "idle", ...capTranscript(transcript, { full, limit, around, aroundTurn }) };
  }

  /** Stream a workspace's conversation back — live if it's still running, else the full merged
   *  saved history (every past session file for that workspace, oldest to newest) — for read-only
   *  viewing or pane reattachment (see `restorePanes()`, the "Resume" history button). */
  _openTranscript(sessionKey, { scoped = false, full = false, limit, around, aroundTurn, have } = {}) {
    const s = this._liveOrSavedState(sessionKey, { scoped, full, limit, around, aroundTurn });
    // Echo the ORIGINALLY-REQUESTED sessionKey back on the not-found path too — the client
    // correlates this reply against its pendingOpens map by that key; sending null there leaks
    // the pending entry instead of resolving it.
    if (!s) return this.send("event", sessionKey, { kind: "error", message: "That conversation could not be opened." });
    /* NOTHING TO SEND IS WORTH SAYING CHEAPLY. Reattaching shipped the whole capped window every time —
       measured at 158 KB per 250 rows — even when the client already held exactly those rows. `_resync`
       has had this short-circuit for a while; `open`, which is the path a RETURNING client takes, did
       not, so coming back to a workspace re-downloaded the conversation over the tunnel on every
       visit. A transcript is append-only, so the row count plus the last row's `at` proves it.
       Answered rather than dropped: the client correlates opens by key, and silence would strand the
       pending entry (and its loader) forever. */
    const tx = s.transcript;
    if (Array.isArray(tx) && have && typeof have === "object" && Number(have.n) === tx.length
        && around == null && aroundTurn == null) {
      const last = tx[tx.length - 1];
      const lastAt = last && typeof last === "object" ? last.at : undefined;
      if (tx.length === 0 || (lastAt != null && Number(have.at) === Number(lastAt))) {
        const live0 = this.sessions.get(sessionKey);
        this.send("transcript", sessionKey, { sessionKey, unchanged: true });
        if (live0) this.send("state", sessionKey, { session: this.sessionSummary(live0) });
        this._resendPendingPerms(sessionKey);
        return;
      }
    }
    this.send("transcript", sessionKey, { sessionKey, ...s });
    /* AND THE SESSION'S OWN STATE, when it is live. Reattaching used to return the transcript and
       nothing else, so a client that had just rebuilt its view fell back to whatever it had persisted
       locally — including a stale auto-continue round count. That is the "the auto count resets if I
       go away from pact space and then come back" report: the engine's count was right the whole
       time, and nobody sent it. `auto` rides sessionSummary, so this is the one frame that corrects
       it, at exactly the moment a client reattaches. */
    const live = this.sessions.get(sessionKey);
    if (live) this.send("state", sessionKey, { session: this.sessionSummary(live) });
    this._resendPendingPerms(sessionKey);   // a reattach to a turn blocked awaiting permission gets its Approve/Deny back
  }

  /** Reconnect catch-up. Every broadcast hop between here and a browser (the local SSE fan-out,
   *  the outbound tunnel socket, the relay's per-browser fan-out) is fire-and-forget — a client
   *  that's disconnected for even one event's duration loses it silently, forever, with nothing
   *  to replay it. Rather than adding a backlog buffer at every hop, a reconnecting client asks
   *  for this instead: the CURRENT state of the session it was watching (see `_liveOrSavedState`). */
  /** `have` is the client saying what it already holds: { n, at } — the number of transcript rows and
   *  the `at` of its last one. A transcript is append-only, so a matching tail PROVES the client is
   *  up to date, and shipping it its own rows back is pure waste.
   *
   *  MEASURED, and this is why it matters: one resync of a 250-row window is **158 KB**. The client's
   *  self-heal watchdog fires one per pane every 8 seconds, so an eight-pane cockpit moved ~1.26 MB
   *  of JSON every 8 seconds — serialized here (once per connected terminal) and parsed there, on one
   *  thread each. That is enough to delay the echo of a freshly-typed prompt by seconds and to make
   *  typing stutter, for a watchdog whose entire job is to answer "did I miss anything?".
   *
   *  It still answers that question, and still carries status/usage/mode — everything a dropped event
   *  could have desynced — just without re-sending rows the client demonstrably already has. */
  _resync(sessionKey, { scoped = false, full = false, limit, around, aroundTurn, have } = {}) {
    if (!sessionKey) return;
    const s = this._liveOrSavedState(sessionKey, { scoped, full, limit, around, aroundTurn });
    if (!s) return;   // nothing known about this key on this process — leave the pane as-is
    const tx = Array.isArray(s.transcript) ? s.transcript : null;
    if (tx && have && typeof have === "object" && Number(have.n) === tx.length) {
      const last = tx[tx.length - 1];
      const lastAt = last && typeof last === "object" ? last.at : undefined;
      // Same count AND same final row ⇒ nothing was missed. Send the state, drop the rows: the
      // client's handler only touches its transcript when the field is present.
      if (tx.length === 0 || (lastAt != null && Number(have.at) === Number(lastAt))) delete s.transcript;
    }
    this.send("event", sessionKey, { kind: "resync", live: this.sessions.has(sessionKey), ...s });
    this._resendPendingPerms(sessionKey);   // same on a resync: don't leave a blocked-on-permission turn unanswerable
  }

  _sendList() {
    this.send("state", null, {
      repos: this.listRepos(),
      sessions: [...this.sessions.values()].map((s) => this.sessionSummary(s)),
      defaultMode: this.defaultMode,
      trustedDefault: this.trustedDefault,
      hasToken: this.hasToken(),
    });
  }

  _create(action, { parent, name }) {
    if (!SAFE_NAME.test(name || "") || name === "." || name === "..") return this.send("event", null, { kind: "error", message: "Invalid name — letters, digits, . _ - only (not . or ..)." });
    const parentAbs = parent ? this.resolveDir(parent) : resolve(this.root);
    if (!parentAbs || !existsSync(parentAbs)) return this.send("event", null, { kind: "error", message: "Invalid parent folder." });
    const abs = join(parentAbs, name);
    // Re-assert containment on the FINAL path — the write site must never trust that the
    // name check alone kept it under the root.
    const r = resolve(this.root);
    if (abs !== r && !abs.startsWith(r + sep)) return this.send("event", null, { kind: "error", message: "Refused — path escapes the workspace." });
    if (existsSync(abs)) return this.send("event", null, { kind: "error", message: `"${name}" already exists.` });
    try {
      mkdirSync(abs, { recursive: true });
      if (action === "newRepo") {
        const g = spawnSync("git", ["-C", abs, "init"], { encoding: "utf8", windowsHide: true });
        if (g.status !== 0) return this.send("event", null, { kind: "error", message: `git init failed: ${(g.stderr || "").slice(-160)}` });
        // Mark it a repository (the `.iz.md` opt-in) and git-ignore the marker locally so it
        // never shows in git status.
        try { writeFileSync(join(abs, REPO_MARKER), ""); } catch {}
        try { const ex = join(abs, ".git", "info", "exclude"); const cur = existsSync(ex) ? readFileSync(ex, "utf8") : ""; if (!cur.split(/\r?\n/).includes(REPO_MARKER)) writeFileSync(ex, cur + (cur.endsWith("\n") || !cur ? "" : "\n") + REPO_MARKER + "\n"); } catch {}
      }
      const rel = abs.slice(resolve(this.root).length + 1).replace(/\\/g, "/");
      this.send("event", null, { kind: "created", what: action === "newRepo" ? "repo" : "folder", path: rel });
      this._sendTree(); this._sendList();
    } catch (e) { this.send("event", null, { kind: "error", message: `Create failed: ${e.message}` }); }
  }

  /** Append the turns added since the last persist to this workspace's JSONL — append-only, so a
   *  crash mid-write loses at most one line, and cost no longer grows with conversation length.
   *  Raw history per repo/worktree is the durable substrate the distillation phase mines. */
  /** Best-effort byte size of the SDK's OWN session log for a resume id — globbed by filename across the project
   *  dirs, so we never reverse-engineer Claude Code's cwd→dir encoding. Used only to warn about a big cold-load. */
  /** Where the SDK's OWN session log for a resume id actually is — "" when there is none anywhere.
   *  Globbed by filename across the project dirs so we never reverse-engineer Claude Code's
   *  cwd→dir encoding. This is the question `--resume` silently answers with an immediate exit. */
  _sdkSessionFile(resumeId) {
    if (!resumeId) return "";
    try {
      for (const d of readdirSync(this.sdkProjectsDir)) {
        const f = join(this.sdkProjectsDir, d, resumeId + ".jsonl");
        if (existsSync(f)) return f;
      }
    } catch { /* no projects dir — see _sdkStoreVisible */ }
    return "";
  }

  /** Can we actually SEE the SDK's session store? Everything that reasons about a resume id being
   *  "missing" has to ask this first, because the alternative reading of an empty answer is "we are
   *  looking in the wrong place" — and acting on that would drop every VALID resume on a machine
   *  whose sessions live somewhere else. A directory that exists and holds at least one project dir
   *  is the evidence; anything less and we say nothing and pass the id through unchanged. */
  _sdkStoreVisible() {
    try { return readdirSync(this.sdkProjectsDir).length > 0; } catch { return false; }
  }
  _sdkSessionBytes(resumeId) {
    const f = this._sdkSessionFile(resumeId);
    if (!f) return 0;
    try { return statSync(f).size; } catch { return 0; }
  }

  /** Where the CURRENT (un-archived) window starts in `s.transcript` — DERIVED, never remembered.
   *
   *  This used to be an in-memory counter (`s._rolledThrough`) that existed only inside the running
   *  process. A sessiond restart rebuilt the session with the full transcript reloaded from disk and
   *  the counter back at 0, so the "turns since the last wrap" slice was the ENTIRE conversation —
   *  which for any long-lived workspace is already far past `maxTurns`. The very next completed turn
   *  therefore auto-wrapped, every single restart, no matter how recently the last wrap had happened.
   *
   *  Measured on OuroborosNetwork/daimons/OuronetUI@main: three segments whose archives ALL begin at
   *  the conversation's first prompt (each one re-archiving everything its predecessor had), the last
   *  two only 57 turns apart against a 1000-turn threshold. It also inflates the absolute P#/R# range
   *  index those archives carry, which is what `recallByNumber` resolves against.
   *
   *  The transcript already carries a durable mark for every wrap — `{kind:"wrapped"}`, pushed by
   *  _performRoll and persisted with every other row — so the boundary is READ BACK from the
   *  transcript instead of remembered. A restart recovers the true window, and "where does this
   *  window start" has exactly one source of truth: the same marks the reader can see in the
   *  transcript. Pure and side-effect free, so wrapPreview can call it while a dialog sits open.
   *
   *  A conversation wrapped before wrap marks existed has no marker to find and will wrap once more
   *  than it strictly needs to; it is self-correcting, since that wrap leaves a mark behind. */
  _rollFrom(s) {
    const t = s && Array.isArray(s.transcript) ? s.transcript : [];
    for (let i = t.length - 1; i >= 0; i--) if (t[i] && t[i].kind === "wrapped") return i + 1;
    return 0;
  }

  /** AUTO-ROLL: when a conversation has grown past a threshold (measured SINCE the last roll, so it fires once
   *  per window, not every turn), transparently roll it onto a FRESH tiny SDK session. The store stays continuous
   *  (keyed by s.key) so the DISPLAY is unbroken; the head is archived for recall; the SEED (summary + the last
   *  ROLL_DEFAULTS.tailTurns turns, prose-only) goes to the new session so the MODEL keeps context; every turn
   *  after stamps the new (small) session id, so `--resume` stays fast forever. A roll must NEVER break turn
   *  completion — fully guarded.
   *
   *  TWO triggers, whichever fires first:
   *    • shouldRoll(conversationStats(slice)) — the DISTILLED transcript crossing the turn/prose caps; and
   *    • shouldRollSdk(_sdkSessionBytes(s.sessionId)) — the SDK's OWN session file (the `.jsonl` `--resume`
   *      re-streams) crossing ROLL_SDK_MAX_BYTES. The second is what actually keeps resume fast: the prose
   *      caps never bind (see conversationRoll.mjs), so without it real sessions grew to 27 MB and every open
   *      re-streamed the whole file. `_performRoll`'s own "nothing to roll yet" guard (head shorter than the
   *      tail budget) makes a byte-triggered call a safe no-op right after a roll, before the fresh (small)
   *      session id has landed back on `s.sessionId` — so it can never roll-loop. */
  _maybeRoll(s) {
    try {
      if (!s || !Array.isArray(s.transcript) || typeof s.roll !== "function") return;
      if (s.autoWrap === false) return;   // web-side auto-wrap checkbox opted this session out
      const from = this._rollFrom(s);
      const slice = s.transcript.slice(from);
      // The SDK file is what `--resume` re-streams, so it governs resume speed — check it FIRST (and
      // independently of the distilled-transcript caps, which effectively never bind here).
      const sdkBig = shouldRollSdk(this._sdkSessionBytes(s.sessionId));
      if (!sdkBig && !shouldRoll(conversationStats(slice))) return;
      this._performRoll(s, slice);
    } catch { /* never let a roll failure sink the turn */ }
  }

  /** Does the actual roll: archive the head, seed the fresh session, respawn. Called by _maybeRoll
   *  once the automatic threshold fires, and by manualRoll() for a user-triggered wrap that bypasses
   *  that threshold entirely — ONE implementation either way, so a manual wrap can never drift from
   *  what the automatic one does. Returns true if a roll actually happened, false if there was
   *  nothing to roll (the conversation is still shorter than the tail budget). */
  /** The mechanical carry-forward summary for a roll's head slice — the user prompts, first line
   *  of each (no extra model turn, so neither a real roll NOR a preview of one can ever stall on
   *  summary quality). Shared by `_performRoll` (the archive record's own summary, always this)
   *  and `wrapPreview` (Ch.2.5c — so a preview's "would-use" handoff text matches a real roll's
   *  fallback exactly, never a second, driftable computation). */
  _mechanicalSummary(head) {
    return head.filter((r) => r && r.role === "user" && typeof r.text === "string" && r.text.trim())
      .map((r) => "- " + r.text.split("\n")[0].slice(0, 140)).slice(-80).join("\n") || "(earlier turns)";
  }

  _performRoll(s, slice) {
    const { head, tail } = splitForRoll(slice, ROLL_DEFAULTS.tailTurns);
    if (!head.length) return false;                                // nothing to summarize yet — wait
    // NOTE: the "don't re-roll until another window accrues" boundary is the `wrapped` row pushed
    // below, read back by _rollFrom — NOT a counter held here. See _rollFrom for why.
    // Segment numbering and the absolute P#/R# offsets are properties of the CONVERSATION, not of this
    // process — a restart would otherwise restart both at zero, so the next roll would overwrite an
    // existing `<conv>#seg1` archive AND re-claim P1.. for a range that is really P600.. . Seed them
    // once per live session from the archive index that is already on disk.
    this._seedRollState(s);
    const n = (s._segmentCount = (s._segmentCount || 0) + 1);
    const sourceRef = segmentRef(s.key, n);
    // Mechanical carry-forward summary (no extra model turn → a roll can't stall on summary quality): the head's
    // user prompts, first line of each. The FULL head is archived verbatim for recall. This stays the
    // ARCHIVE record's own summary unconditionally (unchanged behavior) — Ch.2.5b's real handoff only
    // ever replaces what the FRESH SESSION is seeded with, below.
    const summary = this._mechanicalSummary(head);
    // Archive INSIDE the workspace's own dir (…/<workspace-slug>/_segments/) — NOT the transcriptDir root, where
    // eachSession would treat _segments as a bogus workspace and leak every segment into the conversation list.
    // The index's P#/R# ranges are ABSOLUTE across the whole conversation, so each segment starts where the
    // previous one ended. Passing 0/0 every time (the old behaviour) made segment 2+ claim P1.. again, and
    // recallByNumber takes the FIRST entry whose range contains the number — so every recall of a late turn
    // silently answered with an EARLY one. Track the running offsets on the session.
    const pOff = s._archivedPrompts || 0, rOff = s._archivedResponses || 0;
    const headStats = conversationStats(head);
    s._archivedPrompts = pOff + headStats.prompts;
    s._archivedResponses = rOff + headStats.responses;
    try {
      if (s.workspaceId) {
        this._ensureSegmentsMigrated();
        // `workspaceId` is what makes an archived row's image references resolvable later: they are stored
        // as `images/<hash>.<ext>` RELATIVE to the workspace's own dir (workspaceStore.saveImage), so the
        // archive alone cannot resolve them — recall carries the workspace id back out with every hit.
        archiveSegment(workspaceDir(this.transcriptDir, s.workspaceId),
          { conversationId: s.key, workspaceId: s.workspaceId, n, rows: head, summary,
            promptOffset: pOff, responseOffset: rOff, at: new Date().toISOString() });
      }
    } catch { /* archive is best-effort; the roll still proceeds */ }
    // Ch.2.5b: the FRESH SESSION's seed consults the cache Ch.2.5a's generateHandoff may have
    // already filled in (via _prepareHandoff, fired off this roll's critical path at the client's
    // 60%-of-context mark) — fresh cache used verbatim, stale/missing/failed falls back to the
    // SAME mechanical `summary` computed above, exactly as before this existed. The roll itself
    // never calls `generate` — resolveHandoff only ever reads whatever was already there.
    const handoff = resolveHandoff({ cached: s._handoffCache, currentTurns: slice.length, mechanicalSummary: summary });
    // Consumed either way: a cache entry is scoped to THIS head slice, and after the roll
    // _rollFrom moves forward — carrying it into the next window risks resolveHandoff reading it
    // as still "fresh" by sheer coincidence of turn-count arithmetic rather than genuine freshness.
    s._handoffCache = null;
    const seed = buildSeedText({ summary: handoff.text, tailRows: tail, sourceRef });
    // Record the WRAP in the conversation itself, for the same reason compaction is recorded (see
    // _onEvent): a boundary the reader has to know about — everything above it left the live window —
    // must be a durable mark in the transcript, not a cue that fades. The transcript is never spliced
    // by a roll (the wrap MARK below is the boundary - see _rollFrom), so this row keeps its place.
    const rollAt = Date.now();
    s.transcript?.push({ kind: "wrapped", segment: n, sourceRef, at: rollAt });
    this.send("event", s.key, { kind: "rolling", segment: n, sourceRef, at: rollAt });   // the "⟳ Rolling to a fresh window…" cue
    s.roll(seed);                                                  // fresh session, seeded — see ClaudeSession.roll
    return true;
  }

  /** MANUAL WRAP — a user-triggered roll that bypasses the automatic turns/bytes/context threshold
   *  entirely. Eligibility ("is this conversation heavy enough to be worth it") is a UI-level gate —
   *  ChatShell.wrapReadiness's manualAt (60% of context) — because that needs live context-token data
   *  only the client already has; mirrors how Compact has no server-side gate either, only the
   *  client's paneBusy/readonly checks. Server-side, the only real guard is _performRoll's own
   *  "nothing to roll yet" check, which fires if the client offers Wrap on a too-light conversation
   *  anyway — defense in depth, not the primary gate. */
  /** `opts.handoffOverride` (Ch.2.5c) — a human EDITED (or wrote from scratch) the handoff shown
   *  in the wrap dialog before confirming. Stamped as a FRESH `s._handoffCache` entry (same
   *  `generatedAtTurn` basis `_performRoll` itself uses) so its OWN `resolveHandoff` call picks
   *  it up unchanged — no second "the client supplied text directly" code path inside the roll
   *  itself. If the roll turns out to have nothing to do ("too-light" — unreachable from the
   *  normal dialog flow, since the dialog only offers Wrap once a non-empty preview confirmed
   *  there's something to roll, but not assumed here), the stamped override is cleared rather
   *  than left dangling for some LATER, unrelated roll to pick up. */
  manualRoll(sessionKey, opts = {}) {
    const s = this.sessions.get(sessionKey);
    if (!s || !Array.isArray(s.transcript) || typeof s.roll !== "function") return { ok: false, reason: "no-session" };
    const from = this._rollFrom(s);
    const slice = s.transcript.slice(from);
    const override = opts && typeof opts.handoffOverride === "string" ? opts.handoffOverride.trim() : "";
    if (override) s._handoffCache = { text: override, generatedAtTurn: slice.length, generatedAt: Date.now() };
    try {
      const rolled = this._performRoll(s, slice);
      if (override && !rolled) s._handoffCache = null;
      return { ok: rolled, reason: rolled ? null : "too-light" };
    } catch { if (override) s._handoffCache = null; return { ok: false, reason: "error" }; }
  }

  /** Read-only preview of what a wrap would archive RIGHT NOW — no mutation at all, safe to call
   *  repeatedly while a confirmation dialog sits open. Uses the SAME head/tail split _performRoll
   *  uses, so the numbers shown are exactly what committing would actually do — never a separate,
   *  driftable estimate.
   *
   *  Ch.2.5c: `handoff` is the SAME `resolveHandoff` call `_performRoll` itself would make right
   *  now — read-only (never touches `s._handoffCache`; `_performRoll` is still the only place
   *  that consumes it) — so the dialog can show (and let the user edit) exactly what a roll would
   *  actually use, not a separate guess. `source` is `'cached'` (a real AI-drafted handoff is
   *  ready) or `'mechanical'` (nothing fresh yet — the fallback summary, shown anyway so there is
   *  always SOMETHING to review/edit, never a blank box). */
  wrapPreview(sessionKey) {
    const s = this.sessions.get(sessionKey);
    if (!s || !Array.isArray(s.transcript)) return null;
    const from = this._rollFrom(s);
    const slice = s.transcript.slice(from);
    const { head, tail } = splitForRoll(slice, ROLL_DEFAULTS.tailTurns);
    if (!head.length) return { empty: true, keptTurns: tail.length, handoff: null };
    let pChars = 0, rChars = 0, pCount = 0, rCount = 0;
    for (const row of head) {
      if (!row) continue;
      const text = typeof row.text === "string" ? row.text : "";
      if (row.role === "user") { pChars += text.length; pCount++; }
      else if (row.role === "assistant") { rChars += text.length; rCount++; }
    }
    const pOff = s._archivedPrompts || 0, rOff = s._archivedResponses || 0;
    const mechanicalSummary = this._mechanicalSummary(head);
    const handoff = resolveHandoff({ cached: s._handoffCache, currentTurns: slice.length, mechanicalSummary });
    return {
      empty: false, keptTurns: tail.length,
      p: { from: pOff + 1, to: pOff + pCount, count: pCount, chars: pChars },
      r: { from: rOff + 1, to: rOff + rCount, count: rCount, chars: rChars },
      handoff: { text: handoff.text, source: handoff.source },
    };
  }

  /** The archive base dir for a session key — the workspace dir the roll writes `_segments/` into.
   *  Works for a session that is no longer live (the common case for recall: you are asking about a
   *  conversation you rolled off ages ago), by resolving the key through the store. Null when the key
   *  is unknown here or there is no transcript dir at all. */
  _archiveBaseFor(sessionKey) {
    if (!this.transcriptDir || !sessionKey) return null;
    const live = this.sessions.get(sessionKey);
    let wid = live && live.workspaceId ? live.workspaceId : null;
    if (!wid) {
      // The key may itself BE a workspace id (a Core pane), else look the saved session up.
      try {
        const row = this._latestWorkspaceRow(sessionKey);
        wid = row ? row.workspaceId : (store.findSession(this.transcriptDir, sessionKey)?.workspaceId || null);
      } catch { wid = null; }
      // Last resort: a Core pane's session key IS its workspace id, so if an archive dir exists under
      // that name, that's the one — this keeps recall working for a conversation whose store rows are
      // gone/never written while its archive survives.
      if (!wid && existsSync(join(workspaceDir(this.transcriptDir, sessionKey), SEG_DIR))) wid = sessionKey;
    }
    return wid ? workspaceDir(this.transcriptDir, wid) : null;
  }

  /** RECALL — read a turn that has rolled off the active window back out of the archive, either by its
   *  absolute P#/R# number ("what did you say at #1237") or by a substring query. Per the locked design
   *  decision, recall is VISIBLE, not silent magic: a `lookingUp` event turns the "🔍 Looking up historical
   *  turns…" cue ON before the disk scan, and the terminal `recall` event turns it OFF — always exactly one
   *  of each, including on the not-found path, so the cue can never be left stuck on.
   *
   *  args = { sessionKey, kind?: "prompt"|"response", number?: n, query?: "…", limit?: 10 }
   *  A `number` (with `kind`) takes precedence over `query`.
   *
   *  EVERY terminal `recall` event carries a MACHINE-READABLE `reason` alongside the human `error`
   *  string: null on a hit, else one of "not-found" | "no-archive" | "refused" | "internal-error".
   *  Without it the only way to tell a miss apart from a broken archive was to string-match the four
   *  English messages — so rewording one silently degraded a client into "internal-error". The `error`
   *  string stays and is still what a UI should render verbatim (it is what distinguishes "not
   *  archived" from "still in the active window"); it is just no longer load-bearing for CLASSIFYING. */
  _recall({ sessionKey, kind, number, query, limit } = {}) {
    if (!sessionKey) return;
    const wantKind = kind === "response" ? "response" : "prompt";
    const num = Number.isFinite(Number(number)) ? Math.floor(Number(number)) : null;
    const q = typeof query === "string" ? query.trim() : "";
    const byNumber = num !== null && num >= 1;
    // Refused outright (no number, no query): no `lookingUp` was sent, so there is no cue to clear —
    // but this still carries `at` like EVERY other recall path, so a client can timestamp/order it
    // uniformly instead of special-casing the one event that lacked a clock.
    if (!byNumber && !q) return this.send("event", sessionKey, { kind: "recall", mode: "query", query: "", ok: false, hits: [], reason: "refused", error: "Nothing to recall — give a turn number or a search query.", at: Date.now() });

    const mode = byNumber ? "number" : "query";
    this.send("event", sessionKey, { kind: "lookingUp", mode, kindOf: wantKind, number: byNumber ? num : null, query: byNumber ? "" : q, at: Date.now() });
    let out;
    try {
      this._ensureSegmentsMigrated();
      const base = this._archiveBaseFor(sessionKey);
      if (!base) out = byNumber
        ? { kind: "recall", mode, kindOf: wantKind, number: num, ok: false, hit: null, reason: "no-archive", error: "No archive for this conversation yet." }
        : { kind: "recall", mode, query: q, ok: false, hits: [], reason: "no-archive", error: "No archive for this conversation yet." };
      else if (byNumber) {
        const hit = recallByNumber(base, { conversationId: sessionKey, kind: wantKind, number: num });
        out = { kind: "recall", mode, kindOf: wantKind, number: num, ok: !!hit, hit: hit || null,
          reason: hit ? null : "not-found",
          error: hit ? null : `No archived ${wantKind} #${num} — it may still be in the active window.` };
      } else {
        const hits = recallByQuery(base, { conversationId: sessionKey, query: q, limit: Number.isFinite(Number(limit)) ? Number(limit) : 10 });
        out = { kind: "recall", mode, query: q, ok: hits.length > 0, hits,
          reason: hits.length ? null : "not-found",
          error: hits.length ? null : "Nothing archived matches that." };
      }
    } catch (e) {
      out = byNumber
        ? { kind: "recall", mode, kindOf: wantKind, number: num, ok: false, hit: null, reason: "internal-error", error: String(e && e.message || e) }
        : { kind: "recall", mode, query: q, ok: false, hits: [], reason: "internal-error", error: String(e && e.message || e) };
    }
    // ALWAYS emitted — the terminal event is what clears the "🔍 Looking up…" cue.
    this.send("event", sessionKey, { ...out, at: Date.now() });
  }

  /** One-time, lazy backfill of the LEGACY archive location. Rolls written by an earlier build landed in
   *  `<transcriptDir>/_segments/` (the transcript ROOT) rather than inside the owning workspace's dir — where
   *  the store enumerates them as a bogus "_segments" conversation and, worse, their image references cannot
   *  be resolved (an image `path` is relative to the WORKSPACE dir). Runs at most once per manager, only when
   *  a root `_segments` dir actually exists, and never throws. */
  /** Recover a conversation's archive bookkeeping (highest segment number + how many prompts/responses are
   *  already archived) from the on-disk index, once per live session. Without this every process restart
   *  restarts the numbering at seg1/P1, which overwrites an existing segment file and gives two segments
   *  overlapping absolute ranges — and `recallByNumber` takes the FIRST entry whose range matches. */
  _seedRollState(s) {
    if (s._rollStateSeeded || !this.transcriptDir || !s.workspaceId) return;
    s._rollStateSeeded = true;
    try {
      this._ensureSegmentsMigrated();
      const index = readIndex(workspaceDir(this.transcriptDir, s.workspaceId))
        .filter((e) => e && String(e.conversationId) === String(s.key));
      for (const e of index) {
        if (Number.isFinite(e.n)) s._segmentCount = Math.max(s._segmentCount || 0, e.n);
        if (Number.isFinite(e.promptEnd)) s._archivedPrompts = Math.max(s._archivedPrompts || 0, e.promptEnd);
        if (Number.isFinite(e.responseEnd)) s._archivedResponses = Math.max(s._archivedResponses || 0, e.responseEnd);
      }
    } catch { /* an unreadable index just means we start from zero — never block the roll */ }
  }

  _ensureSegmentsMigrated() {
    if (this._segmentsMigrated || !this.transcriptDir) return;
    this._segmentsMigrated = true;
    try { migrateLegacyRootSegments(this.transcriptDir, (wid) => workspaceDir(this.transcriptDir, wid)); }
    catch { /* best effort — a failed migration must never block a roll or a recall */ }
  }

  _persist(s) {
    if (!this.transcriptDir || !s.workspaceId) return;
    const from = s._persistedCount || 0;
    const pending = (s.transcript || []).slice(from);
    if (!pending.length) return;
    for (const turn of pending) {
      // The file is still named/keyed by `s.key` (the pane's lookup key) — findSession/the
      // same-key-restart path depend on that and the layout stays untouched by design. But `s.key`
      // is NOT Claude's own session id, so also stamp the REAL SDK id (captured from the `init`
      // event, on `s.sessionId`) once known — listWorkspaces reads this back out for resume, so a
      // fresh pane's `options.resume` is seeded with an id the SDK actually issued, not a lookup
      // key it never saw. Absent for turns persisted before any `init` (rare) or by pre-fix files —
      // listWorkspaces falls back to the file-derived id in that case, never crashes.
      // Write-side guard, belt-and-suspenders with _prompt's own read-side one: never stamp a
      // realSessionId equal to this workspace's own id. A real Claude session id is always a
      // UUID — this exact self-referential shape is what a past bug produced, and once written
      // it poisoned every future resume attempt for that workspace until the data itself (not
      // just the code) was fixed.
      const realSessionId = (s.sessionId && s.sessionId !== s.workspaceId) ? s.sessionId : null;
      store.appendTurn(this.transcriptDir, s.workspaceId, s.key, { ...turn, workspaceId: s.workspaceId, realSessionId });
    }
    s._persistedCount = (s.transcript || []).length;
  }

  /** Flush EVERY live session's un-persisted turns to disk. Called on graceful shutdown (sessiond's SIGTERM
   *  handler) so restarting the engine mid-turn saves the response blocks generated so far instead of losing
   *  them with the process — the gap behind "a restart interrupted my turn and the reply vanished". Idempotent
   *  (a session already flushed writes nothing) and best-effort per session (one failure never blocks the
   *  rest). Returns the number of sessions that had pending turns written. */
  persistAll() {
    let n = 0;
    for (const s of this.sessions.values()) {
      try { const before = s._persistedCount || 0; this._persist(s); if ((s._persistedCount || 0) > before) n++; } catch { /* keep flushing the rest */ }
    }
    return n;
  }

  /** How many live sessions are mid-turn RIGHT NOW (thinking / awaiting-permission / deepwork) — the ones an
   *  engine restart would interrupt. Surfaced on the deploy page so a restart is never done blindly. */
  liveTurnCount() {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.status === "thinking" || s.status === "awaiting-permission" || s.status === "deepwork") n++;
    }
    return n;
  }
}

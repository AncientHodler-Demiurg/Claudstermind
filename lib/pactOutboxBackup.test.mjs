// node --test lib/pactOutboxBackup.test.mjs
//
// THE ORIGINAL REPORT this file used to guard: "I sent a prompt, it showed as an orange bubble, I
// switched to another browser tab (didn't close it), came back minutes later and the bubble was
// gone." That was fixed once already (keep t._queue live, mirror to a localStorage outbox instead
// of nulling it) — but the WHOLE mechanism was still per-device: it only ever helped the SAME
// browser recover its OWN backup. The user's follow-up report is the real root cause: "regarding the
// evict Jason how it's not working. It was orange meaning a round was already in flow. That was on
// home computer. Now I'm at work, that round is done, but the orange message didn't went through...
// Can you take a look if that is a bug?" A message queued on one device, drained while every device
// is away, had nowhere to go.
//
// THE FIX (v2.4.4) moves the queue itself server-side (lib/workspace.mjs `s._queue` — see
// lib/workspace.test.mjs): the engine captures a mid-turn send, broadcasts it to every connected
// device, and drains it itself once the turn ends. `t._queue` is now purely a MIRROR of the server's
// own queue (kept in sync by the "queued"/"queueUpdated"/"queueDrained" events and the `queue` field
// on `resync`/`state`), so the per-device localStorage backup for a QUEUED message is retired
// entirely — this file now pins that it's actually gone, and that what replaced each call site does
// the right thing. The narrower, still-live job — `pactOutboxAdd`/`Remove`/`Load`/`Flush`, a message
// that never reached the engine at all (offline / a lapsed login) — is untouched and unaffected.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, "..", "dashboard", "public", "app.js"), "utf8");

test("the retired local queue-backup functions are actually gone, not just unused", () => {
  for (const name of [
    "function pactQueueNeedingBackup(",
    "function pactQueueOutboxIds(",
    "function pactOutboxAbsorbQueues(",
    "function pactOutboxEntryToQueueItem(",
    "function pactOutboxEntriesForKey(",
    "function pactRehydrateQueuesFromOutbox(",
  ]) {
    assert.ok(!src.includes(name), `${name} must be removed — the server-side mempool replaced its whole job`);
  }
});

test("the ordinary send-failure outbox (genuine offline/login failure, NOT a busy turn) is untouched", () => {
  for (const name of ["function pactOutboxLoad(", "function pactOutboxSave(", "function pactOutboxAdd(", "function pactOutboxRemove(", "function pactOutboxFlush("]) {
    assert.ok(src.includes(name), `${name} is a different mechanism (genuine send failure) and must still exist`);
  }
});

test("wiring: the × button is a real server round-trip now (WorkspaceManager._unqueue), not a local-only splice", () => {
  const i = src.indexOf("function pactChatUnqueue(t, q) {");
  assert.ok(i >= 0, "pactChatUnqueue must still exist");
  const body = src.slice(i, i + 400);
  assert.match(body, /t\._queue = \(t\._queue \|\| \[\]\)\.filter\(\(x\) => x !== q\);/, "drops it from the local mirror immediately for a snappy ×");
  assert.match(body, /wsPost\("control", \{ action: "unqueue", args: \{ sessionKey: t\.key, id: q\.id \} \}\);/, "tells the engine, which is now the authority on what's actually still queued");
  assert.ok(!body.includes("pactOutboxRemove"), "no local outbox involvement left — the server's own queueUpdated broadcast is what reconciles every device now");
});

test("wiring: pactChatDrainQueue is a no-op — the engine itself drains the mempool now, not any particular browser", () => {
  assert.match(src, /function pactChatDrainQueue\(_t\) \{\}/);
});

test("wiring: pagehide/visibilitychange no longer folds the queue into a local backup", () => {
  const i = src.indexOf("const persist = () => {");
  assert.ok(i >= 0);
  const body = src.slice(i, i + 350);
  assert.ok(!body.includes("pactOutboxAbsorbQueues"), "the server's mempool already holds a queued message durably — no local fold-on-unload needed");
  assert.match(body, /pactCacheTabs\(\);/);
  assert.match(body, /pactStateFlush\(true\)/);
});

test("wiring: pactRestoreState no longer rehydrates a local queue backup", () => {
  const i = src.indexOf("PACT_RESTORE_STATE = \"ok\";");
  assert.ok(i >= 0);
  const before = src.slice(Math.max(0, i - 400), i);
  assert.ok(!before.includes("pactRehydrateQueuesFromOutbox"), "a reconnecting client now adopts the queue from the server's own resync/state frame instead");
});

test("wiring: a reconnecting/second device adopts the server's authoritative queue from resync and state frames", () => {
  assert.match(src, /if \(Array\.isArray\(d\.queue\)\) t\._queue = d\.queue;/, "the resync handler must adopt the server's queue field");
  assert.match(src, /if \(Array\.isArray\(data\.session\.queue\)\) t\._queue = data\.session\.queue;/, "the state handler must adopt the server's queue field too");
});

test("wiring: pactChatRoute handles the three mempool events — queued, queueUpdated, queueDrained", () => {
  assert.match(src, /case "queued": \{/);
  assert.match(src, /case "queueUpdated":/);
  assert.match(src, /case "queueDrained":/);
});

test("wiring: pactChatSend no longer pre-checks busy and queues locally — it always dispatches, letting the server decide", () => {
  const i = src.indexOf("function pactChatSend(t) {");
  assert.ok(i >= 0);
  const j = src.indexOf("\n}", i);
  assert.ok(j > i, "pactChatSend's closing brace must be found");
  const body = src.slice(i, j);
  assert.ok(!body.includes("if (pactChatBusy(t)) {"), "the local busy pre-check/local-queue-and-return branch must be gone");
  assert.match(body, /pactChatDispatch\(t, text, attachedImages\);/, "always dispatches — the server's own mempool now decides queue vs. live turn");
});

test("wiring: queued-image rendering falls back to the durable /api/workspace/image path, not just a local dataUrl", () => {
  assert.match(src, /img\.dataUrl \|\| \(img\.path \? `\/api\/workspace\/image\?workspaceId=\$\{encodeURIComponent\(PACT_WORKSPACE_ID\)\}&path=\$\{encodeURIComponent\(img\.path\)\}` : ""\)/,
    "a server-captured queue item's images are already SAVED (see sanitizeQueueItem) — never raw base64/dataUrl");
});

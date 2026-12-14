// node --test lib/pactLoadingView.test.mjs
//
// THE REPORT: "after i deploy a new version, and i reload the pact workspace, it takes a ton of time
// sitting at empty screen before anything appears... after a couple of minutes still nothing... this
// conversation seems dead... give me feedback what the fuck is going on."
//
// Root cause, confirmed directly against the running engine (not guessed): the deploy itself was
// healthy — a resync for the heaviest Pact conversation (a 27 MB transcript) answered in 50ms, and a
// second, separately-restarted conversation answered in 6ms. The engine was never slow or stuck. The
// client was the problem: `pactChatSetLoading` used to arm a flat 12-SECOND TIMEOUT that silently
// flipped a tab's `_loading` flag back to false whether or not its data had actually arrived — so a
// resync whose REQUEST succeeded instantly but whose REPLY got lost to the SSE stream re-establishing
// (exactly what a deploy's restart causes) fell through, after 12s, to the GENERIC "ask the agent to
// explore..." empty-conversation hint — indistinguishable from a brand-new, genuinely empty chat. The
// loader didn't just stop helping; it actively lied once it gave up, which is worse than showing
// nothing, because it reads as proof the conversation really is gone.
//
// THE FIX: never silently give up. Past 12s, pactLoadingView escalates to a distinct "taking longer
// than usual — retrying" state instead of reverting to the empty hint, and pactChatSetLoading nudges
// a fresh resync (pactChatRetryLoad) every 12s for as long as loading stays true — ended only by the
// real data arriving (every genuine completion path already calls `pactChatSetLoading(t, false)`) or
// an explicit server error, never a clock running out on its own.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, "..", "dashboard", "public", "app.js"), "utf8");
const begin = "// ===== PACT LOADING VIEW — pure helper";
const end = "// ===== end PACT LOADING VIEW pure helper =====";
const a = src.indexOf(begin), b = src.indexOf(end);
assert.ok(a >= 0 && b > a, "pactLoadingView's marker block must exist in app.js");
const block = src.slice(a, b + end.length);
// eslint-disable-next-line no-new-func
const { pactLoadingView } = new Function(block + "\nreturn { pactLoadingView };")();

test("not loading at all → nothing to say here (the caller shows its own ordinary empty hint)", () => {
  assert.equal(pactLoadingView(false, false), null);
  assert.equal(pactLoadingView(false, true), null, "a stale timedOut flag must not matter once loading is false");
});

test("loading, within the first 12s → the ordinary calm message", () => {
  const v = pactLoadingView(true, false);
  assert.equal(v.cls, "pc-loading");
  assert.equal(v.text, "Loading conversation…");
});

test("loading PAST 12s → an escalated, distinctly-styled message — never the generic empty hint", () => {
  const v = pactLoadingView(true, true);
  assert.equal(v.cls, "pc-loading pc-loading-slow");
  assert.match(v.text, /taking longer than usual/i);
  assert.match(v.text, /retry/i);
});

// ===== wiring: pactChatSetLoading never silently flips _loading off on its own =====
test("wiring: pactChatSetLoading's timeout escalates + retries — it does NOT clear _loading", () => {
  const i = src.indexOf("function pactChatSetLoading(t, on) {");
  assert.ok(i >= 0);
  const j = src.indexOf("\n}\n", i);
  const body = src.slice(i, j);
  assert.ok(!/t\._loading = false/.test(body),
    "the OLD bug: silently flipping _loading off on a bare timeout, regardless of whether data arrived");
  assert.match(body, /t\._loadTimedOut = true;/, "must mark the escalation so the render can distinguish it");
  assert.match(body, /pactChatRetryLoad\(t\);/, "must nudge a fresh resync — the original reply may simply be lost");
  assert.match(body, /arm\(\);\s*\/\/ keep trying/, "must keep re-arming — a single timeout firing once is the old behavior");
});

test("wiring: pactChatRetryLoad re-issues the SAME resync call pactRestoreState's own first load uses", () => {
  const i = src.indexOf("function pactChatRetryLoad(t) {");
  assert.ok(i >= 0);
  const body = src.slice(i, src.indexOf("\n}\n", i) + 3);
  assert.match(body, /wsPost\("control", \{ action: "resync", args: \{ sessionKey: t\.key, scoped: true \} \}\);/);
});

test("wiring: the render site uses pactLoadingView instead of a bare t._loading ternary", () => {
  assert.match(src, /const loadingView = pactLoadingView\(t\._loading, t\._loadTimedOut\);/);
  assert.match(src, /const empty = loadingView\s*\n\s*\? \[el\("div", \{ class: loadingView\.cls \}/);
});

test("wiring: the escalated state has its own CSS so it reads as visually distinct, not just more spinner", () => {
  const css = readFileSync(join(__dir, "..", "dashboard", "public", "styles.css"), "utf8");
  assert.match(css, /\.pc-loading-slow \.pc-loading-lbl \{[^}]*color:\s*#f59e0b/);
});

// node --test lib/wsPreserveExpanded.test.mjs
//
// THE REPORT, part two: "I keep expanding it on mobile because I want to read it, it collapses back
// in and I can't read it because it keeps collapsing." Fixing the touch/scroll issue (see
// lib/wsTapSafe.test.mjs) wasn't enough — it kept happening with NO tap and NO scroll involved at
// all. Root cause: an ordinary catch-up resync (which both Core and Pact do routinely, including
// every few seconds via the self-heal timer on an active pane/tab) replaces the WHOLE message list
// with freshly-built objects straight from the persisted transcript. Those fresh objects carry none
// of the previous ones' UI-only state — `_expanded` included — so the very next self-heal tick after
// expanding a long reply silently reverts it to collapsed, with nothing the reader did.
//
// wsPreserveExpanded carries `_expanded` forward across exactly that kind of replace, by ordinal
// position among assistant messages — mirrors pactPreserveElapsed's own established pattern (same
// file, same convention) for the "Thought for …" duration.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, "..", "dashboard", "public", "app.js"), "utf8");
const begin = "// ===== WS PRESERVE EXPANDED — pure helper";
const end = "// ===== end WS PRESERVE EXPANDED pure helper =====";
const a = src.indexOf(begin), b = src.indexOf(end);
assert.ok(a >= 0 && b > a, "wsPreserveExpanded helper block markers must exist in app.js");
const block = src.slice(a, b + end.length);
// eslint-disable-next-line no-new-func
const { wsPreserveExpanded } = new Function(block + "\nreturn { wsPreserveExpanded };")();

test("carries _expanded=true from the previous assistant message onto the matching incoming one", () => {
  const prev = [{ role: "user", text: "q" }, { role: "assistant", text: "a", _expanded: true }];
  const incoming = [{ role: "user", text: "q" }, { role: "assistant", text: "a" }];
  wsPreserveExpanded(prev, incoming);
  assert.equal(incoming[1]._expanded, true);
});

test("a reply never expanded stays exactly as the server says — _expanded stays unset, never forced false->true or vice versa unexpectedly", () => {
  const prev = [{ role: "assistant", text: "a" }];
  const incoming = [{ role: "assistant", text: "a" }];
  wsPreserveExpanded(prev, incoming);
  assert.equal(incoming[0]._expanded, undefined);
});

test("only ever carries TRUE forward, never clobbers an incoming value that's already explicitly true", () => {
  const prev = [{ role: "assistant", text: "a", _expanded: false }];
  const incoming = [{ role: "assistant", text: "a", _expanded: true }];
  wsPreserveExpanded(prev, incoming);
  assert.equal(incoming[0]._expanded, true);
});

test("matches by ordinal among ASSISTANT rows only — tool/user rows don't shift the mapping (mirrors pactPreserveElapsed)", () => {
  const prev = [
    { role: "user", text: "q1" }, { role: "assistant", text: "a1", _expanded: true },
    { kind: "tool_use", tools: [] }, { role: "user", text: "q2" }, { role: "assistant", text: "a2" },
  ];
  const incoming = [
    { role: "user", text: "q1" }, { role: "assistant", text: "a1" },
    { role: "user", text: "q2" }, { role: "assistant", text: "a2" },
  ];
  wsPreserveExpanded(prev, incoming);
  assert.equal(incoming[1]._expanded, true);
  assert.equal(incoming[3]._expanded, undefined);
});

test("matches Core rows too — kind === 'assistant' counts the same as role === 'assistant'", () => {
  const prev = [{ kind: "assistant", text: "a", _expanded: true }];
  const incoming = [{ kind: "assistant", text: "a" }];
  wsPreserveExpanded(prev, incoming);
  assert.equal(incoming[0]._expanded, true);
});

test("mismatched counts: copies what it can, never throws", () => {
  const prev = [{ role: "assistant", text: "a1", _expanded: true }];
  const incoming = [{ role: "assistant", text: "a1" }, { role: "assistant", text: "a2" }];
  wsPreserveExpanded(prev, incoming);
  assert.equal(incoming[0]._expanded, true);
  assert.equal(incoming[1]._expanded, undefined);
});

test("nullish / non-array inputs are safe and return incoming unchanged", () => {
  assert.equal(wsPreserveExpanded(null, null), null);
  const inc = [{ role: "assistant", text: "a" }];
  assert.equal(wsPreserveExpanded(null, inc), inc);
  assert.equal(inc[0]._expanded, undefined);
});

// ===== wiring: both the Pact and Core ordinary-resync replace paths call this — NOT the deliberate
// history-band-jump paths (a band navigation is "show me something else entirely"; resetting expand
// state there is correct, not a regression). =====
test("wiring: Pact's resync handler preserves _expanded across its ordinary dec.replace path", () => {
  const i = src.indexOf("if (dec.replace) { const prevMsgs = t.msgs;");
  assert.ok(i >= 0, "the Pact resync replace branch must capture the pre-replace messages");
  const body = src.slice(i, i + 300);
  assert.match(body, /wsPreserveExpanded\(prevMsgs, t\.msgs\);/);
});

test("wiring: Core's resync handler preserves _expanded across its ordinary (non-band) replace path", () => {
  const i = src.indexOf("const prevMsgsForExpand = p.transcript;");
  assert.ok(i >= 0, "Core's resync handler must capture the pre-replace transcript");
  const body = src.slice(i, i + 1100);
  assert.match(body, /if \(!\(_w && _w\.isBand\)\) wsPreserveExpanded\(prevMsgsForExpand, p\.transcript\);/,
    "must skip preservation for a deliberate history-band jump — that's a navigation, not a catch-up resync");
});

test("wiring: wsReplyCollapseToggle is called with the owning message `m` from both Core and Pact's render paths, so there's something to persist onto", () => {
  assert.match(src, /wsReplyCollapseToggle\(m\.text, \(collapsed\) => body\.classList\.toggle\("ws-reply-collapsed", collapsed\), m\);/, "Pact's pactChatMsgNode");
  assert.match(src, /function wsRenderReplyBody\(text, m\) \{/, "Core's wsRenderReplyBody must accept the message too");
  assert.match(src, /wsReplyCollapseToggle\(text, \(collapsed\) => wrap\.classList\.toggle\("ws-reply-collapsed", collapsed\), m\);/);
  assert.match(src, /\.\.\.wsRenderReplyBody\(m\.text, m\), wsWhenChip\(m\.at\)\]\);/, "Core's own call site must pass m through");
});

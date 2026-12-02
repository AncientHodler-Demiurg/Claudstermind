// node --test lib/wsTapSafe.test.mjs
//
// THE REPORT: "I keep expanding it on mobile because I want to read it, it collapses back in and I
// can't read it because it keeps collapsing." The long-reply "Show full reply"/"Collapse reply"
// toggle (wsReplyCollapseToggle) had only a bare `click` listener. Reading a long collapsed reply
// means SCROLLING the page past the button — and on mobile, a finger that's panning/scrolling and
// happens to lift off while over the button still synthesizes a click on plain touch browsers,
// re-collapsing it the instant you scroll down to read what you just opened. The SAME class of issue
// (a touch's synthetic click firing a second time after a touchend already handled the same tap) was
// already fixed, ad hoc, for other buttons in this file under the banner "README §9" — this promotes
// that exact logic (previously a LOCAL closure inside viewPactMobile's own `onTap`) into one shared
// `wsTapSafe`, now also wired onto wsReplyCollapseToggle.
//
// Both wsTapSafe and wsReplyCollapseToggle are DOM-producing, so this evals them against a minimal
// fake DOM (plain JS objects) — real behavioural assertions on actual dispatched touch/click
// sequences, not just source-text pinning.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dir, "..", "dashboard", "public", "app.js"), "utf8");

function makeNode() {
  const listeners = {};
  return {
    textContent: "", className: "", attrs: {},
    classList: { _set: new Set(), toggle(c, on) { if (on) this._set.add(c); else this._set.delete(c); }, has(c) { return this._set.has(c); } },
    setAttribute(k, v) { this.attrs[k] = v; },
    append(...cs) { for (const c of cs) if (typeof c === "string") this.textContent += c; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    _dispatch(type, ev) { for (const fn of (listeners[type] || [])) fn(ev); },
  };
}
global.document = { createElement: () => makeNode() };

function sliceConst(startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `marker not found: ${startMarker}`);
  const e = src.indexOf(endMarker, s) + endMarker.length;
  return src.slice(s, e);
}
const elSrc = (() => {
  const s = src.indexOf("const el = (tag, props = {}, kids = []) => {");
  const e = src.indexOf("\n};\n", s) + 3;
  return src.slice(s, e);
})();
const wsTapSafeSrc = sliceConst("function wsTapSafe(node, fn) {", "\n}\n");
const infoSrc = sliceConst("const WS_LONG_REPLY_CHARS = 6000;", "\n}\n");
const labelAndConstSrc = sliceConst("function wsReplyExpandLabel(chars) {", 'const WS_REPLY_COLLAPSE_LABEL = "▴ Collapse reply";');
const toggleSrc = sliceConst("function wsReplyCollapseToggle(text, apply, m) {", "\n}\n");
const full = [elSrc, wsTapSafeSrc, infoSrc, labelAndConstSrc, toggleSrc, "return { wsReplyCollapseToggle, wsTapSafe };"].join("\n");
// eslint-disable-next-line no-new-func
const { wsReplyCollapseToggle, wsTapSafe } = new Function(full)();

const touch = (x, y) => ({ touches: [{ clientX: x, clientY: y }] });
const touchend = (extra) => ({ preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra });

test("wsTapSafe: a stationary touchend fires fn once and calls preventDefault (suppresses the ghost click)", () => {
  const node = makeNode();
  let calls = 0;
  wsTapSafe(node, () => { calls++; });
  node._dispatch("touchstart", touch(100, 100));
  const e = touchend();
  node._dispatch("touchend", e);
  assert.equal(calls, 1);
  assert.equal(e.defaultPrevented, true);
});

test("wsTapSafe: a touch that moved past the threshold falls through to native scroll — fn never fires, preventDefault never called", () => {
  const node = makeNode();
  let calls = 0;
  wsTapSafe(node, () => { calls++; });
  node._dispatch("touchstart", touch(100, 500));
  node._dispatch("touchmove", touch(100, 200));   // 300px vertical — a real scroll, not a tap
  const e = touchend();
  node._dispatch("touchend", e);
  assert.equal(calls, 0, "a scroll-release must never fire the tap handler");
  assert.equal(e.defaultPrevented, undefined, "a moved touch must not preventDefault — native scrolling must proceed normally");
});

test("wsTapSafe: small finger jitter (<8px, either axis) still counts as a stationary tap", () => {
  const node = makeNode();
  let calls = 0;
  wsTapSafe(node, () => { calls++; });
  node._dispatch("touchstart", touch(100, 100));
  node._dispatch("touchmove", touch(104, 103));   // ~5px
  node._dispatch("touchend", touchend());
  assert.equal(calls, 1);
});

test("wsTapSafe: horizontal movement past the threshold also counts as a drag, not just vertical", () => {
  const node = makeNode();
  let calls = 0;
  wsTapSafe(node, () => { calls++; });
  node._dispatch("touchstart", touch(100, 100));
  node._dispatch("touchmove", touch(200, 100));   // 100px horizontal
  node._dispatch("touchend", touchend());
  assert.equal(calls, 0);
});

test("wsTapSafe: a plain mouse click (no touch events at all) still fires fn — desktop is unaffected", () => {
  const node = makeNode();
  let calls = 0;
  wsTapSafe(node, () => { calls++; });
  node._dispatch("click", { stopPropagation() {} });
  assert.equal(calls, 1);
});

// ===== THE LIVE REPORT, reproduced end to end against the real wsReplyCollapseToggle =====
const LONG_TEXT = "x".repeat(6500);   // over WS_LONG_REPLY_CHARS — must collapse by default

test("wsReplyCollapseToggle: starts collapsed, a real stationary tap expands it", () => {
  let collapsed = null;
  const btn = wsReplyCollapseToggle(LONG_TEXT, (c) => { collapsed = c; });
  assert.equal(collapsed, true);
  btn._dispatch("touchstart", touch(100, 100));
  btn._dispatch("touchend", touchend());
  assert.equal(collapsed, false);
  assert.equal(btn.textContent, "▴ Collapse reply");
});

test("REGRESSION (live report): scrolling the page to read the just-expanded reply, finger lifting off over the button, must NOT re-collapse it", () => {
  let collapsed = null;
  const btn = wsReplyCollapseToggle(LONG_TEXT, (c) => { collapsed = c; });
  btn._dispatch("touchstart", touch(100, 100));
  btn._dispatch("touchend", touchend());
  assert.equal(collapsed, false, "setup: expanded");
  // Scrolling down through the now-tall expanded content — a real drag, finger release lands on/near
  // the same button.
  btn._dispatch("touchstart", touch(100, 500));
  btn._dispatch("touchmove", touch(100, 150));
  btn._dispatch("touchend", touchend());
  assert.equal(collapsed, false, "must STILL be expanded — this is the exact bug reported");
});

test("a second real stationary tap collapses it back — the toggle itself still works both ways", () => {
  let collapsed = null;
  const btn = wsReplyCollapseToggle(LONG_TEXT, (c) => { collapsed = c; });
  btn._dispatch("touchstart", touch(100, 100));
  btn._dispatch("touchend", touchend());
  assert.equal(collapsed, false);
  btn._dispatch("touchstart", touch(100, 100));
  btn._dispatch("touchend", touchend());
  assert.equal(collapsed, true);
  assert.match(btn.textContent, /Show full reply/);
});

test("wiring: viewPactMobile's own onTap now delegates to the shared wsTapSafe — one implementation, not a second copy", () => {
  const i = src.indexOf("const onTap = wsTapSafe;");
  assert.ok(i >= 0, "viewPactMobile must reuse the shared implementation rather than defining its own");
});

test("wiring: wsReplyCollapseToggle wires its button through wsTapSafe, not a bare click listener", () => {
  const body = sliceConst("function wsReplyCollapseToggle(text, apply, m) {", "\n}\n");
  assert.match(body, /wsTapSafe\(btn, /);
  assert.ok(!/btn\.addEventListener\("click"/.test(body), "must not ALSO wire a separate bare click listener — wsTapSafe already covers both click and touch");
});

// ===== THE SECOND ROOT CAUSE, found after the tap fix still didn't stick: a resync/reconnect
// silently rebuilds the whole message list from scratch and reverts the reply to collapsed with NO
// tap and NO scroll involved at all. wsReplyCollapseToggle now persists the choice onto the message
// object itself (`m._expanded`) so it has somewhere to live past one render's closure; see
// lib/wsPreserveExpanded.test.mjs for the carry-across-resync half of this fix. =====
test("wsReplyCollapseToggle: given the owning message `m`, it reads the INITIAL state from m._expanded", () => {
  let collapsed = null;
  const btn = wsReplyCollapseToggle(LONG_TEXT, (c) => { collapsed = c; }, { _expanded: true });
  assert.equal(collapsed, false, "a message already marked expanded must render expanded immediately, not collapsed-by-default");
  assert.equal(btn.textContent, "▴ Collapse reply");
});

test("wsReplyCollapseToggle: without m._expanded set (or no m at all), it still starts collapsed — unaffected default", () => {
  let collapsed = null;
  wsReplyCollapseToggle(LONG_TEXT, (c) => { collapsed = c; }, { _expanded: false });
  assert.equal(collapsed, true);
  let collapsed2 = null;
  wsReplyCollapseToggle(LONG_TEXT, (c) => { collapsed2 = c; });
  assert.equal(collapsed2, true);
});

test("wsReplyCollapseToggle: tapping writes the new state back onto m._expanded, so it survives past this one render", () => {
  const m = { _expanded: false };
  const btn = wsReplyCollapseToggle(LONG_TEXT, () => {}, m);
  btn._dispatch("touchstart", touch(100, 100));
  btn._dispatch("touchend", touchend());
  assert.equal(m._expanded, true);
  btn._dispatch("touchstart", touch(100, 100));
  btn._dispatch("touchend", touchend());
  assert.equal(m._expanded, false);
});

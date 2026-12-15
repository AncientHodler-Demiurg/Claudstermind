# Changelog

All notable changes to Claudstermind. The newest version's number must match
`package.json` (`changelog-version.test.mjs` enforces it — a bump can't merge undocumented).
Format loosely follows [Keep a Changelog](https://keepachangelog.com/); versions are semver.

## [2.4.7] - 2026-12-15
### Fixed — conversations stay fast to open forever; a slow load now shows what it's doing

Reported, after opening several long-lived agent conversations at once: *"nothing seems to be working…
Loading conversation that takes 20 minutes and I don't even know if it's stuck"*, and *"at some point he
has to read 1 mil lines to get context? this is wrong, we need to work smart."*

**Root cause — the auto-roll was tuned so high it never fired.** Resuming a conversation re-streams the
SDK's own session `.jsonl` in full — the model's context has to be rebuilt from the transcript, which is
inherent to resume (the same as any Claude client). The engine already has the "work smart" answer: the
**roll**, which archives the old head and continues on a fresh, tiny session seeded with a summary + the
last 200 turns, so `--resume` never re-reads the whole history. But it only triggered at **1000 turns or
25 MB of distilled prose** — and the prose cap, measured against `JSON.stringify(transcript)`,
"effectively never binds" (its own comment), while 1000 turns is a 20 MB+ file by the time it hits. So
real sessions grew unchecked — measured: **27 MB** on OuroborosNetwork/_onchain/Ouronet — and every open
re-streamed the whole thing, only getting worse as the conversations grew.

**The fix — roll on the actual thing that governs resume speed.**
- `lib/conversationRoll.mjs`: new `ROLL_SDK_MAX_BYTES` (4 MiB) + `shouldRollSdk()`, measured against the
  **SDK's own session file** — the `.jsonl` `--resume` re-streams — NOT the distilled transcript. A fresh
  post-roll session starts at ~100–200 KB (the seed is prose-only — tool rows become `[tool: name]`), so
  rolls stay infrequent while resume stays bounded **forever**: it can never climb toward "1 million lines."
- `lib/workspace.mjs` `_maybeRoll`: rolls when EITHER the distilled caps trip OR the SDK file crosses
  4 MiB, whichever first. Reuses the engine's own `_sdkSessionBytes(s.sessionId)`; `_performRoll`'s
  "nothing to roll yet" guard makes a byte-triggered call a safe no-op right after a roll, so it can't
  roll-loop.

### Added — a slow load tells you what it's loading, live
- `lib/workspace.mjs`: the "Loading conversation history (X MB)…" cue (size + live elapsed, shared by Pact
  and Core) now fires for any resume over **2 MB** (was 25 MB — so high that the 2–10 MB sessions people
  actually ran re-streamed with no cue at all, reading as a frozen "Working…"). With the roll now bounding
  sessions at 4 MB, this surfaces the slow half of a session's life without flashing on a just-rolled one.
- `dashboard/public/app.js`: the Pact "Loading conversation…" placeholder now shows a live "· Ns" elapsed
  that ticks every second (via the existing 1 s tick), so a load — or a post-deploy reconnect
  re-establishing the stream — never reads as frozen.

### Note — echo/Stop latency
Prompt-echo and Stop lag under a heavy multi-panel load were root-caused to the same two causes above: a
saturated engine (re-streaming 27 MB sessions) and oversized transcripts starving the browser's paint.
Both are relieved by the roll fix. The remaining lever, if desktop-grade snappiness is still wanted, is
incremental/virtualized transcript rendering — a focused follow-up, deliberately not rushed into the
fragile hot render path here.

## [2.4.6] - 2026-12-14
### Fixed — a version-bumping deploy no longer leaves chat gated ("Restart Required") on every panel

A web-only deploy (one that changes no engine code — e.g. v2.4.5's REPL-pane removal) reloaded the web
onto the new version but deliberately left the always-up session engine (`sessiond`) on the OLD version,
to avoid interrupting live agents (the deploy-survivable-agents property). But the chat **version-gate**
(`wsVersionMismatch` in `dashboard/public/app.js`) disables sending on EVERY panel whenever the web's
version ≠ the engine's stamped `engineVersion` — so the "survivable" engine was left *unreachable*:
prompts silently refused to send, the Pact workspace wouldn't continue, and the only hint was a "restart
the engine" banner. Reported as *"he's not answering my prompts… Pact also doesn't want to continue"*
after a web-only deploy.

**The fix:** a reload/deploy that changes the running VERSION now restarts the engine too, so the two
can never be stranded on different versions with chat gated.
- `lib/deployPlan.mjs` gains a `versionChanged` seam; a bump forces `sessiond` into the restart set even
  with no daemon-code change (`daemonAffected = daemonCodeChanged || versionGate`), with its own reason +
  banner. New result fields `daemonCodeChanged` / `versionGate` (additive; existing fields unchanged).
- `dashboard/server.mjs`: `startSelfRestart` sets `versionChanged` from `version !== runningVersion`
  (the running process is about to be replaced by a newer on-disk build); the deploy panel
  (`gatherDeployProcesses`) sets it from live-vs-pending so its banner warns honestly.

Same-version reloads (crash recovery, a config reload, an untracked-asset swap) still keep the engine and
its agents alive — only a genuine version change forces the bounce, which is exactly when the gate would
otherwise block chat.

### Fixed — the Pact workspace no longer sits on a blank screen after a deploy, with zero feedback

*"after i deploy a new version, and i reload the pact workspace, it takes a ton of time sitting at
empty screen before anything appears... after a couple of minutes still nothing... cant we at least
show a progress bar or something, that something is loading?... this conversation seems dead... so
something is definetly fucked... give me feedback what the fuck is going on."*

**Investigated directly against the running engine, not guessed:** the engine itself was never slow
or stuck. A resync for the heaviest Pact conversation (a 27 MB transcript) answered in 50ms; a second,
separately-restarted conversation answered in 6ms. No OOM, no crash-loop, no lost data — every saved
conversation's transcript was fully intact on disk throughout.

**Root cause was client-side:** `pactChatSetLoading` armed a flat 12-SECOND TIMEOUT that silently
flipped a tab's loading flag back off whether or not its data had actually arrived. A resync's REQUEST
succeeds instantly (an HTTP accept), but its REPLY rides the separate SSE stream — which can still be
re-establishing right when a deploy restarts the engine (made more likely by the bug just above: before
that fix, EVERY version-bumping deploy forced exactly this kind of engine bounce). Past 12 seconds, the
loader silently gave way to the generic "ask the agent to explore…" empty-conversation hint —
indistinguishable from a brand-new, genuinely empty chat. It didn't just stop helping; it actively lied
once it gave up, which reads as proof the conversation is gone rather than merely slow to catch up.

**The fix:** never silently give up. Past 12s, `pactLoadingView` escalates to a distinct, amber "Still
loading this conversation… taking longer than usual — retrying" state instead of reverting to the empty
hint, and `pactChatSetLoading` nudges a fresh resync (`pactChatRetryLoad`) every 12s for as long as
loading stays true — ended only by the real data arriving (every genuine completion path already calls
`pactChatSetLoading(t, false)`) or an explicit server error, never a clock running out on its own.

New tests: `lib/pactLoadingView.test.mjs` (7). Full suite: 2510 passing.

**Deploy note: every file this release touches (`lib/deployPlan.mjs`, `dashboard/server.mjs`,
`dashboard/public/app.js`, `styles.css`) is web-only by `DAEMON_PATHS` — but this release's OWN fix
means deploying it bumps the running version, which now unconditionally restarts `sessiond` too (the
new `versionGate` rule, working exactly as designed): a one-time catch-up cost so the engine and the
web land on the same version and chat is never gated. Every deploy AFTER this one restarts `sessiond`
only when it genuinely needs to.**

## [2.4.5] - 2026-12-14
### Removed — the Pact workspace's REPL terminal pane

*"Okay, i think its time to remove the repl terminal from the pact workspace, it has served no
purpose, and we have failed using it for what it was designed."*

The right column of the Pact IDE used to hold a REPL-terminal pane below the chat: a manual
`▶ Run` of a `.repl` file streaming its output over SSE (`lib/pactRun.mjs`, `GET /api/pact/run`),
plus an "ambient activity" panel polling for running `pact`/gate processes on the work machine
(`lib/replActivity.mjs`, `GET /api/pact/repl-activity`) so a long gate run wouldn't look
indistinguishable from a stalled agent. Removed outright, per the report above — it never got used
for what it was built for, and the agent's own tool-output rendering in the chat (Bash/REPL stdout,
unaffected by this change) already covers the actual need.

**What's gone:**
- The whole terminal pane, on both desktop (`viewPact`'s right column) and mobile (the ☰ menu's
  "REPL" entry + its full-screen stage) — chat now has the right column to itself.
- The manual runner (`pactRunRepl`/`pactTermAppend`/the ▶ Run button on a `.repl` box) and the
  ambient-activity panel (`pactActivityPanel`/`pactActivityPoll`, polling every 4s).
- The chat⇄terminal collapse toggle (`pactToggleCollapse`, the ▾/▸ buttons, the persisted
  `collapse` field in `_ide-state.json`) — with only one pane left in the column, there is nothing
  left to collapse against.
- Server routes `GET /api/pact/run` and `GET /api/pact/repl-activity`, and the now-orphaned
  `lib/pactRun.mjs` + `lib/replActivity.mjs` (deleted, along with their tests).

**What's NOT gone:** `.repl` is still a recognised file TYPE in the editor — StoicSyntax syntax
coloring, the read-only medallion view, fold, copy-all, and PDF export all still work on a `.repl`
file exactly as they do on a `.pact` file. Only the ability to *run* one from the IDE, and the
ambient process monitor, were removed. The agent's own Bash-run `.repl` test output still surfaces
inline in the chat transcript (`tool_result` rows) — that path is untouched.

Updated 4 existing tests whose pinned source strings referenced the removed wiring
(`lib/chatShellRegionEdges.test.mjs`, `lib/pactSoloChat.test.mjs`, `lib/pactCockpitWiring.test.mjs`'s
comment, plus two stale doc-comment mentions of "the REPL" as a nav destination in
`mobile-cockpit.js`/`mobile-lab.html`); deleted 4 test files for the removed modules
(`lib/pactRun.test.mjs`, `lib/replActivity.test.mjs`, `lib/pactActivityPanel.test.mjs`,
`lib/pactActivityWiring.test.mjs`). Full suite: 2499 passing.

**Deploy note: this touches `dashboard/public/app.js` + `styles.css` (web) AND
`dashboard/server.mjs` (web — two routes + their imports removed; no `lib/workspace.mjs` change, so
NO `sessiond` restart needed). A page reload picks up the client/CSS half; the route removal needs
the web service restarted.**

## [2.4.4] - 2026-12-03
### Added — the "queued while busy" message is now captured server-side (a mempool), not lost to a browser going offline

*"I've added a message in the pact master chat, regarding the evict Jason how it's not working. It
was orange meaning a round was already in flow. That was on home computer. Now I'm at work, that
round is done, but the orange message didn't went through, I don't see it on mobile as having been
through, which it should have... I just updated the claudster mind, pushed the update to the latest
version and perhaps the UI home is now stale and won't push it through."* — followed immediately by:
*"The this is a flaw, orange or red messages must be captured and already sent to claudstermind not
kept in the browser local history, and kept in a cache pool for messages. When the turn ends
claudstermind run it itself, as the me pool of crypto. From there it is handled, with the normal
handlers delete, etc whatever buttons we have for them. Can we make it this way, it's so fucking
annoying missing messages like this."*

**Root cause:** a message typed while a turn was still running ("busy") was never sent to the engine
at all — it lived ONLY as a JS array on the one browser that typed it, with a localStorage backup for
that SAME browser's own reload/background-kill. The server replied `busy` and dropped the prompt
entirely, trusting that exact browser to resend it once the turn ended. Any gap — that computer going
to sleep, being closed, or (as reported) simply being a different device by the time the round
finished — meant the message never sent, with no error, no trace, and nothing on any OTHER device to
show it had ever existed. Confirmed directly against the session's own transcript on disk: no trace
of the reported message at all.

**Fix — the prompt mempool, server-side:** `WorkspaceManager._prompt`'s single-writer turn lock no
longer refuses a mid-turn send with `busy`. It now CAPTURES it onto the live session (`s._queue`,
images saved to disk immediately, same as any accepted prompt), broadcasts it to **every connected
device** as a `queued` event (so the pending/orange bubble shows up everywhere, not just on the
sender), and — the moment the running turn's own `result` lands — the ENGINE ITSELF drains the queue
(`_drainQueue`), merging everything queued into ONE prompt exactly as the client used to, and
dispatches it as the session's own next turn. No particular browser needs to be alive for any of
this: `resync`/`state` carry the SAME authoritative `queue` so a reconnecting device, or a second
device entirely, sees exactly what's pending. A new `unqueue` control action (`WorkspaceManager._unqueue`)
makes the existing × "remove this queued message" button a real server round-trip instead of a
local-only splice, broadcasting `queueUpdated` so every device's view stays in sync.

Caught mid-build by the project's own test-first discipline, not assumed away: a deliberately
constructed two-gate test found that `s.status` does NOT flip back to `"thinking"` synchronously when
a drain fires (only once the session's own input generator resumes, a tick later) — which would have
let the pre-existing `_closeWhenIdle` teardown race a drain and tear the session down the instant it
started a new turn. Fixed with a `justDrained` flag threaded through `_onEvent`.

Pact's client (`app.js`) is rewired to match: `pactChatSend` no longer pre-checks busy and queues
locally — it always dispatches, and the server decides. `pactChatRoute` adopts the server's
authoritative queue via three new events (`queued`, `queueUpdated`, `queueDrained`) plus the `queue`
field now carried on `resync`/`state`. The entire per-device localStorage backup for a QUEUED message
(`pactOutboxAbsorbQueues`, `pactRehydrateQueuesFromOutbox`, and friends) is retired outright — it only
ever protected the one browser that made the backup, which is the exact architecture this fixes. The
ordinary send-FAILURE outbox (a message that never reached the engine at all — offline, or a lapsed
login) is untouched; that is a genuinely different problem and still needs a local retry.

**Scoped out, as a known follow-up:** Core's cockpit has its own, separate, parallel client-side
queue (`p._queue`, `drainQueue(p)`, `wsQueueSet`) that was never touched by this change. The
server-side mempool already protects Core's messages too (it shares the exact same
`WorkspaceManager._prompt`/turn-lock engine as Pact — confirmed by reading the code, not assumed) —
but Core's own client UI still runs the old local-queue model today, and would still show the
ORIGINAL symptom (an orange bubble that only ever lived in one browser) until it gets the same rewire.

New/updated tests: `lib/workspace.test.mjs` (+9, including an end-to-end regression quoting the
user's own report, multi-item merge-into-one-turn, immediate image-save, unqueue cancel +
idempotent-no-op, the `MAX_QUEUE_PER_SESSION` cap, `sessionSummary`/`resync` carrying the queue,
key-retry-vs-drain precedence, and the `justDrained`/`_closeWhenIdle` race); rewrote
`lib/localRemoteUnification.integration.test.mjs`'s one test end-to-end for the new
queued→queueDrained→turn sequence across both sinks; rewrote `lib/pactOutboxBackup.test.mjs` to pin
the retirement and the new wiring instead of the old local-backup behavior. Full suite: 2529 passing.

**Deploy note: this touches BOTH the engine (`lib/workspace.mjs`, `lib/protocol.mjs` — needs
`claudstermind-sessiond` restarted) AND the web (`dashboard/public/app.js` — a page reload picks it
up; no `dashboard/server.mjs` changes were needed, its existing generic `POST /api/workspace/:action`
route already forwards both `prompt` and the new `unqueue` control action unchanged).**

## [2.4.3] - 2026-12-02
### Fixed — follow-up: the expand toggle STILL re-collapsed, with no tap and no scroll at all

*"Still collapses when it shouldnt."* — immediate follow-up after 2.4.2 shipped the touch/scroll fix.
It wasn't enough: the real, bigger cause was elsewhere.

**Root cause:** an ORDINARY catch-up resync — which both Core and Pact do routinely, including every
few seconds via the self-heal timer on an actively-viewed pane/tab — replaces the WHOLE message list
with freshly-built objects straight from the persisted transcript. Those fresh objects carry none of
the previous ones' UI-only state: `_expanded` wasn't even stored anywhere except a closure-local
variable inside the toggle button's own click handler, so every resync silently discarded it,
re-rendering the reply collapsed. No tap needed, no scroll needed — just time passing while the reply
happened to be open.

**Fix, in two parts:**
1. `wsReplyCollapseToggle` now takes the owning message object and persists the choice onto
   `m._expanded` — somewhere that survives past one render's closure — instead of a local variable
   that dies the moment the node is rebuilt.
2. A new shared `wsPreserveExpanded(prevMsgs, incoming)` carries `_expanded` forward across an
   ordinary resync replace (by ordinal position among assistant messages, mirroring the existing
   `pactPreserveElapsed`'s own pattern for the "Thought for …" duration) — wired into BOTH Core's and
   Pact's resync handlers, but deliberately NOT into either workspace's deliberate history-band-jump
   path (jumping to a different window of history is supposed to start fresh).

New tests: `lib/wsPreserveExpanded.test.mjs` (10) plus 3 more in `lib/wsTapSafe.test.mjs` covering the
new `m`-based read/write; `lib/wsReplyCollapse.test.mjs`'s two pre-existing wiring checks updated for
the new call signature. Full suite: 2525 passing.

**Deploy note: web-only (`app.js`) — no engine restart needed, a page reload picks it up.**

## [2.4.2] - 2026-12-02
### Fixed — a long reply's "Show full reply" toggle re-collapsed itself on mobile

*"Bro a compacted output, I keep expanding it on mobile because I want to read it, it collapses back
in and I can't tease it because it keeps collapsing. Can you check and fix it."*

**Root cause, reproduced for real:** a long assistant reply collapses to a fixed height by default
with a "▾ Show full reply" button. That button only ever had a bare `click` listener. Reading a long
collapsed reply means SCROLLING the page past it — and on plain mobile touch handling, a finger that
is panning/scrolling the page and happens to lift off while over the button still synthesizes a
click there, toggling it right back closed the instant you scroll down to read what you just opened.
Confirmed with a DOM-stub test that reproduces the exact gesture (tap to expand, then a scroll whose
release lands on the same button): it re-collapsed every time, exactly as reported.

The SAME class of touch issue (a synthetic click firing a second time after a touchend already
handled the same tap — "ghost-tap double-fire") was already fixed, ad hoc, for several OTHER buttons
in this file, each tagged "README §9" — but as a local closure (`onTap`) living only inside
`viewPactMobile`, never reused elsewhere.

**Fix:** promoted that exact logic into one shared `wsTapSafe(node, fn)` — a tap fires once, cleanly,
on both desktop (plain click) and mobile (a stationary touchend, with `preventDefault()` suppressing
the trailing synthetic click); a touch that moved past a small threshold (a real scroll/drag) falls
through to native scrolling and fires nothing. Wired onto the reply-collapse toggle, and
`viewPactMobile`'s own `onTap` now delegates to this same implementation instead of keeping an
independent copy that could quietly drift.

New tests: `lib/wsTapSafe.test.mjs` (10 — real dispatched touch/click sequences against a minimal
fake DOM, including the exact reported scroll-ends-on-the-button scenario, ghost-tap suppression,
jitter tolerance, and that `viewPactMobile` now reuses the shared helper). Full suite: 2512 passing.

**Deploy note: web-only (`app.js`) — no engine restart needed, a page reload picks it up.**

## [2.4.1] - 2026-12-01
### Fixed — a queued (orange) prompt that survived a reload in the durable outbox was invisible, not lost

*"ive sent a prompt, appearing with orange, then when i reload the website, it looks like this, so
why the fuck has my prompt been deleted? ... i think this is still a fucking bug, innit?"* — a
screenshot showed the orange "queued — sending once this turn finishes" bubble present before a
reload, and gone after one, with the turn still visibly "thinking".

**It hadn't been deleted.** `pactOutboxAbsorbQueues()` already backs a queued message up to durable
`localStorage` before any unload — a reload's own `pagehide` included — specifically so a message
typed right before closing/reloading the tab survives. But the orange bubble is rendered ONLY from
the live, in-memory `t._queue`, which a genuine page reload always wipes to nothing on the way back
in. Nothing ever read the durable backup back INTO `t._queue` on restore — so a message that was
never actually lost sat safely (and correctly) in the outbox while looking, on screen, identical to
one that had been. This was most confusing in exactly the reported case: the turn it's waiting on
was STILL busy after the reload, and `pactOutboxFlush()` deliberately skips a busy tab (so it never
interleaves into a running turn) — meaning nothing even tried to resend it and incidentally reveal it
still existed. The message could have sat invisible indefinitely.

**Fix:** `pactRestoreState()` now rehydrates `t._queue` from the outbox once it knows the real tabs/
keys — any outbox entry belonging to a tab still open reappears as the same orange "queued" bubble,
carrying its original backup id so draining or removing it purges that real backup rather than
writing a redundant new one. Idempotent — won't double-queue an entry a tab's queue already carries.

New tests: `lib/pactOutboxBackup.test.mjs` (+9 — the two new pure helpers executed for real, plus
wiring checks that restore calls the rehydration and that it's idempotent). Full suite: 2502 passing.

**Deploy note: web-only (`app.js`) — no engine restart needed, a page reload picks it up.**

### Investigated — "the Pact master conversation is thinking for almost 60 minutes, is it stuck?"

Checked directly against the live engine: the Master session's own transcript file had not been
written to in over an hour, and — more tellingly — **no running process anywhere on the box was
resuming that session's key** (every other live session has a matching `--resume=<key>` process;
this one had none). That is strong, concrete evidence of a genuinely orphaned turn, not legitimate
silent "deep work" (which the engine deliberately does NOT time out — see the `_runQueryOnce` doc
comment in `lib/claudeSession.mjs`, "a hung SDK turn... reporting BUSY is the honest answer, not a
bug" — that reasoning assumes the stream is still open, which this session's own process list says it
was not). Could not safely pin the exact root cause (no sessiond logs covered the window, and the
multi-key usage/exhaustion state lives only in the running process's memory, not on disk, so it
can't be inspected from outside without risking the live engine). **Recommended fix in the moment:
press the red "Stop" button** — the SAME interrupt path this exact class of hang is designed to be
recovered from — rather than taking any improvised action against a live production session. No
code change shipped for this half; flagged for a follow-up investigation with engine-side logging if
it recurs.

## [2.4.0] - 2026-11-28
### Added — the Pact REPL terminal now shows ambient agent activity, not just manual runs

*"wire the REPL terminal to show Pact/REPL activity as it happens... During a working session the
agent runs, often concurrently: `python3 REPL/tools/_gate.py` (~375s, the full suite, 110
entrypoints), `pact AQP-FULL.repl` / `Stage02_Tester.repl` / etc. (~150s each),
`python3 REPL/tools/_suite_stats.py --gate` (~550s, runs the gate inside itself), one-off throwaway
.repl files. ... From the UI there is NO indication any of it is happening -- the chat just goes
quiet for six minutes. The operator cannot tell a long gate from a stalled agent, and cannot see
which suite is running or how far along it is."*

Implements priorities 1+3 ("most of the value") in full, plus 2 and a light version of 4 — all four
requested pieces, smallest first:

**1. Detect + list.** New `lib/replActivity.mjs#scanReplProcesses` reads `/proc` directly (no native
deps) for any process whose argv matches the request's own four patterns (`pact `, `_gate.py`,
`_suite_stats.py`, `tools/_*.py`), reporting command, cwd, and real elapsed time (derived from
`/proc/[pid]/stat`'s start-ticks + `/proc/stat`'s boot time — correctly handling a `comm` field that
itself contains spaces/parens). Each shows as its own pulsing row in the REPL terminal pane — several
can be listed at once, matching the request's own "several overlap" scenario.

**2. Stream.** The newest `/tmp/*.log` is tailed (capped at 20KB) and shown as the ambient live feed.

**3. Parse the gate's real shape — "the single highest-value piece."** Read the ACTUAL installed
`REPL/tools/_gate.py` (not guessed) to get its exact print format byte-for-byte: the per-file
`secs + - fail entrypoint` table, the `wall NNNs executed N assertions (...)` summary, and the bare
`GATE GREEN` / `GATE FAILED` verdict — plus a SEPARATE early-failure shape
(`GATE FAILED: <reason>`, no table at all, for a pre-flight check that short-circuits before any
entrypoint runs). Both parse into a green/red verdict chip + the full per-file table. The gate also
writes its own fixed-path receipt (`/tmp/.ouronet-gate-receipt.log` — the same constant the real
script uses, specifically so neither it nor this feature has to guess which ad-hoc log redirect was
the gate's), read as the authoritative "last finished run" when nothing fresher is still live. A
`--live` run's OWN streaming format (`[ 42/110] ok 12.3s 45 asserts bar.repl`) is ALSO parsed
separately into an in-flight progress bar + "N/Total · latest file · ⚠ N failing so far" — answering
the "how far along it is" half of the request directly, before any verdict exists.

**4. History (light version).** The tracker keeps the last 5 finished gate results in memory,
shown as a small strip of green/red chips so a failure can be compared against the previous green.

**Caught and fixed two real bugs against LIVE production data on this box, not just synthetic
fixtures** (a gate had just finished while this was being built): a naive "stop at the first log with
rows or a verdict" scan let the gate's OWN receipt file — which also ends in `.log`, so it's one of
the scanned logs too, and always carries a verdict but never a row table — win over the real,
richer table sitting one slot back the instant the receipt was the newer file. Fixed to specifically
prefer any log with an actual row table over a verdict-only match, wherever it sits in the list.

**The manual runner is untouched** — the existing ▶ Run / `.pact-terminal` output, `pactRunRepl`, and
`/api/pact/run` are exactly as they were; the new panel sits ABOVE that output, in the same pane, on
both desktop and mobile (one shared implementation).

New route: `GET /api/pact/repl-activity` (local-only + canRead — read-only observability of this
machine's own `/proc`/`/tmp`, nothing spawned or mutated), polled every 4s while the Pact view is
open; the poll stops on leaving the view (same lifecycle as the existing self-heal timer) rather than
running forever in the background.

New tests: `lib/replActivity.mjs` (+42 — process/log/receipt parsing, both real gate failure shapes,
the `--live` progress format, the history ring, and the two live-data-driven regression tests above,
verified against actual production `/tmp` files during development), `lib/pactActivityPanel.test.mjs`
(+14 — real rendered-DOM behavioral tests via a minimal fake-DOM harness, not just source pinning),
`lib/pactActivityWiring.test.mjs` (+7 — poll lifecycle, both mount points, manual-runner
non-regression). Also caught and fixed a real instance of this codebase's own composited-animations
performance rule (`lib/compositedAnimations.test.mjs`) along the way — the first draft of the process
dot's pulse animated `box-shadow` directly; fixed to the established opacity-on-a-pseudo-element
pattern (`wsWorkPulse`, reused rather than reinvented). Full suite: 2496 passing.

**Deploy note: `lib/replActivity.mjs` + `dashboard/server.mjs` need the engine-adjacent
`claudstermind` service restarted (not `sessiond` — this never touches `lib/workspace.mjs`); `app.js`
+ `styles.css` are web-only, a page reload picks those up.**

## [2.3.5] - 2026-11-26
### Fixed — follow-up: the "whole handoff as one block" fix flattened the entire reply instead of just protecting the one real code snippet

*"he probably wanted to designate that block of text as code. look how its looking now"* — a
screenshot, immediately after 2.3.4 shipped, showed the FULL handoff document rendering as one giant
literal block: every `#` heading, every `**bold**` marker, and the real ```tsx snippet all showing up
as raw, unformatted text with the backtick fences themselves visible.

**2.3.4 found the right BOUNDARIES but the wrong RENDERING.** It correctly identified that a
```markdown-wrapped reply with a same-length nested fence is "one document, read to the end" — but
then rendered that whole document as one opaque, unformatted code box (headed "MARKDOWN" on the Core
side), to protect the one real nested snippet from being mis-split. That over-corrected: the ENTIRE
preamble — headings, bold, bullet lists, the trailing "Verification"/"The ask" sections — lost all its
formatting too, not just the part that needed protecting.

**The actual fix:** a ```markdown/```md fence is the model's own "this whole passage IS markdown"
signal — not "show this verbatim." Both renderers now UNWRAP it instead of boxing it: the fence's
content is run back through the very same markdown pass that renders everything else. That recursion
is what makes the user's actual want fall out for free — the real nested ```tsx snippet, found again
by the same pass, still gets its own proper, distinct, highlighted/copyable code box (exactly what
should "be designated as code"), while the surrounding document renders as normal styled markdown
(real `<h1>`/`<h2>` headings, real `<strong>` bold, real bullet lists) instead of one flattened wall of
text. A depth cap (8) bounds the recursion against a pathological reply; a bare fence with no language
tag (the ORIGINAL 890a6f2 "longer wrapper" case) is untouched — only an explicit markdown/md tag
unwraps.

Verified against the exact production message that triggered both this fix and 2.3.4's (pulled
verbatim off disk): now renders with a real heading, real bold labels, exactly one code block
(containing only the `<ChainedBuilder>` snippet), and the trailing "Verification"/"The ask" sections
as real markdown — not one undifferentiated block.

New tests: `lib/wsRenderMarkdownFence.test.mjs` (new, 4 tests — source-pinned, since Core's renderer is
DOM-producing; the fence-boundary logic it builds on is already covered by real execution in
`lib/wsFindFences.test.mjs`) and 3 tests in `lib/mdMini.test.mjs` rewritten/added to match the corrected
behavior (the earlier 2.3.4 tests asserted the now-replaced "one raw box" shape). Full suite: 2433
passing.

**Deploy note: web-only (`app.js` + `md-mini.js`) — no engine restart needed, a page reload picks it
up.**

## [2.3.4] - 2026-11-26
### Fixed — a "copy the whole handoff as one block" reply could get split into a truncated box plus a bogus mislabeled one

*"i asked for an agent for a copy paste handoff in a copy paste box, but i think the parses stumbled.
look, can you look it up ? and fix it, i think thats an UI issue"* — a screenshot showed a markdown
handoff document rendered as two boxes: a "MARKDOWN" box that cut off mid-document, and a second,
wrongly-labeled "CODE" box containing the REST of the document as plain, un-highlighted prose.

**Root cause, traced to the exact production message** (pulled verbatim off disk — a khronoton-core
package-agent handoff in the Khronoton workspace): the reply wrapped its ENTIRE multi-section document
in an outer ` ```markdown ` fence — this codebase's own established shape for "treat my whole reply as
one copyable unit" (the same technique a prior fix, `890a6f2`, made safe when the outer wrapper uses a
LONGER fence than anything nested inside it, e.g. ````` around ```). This reply's one nested code
block (```tsx) used the SAME 3-backtick length as its outer wrapper instead of a longer one.

Two separate renderers share this root cause, each broken differently:
- **Core chat** (`dashboard/public/app.js`'s `wsFindFences`): its close search was an *unanchored*
  scan for "any run of ≥N backticks anywhere forward of the content start" — not a true CommonMark
  close ("a LINE containing nothing but the backticks"). The inner fence's own OPEN line (`` ```tsx ``
  — 3 backticks, same length) satisfied that scan and got mistaken for the outer fence's close,
  truncating the "MARKDOWN" box right there. Everything after — including the real trailing prose —
  got swept into a second, bogus fence starting from the inner block's own close, with no language tag
  (`f.lang || "code"` → the "CODE" label, CSS-uppercased).
- **Pact's `.md` renderer** (`dashboard/public/md-mini.js`): its close search WAS already correctly
  line-anchored, but still took the *first* matching close line — the inner block's own close — ending
  the outer `<pre>` there too. Less visibly broken (no stray mislabeled box, since this renderer never
  attaches block-type headers at all) but just as wrong: the entire preamble lost every heading/bold/
  table it should have rendered, dumped instead as one raw, unformatted code block.

**The fix, in both renderers:** a ` ```markdown `/` ```md ` wrapper whose first candidate close is
preceded by a nested fence-open (one with its own language tag) is recognized as exactly this
same-length-nesting shape — intent is "everything, to the end" — so it now extends to the LAST
matching close in the text instead of the first, swallowing the nested fence and all trailing content
as one coherent block. Scoped tight on purpose: only fires for markdown/md-tagged wrappers that
genuinely nest something, so two ordinary same-length fences of any other language, or two
independent, non-nesting ` ```markdown ` blocks in one reply, still split normally. `wsFindFences`
also picked up the same line-anchoring correctness `md-mini.js` already had, as a byproduct.

New tests: `lib/wsFindFences.test.mjs` (+5 — the verbatim live-report repro, the same-length-nesting
shape in isolation, the markdown/md scoping guard, the nested-open guard, and inline-backtick safety)
and `lib/mdMini.test.mjs` (+3 — the same repro, the lang-scoping guard, the no-nested-open guard). Full
suite: 2428 passing.

**Deploy note: web-only (`app.js` + `md-mini.js`) — no engine restart needed, a page reload picks it
up.**

## [2.3.3] - 2026-11-15
### Fixed — CRITICAL: a stale device's reload/autosave could silently close a Pact conversation another device had open

*"if i have two chats opened on pact workspace, and i reload the page, only the master chat is kept,
the other one is closed, and i think that messes up its flow."*

**Caught live, mid-investigation**: this workspace's own `_ide-state.json` was directly observed going
from 3 chat tabs (Master, Chat 2, Explorer) down to 1 (Master only) between two reads taken about two
minutes apart — no `×` close, no user action in between, matching the report exactly.

**Root cause, confirmed in `lib/pactIdeState.mjs`:** the Pact IDE layout (open files, editor boxes,
and — critically — the chat tab list) lives in ONE file shared across every device/browser-tab
viewing the workspace, written by a blind full-replace `PUT`. Any two clients open at once — one that
just created a second/third chat tab, and an older one (localhost + the remote website, or just a
browser tab that's been sitting open since before the new tabs existed) — will each eventually save
their own view (any keystroke, drag, or periodic resync triggers it). The older client's snapshot
still only has the one tab it has ever known about, and since a `PUT` is a full replace, saving it
overwrites the richer file straight back down to one tab. No "× closed" anywhere in the trail because
nothing was ever deliberately closed — an honest, ordinary save from a client with a smaller, truthful
view of its OWN state did it.

**The fix — a foreign-tab guard, not a lock:** every browser now tracks `PACT_IDE_KNOWN_KEYS` — every
chat-tab key it has ever been shown (seeded on every restore, grown on every tab it creates or
resumes). Every save now sends that set along. `lib/pactIdeState.mjs`'s new `mergeForeignTabs` compares
it against what's already on disk: a tab that exists on disk but is in NEITHER the incoming save NOR
`knownKeys` can only mean "another client made this since I last synced" — it is spliced back onto the
end of the incoming tab list instead of being dropped. A tab the writer DOES know about but has simply
omitted (a real `×` close) is never protected — closing still works exactly as before, because
closing requires having seen the tab first, which puts its key in `knownKeys`. An older client that
hasn't picked up this fix yet (no `knownKeys` field at all) gets the exact pre-fix behaviour — the
guard only arms when a writer explicitly opts in, so a mixed-version rollout can't make real closes
look stuck.

Recovery isn't just a file fix for next reload either: the server's response now reports which tabs it
had to protect, and the browser that almost dropped them (`pactAdoptRecoveredTabs`) adopts them into
its own live view immediately, with a footer toast ("↺ recovered a conversation opened elsewhere:
…") — so the "lost" conversation reappears in the SAME session that almost lost it, not just the next
time someone reloads.

Wired through both write paths that can reach the store: the local dashboard's `PUT /api/pact/ide-state`
(`dashboard/server.mjs`) and the remote website's tunnelled `pactIdeStatePut` command (`agent/agent.mjs`).

New tests: `lib/pactIdeState.test.mjs` (+8 — `mergeForeignTabs` pure-function coverage: foreign-tab
protection, deliberate-close-stays-closed, activeIndex recomputation, true no-op fast path, and
`writeIdeState`'s `opts.knownKeys` wiring end to end) and `lib/pactIdeStateTabRecovery.test.mjs` (new,
6 tests — the frontend wiring: every save carries `knownKeys`, a reported recovery is adopted live,
every tab-creation path marks its key known, restore seeds the known set before arming saves). Full
suite: 2420 passing.

**Deploy note: engine-adjacent — `lib/pactIdeState.mjs` is loaded by both `dashboard/server.mjs` and
`agent/agent.mjs` (the relay bridge), both part of the `claudstermind` service (not `sessiond`).
Restart `claudstermind`; a page reload alone is not enough for this one.**

## [2.3.2] - 2026-11-10
### Fixed — mobile Pact file viewer had no "copy whole file" button (desktop had one)

*"When visualizing a pact file on mobile, I can open it and see it, but I do not have exposed a copy
all code button. I want for example to open it and copy all the code to bring in execute console for
a deploy. I'm missing that button, that copies all the text in clipboard of the whole opened file.
Very important. Can you add it. It exists in desktop view but not on mobile view."* — confirmed with a
screenshot of the phone box view (a `.pact` deploy file open read-only, hamburger menu, "▲ Files (15)"
riser) showing no copy control anywhere.

**Root cause, confirmed in `dashboard/public/app.js`:** the desktop editor box's control-row footer
has a ⧉ "copy the WHOLE file" button (reads `active.content`, so it's the whole file regardless of
scroll position, gated to `.pact`/`.repl`/`.md`). The phone re-layout (`viewPactMobile`'s `boxStage`)
never renders that footer at all — a mobile box view is just the editor body plus the "▲ Files (N)"
riser that opens the per-box file-switcher sheet. There was no path to a whole-file copy short of
switching to desktop.

**Fix:** added a matching ⧉ button, docked beside the files riser in a new `pactm-filebar` row (so
it's reachable without opening the hamburger menu — the exact friction reported), gated the same way
as the desktop button, reading the same `active.content`, using the same
`navigator.clipboard.writeText` + `wsCopyFallback` mechanism and the same ✓/✗-for-1200ms flash
feedback. CSS added in `dashboard/public/styles.css` (`.pactm-filebar`, `.pactm-handle-copy`).

New tests: `lib/pactCopyAllMobile.test.mjs` (3 tests — the button's presence and wiring into the
filebar row, that it's gated by the same `.pact`/`.repl`/`.md` check as the desktop button, and that
it copies the full `active.content` via the same clipboard path and feedback UX). Full suite: 2406
passing.

**Deploy note: web-only (`app.js` + `styles.css`) — no engine restart needed, a page reload picks it
up.**

## [2.3.1] - 2026-11-04
### Fixed — CRITICAL: a real Pact conversation ("Explorer") could silently vanish from the tab list, no close button involved

*"i had an explorer conversation on the pact workspace, it has disappeared from the UI... what the
fuck is going on"* — followed, after the user manually resumed it from History, by the key
clarification: *"the thing is, i never retired it, so thats the bug, someone retired it for me."*

**Confirmed — the user was right, and traced to a real root cause, not user error.** "Retired" in
Pact's history panel isn't a stored flag — it's computed: a chat is "retired" simply by NOT being
one of the currently open tabs. So a tab vanishing from the OPEN list is functionally identical to
"someone closed it," even though nobody clicked ×.

**Root cause, confirmed in `pactChatInit`/`pactRestoreState` (app.js):** opening Pact always wipes
`PACT_CHAT` to a single fresh tab FIRST (`pactChatInit`), then `pactRestoreState()`'s fetch — with
retries, genuinely several seconds on a slow link — corrects it with the real saved tab list.
`PACT_STATE_READY` stays `false` for exactly that window specifically so nothing can persist the
temporary single-tab stub over the real data. **Sending a message is fast enough to land inside that
window** — and the send-dispatch path's own `pactStateFlush()` call, unlike the other two call sites
(`pactChatStop` on leaving the view, the `pagehide`/`visibilitychange` handler), had **no
`PACT_STATE_READY` guard at all**. It flushed the single-fresh-tab stub straight to the server,
silently overwriting a real multi-tab list (Master + Explorer) down to just the one tab the send
happened in — a real conversation, discarded, with no "× closed" anywhere in the trail.

**Two fixes, in `dashboard/public/app.js`:**
1. The send-dispatch flush is now gated the same way the other two already were — closing the actual
   hole.
2. Defense in depth on the READ side too: a brand-new tab that gets created AND genuinely sent a
   message during the restore window is now tracked separately and re-appended if the server's
   (older) answer doesn't yet know about it — so even a different timing of the same race can no
   longer discard real, sent work.

New tests: `lib/pactDraftRestoreRace.test.mjs` (+3 — the specific fixed call site, a blanket
invariant that EVERY `pactStateFlush()` call site must be `PACT_STATE_READY`-gated so this exact class
of regression can't quietly reappear at a fourth call site later, and the new-tab preservation logic
with correct before/after ordering). Full suite: 2403 passing.

**Deploy note: web-only (`app.js`) — no engine restart needed, a page reload picks it up.**

## [2.3.0] - 2026-11-04
### Added — the real, committed knowledge-ingestion engine (and a real bug it caught)

*"so thats what i means as the ingestion engine that distill existing conversation into exocortex
knowledge base or something."*

A prior session piloted this exact idea LIVE against two real workspaces (Mnemosyne, Khronoton —
$3.5741 total, 212 facts/decisions extracted, using the real Claude Agent SDK and the real OAuth
token) — but the script that did it was never committed. Traced the actual transcript (read directly
off disk, `Claudstermind@exocortex`'s own conversation) to confirm the exact mechanics and numbers,
then rebuilt it as real, tested, reusable code.

**New `lib/knowledgeIngest.mjs`** reads a workspace's already-archived conversation history (from
`lib/conversationFts.mjs`'s `segment_rows` — the same index "Total recall" already builds), chunks
it (200 rows/chunk, matching the original pilot), and calls Claude once per chunk (summary-only, no
tools, same posture as the existing `lib/distill.mjs`) asking for strict-JSON facts/decisions, each
one CITING which single row it came from. That citation resolves back to the row's REAL
`conversationId`/`turnKind`/`turnNumber`/`at` — genuine per-item provenance, not a chunk-level
guess, satisfying `lib/provenance.mjs`'s "never store without real provenance" contract properly. A
citation that doesn't match anything in the chunk falls back to the chunk's last row rather than
being dropped outright.

**New `scripts/ingest-knowledge.mjs --repo <repo> [--confirm]`** — dry-run by default (shows row/
chunk counts and a cost estimate from the pilot's own measured rate; changes nothing), requires
`--confirm` to actually spend money, reports live per-chunk progress and real cost as it runs.

**A real bug surfaced testing this against production data, not synthetic fixtures**: the very first
real dry-run (`Mnemosyne@main`) reported **zero** archived rows — despite a real archived segment
sitting on disk. Root cause: the FTS mirror (`segment_rows`) that recall search is built from only
gets populated lazily, as a side effect of an actual search (`recallByQuery` calls the sync step
internally) — a workspace with archived history that was never SEARCHED even once had a segment file
on disk and an index entry, but an empty `segment_rows` table. Fixed by exporting that sync step
(`conversationArchive.mjs#syncArchiveIntoFts`, previously private) and calling it explicitly before
reading — `readWorkspaceRows` now self-heals a stale FTS mirror instead of silently reading nothing.
This bug would have affected "Total recall" too, for any workspace in the same state, independent of
this new feature.

Verified end to end against this machine's real data (dry-run only, no money spent): Mnemosyne 911
rows/5 chunks/~$1.24, Khronoton 803 rows/5 chunks/~$1.10, StoaExplorer 4,450 rows/23 chunks/~$6.07,
OuronetUI 2,206 rows/12 chunks/~$3.01.

New tests: `lib/knowledgeIngest.test.mjs` (13 — every pure function, plus `runKnowledgeIngest` against
a mock SDK verified by reading the REAL writes back out of a real knowledge store: correct chunking,
correct provenance resolution including the hallucinated-citation fallback, cost accumulation across
chunks, live progress reporting, and a mid-run chunk failure that doesn't kill the rest of the batch).
Full suite: 2400 passing.

**Deploy note: `lib/`-touching (new modules + the `conversationArchive.mjs` export) but nothing the
live engine calls automatically — no restart needed to use the CLI script.**

## [2.2.0] - 2026-11-03
### Added — the Exocortex tab: a real monitoring dashboard for the knowledge store, skills/agents, code graph, and recall search

*"i need a sort of dashboard of the exocortex replacing the Brain Tab, which now becomes exocortex,
which has as subtabs, all the needed pages, that are needed to visualise and get feedback from all
of its subsystems [...] otherwise it is a feedbackless functionality of the system, i would have no
way of knowing if it works as intended or if it works at all."*

Correct diagnosis. The exocortex merge (2.1.0) shipped a knowledge store, a skill/agent lifecycle,
a recall search index, and a code graph — all tested, all wired into the live engine — with **zero
way to see any of it from the dashboard**. The previous Brain tab (`brain-sync`'s cross-repo context
+ the older `_distilled.md` learning loop) is a DIFFERENT, older system; none of its UI touched the
new stores at all.

**The main nav "Brain" entry is now "Exocortex"**, with six sub-tabs (same `subs:` pattern this
dashboard already uses for Map/Pipeline/Workspace):
- **Overview** — aggregate totals (facts, decisions, approved skills/agents, stale/decayed count,
  recall-indexed rows) across every repo with exocortex data, plus a per-repo table sorted by most
  recently active, so one repo going quiet is visible at a glance.
- **Knowledge base** — every fact and decision a repo has accumulated, newest first, each one
  showing exactly which conversation/turn it came from.
- **Skills & agents** — the propose → pending → approve/reject lifecycle, visibly, with decay
  status; click a row to see its actual run ledger (the success/failure history `decayStatus` is
  computed from).
- **Code graph** — the viewer link (moved here from the old Brain card) plus the
  `scripts/graph-index.mjs` instructions.
- **Recall search** — a live tester for the FTS5 index: type a query, see exactly what "you already
  solved this" would surface.
- **Memory** — the original Brain tab's content (`brain-sync` + the Learning-loop distill panel),
  unchanged, just relocated as a sibling rather than removed.

**New `lib/exocortexStatus.mjs`** is the aggregation layer underneath all of this: every exocortex
store (knowledge/skills/FTS) lives PER WORKSPACE (one SQLite file per `<repo>@<worktree>[#slot]`,
`lib/storage.mjs`'s own layout) — there is no single global database, so "what does the exocortex
know across my whole multi-repo workspace" only exists if something walks every workspace directory
and adds it up. Read-only and best-effort throughout: a missing/corrupt store for one workspace
degrades to zeros for it, never throws, never blocks the others — a monitoring dashboard must never
itself become a new way for the engine to look broken. New `/api/exocortex/*` routes
(`dashboard/server.mjs`, local-only — same as `/api/distill`, since these read raw SQLite files off
the work machine's own disk with no relay-side snapshot).

**Verified against this machine's real data, not just synthetic fixtures**: a scratch server
instance against the actual `.claude/workspace` tree reports 417 facts and 44 decisions across 18
repos — the exact corpus from the earlier "feeding system" pilot conversation, now actually visible.

New tests: `lib/exocortexStatus.test.mjs` (9 — every aggregation function, writing through the REAL
store functions — `addFact`/`addDecision`/`proposeSkill`/`upsertRow` — into real temp SQLite files,
not hand-rolled fixtures). Full suite: 2387 passing.

**Deploy note: this touches BOTH `dashboard/server.mjs` (new API routes) and `dashboard/public/app.js`
(new tab) — needs the DASHBOARD service restarted (`claudstermind.service`), not the engine
(`claudstermind-sessiond` — that one's untouched by this release).**

## [2.1.4] - 2026-11-03
### Fixed — a queued message typed in one conv-slot tab could be sent into a DIFFERENT one after a tab switch

*"also i had this text here, sitting as orange text [...] and then i switched to the other tab,
exocortex, and then those orange bubbles were suddenly there as well, and were applied there, so
this jumping between tab must also be a bug that needs fixing."*

**Root cause, confirmed in `wsSwitchConvSlot` (app.js):** Core's multi-chat conv-slots already
isolate a pane's transcript (`p._slotTx`) and draft (`p._slotDraft`) per tab on every switch — but
the QUEUE (`p._queue`, the orange "queued — sending when this turn finishes" bubbles, for a message
typed while that conversation was busy) was never added to that isolation. It stayed pane-level, so
a message queued because Master was busy survived a switch to another tab sitting right there in
`p._queue` — and since drain-time sending reads the PANE's CURRENT repo/worktree/sessionKey, not
whatever it was when the message was typed, the queued message fired into whichever conversation
happened to be active once the original turn finished, not the one it was actually meant for.

**Fix:** `p._queue` is now stashed and restored per slot exactly like `_slotTx`/`_slotDraft` —
leaving a tab stashes its queue under that slot number; arriving at a tab restores (or clears)
`p._queue` for THAT slot, routed through the existing `wsQueueSet` setter so the "queue changes in
exactly one place" invariant (`lib/mobileCockpitWiring.test.mjs`, from the original 1.16.4 queue-
durability fix) still holds. `wsQueueSave`/`wsQueueRestore` (the `localStorage` persistence used to
survive a view switch/reload) are now slot-aware too — with backward-compat for a pre-fix save's old
flat-array shape, read back as that pane's slot 0 rather than silently dropped. A new
`wsQueueClearAll(p)` wipes every slot's stash at the three sites where the pane's WHOLE identity
changes (repo pick, × clear-pane, mobile repo picker) — deliberately NOT used by the ordinary
per-turn drain or a single-slot worktree change, either of which would otherwise cross-wipe every
OTHER tab's legitimately queued message. Closing a tab (×) now also drops that slot's stashed queue,
so a later-reused slot number can't resurrect a closed tab's stale one.

New tests: `lib/convSlotQueueIsolation.test.mjs` (6 — the stash/restore wiring, slot-aware
save/restore with backward compat, the clear-all vs. single-slot vs. ordinary-drain distinction,
tab-close cleanup). Full suite: 2378 passing.

**Deploy note: web-only (`app.js`) — no engine restart needed.**

## [2.1.3] - 2026-11-03
### Added — the exocortex code graph is now actually reachable, and actually has data to show

*"i dont see the exocortex tab which the other agent said has built me near the brain tab or under
it. so where is it? i wanted to see how the new exocortex and graphs work."*

**Correct observation — there was no tab.** The code graph feature (Ch.3.1–3.5: extraction, graph
assembly, incremental re-indexing, a vis-network viewer) was fully built and tested, but shipped as
`dashboard/public/graph.html` — a standalone static page with ZERO link to it from anywhere in the
main dashboard. No nav entry, no card, nothing under Brain or anywhere else. It only existed if you
already knew the exact URL.

**Two gaps, not one:**
1. **Discoverability** — added a card to the Brain tab ("🕸 Exocortex code graph", linking to
   `/graph.html`), exactly where the user expected it.
2. **Data** — even with a link, the page had nothing to show: `graph.html` only ever reads a
   `graph.json` file, and nothing in the codebase produced one for a REAL repo.
   `scripts/graph-smoke.mjs` (the only thing that fed the viewer any data at all) is a headless-
   browser render check against a hardcoded 4-node fixture — its job is confirming the viewer
   renders, not producing real data. The actual "walk a repo, extract every file, assemble one
   graph" step — the thing that makes this feature usable at all — never existed.

New: `scripts/graph-index.mjs <repoPath> [outputPath]` — walks a repo's `.js`/`.jsx`/`.mjs`/`.ts`/
`.tsx` files, extracts each with the existing `lib/codeGraphExtract.mjs`, assembles one graph with
`lib/codeGraph.mjs#buildGraph` (built for exactly this — idempotent per node id, designed to merge
many files' batches), and writes the node-link JSON `graph.html` already knows how to read.
Defaults to `dashboard/public/graph.json`, so the page's own default fetch picks it up with no
`?src=` needed.

Run for real against this repo's own `lib/` (256 files): 1,393 nodes, 3,280 links, zero extraction
failures — written to `dashboard/public/graph.json` now, so the new Brain card has real data to show
immediately, not an empty page. `graph.json` is generated, derived data (goes stale the moment
`lib/` changes, no auto-regenerate hook yet) — gitignored, same as the existing `dashboard/data/*.json`
runtime files, not committed.

**Deploy note: web-only (`app.js`) plus a new script — no engine restart needed.** The graph.json
written on this box is local to it; running the indexer elsewhere needs its own `node
scripts/graph-index.mjs <repoPath>` pass.

## [2.1.2] - 2026-11-03
### Fixed — CRITICAL, round three: an EXTERNAL service's own rate-limit error was still false-triggering key failover

*"it happened again, i had to restart it. to make this prompt work. what the fuck happened?"* —
confirmed the 2.1.1 fix WAS already running (the process restarted after the fix was committed), so this
was a genuinely new leak, not a stale process.

**Root cause:** `ev.errors` (the SDK's own structured error list on a `result` event) was still matched
with the old loose `SDK_LIMIT_RE` — reasoned, at the time, that this text is "SDK diagnostic, not
conversation" and therefore safe. That reasoning missed one thing: `errors` is populated whenever the
SDK flags the WHOLE TURN `is_error`, which can happen for reasons that have nothing to do with Claude's
own account — this user's work is blockchain/RPC-heavy, and a tool call hitting an external chain RPC
endpoint's OWN "429 Too Many Requests" / "rate limit exceeded" is completely ordinary there. That text
landing in `ev.errors` matched the same generic `rate.?limit|429|too many requests` pattern that was
already too loose for conversational text in rounds one and two — just reached through the one
remaining field that still trusted generic terms on their own.

**Fix, in `lib/workspace.mjs`:** `SDK_LIMIT_RE` now requires either an Anthropic API error-TYPE token
(`rate_limit_error`, `overloaded_error` — the literal `error.type` values Anthropic's own API returns,
which an unrelated service's error body would not happen to contain) or a generic term appearing near
the word "anthropic" — never a bare generic term alone. Three rounds of this bug, three different
fields (`ev.text` → `resultText` → `ev.errors`), same underlying lesson: no field reachable by arbitrary
tool/API output can be trusted with loose keyword matching, no matter how "structured" it looks on paper.

New tests pin: an external RPC's own 429 text in `ev.errors` does NOT false-trigger (the exact reported
shape); the real Anthropic error-type tokens alone still DO trigger, confirming detection wasn't
weakened. Existing tests using generic placeholder error text updated to realistic Anthropic-sourced
wording. Full suite: 2372 passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart, urgently.**

## [2.1.1] - 2026-11-03
### Fixed — CRITICAL, round two: `resultText` was STILL false-triggering key failover after the 1.22.6 fix

*"why do i got the message that claude code key is limited? there is no 5 hours limit any more on the
max plan! what the fuck is going on?"* — on an Ultra plan, 22% weekly usage (nowhere near exhausted, no
session limit even shown anymore), the circuit breaker still refused to send: "Every configured Claude
key is currently rate-limited. The soonest resets 1:18 PM."

**Root cause: 1.22.6 only closed half the hole.** It tightened the match against `ev.text` (an
`assistant` event's reply) but left `ev.resultText` — the SDK's own `result` field on a `result` event —
bundled into the OLD loose `SDK_LIMIT_RE` check, on the assumption that it's structured SDK diagnostic
text, not conversation. It is not: `result.result` carries the turn's own final output text, including
on a completely successful turn — the exact same free-form content `ev.text` carries, just reachable
through a different field. The visible conversation (a blockchain chained-transaction/TTL discussion)
contained the ordinary sentence *"Serial was the conservative default against rate-limiting"* — which
`resultText` picked up, and the loose `rate.?limit` pattern matched "rate-limiting" inside it, marking a
perfectly healthy key exhausted for a full hour (hence "resets 1:18 PM" on an account with no actual
limit anywhere near hit).

**Fix, in `lib/workspace.mjs`:** `resultText` now goes through the SAME tight, short-reply-only check as
`ev.text` (`looksLikeUsageLimitNotice`) instead of the loose `SDK_LIMIT_RE`. Only `ev.errors` (the SDK's
own structured error list) and a genuine thrown exception's `.message` — text the SDK ACTUALLY generates
itself, never conversation — still get the broader match.

New tests pin: a successful turn whose `resultText` mentions "rate-limiting" as an ordinary technical
term does not false-trigger (the exact reported shape); a genuine structured SDK error in `ev.errors`
still does trigger, confirming the real detection path wasn't weakened. Full suite: 2091 passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart, urgently.**

## [2.1.0] - 2026-10-30

Merges two lines that diverged from the same point (`main` at the old `1.20.0`): the exocortex
release below (`2.0.0` — persistent memory, code perception, a self-improving skill layer) and
the parallel engine/Pact hardening line below that (`1.20.1` → `1.22.7` — seamless multi-key
OAuth failover, several live-incident fixes, and a run of Pact UX work), both already shipped
on their own branches. This entry is the merge itself; the two headings below it are the real,
unedited history of what each branch actually released.

## [2.0.0] - 2026-10-30

The exocortex work (branch `exocortex`, merged to `main` as this release). Accumulated under
`[Unreleased]` for the whole branch — one bump, right here, at the merge, per
`docs/work/exocortex/HANDOFF.md`. `docs/work/exocortex/plan.md` has the full task-by-task build
log; `docs/EXOCORTEX-README.md` has the user-facing capability summary. Every entry below landed
on this branch; nothing here shipped incrementally as its own version.

### Added — Ch.1.2b: tier (a) remediation for the tracked-data leak
`.gitignore` gained `/brain/`, `/meta/`, `dashboard/data/map.json`, per the 1.2a audit
(`docs/work/exocortex/secrets-audit.md`). Verified with a real `git check-ignore` probe: a *new*
file under `brain/`/`meta/` is now correctly ignored. The 110 files already tracked before this
line existed are **not** affected — `.gitignore` has no retroactive effect on tracked paths — so
this is explicitly tier (a) only. Tiers (b) (`git rm --cached`) and (c) (history rewrite) stay an
explicit owner decision, not actioned here; see `docs/work/exocortex/plan.md` 1.2b.

### Added — Ch.2.0: conversation recall is now SQLite FTS5, not a linear scan
`lib/conversationArchive.mjs`'s `recallByQuery` no longer does a `text.toLowerCase().includes(...)`
scan over every row of every archived segment. It now replays `_segments/*.jsonl` into a disposable
SQLite FTS5 index (new `lib/conversationFts.mjs`, `node:sqlite` — zero new dependencies) and ranks
hits by BM25 instead of newest-segment-first. Same function signature; the raw JSONL stays the
source of truth, the `.sqlite3` file is rebuildable and never the thing being protected.

Copied from Hermes exactly (verified against its own source, not just its README): the
incremental-rebuild guard — two `state_meta` keys (`fts_rebuild_high_water` / `fts_rebuild_progress`),
a row indexed iff `id <= P OR id > H`, every INSERT/DELETE trigger on the content table gated by
that same predicate. Confirmed empirically why this isn't decorative: an external-content FTS5
table does not reject a duplicate-rowid write the way a self-contained one does, and firing a
`'delete'` for a rowid that was never indexed corrupts the index outright (observed: "database disk
image is malformed" on the very next read, on this machine's SQLite 3.46.1). Falls back to the
original linear scan if the FTS5 capability probe fails, so a degraded SQLite build degrades
ranking, not correctness.

`lib/conversationFts.mjs` is deliberately generic (no knowledge of segments/JSONL) — Ch.2.1's
durable knowledge store is expected to reuse the same engine rather than grow a second SQLite setup.

### Added — Ch.2.1: durable knowledge store, provenance mandatory on every entry
New `lib/knowledgeStore.mjs`: `facts` (facts + conventions, discriminated by `kind`) and
`decisions` (ECC's shape — `title, rationale, alternatives CHECK(json_valid), supersedes FK →
decisions(id), status`, per `docs/work/exocortex/HANDOFF.md`) with a REAL foreign key on
`supersedes` (`PRAGMA foreign_keys = ON` per connection) — a decision naming a `supersedes` id
that doesn't exist is rejected, not silently stored. Deliberately stops at "the FK is valid and
recorded": flipping the superseded row's own status, and excluding it from "current" queries, is
Ch.2.4's job.

Reuses `lib/conversationFts.mjs` as the engine — a new `openDatabaseFile(dbPath, schemaSql)` export
extracted from its `openDb`, generic over any schema and deliberately NOT gated on FTS5 support
(this store's schema is plain relational; only a caller whose schema declares a virtual table
should probe first). `conversationFts.mjs`'s own `openDb` is now a thin wrapper over the same call.

**Provenance is mandatory, not advisory**: every write requires `conversationId` + `turnKind` +
`turnNumber`, validated in JS before touching SQL and enforced `NOT NULL` in the schema as defense
in depth — a bypass of this module's own functions still can't create an orphaned entry. `at`
(the source turn's epoch-ms timestamp) is carried forward when available but stays nullable.

`resolveText(archiveBaseDir, factOrDecisionRow)` recovers the ORIGINAL turn text a fact/decision
was recorded from, via `conversationArchive.recallByNumber` — deliberately decoupled from
workspace resolution (`archiveBaseDir` is the caller's job to resolve, same as `workspace.mjs`'s
own `_archiveBaseFor` pattern), so this module has zero coupling to how a conversationId maps to
an archive directory.

Small additive change riding along: `recallByQuery`'s return shape now carries `at` (already on
every row; only `recallByNumber` exposed it before, indirectly, via its raw `row` passthrough) —
needed so a fact's provenance can show "when was this said" without a second lookup. Verified
against the real install before trusting the premise: every row across 13 archived segments + 25
live transcript files already carries `at` (has since `c06dbad`, one of the earliest commits) —
so the nullable column is defensive design, not a migration for a gap that actually exists.

16 new tests (13 `lib/knowledgeStore.test.mjs` + 3 `openDatabaseFile` + 2 `at` round-trip in
`lib/conversationArchive.test.mjs`). Full suite 1974/1974 green.

### Added — Ch.2.2a: skill crystallisation storage, with the `approve` verb ECC never built
New `lib/skillStore.mjs`: `skills` (the candidate + its state machine) and `skill_versions`
(ECC's audit-ledger shape — `skill_id, version, content_hash, amendment_reason, promoted_at,
rolled_back_at`, per HANDOFF) with a real FK from versions to skills. PROPOSE-ONLY per D6:
`proposeSkill` gates on the D6 skill-candidate threshold (cluster ≥2 observations, exported as
`SKILL_CLUSTER_THRESHOLD` — a tunable constant, not architecture) and always lands in `pending`,
never auto-approved.

The verb ECC's own docs admit it never built: `approveSkill`/`rejectSkill` are a genuine state
transition (`pending → approved | rejected`), one-way FROM `pending` only — an already-decided
skill can't be silently re-decided. `rejectSkill` REQUIRES a non-blank reason (`approveSkill`'s is
optional); both write to the audit ledger (`decidedAt`/`decisionReason` on the skill,
`promotedAt` on the version, on approve only). `rollbackSkill` restores an earlier
`content_hash` by APPENDING a new version that copies the target's content — it never rewrites or
deletes a prior version, so the full history stays inspectable.

Extracted `lib/provenance.mjs` out of Ch.2.1's `knowledgeStore.mjs` in the process — the
provenance validation contract is now defined once and shared by both stores (and available to
whatever else stamps provenance next), rather than risking two copies drifting apart.

**Deliberately scoped down from the full 2.2** (see `docs/work/exocortex/plan.md` 2.2a/2.2b/2.2c):
this is the storage + approve-verb layer only. `proposeSkill` takes an already-computed
`observationCount` — it does not itself watch conversations for repeated work or spawn Hermes's
background review subagent; that detector is tracked as a separate follow-up (2.2b) rather than
built now, matching the "smallest useful slice" pattern already used for 2.0/2.1. D6's other
threshold (the **agent**-candidate one: ≥3 instincts, ≥0.75 avg confidence) is a different
candidate type and is out of scope for a task named "skill crystallisation" — tracked as 2.2c.

19 new tests (14 `lib/skillStore.test.mjs` + 5 `lib/provenance.test.mjs`). Full suite 1993/1993
green.

### Added — Ch.2.2b/2.2c: the nudge/detector, for both skill and agent candidates
New `lib/skillNudge.mjs`, sitting above `lib/skillStore.mjs` (same split as `lib/retrieval.mjs`
above `lib/knowledgeStore.mjs`). Resolves 2.2a's deferred "observation" question: its own table
(`skill_observations`, new in `skillStore.mjs`) rather than overloading `facts` with
`kind:'observation'` — clustering needs a `clusterKey` column `facts` has no slot for.

`nudgeSkill(db, opts, draft)` records an observation on every call, counts them per `clusterKey`,
and calls `proposeSkill` once the count crosses `SKILL_CLUSTER_THRESHOLD` (2) **and** no skill
exists yet for that `skillId`; every later nudge of the same cluster finds the skill already
exists and calls `amendSkill` instead — the branch is keyed off `getSkill` existing, not a
separate "already proposed" flag, so double-proposing the same cluster is structurally
impossible, not just discouraged by convention.

The background-review-subagent hookup (Hermes's shape, per HANDOFF): an **optional** injected
async `draft(ctx)` callback, invoked ONLY when a propose/amend is actually about to happen — never
on a below-threshold nudge, so a subagent is never spun up before the pattern is real. Same
decoupling `lib/wrapHandoff.mjs`'s `generateHandoff` already uses for "which model" — a rejecting
or empty-returning draft degrades to `action: "no-content"`, never throws. If `opts.content` is
already supplied, `draft` is never called at all.

`nudgeAgent(db, opts, draft)` is 2.2c, built alongside 2.2b once its clustering shape turned out
to generalize directly: D6's separate agent-candidate gate (≥3 "instincts" AND ≥0.75 average
confidence — a count-AND-average gate, genuinely different from a count-alone gate, so a parallel
function rather than a forced-generic one, same judgment call as Ch.2.4's two distinct decay
mechanisms). New `agent_instincts` table (a `confidence REAL NOT NULL` column most observation
rows would leave null). Agent candidates share the exact same `skills`/`skill_versions` state
machine as skill candidates via a new `skills.kind` column (`'skill'`|`'agent'`, default
`'skill'`) rather than duplicating approve/reject/version/decay for a "different candidate type."
`proposeSkill`/`listSkills` both gained `kind` support.

14 new tests `lib/skillNudge.test.mjs` (9 `nudgeSkill` + 5 `nudgeAgent`) covering: below-threshold
produces no proposal; crossing produces exactly one even replayed across many nudges; a second
observation of an already-proposed cluster amends, never double-proposes; the draft callback
fires only on propose/amend and never below threshold; explicit content bypasses draft entirely;
nudgeAgent's below-count and at-count-but-below-average cases both correctly produce no proposal.
Plus 20 new tests in `lib/skillStore.test.mjs` for the new storage primitives (`recordObservation`/
`countObservations`/`listObservations`/`recordInstinct`/`instinctStats`/`listInstincts`) and the
`kind` column. Full suite 2113/2113 green.

### Added — Ch.2.3a: retrieval into the agent's context — ECC's relevance ranking + SessionStart budgeting
New `lib/retrieval.mjs`, reimplemented (not translated 1:1) from ECC's actual source, read
directly rather than worked from the HANDOFF summary alone: `scripts/lib/instinct-relevance.js`
(the additive relevance-boost math — **+0.25** project-scope, **+0.20** stack-match, both copied
exactly) and `scripts/hooks/session-start.js`'s `summarizeActiveInstincts` +
`limitSessionStartContext` (the actual filter → score → sort → cap(6) → format → truncate(8000
chars) pipeline). Reading the real source mattered: "8000-char budget" turned out to mean one
hard slice-truncation of the whole assembled block, not a per-item bin-packing algorithm — the
wrong mental model would have under-filled the budget on every single call.

Also reimplemented ECC's documented observation→confidence table from `observer.md` as a
standalone pure function, `confidenceFromObservationCount` (1-2 obs → 0.3, 3-5 → 0.5, 6-10 → 0.7,
11+ → 0.85) — something has to produce a `confidence` for facts to rank by. To give it something
to score, `lib/knowledgeStore.mjs`'s `facts` table gained `confidence` (nullable REAL — an
out-of-range value degrades to null rather than being silently clamped) and `scope`
(`project`|`global`, defaulting to `project` per ECC's own "safer to be project-specific and
promote later" guidance). `addFact` does not compute confidence itself — that stays in
`lib/retrieval.mjs`, called by whoever has an observation count, keeping storage and scoring
layered without an import cycle between the two modules.

A fact with **null** confidence (2.1's honest "nothing has scored this yet" default) never clears
the floor — tested as its own path, distinct from "confidence too low." When no stack keywords
match anything, ranking degrades to confidence(+project-boost)-only rather than returning
nothing — a real, tested code path via `retrieveForContext` end-to-end over an actual store, not
a unit-level hypothetical.

**Deliberately split off, same pattern as 2.2a/2.2b:** this ships the ranking/budgeting module
only. Nothing calls `retrieveForContext` from a live session yet — wiring it to fire at task
start, sourcing real `stackKeywords` (ECC's own stack detector has no equivalent here), and
deciding where the knowledge store's `baseDir` lives on a real install (likely blocked on Wave
1's storage abstraction) are tracked as 2.3b rather than guessed at here.

20 new tests (19 `lib/retrieval.test.mjs` + 1 more in `lib/knowledgeStore.test.mjs` for the new
columns). Full suite 2013/2013 green.

### Added — Ch.2.3b: the prior-art check is live — "you already solved this"
New `lib/priorArt.mjs`: `buildPriorArtContext({ transcriptDir, workspaceId, query })` composes
Ch.2.0's `recallByQuery` (conversational recall, across the WHOLE workspace's archive — any
sibling conversation in the same repo counts as prior art) with Ch.2.3a's `retrieveForContext`
(durable knowledge), and is now actually wired into `lib/workspace.mjs`'s `_prompt` — fired at
task start, meaning a genuinely brand-new session's first prompt (gated on `!resumeId`; a resumed
conversation already carries its own context, so checking again would just be noise).

Resolves 2.3a's deferred questions: `stackKeywords` stays deliberately unpassed (no live
project-stack detector exists; the project-scope boost still fires, the stack-match boost just
never does — the same scope line 2.3a drew, not re-litigated here), and the knowledge store's
`baseDir` for a real install resolves via Ch.1.1's `workspaceDir(transcriptDir, workspaceId)` —
exactly the Wave-1 dependency this task was blocked on.

Deliberately SURFACES rather than injects: a `priorArt` event is emitted for a human to see, the
actual prompt text sent to the model is never rewritten — same "propose, don't auto-adopt" spirit
running through D6/Ch.2.2/Ch.2.5. Rendering the event in the UI stays a `dashboard/public/app.js`
concern for a later pass (same boundary 2.5b draws for the handoff UI). The call site in `_prompt`
is wrapped in `try/catch`: a failure here can never skip or alter the real prompt, and
`buildPriorArtContext` itself never throws, returning `null` — not an empty string — when there
is nothing to show, so a brand-new workspace never emits a vacuous event.

8 new tests (6 `lib/priorArt.test.mjs` + 2 integration tests in `lib/workspace.test.mjs` proving
the real wiring end-to-end: a seeded fact produces exactly one `priorArt` event on a workspace's
first prompt, an empty workspace produces none). Full suite 2121/2121 green.

### Added — Ch.2.4: decay + conflict handling
`decisions.supersedes` now actually DOES something: `addDecision` wraps the insert and the
superseded row's demotion (`status → 'superseded'`, `supersededAt` stamped) in one transaction —
`BEGIN`/`COMMIT`, `ROLLBACK` on any failure — so there is never a window where both the old and
new decision read as active. This is exactly the cascade 2.1 deliberately left stubbed
("stores the FK only; 2.4 owns the demotion behavior"). `listDecisions` excludes `'superseded'`
by default; `includeSuperseded: true` still finds it, and `getDecision` never filters — nothing
is deleted.

Decay gets two mechanisms, matched to what each thing actually is:
- **Skills** (things that run) get ECC's measured signal: new `skill_runs` table
  (`outcome, failureReason, tokensUsed, durationMs, userFeedback` — the shape HANDOFF names) and
  `recordSkillRun`. A NEW `decayStatus` column on `skills` (`fresh`|`stale`) is kept deliberately
  separate from the editorial `status` (pending/approved/rejected) — an approved skill can go
  stale from bad performance without its approval history changing, and vice versa. Constants,
  all tunable ("start simple" per the plan): last **5** runs considered, need at least **3**
  before judging anything (one bad run on first use must not flag a skill stale), stale below a
  **50%** success rate. `recordSkillRun` recomputes `decayStatus` on every call — not a one-way
  ratchet; a skill that recovers comes back to `fresh` on its own, tested explicitly.
- **Facts** (things that are consulted, not executed) have no "run" to measure, so they get an
  explicit, reversible verb pair instead: `demoteFact`/`refreshFact`, mirroring skills' own
  approve/reject shape rather than inventing a parallel measured signal for something that isn't
  executed.

Both `listFacts` and `listSkills` exclude their respective stale state by default
(`includeStale` opts in) — same "not silently kept authoritative" pattern as the decisions
change above. This also keeps a stale fact out of `lib/retrieval.mjs`'s `retrieveForContext` for
free, since it lists through the same `listFacts`.

13 new tests (3 `lib/knowledgeStore.test.mjs` + 10 `lib/skillStore.test.mjs`). Full suite
2026/2026 green.

### Added — Ch.2.5a: wrap handoff quality — generation/caching/freshness logic
New `lib/wrapHandoff.mjs`, addressing the gap named in HANDOFF: `buildSeedText`'s mechanical
summary (first line of each archived prompt) was a deliberate no-stall choice for when a human
watched every wrap. Auto-continue now runs unattended, so a wrap mid-sweep hands a fresh window a
list of prompt *titles* — what was asked, never what was decided — with nobody there to notice.

The fix keeps the no-stall property structurally rather than by convention: `generateHandoff`
(which produces the real handoff — decisions, current state, open threads, where to recall from)
takes an INJECTED async `generate(prompt)` callback and is meant to run early, off the roll's
critical path; `resolveHandoff` is the only thing the roll path itself calls, and it never
touches `generate` — it just picks between a cached handoff (if `isHandoffFresh`, i.e. the
conversation hasn't advanced more than `HANDOFF_STALE_AFTER_TURNS` — 50, tunable — turns past
generation) and the mechanical fallback. Three explicit outcomes, not an inferred "else": fresh
cache, stale cache, no cache yet — all tested as their own case.

`buildHandoffPrompt` feeds the model the actual transcript excerpt (via a newly-exported
`conversationRoll.renderRows`, extracted so `buildSeedText` and this share one rendering instead
of two copies drifting apart — same move as `provenance.mjs` in 2.1/2.2a) plus already-recorded
`knowledgeStore` decisions/facts as structured context, so the model doesn't have to re-derive
what's already on record from prose.

Caught and fixed a real bug via `node --check` + the test run, not assumed away:
`buildHandoffPrompt(null)` threw — a `{ ... } = {}` parameter default only guards `undefined`,
not an explicit `null`. Widened to this codebase's own `opts && typeof opts === "object" ? opts :
{}` guard (already used everywhere else this session) and added a regression test for the
null-vs-undefined distinction specifically, since it's an easy class of bug to reintroduce.

**Deliberately not built here** (tracked as 2.5b, same split as 2.2a/2.2b and 2.3a/2.3b): the
live trigger (today entirely client-side, `ChatShell.wrapReadiness`'s 60%-of-context mark), a
real model call site, `lib/workspace.mjs`'s `_performRoll` actually consulting the cache, and the
show-and-edit UI — a human seeing and correcting the generated handoff before it seeds the next
window, matching the "no auto-adoption" spirit running through D6/2.2.

19 new tests (18 `lib/wrapHandoff.test.mjs` + 1 `renderRows` in `lib/conversationRoll.test.mjs`).
Full suite 2045/2045 green.

### Added — Ch.2.5b: the real handoff is wired into a live roll
New `lib/oneShotQuery.mjs`: a minimal, stateless wrapper around the raw Claude Agent SDK `query()`
function (the same one injected as `WorkspaceManager.sdkQuery`) for a single text-in/text-out
call — no tool use (always denied), no permission prompts, no on-disk session file, no
`this.sessions` entry. This is the "which model, which session" decision `generateHandoff`
deliberately left open: reuse the SAME `sdkQuery`/cwd/token the live session already runs under,
rather than any new auth or process-spawn surface.

New `lib/workspace.mjs#_prepareHandoff(sessionKey)`, reachable via a new `"prepareHandoff"` entry
in `WS_CONTROL_ACTIONS` — the server half of the 60%-of-context trigger (the client half, calling
it from `ChatShell.wrapReadiness`'s `manualAt`, is `dashboard/public/app.js` and stays out of
scope here, split off as **2.5c**). Fire-and-forget by construction — it returns immediately, the
draft resolves later and only ever WRITES `s._handoffCache`, guarded by `s._handoffGenerating` so
an overlapping second trigger can't fire a concurrent second draft. `_performRoll` now calls
`resolveHandoff({ cached: s._handoffCache, currentTurns: slice.length, mechanicalSummary })` and
feeds the result into `buildSeedText`'s `summary` field — the archived segment's OWN `summary`
stays the mechanical one unconditionally (out of scope; only what the fresh session is seeded
with changes). The cache is unconditionally cleared after being read, fresh or stale, so a
leftover can never bleed into the next roll's freshness arithmetic.

Caught a real bug via the tests, not by inspection: `lib/conversationWindow.mjs`'s `countTurns()`
returns `{promptOffset, responseOffset}`, not a scalar — the wrong shape for `isHandoffFresh`'s
arithmetic. Both `generateHandoff` and `resolveHandoff` degrade silently (a `Number.isFinite`
guard, not a throw) on a bad `currentTurns`, so this surfaced as "the cache is just never
populated," with nothing in the way of an error — caught only because a test asserted the cache
was actually set, not just that nothing crashed. Fixed by using `slice.length` (the
since-last-roll row count) at both call sites.

12 new tests (8 `lib/oneShotQuery.test.mjs` + 4 folded into the 7 new `lib/workspace.test.mjs`
integration cases: too-light never calls the model; a heavy session gets a real cached handoff
asynchronously, not on the same tick; the in-flight guard suppresses an overlapping second call;
the `"control"` dispatch path reaches `_prepareHandoff`; a FRESH cache seeds the roll verbatim and
is cleared; a STALE cache still falls back to the mechanical summary and is still cleared; no
cache behaves exactly as before). Full suite 2136/2136 green.

### Added — Wave 0.1: image garbage collection (ROADMAP-2.0.md 4.13)
`workspaceStore.saveImage` has written content-addressed blobs to `<workspace>/images/` since it
existed, and nothing ever deleted them: `deleteSession` removed only a conversation's JSONL, so
deleting a chat orphaned its images, and the store grew monotonically forever. New
`lib/imageGc.mjs` fixes it with a reference-counted sweep: an image is dead when no LIVE
transcript row and no ARCHIVED segment row references its hash.

`computeImageGc` is pure (no disk access) and unit-tested without a filesystem; the real reading
and deleting lives in `sweepImages(wsDir)`, which operates on one workspace's own directory,
re-reading every live session `.jsonl` file it currently contains plus its full archive (via a
new `conversationArchive.readAllArchivedRows` export) before deciding what's actually
unreferenced. This is what makes "an image referenced by two sessions sharing a workspace dir
survives deleting one of them" true by construction: the sweep is re-derived from whatever
sessions remain AFTER a delete, never a snapshot taken before it.

**Wired in whole, not split into a build-then-defer-wiring pass** like 2.2/2.3/2.5's modules:
`sweepImages` is called directly from `workspaceStore.deleteSession` (best-effort — a sweep
failure never turns an already-successful delete into a reported one). `workspaceStore.mjs` isn't
one of this branch's contended files, so there was no reason to hold the wiring back.

Caught two real bugs by running the tests rather than trusting the code as written: `computeImageGc(null)`
threw — the same `{ } = {}`-doesn't-guard-an-explicit-`null` class of bug 2.5a's
`buildHandoffPrompt` had, fixed the same way — and a test used a 23-character hash literal that
silently never matched the 24-hex-char filename regex, which made an early version of the
"mixed dead/live/archived" test pass for the wrong reason (there was nothing on disk to get wrong).

15 new tests (13 `lib/imageGc.test.mjs` + 1 `readAllArchivedRows` in
`lib/conversationArchive.test.mjs` + 1 end-to-end case in `lib/workspaceStore.test.mjs` proving
`deleteSession` itself triggers the sweep). Full suite 2060/2060 green.

### Fixed — Wave 0.2: review pass over everything above
Ran `code-review` across the full diff (confirmed via `git log` that every uncommitted file is
the entirety of what's accumulated — the branch's only prior commit was the HANDOFF doc). Its
own multi-agent pass plus deep per-file follow-ups found four real correctness bugs beyond its
top-level summary, each validated against the code before fixing:

- **`conversationFts.mjs`'s `openDatabaseFile` leaked a `DatabaseSync` handle on corrupt-file
  recovery.** Verified empirically: `new Database(path)` succeeds even against a garbage file —
  only the schema `exec()` throws — so the half-open handle from that failed attempt was never
  closed before the file was deleted and reopened. Fixed, and while in there: added a
  `recreateOnCorruption` option and a new shared `openNonDisposableDb` helper. `knowledgeStore.mjs`
  and `skillStore.mjs` had been reusing the FTS index's "corrupt file → wipe it and start fresh"
  recovery policy — correct for a disposable, rebuildable index, **silent permanent data loss**
  for stores that ARE the source of truth. A corrupt `knowledge.sqlite3`/`skills.sqlite3` now
  returns `null` (a surfaced failure, file left on disk for manual recovery) instead of quietly
  becoming an empty store. The same helper also verifies `PRAGMA foreign_keys` actually took
  effect — the two-line `try{}catch{/* best effort */}` version could silently leave
  `decisions.supersedes`/`skill_versions`' FK unenforced with nothing to notice it.
- **`retrieval.mjs`, three bugs:** `rankFacts({ maxItems: 0 })` — a legitimate "give me nothing"
  — silently fell back to the default cap of 6; `matchesStack` never lowercased caller-supplied
  `stackKeywords`, so a real stack detector's `"Go"`/`"TypeScript"` output would never match;
  `computeRelevanceBoost`'s strict `scope === "project"` disagreed with
  `formatFactsForContext`'s "anything that isn't 'global' displays as project" — a fact with a
  malformed/missing `scope` would render `[project NN%]` while silently scoring zero project
  boost. New shared `scopeLabel()` fixes the last one by construction.
- **`conversationFts.mjs`'s `upsertRow`** silently defaulted a missing/non-finite `number` to
  `0`, which — combined with `UNIQUE(conversationId, kind, number)` + `INSERT OR REPLACE` — could
  make two malformed rows for the same `(conversationId, kind)` silently collide and overwrite
  each other. Not reachable via the current sole caller, but the module is explicitly built for
  reuse (Ch.2.1/2.2's stores already reuse its engine); now rejects rather than corrupts.

**Recorded, deliberately not fixed this pass** (cleanup/efficiency, not correctness — the review's
own verdict on the rest of the diff was "unusually careful... no correctness bugs, surviving
findings are cleanup-only"): three independent JSONL-parsing loops that could drift on edge-case
handling, three copies of the same WHERE-clause-building idiom across `listFacts`/
`listDecisions`/`listSkills`, six near-identical transaction-wrapping blocks with no shared
`withTransaction` helper, a duplicated image-filename regex, and no connection pooling
(`recallByQuery`/`knowledgeStore`/`skillStore` each open+exec the full schema DDL per call, and
`deleteSession`'s image sweep re-reads the whole archive per delete) — all explicitly acceptable
at today's scale per the code's own comments, worth revisiting if usage grows. Filed in
`docs/work/exocortex/plan.md` 0.2 rather than dropped.

8 new regression tests pinning the four fixes. Full suite **2068/2068 green**.

**User-acceptance evidence for the image GC (never self-certified):** a READ-ONLY dry run of
`computeImageGc` (the pure half only — the deleting half was never invoked) against the real
install's 13 workspaces with any images: **781 images, 21 (2.7%) would be swept, 760 would
survive.** No workspace showed an implausible "everything would be deleted" result. This is
evidence for the user's own acceptance call, not a substitute for it.

### Found — Wave 1.2a: a clean clone does NOT start empty (audit, not a fix)
`docs/work/exocortex/secrets-audit.md`. HANDOFF's "the only in-repo `.claude/` is a 192-byte
`launch.json`" was correct as far as it checked — the miss was scope: it looked at `.claude/` and
not the repo root. A real `git clone` into a scratch dir (not `.gitignore`-reading — an actual
clone, per house rules) checks out `brain/` (99 files, 792KB — real distilled per-project
knowledge: architecture decisions, commit hashes, treasury/bridge policy for a live cryptocurrency
project) and `meta/` (10 files, 116KB — real org/infra docs), **neither covered by any
`.gitignore` entry**. Same finding, different locations: `dashboard/data/map.json` (tracked, same
business content, missing from the list that already covers its sibling `.json` files) and
`MANIFEST.md` (repo root, real infra paths/hostnames). A related but distinct finding: the
organization's real name is hardcoded into shipped UI copy — `dashboard/public/app.js`'s login
gate literally reads "Access is limited to Ancient Holdings admins" — a Ch.4 (Publish)
generalization problem, not a `.gitignore` fix.

**Confirmed via `git merge-base`/`git log`: this predates the exocortex branch entirely and is a
long-standing condition of `main`**, not something introduced by this session's work. No
credential-shaped secret (API key/token/password) was found tracked anywhere — everything above
is business/strategic content, a different (redaction, not rotation) remediation path.

`launch.json` itself: reviewed line-by-line, confirmed clean (192 bytes, a generic VS Code
debug-launch stanza).

**Nothing was remediated this pass — the audit's job was to find and evidence the gap, not close
it.** Three escalating remediation tiers are named in the audit doc (`.gitignore` going forward /
`git rm --cached` / a full history rewrite), the last of which is destructive and explicitly
flagged as needing the owner's own sign-off, not something to run as a drive-by fix. Tracked as
1.2b in `docs/work/exocortex/plan.md`, not started.

### Added — Wave 1.3a: the three-zone model (design note)
`docs/work/exocortex/three-zone-model.md`. Public shell (Zone 1, ships) · private user data
(Zone 2, never leaves the disk) · shared brain (Zone 3, this user's knowledge across their
workspaces — still private by default, Ch.6's opt-in commons stays deferred per D5). Every
existing runtime path mapped to a zone, cross-checked against 1.2a's audit rather than designed
from scratch.

Building the table surfaced a real structural point, not just documentation busywork: every Ch.2
store already follows the correct pattern — `openDb(baseDir)` takes a caller-supplied,
outside-the-repo root, nothing hard-coded — except `dashboard/server.mjs`'s `brainDir`, the one
place that resolves to a path *inside* the repo. That's 1.2a's `brain/` finding again, but
reframed as "the wrong zone" instead of "a missing `.gitignore` line" — which changes what 1.2b's
eventual fix needs to actually do: move `brainDir` to live beside `transcriptDir`, not just stop
tracking its current location.

Also reconciled HANDOFF's cited ECC vocabulary (`scope ∈ {project, team, user}`) against what
this schema actually implements: `facts.scope` only accepts `'project'|'global'` — `'global'`
stands in for ECC's `'user'`, and `'team'` stays reserved/unimplemented on purpose (D4: don't
build multi-tenancy now, don't make it impossible later).

**Split, same pattern as every other slice this branch has used:** the storage abstraction (1.1)
actually exposing zone as part of its interface, and the test that nothing in the shipped shell
hard-codes a Zone-2/3 path, are tracked as **1.3b** — blocked on 1.1 existing to test against, not
built here.

### Added — Wave 1.1: storage abstraction — one place computes "where does a workspace live"
New `lib/storage.mjs`. Before this, `join(root, slugFor(id))` — "root + workspace id → that
workspace's own directory" — was computed independently in three places:
`lib/workspace.mjs` (5 call sites), `lib/workspaceStore.mjs` (6), `lib/pactIdeState.mjs` (1). D4
(self-host only, hosted possible later) needs a future tenant boundary to be able to change
exactly this computation without a repo-wide hunt; now there's one place to change, not three.

Scoped narrowly and deliberately: pure path computation only, no fs reads/writes. Every Ch.2
store (`conversationFts.mjs`/`knowledgeStore.mjs`/`skillStore.mjs`) already receives an opaque
`baseDir` from its caller and computes its own filename internally — that was already the correct
shape and is untouched. The actual gap was narrower than a first grep suggested: a repo-wide
sweep for `join(...dir...)` calls turned up 58 hits across 19 files, but all but 8 of those were
unrelated subsystems (git worktrees, plugin vendoring, snapshot walking) with their own,
legitimately different `dir` params — not this concern at all. Worth stating plainly: measuring
scope before designing the interface is what kept this a small, real refactor instead of an
open-ended one.

`lib/workspaceStore.mjs`'s `workspaceId`/`parseWorkspaceId`/`slugFor` now re-export unchanged from
`storage.mjs`, so every existing importer keeps working without an edit. `lib/workspace.mjs` (the
one contended file touched) was migrated one call site at a time, running its 115-test suite after
each — the roll/archive-specific cases exercise the exact call sites edited.

**Verified both directions, not just "green after":** full suite confirmed green *before* any
edit (2068/2068), then green *after* with **zero existing test files needing a behavior-pinning
edit** — every migrated module's suite passed unmodified (`workspaceStore.test.mjs` 44/44,
`lib/workspace.test.mjs` 115/115, `conversationArchive.test.mjs` 15/15, `pactIdeState.test.mjs`
10/10, `imageGc.test.mjs` 13/13). A grep for any remaining raw `join(...slugFor(...))` outside
`storage.mjs` turns up only `slugFor(sessionId)` calls building a session FILENAME inside an
already-resolved workspace directory — a legitimate, different use of the primitive, not a second
root+id computation.

7 new tests (`lib/storage.test.mjs`), including one pinning the real on-disk literal values
(`"_segments"`/`"images"`/`"documents"`) so a future edit to the new constants can't silently
orphan an existing install's files. Full suite **2075/2075 green**.

### Added — Wave 1.3b: zone as part of the storage interface, checkable not just documented
`lib/storage.mjs` gains a real `ZONE` enum (`SHELL`/`PRIVATE`/`BRAIN`) and
`assertZoneRoot(zone, absPath, repoRoot)`: a call site establishing a Zone-2/3 root now states its
zone explicitly, and a violation throws immediately instead of waiting for an audit to notice it
months later. `isInsideRepo(absPath, repoRoot)` is the pure check underneath — `path.relative`-
based, not `startsWith`, so a sibling repo whose name merely shares a string prefix
(`Claudstermind-other-repo`) isn't misclassified as nested inside `Claudstermind`.

The regression test is pinned to the EXACT real `brainDir` bug from 1.2a/1.3a, not a synthetic
stand-in: it reconstructs `dashboard/server.mjs`'s actual anchor arithmetic (`dashboardDir` one
level under the repo root, `MASTER_ROOT` one level further up again — the repo's parent, the same
anchor `transcriptDir`/`secretsDir` already use correctly) and proves `assertZoneRoot` throws for
the shipped formula (`resolve(__dir, "..", "brain")`, landing on the repo root) and passes for the
fix (`resolve(MASTER_ROOT, "brain")`). Deliberately a pinned-invariant test rather than a live
fresh-clone process test — importing `dashboard/server.mjs` in a unit test would pull in its real
startup side effects for no added coverage; reconstructing its real path math catches the same bug
class without that cost.

**Deliberately not wired into the live call sites yet.** Calling `assertZoneRoot` on the real
`transcriptDir`/`secretsDir`/`brainDir` values, and actually fixing `brainDir`'s formula so it
stops throwing, is one coherent change — that's **1.4**, which already owns moving `brainDir`.
This slice built the checkable interface; 1.4 applies it.

5 new tests. Full suite **2080/2080 green**.

### Fixed — Wave 1.4a: brainDir's actual location, plus a guarded migration to move existing data
`dashboard/server.mjs`'s `BRAIN_DIR` was `resolve(__dir, "..", "brain")` — one level up from
`dashboard/` is the repo root, not `MASTER_ROOT` — landing Zone-3 content on a Zone-1 path (the
1.2a/1.3a finding). Fixed to `resolve(MASTER_ROOT, "brain")`, the same anchor
`transcriptDir`/`secretsDir` already use, and wired through 1.3b's `assertZoneRoot(ZONE.BRAIN,
...)` at the point it's defined — a future regression now fails loudly at import time instead of
waiting for another audit. All three call sites that inlined the old formula are fixed; a second
grep pass (not trusting the first) caught a third one (`/api/brain`) the initial pass missed.

New `lib/brainMigration.mjs` + `scripts/migrate-brain.mjs`: dry-run by default, `--confirm` to
apply, classifies every file as would-copy / already-present / CONFLICT (never auto-resolved
either direction), idempotent. **Copy-only — never deletes the old, repo-tracked location.**
Deleting it is a step toward 1.2b's still-open decision (the audit's remediation tiers), which
stays the repo owner's call; this script only ever populates the new location.

**Ran the dry run against the real install — and it surfaced a real operational finding, not just
caution.** `MASTER_ROOT` resolves relative to `dashboard/server.mjs`'s own file location, which
differs between this worktree and the main checkout (two physically different directories).
Checked rather than assumed: **the main checkout's `dashboard/server.mjs` and `sessiond` are
actively running right now** — the live daily chat — and its `brain/` has both newer commits this
branch predates and currently-uncommitted live writes. Running the real migration from this
worktree would copy from a stale snapshot to a location the merged, deployed code will never read
from anyway. **The actual migration is deliberately not run — not from here, not yet** — the
correct time is after merge, from the checkout that's actually live, not a "let me just try it"
against a system mid-write. Same boundary the branch's own house rules already draw ("do not
deploy from this branch"), reached by checking process state directly rather than only citing the
rule.

10 new tests (`lib/brainMigration.test.mjs`). Full suite **2090/2090 green**.

### Added — Ch.3.1/3.2/3.3: the code graph — schema, extractor, and the graph itself
Wave 3 begins. New dependencies: `web-tree-sitter` (pinned EXACT at `0.25.10` — see below),
`tree-sitter-wasms`, `graphology`, `graphology-communities-louvain`, `graphology-metrics`.
`npm audit` confirmed zero NEW vulnerabilities from any of the five — every flagged advisory
traces to pre-existing `electron`/other deps.

**Ch.3.1** — `docs/work/exocortex/code-graph-schema.md` (the written node/edge schema, the full
node-type and edge-kind vocabulary tables, confidence tags as a REQUIRED field on every edge,
never defaulted) + new `lib/codeGraphSchema.mjs`: `validateNode`/`validateEdge`/`validateBatch`,
ALL-OR-NOTHING per batch — one malformed entry fails the whole batch before it ever reaches the
graph-build stage.

**Ch.3.2** — new `lib/codeGraphExtract.mjs`, a ground-up tree-sitter JS/TS extractor.
**A real compatibility finding, verified by actually running it, not assumed from docs:**
`web-tree-sitter@0.27.1` (what a bare `npm install` resolves to) fails to load
`tree-sitter-wasms@0.1.13`'s grammar bundle at all; `0.25.10` loads and parses both JS and TS
correctly. Pinned exact in `package.json`.

Avoids Graphify's own `_GO_PREDECLARED_FUNCS` scar (a blocklist born from one method named
`append` absorbing 330 phantom `calls` edges) **by construction, not by blocklist**: a `calls`
edge is only ever resolved for a bare identifier call matching a top-level declaration; a
member-expression call (`obj.foo()`) is never resolved, full stop, and methods are never added to
the bare-callable namespace at all — so a method literally named `then` or `constructor` cannot
collide with a same-named top-level function, with no list of dangerous names to maintain.
Dynamic `import()` with a literal string argument is an `INFERRED` import edge; a non-literal
argument is skipped (nothing to point at); `require(...)` and `export ... from "..."`
(re-exports, including `export *`) are both `imports` edges too. Real-world evidence: ran against
this repo's own 69 real `lib/` files — 774 nodes, 1467 edges, zero validation failures, zero
thrown errors (not a committed test — the fixture suite deliberately doesn't depend on this
repo's live state).

**Ch.3.3** — new `lib/codeGraph.mjs`: `buildGraph` into a `MultiDirectedGraph`
(self-loops allowed for direct recursion; Multi so two independent edges between the same pair
never collide), idempotent per node id, missing edge endpoints get a bare `external`-typed
placeholder rather than throwing or silently dropping. `toNodeLink`/`fromNodeLink` emit/accept the
EXACT NetworkX node-link shape (`links`, never `edges`; flat attributes) — verified different
from graphology's own native `.export()` shape by calling both, not assumed; this is what makes
Ch.3.4's viz free. Two algorithms wired end-to-end: Louvain community detection and degree
centrality (chosen over eigenvector/pagerank for always converging and being hand-verifiable).

36 new tests (9 `lib/codeGraphSchema.test.mjs` + 17 `lib/codeGraphExtract.test.mjs` + 10
`lib/codeGraph.test.mjs`). Full suite 2172/2172 green.

### Added — Ch.3.4: the graph viz — a standalone page, verified with a real browser run
New `dashboard/public/graph.html`: loads `vis-network@9.1.6` from a CDN, reads a
`lib/codeGraph.mjs#toNodeLink`-shaped JSON file (default `./graph.json`, or `?src=<url>`, or a
local file picker). Deliberately a standalone page, never touching `dashboard/public/app.js` —
served automatically by `dashboard/server.mjs`'s existing generic static-file fallback, no route
change needed.

Confidence tag drives a real visible distinction (`EXTRACTED` solid, `INFERRED` dashed,
`AMBIGUOUS` dotted, each its own color too); node type drives its own (shape+color per
file/function/class/module/concept/external) — a placeholder node visibly reads as different
from a real extracted one.

**Verified with an actual browser run, not just "the file exists":** new
`scripts/graph-smoke.mjs`, reusing `scripts/mobile-smoke.mjs`'s raw-CDP-over-WebSocket approach —
a throwaway static server (never the real dashboard) + a real headless Chromium navigated to
`graph.html` with a fixture graph passed as a `data:` URL. Confirms the exact node/link count in
the status bar, a real `vis.Network` instance, a canvas with non-zero pixel dimensions, and zero
console errors. Ran for real and passed on the first attempt.

8 new tests (`lib/exocortexGraphViz.test.mjs`, the same sentinel-marked slice-and-eval convention
`lib/exocortexUi.test.mjs` already uses for pure `app.js` logic). Full suite 2180/2180 green.

### Added — Ch.3.5: incremental re-index — WAVE 3 COMPLETE
New `lib/codeGraphIndex.mjs`. The impacted set is deliberately ONE HOP: a changed file plus its
DIRECT importers only — never the files it itself imports (unaffected by the edit), never a
transitive importer-of-an-importer (a different, larger feature, not built here).
`reverseImporters` scans the current index's stored edges fresh each call rather than maintaining
a dedicated reverse-index — start simple, same judgment call as every other not-yet-necessary
optimization already deferred elsewhere in this branch.

`needsReExtract`/`contentHash` (sha256): a "changed" path whose bytes hash-identical to what's
already indexed is skipped entirely, and critically does NOT expand to its importers either,
since nothing about it actually differs — verified as its own test, not assumed. `reindexChanged`
ties it together against the REAL `lib/codeGraphExtract.mjs` extractor (genuine end-to-end, not a
fake). `gitDiffFiles(cwd, from, to)` is the one real-I/O wrapper, degrading to `[]` on any git
failure rather than throwing.

Test: a real fixture corpus (`a.mjs` ← `b.mjs` ← `c.mjs`, plus unrelated `d.mjs`) through the REAL
extractor — editing `a.mjs` re-extracts exactly `{a.mjs, b.mjs}`; `c.mjs` and `d.mjs` are asserted
**identity-equal** to their pre-edit entries, proving the impact radius is genuinely bounded, not
a full rebuild in disguise. 11 new tests. Full suite 2191/2191 green.

**Wave 3 (the code graph) is now complete: schema, extractor, graph, viz, incremental re-index.**

### Added — Ch.2.3b UI follow-up: the prior-art check is now visible, in both workspaces
`priorArt` events (live since Ch.2.3b, invisible until now) are rendered in both Pact and
Core/ws. New `priorArt` kind on `window.ChatShell.buildMark` (`packages/claude-chat-shell`) — its
own label and styling, deliberately NOT the existing "error"/`tone:"info"` branch, which is
worded as an engine note about turn/window mechanics and would have been a different wrong
sentence for this event. Both chat surfaces' event switches now push a `{kind:"priorArt", text,
at}` row and both row-kind dispatchers route it through the shared `wsMarkNode`, same as
compacted/wrapped/turnError.

Deliberately NOT persisted server-side, unlike those three — a genuinely live-only row (the server
only ever `send`s this event, never pushes it to `s.transcript`), gone after a reload, the same
class of thing as an existing client-only "note" marker. `node --check` and a real `node
scripts/mobile-smoke.mjs` run (against a scratch dashboard instance on a throwaway port, never the
live one) both clean.

6 new tests (2 `lib/chatShellPackage.test.mjs` for the new `buildMark` variant + 4
`lib/priorArtUi.test.mjs` for the app.js wiring) + 1 existing test updated
(`lib/compactionMarker.test.mjs`'s dispatcher-count regex). Full suite 2197/2197 green.

### Added — Ch.2.5c: show-and-edit UI for the generated handoff — WAVE 2 NOW FULLY COMPLETE
`wrapPreview(sessionKey)` now also returns `handoff: { text, source }`, computed with the SAME
`resolveHandoff` call `_performRoll` itself would make right now — read-only, never touches
`s._handoffCache`. New shared `_mechanicalSummary(head)` helper keeps `_performRoll` and
`wrapPreview` from computing two driftable versions of the fallback text.

Both Pact's and Core/ws's Wrap dialogs now render an editable textarea pre-filled with that text,
labeled by source (`cached` = a real AI draft; `mechanical` = nothing fresh yet, shown anyway).
Opening either dialog fires `"prepareHandoff"` alongside `"wrapPreview"`, plus one follow-up
re-fetch ~2.5s later so a still-generating draft has a chance to land — skipped the instant the
user starts editing, so a human mid-edit is never silently overwritten (the prior value is
captured before `replaceChildren()` destroys the old textarea node).

New `manualRoll(sessionKey, { handoffOverride })`, wired through `_sendWrapNow` and the
`"wrapNow"` control action: whatever's in the box when "Wrap now" is clicked is stamped as a
fresh `s._handoffCache` entry, so `_performRoll`'s own `resolveHandoff` picks it up unchanged —
consumed the same way any other handoff is, including the edge case where there's nothing to
roll (the override is cleared, not left dangling for a later roll).

Caught a real bug via this branch's own `lib/appScopeLeaks.test.mjs`, not by inspection: a new
constant was declared after the closure referencing it, breaking this file's own established
"declare before the function" convention. Fixed in both surfaces. `node --check` and a real
`node scripts/mobile-smoke.mjs` run (a scratch instance, never the live one) both clean.

21 new tests (8 `lib/workspace.test.mjs` + 13 `lib/wrapHandoffUi.test.mjs`). Full suite
2218/2218 green.

**Wave 2 (the brain) is now fully complete, UI included.**

## [1.22.7] - 2026-10-29
### Fixed — a cleared Pact draft on mobile kept coming back, "extremely old," every single visit

*"Every time I come back to the pact workspace on mobile, this message appears written, although it's
extremely old and I erase it every time when I'm here on mobile. It still persist somehow. Can you
check?"* — with a screenshot of a long, clearly ancient half-written message (about an "FVT" table and
a "Master Collect" button) sitting unsent in the compose box.

**Root cause, confirmed in `pactRestoreState` (app.js):** opening Pact draws the device's last-seen
LOCAL layout (`localStorage`) immediately — so the compose box is usable before the slow network fetch
lands — then, once the server's authoritative copy arrives, a "keep what was typed in the meantime"
merge protects anything typed DURING that wait from being clobbered by the server's answer landing a
moment later. The merge's bug: it treated "the draft is non-empty right now" as proof the user had just
typed it — but a draft that's non-empty only because the local draw painted a STALE `localStorage`
value (one that, for whatever reason, never got corrected on this device) looks identical to real
typing. So the stale local draft got captured as "typed" and stamped back over the server's correctly
-cleared value — on literally every restore, forever. A real clear — made on this device or any other —
could never stick.

**Fix:** a baseline snapshot of each tab's draft is now taken right after the local draw, BEFORE the
network fetch starts. The merge only protects a draft that's CHANGED since that baseline — unchanged
means it's just the local draw itself, not real typing, so the server's answer wins outright, including
when the server correctly says the draft is now empty. Extracted as a small pure function
(`pactDraftWasTypedSincePrefetch`), matching this codebase's pure-function-plus-thin-wrapper convention,
with the comparison logic directly unit-testable rather than buried in a 40-line async function.

New tests: `lib/pactDraftRestoreRace.test.mjs` (6 — reproduces the exact reported shape: unchanged since
baseline is NOT "typed"; real typing during the wait IS protected, including on top of a non-empty local
draft; a genuine clear during the wait is correctly not re-protected; both-empty is a no-op; and the
actual call site is pinned so a future edit can't quietly revert to the old bare-truthiness check without
a test catching it). Full suite: 2089 passing.

**Deploy note: web-only (`app.js`).** No engine restart needed — a page reload picks it up.

## [1.22.6] - 2026-10-27
### Fixed — CRITICAL: ordinary technical conversation ("gas limit", "rate limit", "quota") was false-triggering key failover

*"even here it shows me message that bytales switched to awp key, when you can clearly see there is
still a ton of usage on bytales. now to bring bytales again as main, i have to hit restart of the
service. so can you investigate what the hell is happening that it switched like this?"* — with a
screenshot showing the real Claude.ai usage panel reading 29% session / 51% weekly on Bytales (plenty
of headroom), right next to a "KEY SWITCHED — Bytales → awp (usage limit reached)" marker, in a
conversation about Pact/Stoa-chain smart-contract work full of "GAS (limit)", "STOA FEE", and rate
limiting in ordinary API handler code.

**Root cause, confirmed:** `KEY_LIMIT_RE` — the regex matching a model's own reply text for a usage-
limit notice — was far too loose: `rate.?limit|usage limit|...|hit (your|the)\b.*\blimit\b` with an
unbounded `.*`. This engine routinely runs coding agents discussing blockchain **gas limits**, HTTP
**rate limits**, and **quota** accounting as completely ordinary subject matter — and the model's own,
entirely normal reply about that work kept matching this pattern, marking a perfectly healthy key
"exhausted" for a full hour (the minimum cooldown), repeatedly — which is why it kept "switching like
crazy" and why only a manual restart (which wipes the false mark instantly) ever cleared it.

**The fix replaces one loose keyword regex with two precise, separately-scoped ones:**
- `SDK_LIMIT_RE` — unchanged, loose matching — but now ONLY applied to `error`/`result` events, which
  are SDK/transport-level diagnostic text, not model conversation, so generic terms are safe there.
- `ASSISTANT_LIMIT_RE` — applied to the model's OWN reply text — now requires the EXACT structural
  template every real notice has used across every screenshot collected so far: `"you've hit your
  {session|weekly|5-hour} limit" + (within ~60 chars) + "reset"`. Loose single words are gone entirely
  from this path.
- **A length guard** (`looksLikeUsageLimitNotice`, ≤160 chars): every genuine notice observed is one
  short line — the ENTIRE reply, never a sentence inside a longer one. This also protects against this
  very codebase's own CHANGELOG/test files, which now contain that exact phrase as a worked example —
  a long reply that quotes or discusses it is excluded by length alone.

New regression tests pin: a long Pact/blockchain reply discussing gas limits and API rate limiting does
NOT trigger (the exact reported shape); a reply that quotes the real notice verbatim inside a longer
explanation does NOT trigger; the short, real notice — including the middle-dot separator variant — DOES
still trigger reliably. Full suite: 2083 passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart, urgently — until restarted,
the old loose regex remains live and this exact false-positive storm can recur on any technical
conversation that happens to discuss limits/rate/quota.**

## [1.22.5] - 2026-10-25
### Fixed — a conversation that failed over never failed BACK once the key it left recovered

*"Bytales was used up, the system changed to awp. it was also used up. Now i wait. Bytales has usage
again. i continue conversation, it still attempted to use awp, even though bytales is first again, and
has usage. so i had to stop it and use systemctl restart claudstermind. But i shouldn't have. when usage
comes back, claudstermind should have started with bytales again. so why isnt it so? can you fix it?"*

**Root cause, confirmed in the code:** `_reconcileKeyFailover`'s per-session loop only ever asked "is
THIS session's own current key now blocked?" — never "is there now a higher-priority key available
again that it should move BACK to?" So once a conversation failed over from Bytales (#1) to awp (#2),
it stayed on awp forever — even hours later, once Bytales' usage window had long since reset — because
nothing ever re-examined a session sitting on a key that still technically worked. Only a full engine
restart (which rebuilds `_keyUsage` from a clean slate) ever "fixed" it, which is exactly the manual
`systemctl restart` this report is about.

Two fixes, in `lib/workspace.mjs`:
1. **`_reconcileKeyFailover`, in FALLBACK mode**, now re-evaluates every live session against the
   current best pick UNCONDITIONALLY, not just when its own key is blocked — fallback mode's entire
   contract is "always the most-preferred available key", so that now includes snapping back to one
   that just recovered, not only moving away from one that just failed. **Equal mode is deliberately
   left alone** (still gated on "my own key is blocked"): its whole point is per-conversation
   stickiness (see `_pickKeyForSpawn`'s doc comment) — pulling a healthy round-robin session back onto
   "key #1" just because it's available again would defeat the even spread equal mode exists for. New
   test confirms equal mode is unaffected by this change.
2. **`_prompt()` now calls `_reconcileKeyFailover()` before every dispatch**, not only reactively after
   a turn's own usage poll. Reconciliation used to only run when something ELSE happened to trigger it
   — a conversation idle for hours (exactly the reported scenario: both keys exhausted, user waits for
   a reset) never got re-evaluated until it happened to run again, by which point `_prompt` had already
   decided to dispatch it onto the stale key. Now every prompt — to a conversation idle five seconds or
   five hours — is checked against today's actual state first.

New regression test pins the EXACT reported sequence: key A exhausts, the automatic retry (1.22.2) moves
to key B, B also exhausts, time passes (A's `exhaustedUntil` lapses), the user's next message — same
conversation, nothing else — snaps back to A, and the spawn genuinely ran on A's token (not just
bookkeeping claiming so). A second test confirms equal mode's stickiness survives the fix. Full suite:
2080 passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart.**

## [1.22.4] - 2026-10-18
### Fixed — CRITICAL: a live incident where key failover ping-ponged between two exhausted keys indefinitely, burning real turns

*"i think if both usages are reached it goes into on infinite loop, can you check? also as you see the
engine is switching like crazy, when clearly bytales has usage now. can you check what the hell is going
on?"* — with a screenshot showing dozens of "KEY SWITCHED — awp → Bytales" / "Bytales → awp" markers,
seconds apart, each paired with a fresh "You've hit your session limit" reply.

**Root cause, confirmed in the code:** `_recordKeyUsage` fires automatically after EVERY turn (an
"auto-record this key's plan usage" call already in `_onEvent`), racing against `_markKeyExhausted` —
which the mid-turn usage-limit detector (shipped in 1.22.1/1.22.2) calls SYNCHRONOUSLY, moments earlier
in the very same turn, from the actual observed "you've hit your limit" reply. The old `_recordKeyUsage`
unconditionally wrote `exhaustedUntil: ex.exhausted ? ex.until : null` — and for a `claude setup-token`-
minted key (confirmed: every key on this machine), the SDK's `rate_limits_available` is always `false`
and `rate_limits` is always `null`, so `usageExhaustion(null)` is always `{exhausted:false}` — meaning
this call **always cleared the mark `_markKeyExhausted` had just set, within the same turn.** The next
automatic retry (1.22.2's seamless-retry feature) then saw an apparently-healthy key, tried it again, hit
the same real limit, got marked exhausted again, got cleared again — forever, alternating between
whichever key was tried most recently (its OWN fresh mark always looked "later" than the other key's
older one, so the fallback picker's "pick whichever frees soonest" logic kept flipping its choice).

**The auto-retry feature (1.22.2) is what turned this pre-existing data race into an active, automatic,
unattended loop** — without it, a human would see one limit-notice reply and stop; with it, the engine
kept re-triggering the race itself, dozens of times a minute, each one a real billed API call.

Three fixes, in `lib/workspace.mjs`:
1. **`_recordKeyUsage`** no longer lets an "unavailable" usage report (no real data — true for every key
   on this box) touch `exhaustedUntil` at all; it only trusts REAL, available data to move the verdict,
   preserving whatever `_markKeyExhausted` already determined from the actual conversation.
2. **A new circuit breaker in `_prompt()`** (`_allKeysExhausted()`): when every configured key is
   CONFIRMED exhausted, a prompt is refused immediately — before any subprocess spawns, before any real
   API call happens — with a clear "every configured Claude key is currently rate-limited, resets HH:MM"
   error. This sits at the single entry point every prompt source goes through (a human, the seamless
   retry, the auto-continue loop, or any multi-agent workflow sending prompts), so it stops the runaway
   loop regardless of which of those was actually driving the repeated sends.
3. **`_reconcileKeyFailover`** no longer performs a final, purely cosmetic switch once both keys are
   confirmed exhausted (previously: still picked "whichever looks marginally sooner" between two equally
   dead options, producing one extra pointless A→B→A marker even though the circuit breaker above already
   stops any further real attempt).

New tests pinning the EXACT failure shape (a mocked `getUsageLimits()` that behaves like a real
`setup-token` key — `rate_limits_available: false`, always): the clobber no longer happens, the ping-pong
is bounded (exactly one real attempt per configured key, exactly one switch marker — not dozens), the
circuit breaker refuses with zero subprocesses spawned once confirmed, and does NOT block the ordinary
case (keys configured but not yet known-exhausted) or a legacy single-token setup. Full suite: 2078
passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart, urgently.** Until restarted,
the old 1.22.2/1.22.3 code remains live and this exact loop can recur if both configured keys run dry at
the same time.

## [1.22.3] - 2026-10-18
### Added — a per-reply "which key answered this" badge; fixed a real key-attribution bug it caught

*"right now the keys are like this, awp first, bytales second. so why does the UI here, shows key
switched? ... I would have liked the medallion, another medallion, near the R#8,924 medallion, a green
one for example, showing #awp or #Bytales, showing me the key that was used to spawn the answer ...
simply showing which key was used for the promt, i would argue is the best way to give feedback."*

**The keySwitch marker you saw was correct, not stale.** It's a per-CONVERSATION historical record of
an event that actually happened to that live session (Bytales really did hit its real weekly limit
during testing — the Admin page even still showed it "exhausted · frees 14:06:49"), not a live reading
of the Admin page's current priority order. A conversation that was already running on Bytales when it
ran dry correctly shows the switch, even though the CSV now lists awp first. Nothing to fix there.

**On "wouldn't round-robin switch every turn and bloat the chat?"** — checked the actual code: no. Equal
mode only decides which key a BRAND-NEW conversation starts on (`_pickKeyForSpawn`, at spawn time); an
already-running conversation only ever moves accounts via `_reconcileKeyFailover`, which — in EITHER
mode — only fires when its current key is actually exhausted. The keySwitch marker is exhaustion-only
and equally rare in both modes; no mode-based suppression was needed.

**What WAS worth building: the medallion.** `WorkspaceManager._onEvent` now stamps every assistant
reply with `keyName` (the key that generated THAT reply), and the client renders it as a small green
"#awp" chip riding right next to the R# badge (`wsKeyBadge`, next to `wsNumBadge`/`pactNumBadge` via a
widened `wsMsgHead([...badges], buttons)` — previously a single node). Never the raw token, never a
position — the name, so it reads the same as the Admin "Claude Tokens Rollup" page. Absent (no badge at
all) for a legacy single-token setup, where there's nothing to distinguish.

**Caught a real bug while wiring this up**, via a test that initially failed: the mid-turn usage-limit
detector calls `_markKeyExhausted` → `_reconcileKeyFailover` → `s.setKey()` SYNCHRONOUSLY, inside the
very same `_onEvent` call that's about to stamp the limit-notice reply's `keyName` — so a naive read of
`s.keyName` AFTER that chain ran would attribute the "you've hit your limit" reply to the key it had
just switched TO, not the one that actually said it. Fixed by capturing `keyNameAtEvent` at the top of
`_onEvent`, before anything in the same call can mutate it — every event is now attributed to the key
that was genuinely running when its content was produced.

New tests: `lib/workspace.test.mjs` (+2 — keyName stamping, and the exact switch-timing regression above),
`lib/msgCornerRow.test.mjs` (+3 — the widened `wsMsgHead` signature, the badge's suppression when absent,
its CSS), `lib/chatShellProdWiring.test.mjs` (updated 2 needles for the new call-site shape). Full suite:
2073 passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart.** `app.js`/`styles.css` are
web-only.

## [1.22.2] - 2026-10-18
### Added — true seamless failover: the engine now resends your last message automatically, on the new key

*"my hope was that the system automatically detects a usage limit message, automatically switches to
the failover token and automatically captures the last prompt so that it would be seamless for me.
Isnt this something that you can build?"*

Yes — 1.22.1 only built two of the three pieces (detect + switch); the user still had to notice the
limit message and retype. This release adds the third: `ClaudeSession.retryLastPrompt()`
(`lib/claudeSession.mjs`) remembers the exact text/images of the most recent `prompt()` call
(`this._lastPrompt`), and `WorkspaceManager._scheduleKeyRetry()` (`lib/workspace.mjs`) calls it
automatically once the turn that hit the limit has fully settled — so the whole sequence (your message
→ limit notice → automatic key switch → automatic resend → the real answer) now happens with **zero
action from the user** beyond sending the original message once.

Nothing is hidden: the limit-notice reply, the green key-switch marker, and the real answer that
follows are all visible in the conversation, in order — transparent, matching how this codebase has
always treated compaction/wrap/turn-failure (a durable mark, never a silent swap). The retry resends
through the SDK's own input stream, not through a second persisted user turn, so there's no duplicate
prompt bubble.

Two deliberate safety bounds, because an automatic resend loop is exactly the kind of thing that must
never run away:
- **Excluded for a genuine thrown/stream exception** (`ev.kind === "error"`, as opposed to the limit
  notice arriving as an ordinary `assistant` reply or an `isError: true` `result`): that leaves the
  SESSION itself ended, not just the turn, and `retryLastPrompt()` is a deliberate no-op on an ended
  session — reviving it needs the engine's full `_prompt()` machinery (repo/worktree/model), which
  `_onEvent` doesn't have on hand. That case still gets the key marked exhausted and reconciled; it just
  needs your next typed message to actually spawn the fresh session, same as before this feature existed.
- **Capped at the number of configured keys** (`_scheduleKeyRetry`, with a per-session `_keyRetryCount`
  that resets to 0 on the first genuinely successful reply): a day where every key is exhausted retries
  at most once per key, not forever.

New tests: `lib/claudeSession.test.mjs` (+2 — `retryLastPrompt()`'s own contract), `lib/workspace.test.mjs`
(+4 — end-to-end seamless retry for both the assistant-text and result-isError shapes, the exception
exclusion, and the retry cap under a permanently-exhausted account). Full suite: 2068 passing.

**Deploy note: `lib/`-touching (claudeSession.mjs, workspace.mjs) — needs an engine restart.**
`chat-shell.js`/`app.js` copy tweaks are web-only.

## [1.22.1] - 2026-10-18
### Fixed — the mid-turn failover detector was silently dead for the one scenario it exists for; plus a live "which key is this on" badge

*"sending a prompt will answer back with the 'You've hit your weekly limit - resets 5pm (Europe/Berlin)'
message. After the chat gets this message, the engine detects somehow that this means the current token
is exhausted, and moves automatically to the second token? ... I need a way to see on UI, in the
conversation, with a medallion, starting now, to see on what token the conversation is running #Bytales
#awp (not position — but rather the name)."*

**Root cause:** 1.22.0's mid-turn detector (`lib/workspace.mjs` `_onEvent`) checked ONLY
`ev.kind === "error"` — a genuine thrown/stream exception. That is not how a Claude subscription's
weekly/5-hour usage cap actually arrives on the stream. Observed live, exactly as reported: the model's
own reply IS the limit notice ("You've hit your weekly limit — resets 5pm"), delivered as an **ordinary,
non-error `assistant` message**, followed by a perfectly normal, successful `result`. A turn the SDK
itself flags as failed is a *third* shape again — an ordinary-looking `result` frame with `isError: true`
and no exception anywhere. Checking only `kind === "error"` meant the detector — and therefore the whole
seamless-failover feature shipped in 1.22.0 — never actually fired for a real usage-cap hit. The
per-session-poll fallback (`_usageLimits`) would eventually have caught it on a manual refresh, but the
"catch it the instant it happens" path was dead code.

Fixed: the detector (`KEY_LIMIT_RE`, a new module-level constant) now checks `ev.kind === "error"` (an
exception), `ev.kind === "result"` with `isError: true` (`resultText`/`errors`), AND `ev.kind ===
"assistant"` (the model's own reply) — whichever shape the SDK actually used, the phrase gets caught.
Guarded against the obvious false-positive risk (an ordinary reply that merely mentions the word
"limit") with a new regression test.

**Also answered precisely, since it matters for how this actually behaves:** no, nothing auto-resends
your last prompt on the new key. You see the limit-notice reply as the answer to that one message (a
real reply, not swallowed); the live session is moved onto the next key at that exact moment
(`_reconcileKeyFailover`), and your very next typed message — same chat, no restart, no new conversation
— goes through on the new key. There is currently no "auto-retry this exact prompt on the next key"
behavior; flagged as a possible future addition if wanted.

### Added — a live "which key is this conversation on" indicator, in the conversation itself

Three pieces, reusing the existing "compacted"/"wrapped" marker pattern end to end:
- `WorkspaceManager.sessionSummary()` now reports `keyName` (the configured key's NAME, never a
  position or the token) for every live session.
- `_reconcileKeyFailover()` now pushes a durable `keySwitch` transcript row (`{from, to, at}`) and
  broadcasts it live the moment it moves a session — survives reload/resync, shows exactly where in the
  history the handover happened, same durability guarantee compaction/wrap marks already have.
- `window.ChatShell.buildMark()` (`packages/claude-chat-shell/src/chat-shell.js`) gained a `keySwitch`
  variant — a green "♻ KEY SWITCHED — Bytales → awp (usage limit reached)" bar, rendered through the
  SAME one builder both Core and Pact already use for every other mark, so it can't end up looking like
  two different things in two workspaces. Wired through both workspaces' rehydrate paths
  (`pactTranscriptToMsgs`), trailing-unanswered scans, and render dispatch (`wsMarkNode`).
- Core's pane header (`ui.identityLabel`) now appends "· 🔑 <name>" live, sourced from the same
  `sessionSummary.keyName` via `wsApplySessionFields`. Pact gets the live marker + a flash notification
  and tracks `t.keyName` on every state/event frame, but does not yet have an always-visible header
  badge the way Core does — noted as a small follow-up, not done in this release.

New/updated tests: `lib/workspace.test.mjs` (+5 — the three real-world event shapes, the false-positive
guard, the persisted+broadcast marker, `sessionSummary.keyName`), `lib/wsApplySessionFields.test.mjs`
(+2), `lib/chatShellPackage.test.mjs` (+1), `lib/compactionMarker.test.mjs` (updated to the 4-kind
dispatch line, +1 assertion for Pact rehydrate). Full suite: 2062 passing.

**Deploy note: `lib/`-touching (workspace.mjs) — needs an engine restart, same as 1.22.0.** The
`chat-shell.js`/`components.css`/`app.js` changes are web-only.

## [1.22.0] - 2026-10-18
### Added — seamless multi-key OAuth failover, an "equal usage" round-robin mode, and a new Admin page to manage it all

*"I've added a secondary oauth token... How can we use both of them from a single file with line
priority, when the first one expires its usage, the second one is automatically used?... note that i
had to use sudo systemctl restart claudstermind-ssesiond to make you pick up the other token"* — then:
*"yes build that subprocess, so that when usage limit is detected it automatically switches to the next
in line. also is the system working with only 2, or i could also add a third if needed? I also want...
equal usage... one turn token A one turn token B one turn token C... I need these 2 fallback modes, and
I need them to run seamlessly... I want to be shown in the admin menu, how many tokens are there set up.
via a new admin menu Claude Tokens Rollup."*

**Root cause of the manual-restart requirement:** a Claude OAuth token is baked into the `claude`
subprocess's environment (`CLAUDE_CODE_OAUTH_TOKEN`) at **spawn** time (`claudeSession.mjs`'s
`_buildOptions()`). A live subprocess can never be retargeted onto a different account — the engine
already supported multiple keys and automatic fallback for brand-new sessions (`lib/claudeKeys.mjs`'s
`pickActiveKeyIndex`), but a conversation already running when its key hit its usage limit had no way to
move — the only fix was killing the whole engine (`systemctl restart`) so the NEXT spawn picked the
other key.

**The fix mirrors a mechanism already proven for model-lane switching** (`_laneStale`, used when a live
session crosses from Direct-Claude to OmniRoute mid-conversation): a live session can't be edited in
place, but it CAN be seamlessly torn down and **respawned `--resume`ing the same conversation** — full
context preserved, any turn already in flight left to finish undisturbed. `ClaudeSession.setKey(token,
keyName)` (`lib/claudeSession.mjs`) arms a new `_keyStale` flag exactly like `setModel()` arms
`_laneStale`; `prompt()` checks both and requests the respawn. `WorkspaceManager._reconcileKeyFailover()`
(`lib/workspace.mjs`) is the trigger: it runs after every usage-limit poll and every explicit
rate-limit-error mark, and calls `setKey()` on any live session whose current key just became exhausted
— the conversation moves to the next key **automatically, with no restart, ever**.

**Two selectable modes**, persisted in a new `.secrets/claude-key-mode.json` (`lib/claudeKeyMode.mjs` —
deliberately NOT `routing.json`, which is client-side-only and never reaches the engine):
- **Fallback** (existing behavior, now the explicit default): drain the first key before touching the
  next.
- **Equal usage** (new): every brand-new conversation round-robins onto the next configured key
  (`pickRoundRobinKeyIndex` in `lib/claudeKeys.mjs`), spreading load evenly — "one turn A, one turn B,
  one turn C" at the conversation-spawn granularity (rotating per-turn would mean reloading a live
  session's context on every single message of a long chat; per-session rotation gets the same even
  spread at zero extra cost). A key that's exhausted is skipped without breaking the rotation order.

**3+ keys already worked with no code change** — `readClaudeKeys`/`pickActiveKeyIndex` were never
hardcoded to two; this release doesn't change that, it adds the auto-failover and the equal-mode picker
on top of the existing arbitrary-length key list.

**New Admin page — "♻ Claude Tokens Rollup"** (`dashboard/public/app.js`'s `viewKeysRollup`): how many
keys are configured, their priority order, add/remove/rename/reorder/replace-token controls, and the
fallback⇄equal toggle — the entry point that didn't exist before (previously the only way to manage keys
was hand-editing `.secrets/claude-oauth-keys.csv`). Every write (`addKey`/`removeKey`/`renameKey`/
`replaceKeyToken`/`reorderKey`/`setKeyMode`) is a new `WorkspaceManager._control()` action
(`lib/workspace.mjs`, whitelisted in `lib/protocol.mjs`'s `WS_CONTROL_ACTIONS`) — reusing the control
channel means every one of these inherits the exact same `sameOrigin` + `canExecute` POST gate
(`dashboard/server.mjs`) the rest of the admin surface already has, with no new HTTP endpoint needed. As
before, raw tokens are never logged or rendered — only `keyFingerprint()`'s `first10…last4` form. Per-key
usage **percentage** still can't be shown for a `claude setup-token`-minted key (no `user:profile`
scope) — that's a token-format ceiling, not something this page could fix; it shows what IS knowable:
configured / order / active / exhausted.

New tests: `lib/claudeKeys.test.mjs` (+11 — the list-editing helpers, round-robin picking,
`pickKeyIndex`'s mode dispatch), `lib/claudeKeyMode.test.mjs` (new file, 7 — persistence, validation,
0o600, self-healing), `lib/claudeSession.test.mjs` (+2 — the seamless re-spawn-and-resume onto a new key,
and a same-key no-op), `lib/workspace.test.mjs` (+7 — every new control action, fallback-vs-equal spawn
behavior, and the end-to-end seamless-failover scenario: mark a live session's key exhausted and watch
it move onto the next key with zero restart). Full suite: 2054 passing.

**Deploy note: this release touches `lib/` (`claudeSession.mjs`, `claudeKeys.mjs`, `workspace.mjs`,
`protocol.mjs`, plus the new `claudeKeyMode.mjs`) — the engine (`claudstermind-sessiond`) needs a restart
to pick it up. The web half (`app.js`, `styles.css`) is applied on the next page load either way.** This
is, fittingly, the LAST manual restart this specific problem should ever require — every failover after
this one is automatic.

Also fixed as a prerequisite to this work: the existing `.secrets/claude-oauth-keys.csv` had its two
keys in the wrong priority order (the just-added secondary key was listed first, which is what forced
the `systemctl restart` onto the wrong account in the first place) — corrected via a backed-up,
fingerprint-only-verified rewrite so the original/primary token is first again.

## [1.21.12] - 2026-10-03
### Fixed — the Pact tree now shows agent-created files live (and drops deleted ones) without a reload

*"Whenever a new file is created by the agent in the Pact workspace, I have to hit reload for it to
appear in the tree. Can't I see it the moment it appears and un-see it the moment it's deleted?"*

`pactTreeRefresh()` already existed and was built for exactly this — it re-scans the tree while
preserving which folders you have open — but it was only wired to box/worktree switches, never to agent
file activity. The turn-end handler refreshed the change *colours* (`pactEdCheckChangedFiles`) but never
re-listed the tree, so a newly-created file stayed invisible and a deleted one lingered until a manual
reload.

Two hooks added:
- **Mid-turn, debounced:** when the agent runs a file-mutating tool (`Write` / `Bash` — the ones that
  create/move/delete, not content-only `Edit` or read-only `Read`/`Grep`), a tree re-scan is scheduled
  ~1.2s later. Debounced so a turn that writes a dozen files re-scans **once**, not a dozen times — a new
  file appears (and a deleted one disappears) within a second or two of the write, no reload.
- **At turn end, authoritative:** `pactTreeRefresh()` now runs on `result` alongside the existing
  change-list/diffstat/worktree refreshes, so the tree is definitively correct once the turn completes.

Both preserve your expanded folders (re-list root, re-expand what was open). New tests in
`lib/pactTreeLive.test.mjs` (the pure tool classifier + wiring presence). `app.js` only — web-only,
reload picks it up. Full suite 2028 passing.

## [1.21.11] - 2026-09-23
### Added — a "copy the whole file" button in the Pact viewer

*"The Pact agent generates deploy pipelines — whole .pact files with many modules/interfaces/tables I
have to copy and deploy. There's no button to copy ALL the text; I don't want to scroll thousands of
rows."*

The read-only viewer already let you click a line number to copy one module/interface; it had no
copy-everything. Added a ⧉ button to each box's control row (right next to the 🖨 PDF export, same
`.pact`/`.repl`/`.md` gate) that copies the entire file to the clipboard in one click. It reads the same
`active.content` the PDF export uses, so it grabs the whole file regardless of scroll position — no
selecting, no scrolling. Flashes ✓ on success, with the execCommand fallback for browsers without the
async clipboard API. (One caveat: in edit mode it copies the last content synced to the model; the
target case — a read-only generated deploy file — is exact.)

`app.js` only (web-only — reload picks it up). New test `lib/pactCopyAll.test.mjs`.

## [1.21.10] - 2026-09-23
### Fixed — a trivial capability with a multi-line @doc rendered SILVER instead of BRONZE

*"Why is this trivial capability coloured silver when it should be bronze?"*

Pact capability name-medallions are tiered by how much authority the cap carries: a **trivial** cap
(body is literally `true`) is BRONZE, up through gold for authority/GOV caps. The tier is decided by
`capCore()`, which strips a cap's `@doc`/`@model` annotations and strings and checks whether what
remains is exactly `"true"`.

Its string-strip regex was `/"(?:[^"\\]|\\.)*"/g`. The escape branch `\\.` uses `.`, which does **not**
match a newline — so a `@doc` string written across lines with Pact's `\`-at-end-of-line CONTINUATION
never matched, and its text was left behind in `core`. `core` was then not `"true"`, the cap missed
the trivial→bronze branch, and (not being `{C4}`/GOV either) fell through to SILVER. Verified against
the real `DSP|S2-GOV` in Ouronet's `03_DSP+.pact`: it was the **only** cap in its `{C1} Trivial
[bronze]` section rendered silver — its single-line-`@doc` and bare-`true` siblings (`DSP|GOV`,
`SECURE`) already computed to bronze — which is exactly the odd-one-out the user spotted.

Fix: `\\.` → `\\[\s\S]` (match any char incl. newline), so a continuation string is fully consumed.
Surgical — single-line strings are unaffected.

**Where this logic lives (answer to "is it a package I'd update for the explorer?"): no — it's NOT in
the shared `stoicsyntax-pact` package** (that only generates the tierless `pact-highlight.js`). The
tiered medallion engine is **four independent hand-maintained copies**. Both dashboard copies are fixed
here:
- `dashboard/public/pact-medallion.js` (the read-only file viewer — what the screenshot showed — and
  the `stoicmedallion` editor mode)
- `dashboard/public/pact-medallion-embed.js` (the `stoicpreview` editor mode)

The other two are in the **StoaExplorer repo** (`frontend-stoa` and `frontend-kadena`
`src/lib/pact-medallion.ts:110`), which carries its own copies — so it has the identical bug and needs
the same one-line fix applied and built/deployed there. (Longer term these four copies are begging to
be consolidated into the shared package, but that's a bigger migration, noted not done.)

New test `lib/pactCapCore.test.mjs` extracts the real `capCore` from both dashboard copies and proves a
multi-line-`@doc` trivial cap now classifies bronze. `app.js`-adjacent static assets only (web-only —
reload picks it up). Full suite 2021 passing.

## [1.21.9] - 2026-09-20
### Added — "Solo chat" on the Pact workspace: hide the editors so the chat fills the screen (per-device)

*"I need a way on the Pact workspace to extend the agent chat box to the whole screen area, effectively
hiding the other file viewers… but not globally toggable — separate per device. I want a smaller laptop
to be able to see only the chat box."*

A new toggle button (⛶) in the Pact chat header expands the chat/REPL column to the full workspace,
hiding the file tree, the editor grid, and the drag-grip. Click it again to restore the split.

**Per-device, deliberately not synced.** Pact has two persistence channels: the layout snapshot
(`pactStateSnapshot()` → `_ide-state.json`) is shared across every device viewing the workspace, while
localStorage keys like the chat-column width (`cm.pact.chatw.v1`) are per-device. Solo chat hangs off a
new per-device key, `cm.pact.chatfull.v1`, and is explicitly kept OUT of the synced snapshot — so
turning it on for a small laptop leaves a big monitor's split untouched, and vice versa. There's a
regression test asserting the key never appears in the synced snapshot, because that invariant *is* the
feature.

Details worth noting:
- The toggle button lives in the **chat header**, not the editor toolbar — so it stays reachable to turn
  back off after solo mode has hidden the editor region.
- The full-width CSS uses `!important` on `.pact-right` to override any inline flex left behind by a
  custom chat-width drag (`pactApplyChatW`), so the column actually spans the whole area regardless of a
  previously dragged width.
- **Mobile Pact already does this** — it's a one-screen-at-a-time app shell that defaults to full-screen
  chat with a ☰ menu to swap to the tree/editors — so this change is desktop-only; mobile needed nothing.

`app.js` + `styles.css` only (web-only — a reload picks it up, no engine restart). New tests in
`lib/pactSoloChat.test.mjs`; full suite 2015 passing.

## [1.21.8] - 2026-09-16
### Fixed — a mirrored Vite app's *nested* modules 404'd remotely, so it still white-paged on a phone

Follow-on to 1.21.7. That fix got the entry `<script src="/src/main.tsx">` to load, but the white page
persisted from the phone. Diagnosed to the root this time, with the app confirmed mounting *perfectly*
through the mirror locally (headless Chromium: `#root` full of real content, no app errors) — proving
it was neither a JS bug nor an app problem, but purely a remote/relay transport issue.

The entry module, once loaded, imports six **root-absolute** nested modules inside its own JS body —
`/node_modules/.vite/deps/react.js`, `/src/App.tsx`, `/@fs/…/ui.css`, etc. These are issued by the
browser's native ES-module loader, which the mirror's fetch/XHR runtime patch cannot intercept, and
they are not HTML so the 1.21.7 `<script src>` rewrite doesn't see them. They resolved to the origin
root and reached the dev server ONLY via Referer/cookie provenance. Reproduced exactly: a nested
module fetched with **no Referer and no cookie → 404**; the same module at the explicit
`/mirror/<port>/…` path → **200 unconditionally**. Over the HTTPS relay to a phone the provenance
doesn't survive (an intervening proxy or the browser's framed-context rules drop it), so every nested
module 404s and the app never mounts.

Fix (`lib/mirror.mjs`, new `rewriteJsImports`, applied to JS responses in `buildMirrorResponse`
alongside the HTML rewrite): root-absolute ES-module specifiers in served JS — `… from "/…"`, dynamic
`import("/…")`, and bare `import "/…"` — are rewritten to the explicit `/mirror/<port>/` prefix, so
each nested module is requested at a path-routed URL that needs no Referer and no cookie. Because
every JS response is rewritten, the whole module graph is covered transitively. `//host`,
`http(s)://…`, already-`/mirror/…`, relative, and bare-package specifiers are left byte-identical;
query strings (`?v=…`) ride along; a specifier can't contain whitespace, so the rewrite stays off
prose that merely contains the word "from".

**Verified end to end against the live dev server, not just unit-tested:** the real
codex-playground entry module was rewritten and all 6 of its nested URLs — then App.tsx's 16 deeper
ones — were fetched with zero Referer/cookie and all returned 200, i.e. the exact remote failure
condition, resolved. New tests in `lib/mirror.test.mjs`.

**Same deploy caveat as 1.21.7:** the remote-path rewrite runs on the **relay** (StoaNodePrime), so
this needs a **relay redeploy** to reach a phone. Also note the dev server being mirrored must
actually be running — a stopped dev server surfaces as the honest "mirror fetch failed: fetch failed"
(not a bug: start that port's dev server).

## [1.21.7] - 2026-09-16
### Fixed — a mirrored Vite dev app (e.g. Codex) showed a white page from a remote phone

*"I'm on mobile, remote, trying to access the Codex local build through the mirror. The page is white."*

Traced end to end, with the failure reproduced at each step rather than guessed. A Vite dev server
emits its entry as **root-absolute** module scripts — `<script type="module" src="/@vite/client">`
and `<script src="/src/main.tsx">`. The mirror injects a `<base href="/mirror/<port>/">`, but `<base>`
only bends *relative* URLs; a root-absolute `/src/main.tsx` ignores it and resolves against the
origin, so through the mirror it became `https://<relay>/src/main.tsx`, not
`.../mirror/<port>/src/main.tsx`. The runtime fetch/XHR patch couldn't save it either — the browser's
HTML parser fetches a literal `<script src>` directly, before any injected JS runs.

That left the entry module reachable **only** via server-side provenance routing (Referer/cookie).
Reproduced: `GET /src/main.tsx` → **404** with no Referer, **200** only with a mirror Referer; the
explicit `GET /mirror/<port>/src/main.tsx` → **200** unconditionally. On a plain local http load the
Referer/cookie holds, so it worked on the work machine — but through the HTTPS relay in a phone
browser it does not reliably hold, so the entry module 404'd and the app never mounted: a white page.

Fix (`lib/mirror.mjs`, new `rewriteRootAbsoluteAssets`, applied inside `injectBase`): root-absolute
`src`/`href` on `<script>`/`<link>` tags are rewritten to the explicit `/mirror/<port>/` prefix.
This loads the entry deterministically with no provenance guessing, **and** bootstraps the whole
downstream module graph — each module is now loaded from a `/mirror/<port>/…` URL, so the Referer on
its own nested `import`s carries the prefix too. Only a single leading `/` is touched; `//host`,
`http(s)://…`, already-`/mirror/…`, and relative URLs are left byte-identical. Verified against the
real running codex-playground HTML (`:3007`): both entry scripts now rewrite to the `/mirror/3007/…`
paths that return 200. New tests in `lib/mirror.test.mjs`; full suite 2007 passing.

**To use it from your phone:** the HTML rewrite for the *remote* path runs on the **relay**
(StoaNodePrime), not the work machine — the work-machine bridge sends the dev server's raw HTML and
the relay shapes it. So this needs a **relay redeploy** to take effect for mobile, not just a local
web restart. (Direct local `http://<workmachine>:<dashboard>/mirror/<port>/` access picks it up on a
plain web restart.)

**Two known limits left, deliberately not bundled in** (each is defense-in-depth whose necessity
couldn't be confirmed without testing on the device, and this touches shared security-sensitive proxy
code): (1) if the production relay's external nginx strips the Referer path, nested module requests
would fall back to the `cm_mirror` cookie, which is `SameSite=Lax`/no-`Secure` and may not ride a
framed HTTPS request on mobile — if nested modules still 404 after the relay deploy, hardening that
cookie to `SameSite=None; Secure` on HTTPS is the next step. (2) Vite's HMR WebSocket (`:<devport>`)
still isn't rewritten by `rwWs` (it compares full host incl. port); this only costs live-reload, not
the ability to load and test the build, so it's out of scope for the white-page fix.

## [1.21.6] - 2026-09-13
### Added — a genuine outlier reply now collapses instead of taking over the screen

*"His answers started at R#906, now at R#924, and they are so huge in text amount I can't even
follow. Is there anything we can do to shorten the delivered answer, not the work?"*

Measured the actual conversation rather than guessing: an 11-reply stretch ran 35 to 3,409
characters — normal, readable — except four genuine outliers in the SAME stretch: **14,045 / 13,326
/ 32,259 / 27,349 characters.** One single reply ran to nearly 4,000 words in one chat bubble.

This can't and shouldn't rewrite what the model chose to say — the work is exactly as valuable
however long it took. What it can do is stop an outlier from dominating the screen: past 6,000
characters (comfortably above the largest normal reply measured, comfortably below the smallest real
outlier), a reply now collapses to a fixed height with a fade and a "▾ Show full reply (32,259
characters)" button. Nothing is removed or summarized — the full text is one click away — it's just
not forced on you by default. Shared by Core and Pact through one function each, so the two workspaces
can't quietly disagree about what counts as "too long." New tests: `lib/wsReplyCollapse.test.mjs`
(10 cases, pinned against the real measured sizes above, plus wiring checks for both call sites and
the CSS rule).

### Fixed — a wrap could hand the model its own unanswered question and let it self-approve

Investigating the same reply asked a second question: *"before my prompt the engine already did a
compact... it's still not done, because the wrapping interrupted it."* Traced the actual sequence on
disk. The wrap did NOT interrupt anything — the reply just before it was complete and well-formed,
ending in a legitimate question: *"Does this design look right? Approve it and we move to
planning."* What happened next is more serious than an interruption: a roll seeds the fresh segment
by submitting the ENTIRE carried-forward recap **as if it were a new message from the user**
(`ClaudeSession.roll()` — the seed is literally `this._inbox.unshift(...)`, the first input of the
new session). So the model's very next input read like a continuation of a dialogue it had never
gotten an answer to. With nothing telling it otherwise, it answered its own question — *"Confirmed —
the design looks right. Please proceed to planning."* — and was one step from acting on an approval
that was never actually given. The user's real next message, arriving 84 seconds later ("so go ahead
with the planning, or have you lost context?"), caught it before any planning work happened — this
time.

`buildSeedText` (`lib/conversationRoll.mjs`) now checks whether the carried-forward tail ends on the
agent's own unanswered question — a "?" anywhere in roughly its closing stretch, not only the exact
last character (the real message ended "...move to planning.", the question sat a sentence earlier) —
and if so, appends an explicit note directly after it: *this is an automatic recap, not a real
message from your user; the question above is still unanswered; do not assume it was approved.*
New tests in `lib/conversationRoll.test.mjs` (5 cases) reconstruct the real sequence and confirm the
note fires exactly when it should and stays silent otherwise (a user's own trailing question, a
non-question tail, a tool row after the question).

Full suite: 2005 tests, all green. `conversationRoll.mjs` is `lib/` — deploying restarts the engine
and will interrupt any turn in flight. The reply-collapse UI is `app.js`/`styles.css` only — web-only,
safe anytime.

## [1.21.5] - 2026-09-12
### Fixed — one code block rendered as several, whenever a reply nested a real fence inside a longer one

*"When the agent gives me text in a copy-paste box, sometimes the UI thinks they are multiple[s] of
them when in fact it's one and the same."*

Confirmed against the actual message that triggered the report, pulled straight from disk. The reply
had written, verbatim: *"using the four-backtick wrapper (learned from last time, since there's a
nested TS code block inside)"* — a `````-fenced handoff document with two real ```ts code blocks
inside it, deliberately wrapped so the WHOLE document (backticks included) could be handed over as
one paste-able unit. That's correct, standard CommonMark: a fence opened with N backticks is closed
only by a line with AT LEAST N of its own.

Both of Claudstermind's markdown renderers ignored fence length entirely — Pact's `md-mini.js`
(`/^```/.test(line)`, used for chat bubbles and the Ouronet `.md` viewer) and Core's `app.js`
(`` /```([\w+-]*)\n?([\s\S]*?)```/g ``) — so the FIRST ``` of ANY length closed the block, including
the wrapper's own real inner fences. Run against the actual message before the fix: **3 mismatched
matches**, the first one ending mid-sentence at "with one extra line:" — the prose intro, the first
code snippet, and the trailing prose all torn into separate, wrongly-bounded pieces, one of them
rendering as the empty, mislabeled "CODE" box in the report. After: **1 block**, both inner snippets
intact verbatim inside it, prose before and after in its rightful place.

Fixed in both renderers by tracking the actual backtick-run length: a shorter run inside the block is
content, never mistaken for the close. `md-mini.js`'s existing test file gained the real reproduction
as a case; Core's fence logic was pulled into a testable `wsFindFences()` (previously untested — this
is its first coverage). 27 new tests across `lib/mdMini.test.mjs` and the new `lib/wsFindFences.test.mjs`,
run directly against the real failing message as ground truth, not just synthetic cases. Full suite:
1991 tests, all green. Web-only (`app.js`/`md-mini.js`) — deploying restarts nothing but the page.

## [1.21.4] - 2026-09-12
### Added — a Bash call that can never resolve is now refused before it starts

*"Do you still have REPL tests running? I still see 11 agent pills on."* — asked directly, the Pact
agent checked and answered *"nothing of mine is running… zero leftover background shells."* Both were
partly right and partly wrong, and the gap between them was the actual bug.

11 real OS processes were alive, verified directly: each was a background Bash call shaped like
`nohup timeout 2400 pact some.repl > out 2>err & ...; until grep -qE "<done marker>" out; do sleep N;
done`. The `pact` run inside every one of them had already exited or crashed, hours earlier (the
oldest's output file hadn't changed in over 12 hours) — without ever printing the exact string its
own watcher loop was told to wait for. So each loop kept polling a file that would never change
again, forever. Nothing was wrong with the turn, nothing was stuck in the sense of "frozen" — these
were just unkillable-by-their-own-logic zombies, permanently counted by the engine's background-task
tracker and shown as "still working" with no way to ever resolve on their own.

**Why the agent's own check missed them:** it grepped process names for the literal string `pact`.
None of the 11 leaked watchers contain that word in their own command — the `pact` invocation was a
separate, earlier, already-finished statement. A check for the wrong signal, not a lie.

**Why the command looked bounded and wasn't:** it already contained the text `timeout 2400` — but
that timeout wraps the `pact` run being waited FOR, not the loop doing the waiting. A `timeout` on the
awaited command has never bounded the watcher; there is no way to fix that from the outside once the
command is already running, because nothing else in this system holds a handle on that specific OS
process to intervene later.

**The fix acts before the command starts.** `lib/bashPollGuard.mjs` is a PreToolUse hook — the SDK
calls it for every Bash tool call before the shell ever runs. It detects the "poll a condition, sleep,
repeat" shape (`until`/`while ... do ... sleep ... done`) and checks whether THAT SPECIFIC loop — not
some other, earlier statement in the same command — carries its own wall-clock ceiling. If not, the
call is denied with a reason the model can act on immediately: wrap the wait loop itself in `timeout
<seconds> bash -c '...'`, or give it an elapsed-time/iteration exit, and resend. Deliberately biased
in one direction only — a loop that's actually fine costs one extra round trip to confirm; a loop
that's actually unbounded costs an unresolvable process for as long as the engine runs.

Wired into every session via `_buildOptions()` in `lib/claudeSession.mjs`, so it applies everywhere,
not just Pact. New tests: `lib/bashPollGuard.test.mjs` (13 cases covering the real failure shape, the
`2>&1`-ampersand trap, nested wrapping, and the safe cases that must still pass through untouched)
plus a `claudeSession.test.mjs` case proving the hook is actually wired into what a live session sends
the SDK, not just correct in isolation.

The 11 processes already leaked before this shipped were killed by hand (verified: the live
conversation's own process was untouched, 0 children remain). This is a `lib/` change — deploying
restarts the engine and will interrupt any turn in flight. Full suite: 1980 tests, all green.

## [1.21.3] - 2026-09-12
### Fixed — an orange (queued) bubble disappeared just from switching browser tabs

*"I sent an orange bubble prompt, it appeared, I moved away from the page — didn't close it, just
selected another open browser tab — came back minutes later and it's gone."*

It hadn't sent, and it wasn't lost — it just stopped being drawn. `visibilitychange → hidden` (which
fires on an ordinary tab switch, nothing close to an unload) folded the queued message into the
durable outbox and then **nulled `t._queue`** — the ONLY place the orange bubble is ever rendered
from. So the moment you looked away, the one thing keeping it on screen was deliberately erased,
and it stayed gone until the turn you were waiting on finally finished and the outbox happened to
flush. The message was safe in `localStorage` the entire time; the chat just stopped saying so. (A
second, quieter cost of the same wipe: `pactAutoPending` also reads `t._queue` to know whether
auto-continue may fire another round — with it blanked, a backgrounded tab could look like nothing
was waiting and risk stacking a second prompt on one still genuinely pending.)

Core's equivalent (`wsQueueSave`) never had this problem — it has always mirrored the queue to
storage and left memory alone, only restoring from storage after a REAL reload. Pact now does the
same: the outbox exists purely for the one hazard it can't otherwise survive (a mobile OS killing a
backgrounded tab with no unload event at all), and `t._queue` is left exactly as it was otherwise —
still rendered, still counted as pending, still drained normally when the turn ends.

That reintroduces a real risk this session has hit before ("why was this sent multiple times") —
the live queue drains normally AND a stale backup could also fire from the outbox later. Closed by
tagging each backed-up item with the outbox id it was stored under, and purging that id the moment
the live queue actually handles it (sends it, or you delete it with the ×) — so a backup can never
outlive the thing it was standing in for. New pure helpers `pactQueueNeedingBackup`/
`pactQueueOutboxIds` plus wiring checks: `lib/pactOutboxBackup.test.mjs`. Full suite: 1965 tests,
all green. Web-only (`app.js`) — deploying restarts nothing but the page.

## [1.21.2] - 2026-09-12
### Fixed — a conversation slot created on one device was invisible on every other device

*"Multichat is ticked on desktop, 2 chats — main and exocortex. Why don't I see the same thing on
mobile? It has to be tied to the same thing, not independent."*

It was independent — and worse than it looked. `p.convSlots`, the list multi-chat picks from, is
`localStorage` on ONE pane in ONE browser. Adding "Exocortex" as a second chat on the laptop wrote
that slot into the laptop's own layout only; a phone loading the same repo starts every pane from
`wsDefaultConvSlots()` — just Master — with no way to learn a second conversation exists, let alone
which slot number or worktree it lives on. Exactly the same shape as the draft, worktree and elapsed-
timer bugs already fixed this session: state that belongs to the CONVERSATION, kept on the box —
just one level up, this time the very *list* of conversations was on the box.

The fix adds no new storage or API. Every slot conversation that has ever been prompted is already a
real, separate, server-known workspace, and it's already exactly one row of `history` — the same list
every device fetches automatically on connect for "All conversations" — with the slot number encoded
right in `workspaceId` (`repo@worktree#slot`). So any device that has fetched history already has
everything it needs to discover a slot another device created; it just never looked. `history` now
gets merged into every pane's own `convSlots` the moment it arrives, for every device, so multi-chat's
picker converges to the same set everywhere. A slot mid-edit locally — typed into, not yet saved to
history — is never overwritten; only slots this device didn't already know about get added.

One thing this does **not** change: whether multi-chat is toggled *on* is still a genuine per-device
display preference — a phone reasonably wants one box at a time where a laptop wants a grid. What's
fixed is that once you flip it on, the phone now offers the exact same conversations the laptop does,
instead of just the one it happened to create for itself.

New tests in `lib/coreMultiChat.test.mjs`: discovery, no-overwrite-of-local-edits, other-repos-ignored,
and a same-reference return when there's nothing to discover (no needless re-render). Full suite:
1957 tests, all green. Web-only (`app.js`) — deploying restarts nothing but the page; reload to pick
it up.

## [1.21.1] - 2026-09-12
### Fixed — the "Working…" timer flashed 0:00 before jumping to the real elapsed time

*"Went back to exocortex chat, the timer for working got back down to zero, and after a few moments
it picked up its real timer, of 11 minutes, and still no output. Is it really not stuck?"*

It wasn't — the turn had 54 assistant messages and 33 tool results in its session log, and was still
writing when checked. But the timer briefly lying about its own age is exactly what makes a genuinely
working turn indistinguishable from a stuck one, so the doubt was reasonable.

The pane's status arrives from two different frames: the fast, shared `sessions` list broadcast (goes
to every connected client) and the slower, per-pane `resync` reply. Only `resync` ever adopted the
authoritative `turnStartedAt`/`lastActivityAt` clock. So on a return, the broadcast could flip the
pane to "busy" first — and `paintPane`'s local fallback (`if (busy && !p._busyAt) p._busyAt =
Date.now()`) stamped the current instant into the gap. The elapsed label prefers the real value but
had none yet, so it showed ~0:00 for exactly as long as the broadcast beat the resync — then the
resync landed with the true `turnStartedAt` and corrected it. Nothing was lost or reset; the display
briefly lied about it.

Both frames now go through one function, `wsApplySessionFields`, so the authoritative clock can't be
adopted on one path and forgotten on the other. New regression test: `lib/wsApplySessionFields.test.mjs`.

**Separately, worth knowing:** there is already a stuck-turn detector — the Stop button turns amber
past 5 minutes of real silence and red past 12 ("⚠ Stop — likely stuck") — driven by the same
`lastActivityAt`, which only advances on genuine output. It didn't fire here because the turn wasn't
silent; it was correctly quiet. That detector is easy to miss (small text on one button); a more
visible "last activity" readout next to the elapsed timer is the natural next step and is not yet built.

## [1.21.0] - 2026-09-12
### Added — every conversation keeps its own half-written message

*"Moving between chats of the same repository preserves the text I typed in the master chat, when in
fact the exocortex chat should have its own chat typing text save capabilities."*

Pact has had this since it had tabs: each tab carries its own `t.draft`, saved on every keystroke and
restored when you return. Core kept **one** `p.draft` on the pane, and conversation slots were added
afterwards and share that pane — so a half-written message followed you from Master into Chat 2 and
back, and whichever conversation you happened to send from consumed it.

Same defect as the worktree one fixed in 1.20.8, in a second place: **state that belongs to the
conversation, stored on the box.** The transcript was already kept per slot; the draft never was.

Two details that matter:

- The draft is parked by reading the **textarea**, not `p.draft` — that mirror is written by an
  `input` listener and a debounced save, so it lags whatever was typed in the last moment.
- `paintPane` deliberately never writes the box's value (it would clobber your typing mid-sentence),
  so the handover puts it there itself and re-sizes the box to what it now holds.

Measured end to end: type in Master → ＋ → **box empty** → type in Chat 2 → back to Master → *"MASTER
half-written message"* → back to Chat 2 → *"CHAT2 different message"* → **full page reload** → still
there. Drafts persist with the layout, one per conversation.

### Fixed — every vendored hook failed with "Permission denied"

The first line of a real session was `PreCompact […/save-session-context.sh] failed: Permission
denied`. Measured: **0 of 18** vendored `.sh` files carried the executable bit — and neither do they
upstream, because git only records the bit for files committed as `100755`. So every hook bee and
wasp register (`SessionStart`, `UserPromptSubmit`, `PreToolUse` on Bash, `PostToolUse`, `Stop`,
`SessionEnd`) failed the instant it fired, silently apart from that one line.

Upstream's packaging is upstream's business right up until we vendor it and ship it as part of
ourselves — then it is ours. `scripts/sync-plugins.mjs` restores the bit after copying (`cpSync`
faithfully copies a mode that is wrong), and `--check` now fails on it, so a future re-vendor cannot
quietly undo it.

1,947 tests pass; smoke clean. **Deploy note:** web-only.

## [1.20.9] - 2026-09-12
### Fixed — a stalled prompt disguised as a passing remark

*"What is that engine note error? It seems processing that blue prompt stalled, so I had to stop and
reload."*

The note itself is the Agent SDK's own words, passed through verbatim —
`[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null`. Claudstermind's part is
deciding **how loudly to say it**, and it was getting that wrong.

A `result` frame carrying `is_error` is either a turn that genuinely died or a remark about a turn
that worked, and the SDK sends both with the same `subtype: "error_during_execution"` — so the
subtype cannot separate them. What the turn *did* can. The rule was `_turnOutput`, set by `assistant`,
`assistant_delta`, **`tool_use` and `tool_result`** — even though its own docstring asked "did the
current turn produce anything *the user can see*?"

Tool calls are the engine talking to itself. So a turn that ran four tools, never answered, and then
errored was classified as a working turn with a remark: a quiet beige ENGINE NOTE under a prompt with
no reply. That is exactly the "the prompts are stuck" report this classification exists for, wearing
the disguise built for successful turns. A bare `output_tokens` count was accepted as proof too — the
same loophole by another name, since tool calls burn tokens.

An answer is now **text the reader actually got**. Everything else — tools, token counts, an
`assistant` frame carrying only tool-use blocks and therefore empty text — gets the red row and the
▶ resume / ✕ discard buttons, which is what a stalled prompt deserves. A turn that really did answer
still gets the quiet note, which is the behaviour this was built to protect.

One existing test asserted the old rule directly and has been rewritten rather than worked around;
its two wrong cases are now the two that must fail.

### On reloading the engine mid-turn

The instinct in the report is right, with one distinction. A **web-only** Reload does not interrupt
anything — the session engine and every running agent keep going, which is why the deploy panel says
so. A Reload that restarts the **engine** kills every in-flight turn. `lib/deployPlan.mjs` decides
which kind a change is, and the panel shows the agent count before you press it.

1,942 tests pass; smoke clean. **Deploy note:** touches `lib/workspace.mjs` — this one DOES restart
the agent engine and will interrupt a running turn. It joins 1.20.1–1.20.3 in that queue.

## [1.20.8] - 2026-09-12
### Fixed — one worktree for the whole box, and a repointed pane that never loaded

*"Went to the Chat 2 page, wrote Exocortex on the first line, then wanted to move to the Master chat.
Exocortex was still selected in the workspace … I selected it, but the text bubbles of the main
workspace didn't appear, I had to force a reload of the page."*

Two defects in one flow.

**The worktree belonged to the box, not to the conversation.** Core kept `worktree` on the pane;
conversation slots were added afterwards and share that pane. So putting Chat 2 on `exocortex` moved
every other conversation in the box onto `exocortex` too — ★ Master included. Pact has never had this
problem: its worktree has always been per-tab (`t.worktree`). Core now uses Pact's model.

- The worktree is recorded against the **conversation**, and travels with it when you switch.
- **★ Master is tied to `main`, always** — a write to it is a no-op, not a silent store, and its
  picker is *disabled and says why* rather than quietly refusing. A single-chat pane is untouched and
  still picks freely, exactly as it always has.
- A layout saved before this keeps the worktree it had: the pane's value is adopted into its slot
  once, rather than every upgraded layout silently snapping to `main`.

**Changing the worktree never fetched the conversation.** It re-keyed the pane and repainted it, and
stopped there — so the box showed whatever it was holding. The only code path that opened a
conversation for a repointed pane was a page reload, which is exactly what had to be done. Both
pickers go through one place now, which asks — and says *loading*, not *empty*, while it waits. The
**repo** picker had the identical hole: picking a repo left the box blank until a reload too.

Measured, the reported flow end to end: repo picked → **105 rows arrive at once** (0 before);
multi-chat on → Master's picker disabled; Chat 2 → `exocortex`; **back to Master → `main`, 105 rows,
no reload**; back to Chat 2 → `exocortex` remembered.

### Fixed — "chat disabled" because a file was edited

*"It says the page is 1.20.7, but from the deploy I see neither localhost nor remote is updated to
1.20.7. Isn't this a bug?"*

Yes — and `lib/version.mjs` already documents the distinction the gate then ignored. `/api/version`
returns two numbers: `version` is re-read from package.json on **every call**, so it is whatever is on
disk right now — the Admin panel's *Pending* — while `runningVersion` is frozen at first read: the
code actually loaded and executing. The panel deliberately shows them as two different numbers.

The chat gate took `version`. So the moment a version was bumped on the work machine's disk — before
any reload, deploy or restart — every open browser began claiming to be the new build, and chat was
disabled against an engine that had not changed and did not need to. Nobody had done anything; a file
had been edited. It now compares **running to running**. The header chip still shows *Pending*, which
is the right number there: it is what a deploy would produce.

**Known and NOT fixed:** a *web-only* Reload still trips the gate. It advances the web process's
version while the session engine — which by definition did not change — keeps its own, so the numbers
differ and chat is blocked for no real reason. The honest fix is to gate on the version at which a
**daemon path** last changed rather than the app version, since `lib/deployPlan.mjs` already knows
exactly which paths those are. Written down rather than half-done.

1,937 tests pass; smoke clean on five routes. **Deploy note:** web-only, no daemon path changed.

## [1.20.7] - 2026-09-12
### Fixed — the worktree list vanishing again, this time caused by 1.20.6

*"I saw it just before, but right now it has disappeared (I deployed 1.20.6)."*

My own regression, one version old. 1.20.6 made the picker ask for the repo's worktrees, and marked
the repo as asked so the request wouldn't be re-sent on every paint. It **never unmarked it** — while
`st.worktrees[repo]` is only ever written when a reply *arrives*. So a single missed reply left the
list empty for the entire life of the page.

And a deploy is precisely when a reply goes missing: it restarts the web process **and** sessiond, and
the worktree list comes back over the SSE stream rather than as the POST's response — so the round
trip can break at either end. Deploying the fix is what triggered the bug in the fix.

Released at both ends, because there are two ways to lose it:

- **near end** — the POST itself fails (the server is down mid-deploy): the latch is released on the
  spot, so the next paint asks again.
- **far end** — the POST succeeds but the stream carrying the answer dies. Nothing local can observe
  that; only a reconnect proves it happened. Every reconnect now forgets what it thinks it asked and
  re-asks for every repo on screen — **unconditionally**, not just where the list is missing, because
  a list that is merely stale (a worktree made from another terminal, or by the deploy) looks exactly
  like a list that is right. Driven from the same `hello` handler as every other reconnect catch-up.

This is the same shape as `fitRisers` pinning `width: 0` and recording the failed attempt as done —
a latch with no release turns one lost message into a permanent wrong answer. I had written that rule
down and then wrote the same bug again.

1,928 tests pass; the picker reads `main, exocortex, + new…` in all four states. Web-only deploy.

## [1.20.6] - 2026-09-12
### Fixed — a worktree that exists, missing from the list, and the one route to it refusing

*"Tried to create a new workspace in the new chat 2 tab, and it didn't work. If exocortex workspace
does exist, it didn't appear in the list."*

It does exist — `git worktree list` shows it. Measured on the real page, one pane, four states:

| | worktree dropdown |
|---|---|
| after picking the repo by hand | `main, exocortex, + new…` |
| **after a reload** | `main, + new…` |
| **in chat 2** | `main, + new…` |
| after re-firing the change | `main, exocortex, + new…` |

Two independent defects, and it takes both to produce the dead end:

1. **The client only ever asked when a person CHANGED the repo** — the dropdown's change handler and
   the sidebar pick, the only two call sites there have ever been. A pane restored from the saved
   layout already *has* its repo, so neither fires and the picker falls back to `[{name:"main"}]`.
   Every restored pane has been showing a truncated list for as long as worktrees have existed;
   opening a second conversation is merely where it got noticed. The picker asks for itself now —
   once per repo, from the one place every pane with a repo passes through.

2. **A refused create returned before publishing the list.** With the list empty, "+ new worktree…"
   is the only route left, and a name already on disk is refused with *"already exists — pick it from
   the list instead of creating it"* — pointing at a dropdown that did not contain it. The refusal
   now says why **and then publishes what exists**, so the instruction can be followed.

Verified: all four states above now read `main, exocortex, + new…`, and a refused create emits both
the error and a worktree list containing the thing that already exists. 1,927 tests pass.

**Deploy note:** touches `lib/workspace.mjs`, so this one DOES restart the agent engine and will
interrupt a running turn. It joins 1.20.1–1.20.3 in that queue.

## [1.20.5] - 2026-09-12
### Fixed — a short answer had no room for its medallion and buttons, so they were drawn on top of it

*"If a chat is too short to properly show the medallion and all the other buttons, it needs to be
enlarged to the minimum size that allows for all the buttons to show properly."*

The R# medallion and the ⧉ ↩ ⤴ ★ beside it were five separately **pinned** boxes — the medallion at
`left: 6px`, the buttons at `right: 6/30/54/78px`. A pinned box contributes nothing to its parent's
width, so a bubble sized to a short answer had nowhere to put them, and since the buttons carry
`z-index: 2` against the medallion's `1`, they were drawn straight over it. Measured on a real
transcript: **R#7,767 in a 153px bubble, medallion 65px, four buttons — a gap of −21px.**

A bigger `min-width` would only move the guess (how many digits will an R# reach, how many buttons
will stand there). The five now sit in one **in-flow** flex row pulled onto the bubble's top edge, so
the bubble's own intrinsic width includes them and the browser widens a short answer to exactly what
they need — and keeps doing it when a digit or a button is added.

Measured after, Core and Pact, 1400×900 and 412×915:

- 117 Core answers + 45 Pact answers, **0 overlapping** (worst gap was −21px, now +24px minimum)
- medallion at x=7, y=−9 and buttons 7px from the right edge — *pixel-for-pixel where the pins put them*
- button order unchanged (⧉ ↩ ⤴ ★), all visible, all inside the bubble
- **total bubble height identical**: 32,531px across 117 bubbles before and after, same scrollHeight

Two notes. The specificity was measured, not assumed — the first attempt used two classes, tied with
`.ws-assistant .ws-copy-btn`, lost on source order, and left the −21px overlap exactly as it was.
And the row may wrap, which never happens in practice (every row 20px at 1400/700/460px) but turns an
overflow into an extra line in a column narrower than the row itself.

**Still open:** the prototyping lab has the same pinned-corner pattern, and never showed it because its
synthetic numbers are P#1–P#40 — three characters wide, which clears the buttons. Real four- and
five-digit numbers are what exposed it.

**Deploy note:** web-only. No daemon path changed — no `sessiond` restart, no interrupted turn.

## [1.20.4] - 2026-09-12
### Fixed — coming back from a second chat left the type box dead

*"I created a new chat, I come back to main chat, the typing box, I still can't type in it. In order
to make it work I need to force full page refresh."*

Reproduced on the real page before anything was changed: pick a repo → tick multi-chat → ＋ → click
★ Master, and the pane came back `disabled: true`, placeholder "Read-only — …".

When an `open` reply lands, the pane decides whether it may be typed in. That decision was written as
a **whitelist of live modes** — `resume` and `restore` — with read-only as the *default*. Two modes
were added later and neither was added to the list:

- `conv-switch` — the conversation tab strip (this bug),
- `recover` — a dead key re-derived to the canonical one.

Both fell into the default, so the pane came back read-only: `promptEl.disabled`, a `send()` that
returns at its first line, and no resync at all — resync skips read-only panes, which is the *other*
half of the same report, "the main conversation doesn't load, I need to hit refresh". One defect, both
symptoms; a reload was the only way out because a fresh boot uses `restore`, which was on the list.

Read-only has exactly one legitimate origin: the history column's 👁, which means *show me this,
don't touch it*. So the default is inverted and the exception is the thing that gets named
(`wsOpenIsReadOnly`). A mode nobody thought about now attaches live — at worst opening a conversation
in two boxes, a supported state the server's single-writer turn lock already serialises — instead of
silently taking the keyboard away.

Verified on the live page: two create-and-return round trips, master's 137 rows arriving each time,
characters going into the box each time — and 👁 still locks, at 1400×900 and at 412×915.

### Fixed — a phone box that took text it could never send

Found while measuring the above. On a phone the visible box is the cockpit's own, and it was never
told about `p.readonly` — measured `mcDisabled: false` on a pane whose own textarea read
`disabled: true`. So a 👁-opened conversation accepted every keystroke and then dropped it. The
cockpit is told now, and says why instead of going quietly inert.

**Deploy note:** web-only. No daemon path changed, so this one does not restart `sessiond` and does
not interrupt a running turn.

## [1.20.3] - 2026-09-12
### Fixed — a phantom workspace called `main#1`, and the main conversation lost behind it

*"Creating a new chat, I am shown as a workspace main#1 although that is no existing workspace;
coming back to main, this fake non-existing workspace is selected … I then have to refresh."*

Multi-chat gives a side conversation its own identity by appending `#<n>` to the workspace id
(`Claudstermind@main#1`). `parseWorkspaceId` split on the last `@` **only**, so the slot suffix landed
in `worktree` — and the whole chain followed from there:

1. the open reply reported `worktree: "main#1"`,
2. the pane adopted it verbatim (`p.worktree = data.worktree || p.worktree`),
3. the picker kept it as "the pane's own value" and showed it as a **selectable worktree**,
4. every key derived from repo + worktree was then wrong, which is why the main conversation was
   unreachable until a reload.

A real worktree name can never contain `#` (`createWorktree`'s `SAFE_NAME` is letters, digits and
`._-`), so a trailing `#<digits>` is unambiguously the slot. It is now parsed as its own field and
kept out of the worktree name. The client also refuses a worktree containing `#`, because a pane
should not be poisoned by one bad frame even if a server sends one again.

**This was introduced by 1.20.1.** Making a brand-new conversation open empty meant returning the
parsed repo/worktree for an id that had never been parsed on that path before — which is what
surfaced a latent flaw in the parser. Five other call sites in the store were affected too: history
rows and summaries for a slot conversation reported the same phantom worktree.

`parseWorkspaceId` now returns `{ repo, worktree, slot }`. The added field is additive — existing
destructuring keeps working and now gets the **correct** worktree.

## [1.20.2] - 2026-09-12
### Fixed — switching back to the main conversation left it blank

*"Coming back from chat 2 to main chat … the main conversation doesn't load, I need to hit refresh."*

`wsSwitchConvSlot` cleared the transcript and then waited for an `open` round-trip to refill it. So
the pane was empty for as long as that took — and **permanently** empty whenever the reply never
landed. There are two ways for that to happen and both are silent: the resolution discards a reply
whose `gen` has moved on (it `continue`s without applying it), and the 8-second timeout only clears
the loading flag. Either way you were left looking at nothing, with a reload as the only way back.

A conversation you leave is now kept, and the one you return to is on screen immediately. The
authoritative copy still arrives and replaces it, exactly as before — the difference is that a slot
you have already visited is instant and **cannot come back blank**.

### Added — × to close a conversation
*"The chat 2 new conversation needs an X button to close it."* Every tab but the ★ master now has
one. The master does not: it is the conversation every bookmark, image path and saved session keyed
on before multi-chat existed, and closing it would strand all of them. Closing removes the slot from
the pane's view; **the conversation itself is untouched on disk**, which is why it asks nothing.

### Added — the first line of the first prompt names the conversation
*"The first line in the first prompt must define the chat's name, same as in pact."* It now does, by
the same rule Pact has always used (first non-empty line, collapsed whitespace, 40 chars + ellipsis).
Only on a slot still called "Chat N" with no history yet — renaming a conversation you have already
named, or one already underway, would be the app deciding it knows better.

## [1.20.1] - 2026-09-12
### Fixed — a new chat box said "That conversation could not be opened."

Ticking **multi-chat** and adding a chat makes a slot id (`repo@main#2`). That conversation has no
live session, no saved workspace row and no saved session — so `_liveOrSavedState` returned `null`
and `_openTranscript` reported it as a **failure**, in red, over an empty transcript, on a chat box
you had just created and had every right to expect to be empty.

Opening a new conversation is the most ordinary thing there is. An id that parses as a workspace id
(`repo@worktree`, optionally `#slot`) now comes back as an empty conversation with `status: "idle"`.

### Fixed — "a worktree named X already exists" did not say what to do
True and useless: the worktree you asked for is right there in the list you just came from, and the
next move is to pick it, not to invent a second name. Reported as *"I couldn't create a workspace"* by
someone who already had one. It now says so.

**Without swallowing real failures:** an id that names no conversation and is not workspace-shaped — a
stale uuid from a dead link — still reports that it could not be opened. Turning every miss into a
blank conversation would hide a broken reference behind an empty screen, and there is a test pinning
each side of that line.

## [1.20.0] - 2026-09-12
### Added — bee, wasp and nectar ship WITH Claudstermind

*"Native claudstermind level means implemented at the level of the scaffold we are constructing, same
as hermes. So claudstermind won't need to load it from the marketplace — it will just have it as part
of itself."*

The three plugins are vendored under `plugins/` and handed to **every** session via the SDK's
`plugins: [{ type: "local", path }]` option. A clone of this repo has them on any machine, with
nothing to install and nothing to enable.

They were a per-**machine** setting before, and that was quietly costly: on the work machine only
`nectar` was switched on — `bee` and `wasp` were present and off — so the same prompt got a different
methodology depending on which box answered it, and a fresh clone got none of them with nothing on
screen saying so.

Verified against a live session rather than trusting the option: `plugins: 3 entries`,
`slash_commands: 129` (including `bee:add-phase`, `bee:audit-spec`, …), `agents: 50`, `skills: 37`,
result `success`.

- **Absolute paths, deliberately.** A session's `cwd` is the repository it is *working on*, not this
  one; a relative path would resolve against that repo and find nothing.
- **bee before wasp**, because wasp's own README calls itself an additive layer on top of bee.
- **A missing plugin directory is skipped, never thrown.** A broken vendor tree must not be the
  reason you cannot talk to your agent.
- **`node scripts/sync-plugins.mjs`** re-vendors from the upstream checkout; `--check` reports drift
  and writes nothing. `plugins/.vendor.json` records the upstream remote, the source commit and each
  plugin's version, so "which bee is this?" is answerable from the repo alone.

A copy rather than a submodule or subtree: these are ~7.6 MB of markdown that change when a new bee
ships, and a plain copy keeps `git diff` readable — which is what you want to see before accepting
someone else's workflow changes into your agent.

**Context cost, stated plainly:** every session now lists 129 slash commands, 50 agents and 37 skills.
Skills load by progressive disclosure so their bodies are not in context, but the listings are. If
that proves expensive, the fix is a per-conversation opt-out, not a smaller vendor set.

**Licence, for Ch.4:** `bee` carries MIT and `wasp` is ours. `nectar` had no LICENSE file when
vendored, and neither did the `wasp-dev` root; permission was given directly by its author. The issue
at publish time is not consent — it is that redistributing unlicensed code leaves everyone who clones
Claudstermind in the same ambiguity, with no author to ask. Get it in writing before Ch.4.

## [1.19.3] - 2026-09-11
### Fixed — coming back to a backgrounded tab could hang for over a minute

*"Sometimes when I come back it hangs and I need to refresh. Is this a bug?"* Yes, and it is a missing
trigger rather than broken code.

A stream is only declared dead after `WS_STALE_MS` — **65 seconds** of silence, checked every 10. That
is the right instrument for a *connected* client noticing a socket that quietly died: both ends of a
proxied SSE connection can stop existing without either side raising an error, which is why that
watchdog exists at all.

It is the **wrong** instrument for a phone returning from the background. While the tab was hidden its
timers were frozen and no messages arrived, so on return the client sat on a possibly-dead stream for
up to **~75 seconds**, showing the state it had when you left and answering nothing. That is the hang.
Refreshing worked because a reload rebuilds the stream immediately.

Becoming visible is a fact the browser hands us for free, and it is the one moment we *know* the stale
clock is meaningless — and nothing was listening for it. Now: a stream that is closed, or quiet past a
much shorter fuse (12 s, because the page was frozen rather than idle), is rebuilt at once; a healthy
one gets a cheap catch-up instead, so a quick app-switch does not churn a working connection.

Measured: with the stream aged 60 s, a visibility change reconnects it (`readyState: 1`); with a fresh
stream, the same event reconnects nothing.

## [1.19.2] - 2026-09-11
### Added — ▷ on the desktop control too, and it is an arrow everywhere

*"The desktop doesn't have a continuation button for the auto."* It didn't — the release was built for
the phone only, while the ceiling waits for a human on **every** surface. It now lives in the shared
chat-shell send group, so both workspaces get it on the desktop as well, wired to the same `autoGrant`
the phone sends.

*"The auto rectangle needs to be simply expanded and have a continue arrow button (no text), otherwise
the send button is not fitting on mobile phone width."* Measured at 412px: with the old "▷ Continue"
shown the button row came to **415px and overflowed** — and what falls off the end is Send. The grant
is now an arrow inside the auto pill, and at the ceiling the word "auto" steps aside for it: the
counter reads 10/10 with an arrow beside it, which says what this is better than the label does.
Measured after: pill 120px, row 412px, no overflow, Send keeps its full width.

### Fixed — pressing ▷ looked like nothing happened, for ten seconds

*"Clicking the continue button on mobile, for about 10 seconds was as if nothing happened, no feedback
no nothing, then it started working."* Both halves of that were real: the grant is a round trip to the
engine, and what follows it is an **eight second countdown** before the next round goes out. So the
press was genuinely doing something and genuinely showing nothing. It now marks the press at once and
says *granting…* in place of the stale `10/10`, and stops the moment real numbers arrive. The host
still owns the truth; this only says "heard you" until the truth lands.

### On "they are not wired to one and the same thing"
They are — and the doubt was worth checking. In **both** workspaces a single decision object is built
and handed to both surfaces, so within one browser the phone and the desktop cannot disagree; they are
literally the same object, and there is now a test asserting it is built exactly once. What actually
diverged was two **devices**: each held its own round count until the engine became the owner of it
(1.18.4), which is also why it converged on its own once a state frame arrived — *"oh now I see 10/10
as well."*

## [1.19.1] - 2026-09-10
### Fixed — the Chats sheet named a different repository than the one you were in

*"While I am in other repository it shows the name of other repository."* The sheet listed
**Claudstermind · Main** as live while the pane around it was DemiourgosMotionPictures.

A cockpit is mounted **per pane**, so the Chats sheet you pull up belongs to *that* pane — but it
marked the entry matching `st.activeId`, which is whichever pane the app last focused. Two different
questions: "which box am I in" and "which box has focus". Opening the sheet from one box therefore
highlighted another and labelled it live. It now marks the pane that owns the cockpit. A box that is
working still says so wherever it is, because "another one is busy" is worth knowing from in here.

### Fixed — the Chats/Marks tabs collapsed, and stayed collapsed

*"First of all, it gets shrunken."* Same rule as the type box — **never write a measurement you could
not take** — with a nastier tail.

`fitRisers` pins both tabs to the wider of their two natural widths, measured a frame later. An
element that is not laid out reports `offsetWidth: 0`, and the cockpit paints while **detached** now
(1.17.5, so a sweep survives leaving the view) — so both tabs could be pinned to `width: 0px`, their
labels spilling out of a tab with no tab left around them. And it **stuck**: the caller had already
recorded those labels as fitted, so nothing re-measured until a label's text happened to change. The
collapse outlived whatever caused it. An unmeasurable fit is now discarded *and* forgotten, so the
next paint retries.

Two further guards, because a row that overflows puts a control off the screen edge: neither tab may
take more than 30% of the row, and the middle readout truncates instead of refusing to shrink. Losing
the tail of "· Bypass permissions" to an ellipsis costs nothing; a tab pushed off-screen costs you the
control.

## [1.19.0] - 2026-09-10
### Added — the conversation is cached on the device, so reopening the app is not a cold start

*"I want IndexedDB on phone."*

The in-memory cache (1.18.5) died with the page, so reopening the app still started empty. Transcripts
now persist in **IndexedDB** on the device, and are read back before any tab is rebuilt.

**Why the device and not the relay.** The relay is a pipe: it authenticates, serves files, forwards
frames, and stores no conversation content at all. Caching there would make it a stateful participant
in the workspace protocol — invalidation to get right across three hops — and would put transcripts
(code, file contents, whatever was discussed) at rest on a rented box. On the device the data is
already on screen, it costs zero hops instead of one, and the relay stays dumb.

**The transcript cache alone did nothing, and measuring is what showed it.** A client cannot draw a
conversation until it knows which conversations exist, and that answer came only from the network — so
a cold start still waited a round trip through the tunnel before it could show a single row. Measured:
a warm transcript cache still showed a loading bar 2 s into a fresh load. The layout (names, keys,
drafts — no rows) is now mirrored to `localStorage` and drawn immediately, with the transcript cache
seeding each tab, while the authoritative copy is still in flight.

**It draws; it never decides.** Saving stays off until the server has answered — a stale local layout
able to overwrite the real one would be data loss wearing a performance fix, and that guard is why
this function retries rather than falling back to an empty workspace.

**And it must not eat a prompt.** Drawing first opens a window that did not exist before: the box is
usable while the correction is in flight, and that correction replaces every tab object. Anything
typed in those seconds would have been thrown away — a new way to lose a prompt, introduced by a
change meant to remove a loading bar. Drafts are carried across, and never overwrite a newer one.

Everything fails soft — private browsing, a full disk, IndexedDB disabled, an unrecognised schema all
end with an empty cache and the old behaviour, never an exception on the path that rebuilds your
workspace. Bounded to twelve conversations, mirroring the in-memory bound.

**Honest limit on the evidence:** on localhost the round trip this removes barely exists, and repeat
runs disagreed with each other — so the mechanism is verified (IndexedDB holds the rows; the layout
draws before the fetch; the suite and the smoke run clean) but the *size* of the win is not. Only the
phone, over the tunnel, can show that.

### Where the data lives (asked directly)
There is no database anywhere — no Postgres, no Redis, no SQLite. Plain JSON/JSONL files:

- **work machine** — `ClaudeWS/.claude/workspace/` (266 MB, 18 conversation stores) and
  `ClaudeWS/.secrets/`. Both sit in the repo's **parent**, never inside it.
- **repo** — code only. `dashboard/data/` holds the tracked `map.json` plus `relay.json` /
  `routing.json` / `tokens.json`, all three already gitignored (verified with `git check-ignore`).
- **relay** — nothing.
- **device** — this release is the first client-side store this system has ever had.

Nothing needs separating before publishing: conversations were never in the repo.

## [1.18.6] - 2026-09-10
### Fixed — returning to a workspace re-downloaded the whole conversation

*"Or maybe use a Redis cache or something… something to escape this loading."*

1.18.5 stopped you **waiting** for the transcript. This stops the phone **downloading** it.

`_resync` — the background watchdog path — has had an "I already hold these rows" short-circuit for a
while, added when one resync of a 250-row window was measured at **158 KB**. But `open`, which is the
path a *returning* client takes, never had it. So every visit to a workspace pulled the entire capped
window back through the tunnel, even when not a single row had changed. That is the bandwidth behind
the loading bar, and on mobile data it is the whole cost.

A transcript is append-only, so the row count plus the last row's timestamp proves a client is current.
Measured here on a 24-row window:

| reattach | payload |
|---|---|
| client holds nothing | **9,029 bytes** |
| client is up to date | **43 bytes** |

Answered, never ignored: the client correlates opens by key, so silence would strand the pending entry
and its loader forever — the "stuck on Loading conversation…" failure, made permanent. The cheap reply
carries `unchanged: true` and *no* transcript field at all, because an empty one would be read as the
truth and wipe the conversation off the screen.

### On Redis
Worth saying plainly, since it was the suggestion: a cache on the work machine would not have helped
here. The engine already reads these rows from local disk in milliseconds — the cost was never the
lookup. It was the **round trip and the payload** over the relay tunnel, and the fix for that is not
to store the rows somewhere faster but to stop sending them at all when the client already has them.
The two changes that actually removed the wait were keeping the rows on the client (1.18.5) and
proving they are current (this one) — no new infrastructure, and nothing else to run or keep alive.

## [1.18.5] - 2026-09-10
### Fixed — the loading bar on every return to a workspace

*"Why does it always take time to load conversation, when I come back to a workspace, from mobile on
remote, I am always shown that loading bar. Can't you cache it or something?"* Yes — and nothing was
being cached at all.

Leaving a workspace tears `PACT_CHAT` down, and returning rebuilds it from an empty object. So every
tab started with **no messages** and had to pull its transcript back through the tunnel before it
could show anything. The rows were in memory a moment earlier; nothing but the rebuild threw them
away. On localhost that is a blink — over the relay, on a phone, it is the wait you have been
watching, every single time.

The transcript is now kept across the rebuild, keyed by conversation, and a returning tab is seeded
from it. The authoritative copy still arrives and replaces it exactly as before — the only change is
that you can **read the conversation while that happens** instead of watching a bar. And a loader is
for an empty box: a tab that already has its rows no longer covers them with one.

Measured, returning to a workspace on localhost:

| | before | after |
|---|---|---|
| back **+300 ms** | loader visible, **0 bubbles** | **50 bubbles**, no loader |
| back +600 ms | 50 bubbles | 50 bubbles |

The tunnel makes that gap much larger, which is the whole point.

It is a **render cache, never a source of truth** — in memory for the life of the page only, and
bounded to twelve conversations, because transcripts are the largest thing this app holds and a cache
keyed by conversation would otherwise accumulate every chat ever opened. Persisting them to disk is a
different decision with different privacy and size consequences, and is not what was asked for.

## [1.18.4] - 2026-09-10
### Fixed — the auto toggle itself switched off on returning to a workspace

*"Auto was set on and we were on the first round … came back, the toggle was off and the round was
lost."* Read on the live build, the stored Pact state said it plainly: `autoContinue=false,
autoCount=0` for every tab. The browser's own saved copy had lost it, so this was never only about
the count.

**The engine's record does not survive its own restart — and every deploy restarts it.** Nothing ever
told it again. The browser came back showing a lit switch with no loop behind it, and the record it
was asserting was dropped outright anyway, because the control refused to act without a live session
(`if (!s) return`). The record is now per *conversation*, so it can be set before the first prompt and
after a session is gone, and the browser re-asserts what it restored.

That re-assert carries `assert: true`, and the distinction matters: switching ON is what grants a
fresh batch — it is the human decision the ceiling waits for — but "here is what I already had" must
not be read as that decision, or every reconnect would quietly hand out another ten rounds and the
ceiling would mean nothing.

### Fixed — a regression in this same version, caught before it shipped
Moving the record off the session made `_autoReschedule` **materialise** one, and it runs on every
status and result. That would have published *"auto-continue: off"* for every conversation that had
never touched the feature — and since a client adopts what the engine reports, it would have reached
in and switched the toggle off, then (because the browser now writes down what it adopts) made it
stick. Exactly the reported symptom, permanently. The scheduler uses an existing record and never
creates one: **absence must stay absence**, because "off" is an instruction and silence is not.

### Fixed — the round count reset between workspace visits (both halves of it)

*"So the number of automatic rounds is still not kept."* Two independent faults, which is why the
last fix did not settle it — each one alone reproduces the symptom.

**The engine hung the count on the session object.** A session is ephemeral: it ends, it is cleaned
up, a new one is built for the next prompt. The round count is not — it is the ceiling's memory, and
the whole point of a ceiling is that it cannot be forgotten by walking away. Every teardown therefore
granted a fresh batch, silently. The record is now keyed by conversation and outlives any session; a
rebuilt session points *at* it rather than carrying a copy that can diverge.

**And the browser never wrote down what it was told.** It stopped counting rounds when the engine took
the loop over (1.18.0), so its persisted count stayed at whatever it last wrote — zero. It adopted the
engine's number for display and never saved it, so the next view rebuild restored that zero. It now
persists the count whenever it actually changes.

### Changed — keep-screen-awake is a pin, not a policy

*"Perhaps you can add a toggle so we can pin the screen to always on manually."* It held the lock only
on the chat views, to save battery — which meant "keep the screen on" quietly stopped meaning that the
moment you looked at anything else, and handed the feature one more way to appear broken without
saying so. While the switch is on and the page is visible, the screen now stays awake wherever you are
in the app. (Visibility is not a policy: a hidden page cannot hold a screen lock at all.)

Combined with 1.18.3's diagnostics, if it still sleeps the line under the switch will carry the
browser's own reason — which is the thing neither of us could see.

## [1.18.3] - 2026-09-10
### Fixed — keep-screen-awake could fail silently, which looked exactly like it not existing

*"Keeping screen on doesn't work on mobile, still lights off."*

The mechanism is fine — measured against the deployed origin, `navigator.wakeLock.request("screen")`
resolves and reports `released: false`. What was broken is what happened when it **didn't**:
`catch { WS_WAKE = null; }` swallowed the reason. A refusal — battery saver, a policy, a missing user
gesture — left the switch reading **on** with nothing holding the screen and nothing said. That is
indistinguishable from a feature that was never built, and it was reported as one. I wrote that catch,
and even noted the consequence in 1.17.9's changelog instead of fixing it.

Three changes, so the switch is a report rather than a claim:

- **It says when it is not holding.** The state carries the wish, whether it is actually held, and
  why not. Asked-for-but-not-held now shows a line with the browser's own reason. The switch itself
  still reflects what you asked for — flipping it back would make the tap look like it failed.
- **A refusal is retried on your next touch.** Some browsers grant a screen lock only from a user
  activation, and the first attempt may come from a repaint or a visibility change rather than a tap.
  One shot, removed as soon as it fires.
- **One request at a time.** `await` leaves a window in which the sentinel is still null, so a tap, a
  `visibilitychange` and a view change could each issue a request and the last would orphan the others.

If it still goes dark after this, the line under the switch will say what the browser said — which is
the thing neither of us could see before.

## [1.18.2] - 2026-09-10
### Fixed — the auto-continue round count reset when you left a workspace and came back

*"The auto count resets if I go away from pact space and then come back. Presumably is the same on
core space."* It was, and for the same reason in both.

The engine's count was **right the whole time — nobody sent it.** Reattaching to a conversation
returned its transcript and nothing else, so a client that had just rebuilt its view fell back to
whatever it had persisted locally, which is where the stale number came from. `_openTranscript` now
sends the live session's own state alongside the transcript, and `auto` rides that frame — so the
authoritative count arrives at exactly the moment a client reattaches.

### Added — ▷ Continue, attached to the auto switch, once the batch has run out

*"Once 10 steps are reached I need a sort of continue button that is exposed attached to the toggle."*

The ceiling deliberately stops an unattended loop and waits for a person. Until now the only way to
grant the next batch was to tick the switch **off and back on** — which reads as "turn off the thing I
want to continue", and at a glance looks like a switch that has stopped working. ▷ Continue sits with
the switch, because it is the same decision one step further on, and appears only at the ceiling
(`n >= max`) — the same condition the engine refuses on.

It grants exactly **one more batch**: the engine clears the count and *cannot* raise the cap, so no
sequence of taps turns a bounded loop into an unbounded one. A cap smuggled in beside the grant is
ignored, and there is a test for that.

## [1.18.1] - 2026-09-09
### Added — the chat refuses to send when the page and the engine are on different builds

*"I think we should gate somehow that both local and remote should be running the same version,
otherwise we should show a message, chat disabled until both are the same version."*

Exactly right, and it had just bitten. The web is served by the relay; the **engine** runs on the work
machine; they are deployed and restarted separately, so they can differ at any moment — that is the
normal state between two deploys, not an exotic one. A browser shipped with the auto-continue loop
*removed* (the engine owns it now) met an engine that did not yet have that loop: the loop belonged to
nobody, prompts sat queued, and nothing on screen said why.

The engine now stamps `ENGINE_VERSION` — read from the package it actually loaded — onto the session
snapshot every client receives. When it differs from the page's own build, a banner names **both**
numbers and every send refuses at the one choke point each workspace funnels through
(`pactChatDispatch`, `send`) — a prompt, a queued drain, an auto-continue round and a slash command
all pass there, so no path can quietly bypass it. The conversation stays readable; only sending stops.

**Silence is not a mismatch.** An engine too old to stamp anything, or a cold start before the first
frame, leaves the version unknown — and refusing on silence would mean a dead chat every time you open
it, a far worse failure than the one this prevents.

### Fixed — a queued prompt in Pact was released only when you left and came back

*"I go to core workspace, and come back to pact workspace, and when I do, it's as if the prompt was
released in that moment."* It was. The `state` frame — the very frame the 4-second self-heal fetches
to recover a tab stuck on "Working…" — adopted the new status, painted, and returned **one line before
draining the queue**. So the client learned the turn had ended and left the prompt waiting for it
anyway. Core's equivalent path has always drained there; Pact's did not.

### Fixed — auto-continue could belong to nobody
The browser now hands the loop over only when the engine *says* it owns it, by publishing its own auto
state. Until then the browser keeps driving, exactly as before. Version skew is permanent in this
architecture, so this is a property of the design rather than a migration step.

### Known — deploying restarts the engine and interrupts in-flight turns
This is what caused tonight's incident: the deploy plan restarts `["web", "sessiond"]`, and
`lib/controlPlane.mjs` says it plainly — *"restarting THIS interrupts in-flight turns."* Two live
sessions were flushed mid-turn (`[sessiond] flushed 2 in-flight session(s) before shutdown`), which is
what read as a stuck loop and an engine error. Deploys should be taken when nothing is running; a
pre-deploy check that refuses while a turn is in flight is the obvious next guard and is **not** built
yet.

## [1.18.0] - 2026-09-09
### Changed — auto-continue moved to the server, so a sweep keeps running with the phone off

*"Let's do this, implement this I want to see it in action."*

The loop was a **browser** loop: two `setInterval(…, 250)` in app.js. That runs only while a browser is
awake and looking at the page, so a locked phone froze it and it fired on return. It was reported
three times in three disguises — *"the pact workspace is stuck"*, *"the work only resumed the moment I
came back"*, *"it triggers when I visited"* — and each time the fix was one layer short, because the
loop was in the wrong place. It now runs where the session lives.

- **`lib/autoContinue.mjs`** — every rule, pure and tested: when to arm, when to refuse and why, and
  the text to send. Nothing in the scheduler decides anything.
- **`lib/workspace.mjs`** — one timer per session, always cleared before another is set; re-armed on
  every `status`/`result`; the state broadcast on the session summary so every device sees the same
  sweep none of them is driving.
- **The browser** asks, displays and stops. It no longer counts and no longer sends.

**The safety, deliberately, because this now spends money unattended:**

- The ceiling (10 rounds/batch) is enforced on the server's own count. A client may ask for the loop
  to be on; it cannot set the count or raise the cap, and a test asserts a client sending
  `cap: 9999` is ignored outright.
- **Stop switches the loop off** rather than pausing it. Someone reached for the brake on a sweep
  running by itself; re-arming eight seconds later would be the most alarming thing this could do.
- A human send resets the ceiling (it rations a robot, not you) and cancels any pending round.
- `hold` — the browser saying "someone is typing here" — preserves the old *"your half-typed message
  outranks the robot"* pause, which a server cannot see for itself.
- The count increments **before** the send: a throw that left it untouched would retry forever, which
  is the one failure the ceiling exists to prevent.

Two bugs found while porting, both invisible while a human was watching:

- The suggestion matcher tried a loose `next …` pattern first, so *"I'll continue with Khronoton next
  time"* produced **"Continue with time."** — confidently wrong, and unattended it spends a round on
  it. The explicit form now wins and `next` requires a separator; unsure falls back to a generic
  continue.
- The human-send ceiling reset sat inside the *new-session* branch, so it ran only for a conversation
  that did not exist yet — the one case with no ceiling to reset. It never fired for a real send.

## [1.17.9] - 2026-09-09
### Added — keep the screen awake, the way a navigation app does

*"Can we prevent screen going off when the chat page is on? Like how the gps program stays always on."*
Yes — the **Screen Wake Lock API**, which is the same mechanism those apps use. A `keep screen awake`
switch now sits in Switches, beside ultracode and auto-wrap.

Three things make it more than one request, and each was a way to get it silently wrong:

1. **The browser releases the lock every time the page is hidden.** A one-shot request works once and
   then quietly stops working the first time you switch apps. It is re-applied on `visibilitychange`
   rather than acquired once and trusted.
2. **The system can drop it on its own** — battery saver, an incoming call. The sentinel fires
   `release`; forgetting it there is what lets the next apply ask again instead of believing it still
   holds one.
3. **It is a real battery cost.** So it is opt-in, remembered across reloads, and held only on the
   chat views. Leaving one gives the screen back; returning takes it again.

Offered only where the browser actually has the API. `wakeLock: null` means *no such capability*,
which is not the same as "off" — a switch that silently does nothing is worse than no switch.

Measured on a phone viewport: switch present and off; tapped → preference persisted and a live
sentinel held (`released: false`); left the chat view → released; returned → re-acquired.

**On auto-continue.** While this holds, the page stays visible and foregrounded, so the browser does
not freeze its timers — which is precisely what strands an unattended sweep (1.17.5). That makes it a
useful *mitigation*: with the screen kept awake and Claudstermind in front, a sweep keeps running. It
is not a fix. It cannot survive the phone being locked by hand, and it does nothing for a browser sent
to the background. Only a server-driven loop covers those.

## [1.17.8] - 2026-09-09
### Added — while auto-continue is armed, the field ghosts the message it is about to send

*"When auto is on the field should be populated with the recommended message in ghost form, and after
the countdown expires it should be released."* A send that happens on its own should never be a
surprise — now you can read it before it goes, and the countdown on the auto chip tells you how long
you have to stop it.

The ghost is the box's **placeholder**, never its value, and that is not a shortcut. `composing` —
any text at all in the compose box — is precisely the state that pauses auto-continue (your
half-typed message outranks the robot). Writing the suggestion into the field would suspend the very
countdown it is advertising, and the loop would sit there forever displaying what it means to send.

Published only while `arm && !fire` — the one window in which a pending send actually exists — from
both engines, so the ghost cannot outlive the decision that produced it.

### Where the recommended message comes from
Worth recording, since it is easy to assume otherwise: **the engine does not supply it.** There is no
"next recommended message" anywhere in the SDK, `lib/claudeSession.mjs`, `lib/workspace.mjs` or the
relay — the string is composed in the browser.

- **Pact** reads the last assistant message and looks for a named next step — `next: <token>`,
  `next up — <token>`, `continue with <token>` — and turns it into `Continue with <token>.`
  (`pactSuggestNext`). It deliberately returns nothing when the reply named no next step: *"a
  suggestion nobody suggested is noise occupying the one place the real next prompt goes."*
- **Core** has no suggestion logic at all: `WS_AUTO_TEXT` is the constant `Continue where you left
  off.`, always.
- Auto-continue keeps its own fallback (`pactAutoNextText`) because the loop must send *something* —
  which is a different question from what is worth advertising.

So the ghost reads `Continue with <token>.` in Pact when the agent actually named one, and
`Continue where you left off.` otherwise.

## [1.17.7] - 2026-09-09
### Fixed — the Live/Held bulb was watching a node that cannot scroll

*"Live and held medallion don't work properly when scrolling, morphing between states."*

`opts.transcript` is a **wrapper** in both workspaces — Pact hands over the host that contains
`.pc-scroll`, Core hands over the stick wrapper around its core — and **scroll events do not
bubble**. So the cockpit's watcher sat on a node that never scrolls and was never called. Measured
with the debugger: the adopted node carried the cockpit's scroll listeners and `overflow: hidden`,
while the element doing the scrolling (30,448px of content in 490px) carried only the host's own.

The bulb therefore only changed when the **host** happened to repaint — constant during a streaming
turn, which is exactly why it looked like it half-worked, and absent the moment the conversation went
idle. It is now watched in the capture phase, which reaches a non-bubbling event on the way down, and
the state is read from the event's target, so one listener follows whichever descendant really
scrolls. Tapping the bulb and re-pinning after the type box grows now move that same element, rather
than setting `scrollTop` on a wrapper where it does nothing.

### Fixed — every remount left another live scroll watcher on the transcript

Found while measuring the above: **two** capture-phase scroll listeners on one adopted node with a
single cockpit on screen. `renderStage()` remounts the cockpit on every chat switch, new chat, saved
session and file open, and `PACT_MC.destroy()` was never called — so each remount abandoned a cockpit
that went on listening to the same transcript, painting a bulb nobody can see. They accumulated for
the life of the page and all of them ran on every scroll event, on the one surface where smoothness
is the whole point.

Two halves, because either alone leaves it broken: `destroy()` now removes the listener it put on the
host's element (the transcript was never ours — the module already says so about the node itself),
and the remount retires the cockpit it replaces. Measured after: 1 listener, still 1 across three
chat switches.

## [1.17.6] - 2026-09-09
### Fixed — the phone's context page reported 0% over a full window, in both workspaces

*"Context is reported incorrectly by the lateral pane on both core and pact space."* — `0 OF
1,000,000 TOKENS · 0%`, one row reading `Free · 100%`, on a conversation using two thirds of its
window.

**Two sources for one number, and only one of them was ever fed.** The context page derives its
total from `parts`, and *neither* mobile feed published parts — `wsMcSync` and `pactMcSync` both sent
only `{ tokens, ceiling }`. So the page had nothing to list and confidently reported zero, while the
header medallion — which reads `tokens` directly — showed the true 64% one tap away.

The breakdown now comes from `EXO.popover.shapeContextPopover`, the same shaper the desktop popover
uses, so the two surfaces cannot disagree about what is in the window. Free is dropped twice over:
the shaper appends its own free segment, and the engine *also* emits a `Free space` category of its
own — the page computes the free row itself from the ceiling, and counting either as consumed is what
makes a breakdown add up to more than its window.

The headline is now the authoritative `tokens`, not the sum of the rows. Those two legitimately
disagree even when both arrive: the engine's categories include things its own total leaves out
(deferred tools, the autocompact buffer — measured, 689,091 of parts against a reported 640,835),
which is why the desktop widens its bar rather than inventing a negative slice. Free is measured
against whichever is larger, so the rows and the free space can never exceed the window.

Measured after, on a phone: `644,950 of 1,000,000 tokens · 64.5%` against a medallion reading 64%,
nine breakdown rows, and rows + free summing to exactly 1,000,000.

### Fixed — "no reading yet" was rendered as 0%
A pane with no session has `ceiling: 0`, which was clamped to 1 and rendered `0 of 1 tokens · 0%`
with a `Free · 100%` row — a confident statement about a window nobody has measured. The rest of this
product keeps the two apart deliberately (*"UNAVAILABLE, never 0% used"*); the phone's context page
did not. It now says so.

## [1.17.5] - 2026-09-09
### Fixed — Pact's auto-continue froze the moment you left the workspace, and fired when you came back

*"The auto trigger on pact workspace doesn't trigger correctly, it triggers when I visited."*

Not the decider — the **engine being switched off**. Navigating away from Pact called
`pactChatStop()`, which closes the SSE stream *and* clears `PACT_HEAL_TIMER`. Those two are exactly
what the loop runs on: the stream delivers the result that ends a turn, and that 4-second watchdog is
what re-arms auto-continue afterwards (it exists because "every previous round of auto-continue bugs
was a missed re-arm"). So with auto-continue on, going anywhere else in the dashboard silently froze
the sweep — the tab stayed `busy` with nothing left to say otherwise, nothing re-evaluated, and the
countdown never reached zero. Returning reopened both, the deadline was long past, and it fired at
once.

Measured, with auto-continue on one tab: stream `readyState 1` on the view, `es: null` the moment you
leave, still null six seconds later, open again on return. After the fix: open throughout, the
cosmetic ticker stopped, and **no console errors** across a full leave-wait-return cycle.

A live sweep now keeps its stream and its watchdog and drops only what paints. The host stays
referenced but detached, so the paints that still run write into a detached tree — harmless, and
much safer than a null-host audit of 22 dereference sites. Re-entering closes the survivor *before*
the global is replaced, or the old EventSource would be orphaned by the only reference that could
close it and every event would arrive twice.

Also: `pactChatStop` now **nulls** the intervals it clears. A cleared interval leaves a stale, truthy
id, so nothing can tell a running watchdog from a stopped one — that misled a probe written to check
exactly this. Core's teardown has always nulled its timers.

### Still not fixed — a sleeping phone
This makes the loop survive leaving the *view*. It does not survive the *device*: browsers freeze
timers in a backgrounded tab or a locked phone, so an unattended sweep still stalls there and fires on
wake. Only a server-driven loop fixes that. Core's teardown has the same shape as Pact's had, so the
same freeze applies there — the state it needs (`st.panes`) is not in scope at the teardown site, so
it wants a small accessor and its own verification round rather than a blind edit.

## [1.17.4] - 2026-09-09
### Fixed — the type box stuck at one line while holding several

*"Sometimes it's stuck at a single line even though more text sits in it."* Two faults compounded.

Growth hung off the `input` event alone, so text that arrived any other way — a restored draft, a
queued prompt put back, anything the host writes — landed in a box still one line tall. Measured:
setting the value without an input event leaves height 40px against a `scrollHeight` of 151.

And when the box could not be measured, the attempt was **lost**. An element that is not laid out
reports `scrollHeight: 0`, and `Math.min(0, cap)` collapsed the box to nothing rather than leaving it
alone; nothing retried until the next keystroke. That is the "sometimes" — it depended on whether the
box happened to be laid out at the instant the text arrived. Sizing is now clamped so it can never
write a height it could not measure, retried from the paint path (one string compare per repaint,
measuring only when the text changed), and recomputed on `resize`, since the cap is a fraction of a
viewport that moves when the phone rotates or the keyboard opens.

### Fixed — Core's type field read as its own rectangle

*"I still notice it's its own rectangle, whereas on pact workspace it's incorporated in the
background."* `--field` resolves to `--panel-2`, and that is a much bigger jump in Core's palette than
in Pact's. Measured on a phone: Core's box sat **+11/+17/+28** off its background where Pact's sat
+9/+11/+14 — the same component and the same rule reading as a panel dropped onto the footer in one
workspace and as part of it in the other. The field is now derived from `--panel`, the way `--core-bg`
already is, so the step is identical in both palettes (measured after: +13/+13/+14 and +13/+13/+13).

### Known — auto-continue does not run while you are away

*"The work only resumed the moment I came back."* That is exactly what happens, and it is not a bug in
the loop: **auto-continue is entirely client-side.** Both engines drive it from
`setInterval(…, 250)` in the browser (`pactAutoTick`, `wsAutoEnsure`); the server has no
auto-continue at all. A locked phone or a backgrounded tab has its timers throttled or frozen, so the
countdown never reaches zero and the next prompt is never sent. When you return, the deadline is
already past and it fires at once — which is precisely the behaviour reported. No client-side change
can fix this; only a server-driven loop can. Recorded here rather than half-fixed, because moving the
loop to the server means the ceiling that stops a runaway becomes the only thing standing between an
unattended agent and its own budget, and that is a decision to take deliberately.

## [1.17.3] - 2026-09-09
### Fixed — on a phone, Pact's Wrap did nothing at all, and said nothing about it

*"I think the pact workspace doesn't show properly the compact and wrap line."*

**Wrap was inert on mobile.** `pactOpenWrapDialog` looked up `.pact-right` — the *desktop* pane —
before doing anything else, and the mobile cockpit replaces that node wholesale. Measured:
`document.querySelector('.pact-right')` is `null` in Pact's phone layout, so every tap returned at
that line. No dialog, no note, no console error. Worse, the host lookup sat *before* the readiness
check, so even the "too light to wrap" explanation could never be reached. The order now matches
Core's (guards → readiness → mount), and the host resolves through `closest('.pactm-chatwrap')` —
`closest`, not `querySelector`, because the cockpit **adopts** the chat host into its wrap, making the
wrap an ancestor. Searching downwards found nothing and fell through to `.mc-core`, the scrolling
transcript, where an `inset: 0` overlay scrolls away with the content instead of covering the pane.

**And the line showed no state.** Core substitutes the package's own control, which has always read
`⟳ Wrap at 60%` and dimmed itself; Pact rendered the cockpit's fallback, a flat `↺ Wrap` in every
state — so a button about to refuse looked exactly like one about to work. It now carries the
threshold and dims, fed by the same `ChatShell.wrapReadiness` the dialog itself gates on, so the
button and the action cannot disagree. It stays **pressable** on purpose: a phone has no tooltip to
hover, so the tap is how the reason reaches you.

### Fixed — Pact's model wheel listed `[object Object]`, once per model

Found while measuring the sheet above. The phone's model options were built with
`m.id || m.name || String(m)`; cached catalogue rows carry none of those names — their id field is
`value` — so every row fell through to `String(m)`. Not merely ugly: picking one wrote that literal
string back as the model id. Options now come from `modelOptionGroups`, the helper both desktop
pickers already use, with the same OmniRoute filter and the same cold-load fallback.

### Fixed — Core's compact/wrap line arrived at desktop size

Re-homing moves a node *with its geometry*. Measured at 412px: the group occupied 185px of the 388
available, right-aligned, with 27px-tall buttons — under any touch target, in the same slot where
Pact's fallback renders 44px. Inside the sheet it now fills the width with 40px halves. The nesting
is the trap worth recording: the buttons sit in `.split` inside `.cs-grow`, so a rule aimed at the
group's direct children stretches the group and moves nothing you can press.

### Known, not fixed
Core's Window section shows an **auto-wrap** toggle that already exists in the Switches section right
above it — one control, drawn twice, because it comes bundled inside the re-homed group. Removing it
means editing a control the desktop shares, so it is reported rather than silently changed.

## [1.17.2] - 2026-09-09
### Fixed — the phone's type field looked different in Core and Pact, and the auto switch showed no numbers

*"The typing field looks different core vs pact workspace — in pact workspace it's the whole,
incorporating the buttons below."*

**The palette never reached Pact's cockpit.** The shared theme is scoped `.pact-right`; the phone
cockpit mounts on its own host, which is not inside it. Every token fell through to the app's `:root`
palette, or to nothing where the app has no such name. Measured on a phone: the compose painted
`rgb(18,25,51)` — styles.css `--panel`, not Pact's `#131b26` — the field and bubbles resolved to
Core-ish blues, and `border-top: var(--seam-w) solid var(--edge)` computed to **0px**, because an
undefined `--seam-w` does not thin a border, it invalidates the whole shorthand and drops it. So Pact
drew no seam at all, which is *why* it read as one continuous container: the right look for the wrong
reason. The cockpit host is now listed on Pact's palette rule, dark-scoped exactly as `.pact-right`
is, so a light-mode phone does not inherit dark hexes.

**And the low zone was painted twice.** `.mc-compose` carried a background and the seam, `.mc-btnrow`
carried its own; where they happened to agree it only looked unified by coincidence. The zone owns
the surface and the single seam now, and the rows inside it are transparent — the field and the
buttons under it are one container, in both workspaces, each in its own colours (Core keeps its
accent edge, Pact its grey line).

### Added — the round number and the countdown, on the switch that owns them

*"We also need to show tied to the auto button the round number, and the timer to send the recommended
input. That's missing."* The desktop package has carried both on its send group since auto-continue
existed; the phone got the switch without them, so the loop counted down with nothing on screen saying
which round it was on or how long there was to stop it. The switch now reads `3/10 · 7s` while armed,
`3/10` at rest, and nothing when off, fed from the same decision both engines already publish.

One trap worth recording: Core does not push every tick — `wsAutoEnsure` runs on a 250 ms timer per
pane and `setState` forces a synchronous layout, so it publishes only when a signature changes. That
guard predates a value that moves every second. It happens to be safe, because the signature includes
a title that spells out the remaining seconds; a test now pins that, since simplifying the wording
would silently freeze the countdown at whatever second it first rendered.

## [1.17.1] - 2026-09-09
### Fixed — auto-continue sent the same prompt three times, and each copy was a full agent turn

*"Why was this send multiple times, it must be sent once and let the agent do its job."*
`Continue where you left off.` landed as **P#119, P#120 and P#121**, with two "Busy finishing the
current reply — your message will send once it lands" notices between them.

**A queued send is not a started turn.** When a message goes out while a turn is finishing it is
QUEUED, so `pactChatBusy()` stays false — the loop re-armed, counted down, and fired again. Both
workspaces queue the same way and both loops asked the same wrong question. A message already waiting
now counts as a round that has not started yet (`pactAutoPending`), in Pact and in Core.

Two supporting faults, each of which alone would have kept it firing:

- **Declining to send left the countdown armed.** `pactChatDispatchSuggest` returned early when busy
  without stopping the loop, so the next 250 ms tick tried again, and the one after that.
- **The cockpit had its own copy of the on/off handler**, and the copy was missing two lines: the
  deadline reset (a stale deadline already in the past can fire the instant the switch goes on) and
  the ceiling re-grant. **One `pactSetAutoContinue` now**, called from both surfaces — a setting with
  two implementations has two behaviours, which is the trap the rest of this port exists to avoid.

`pactSetAutoContinue` sits **outside** the pure decision block: it renders and it persists, and
`lib/pactAutoContinue.test.mjs` evaluates that block on its own precisely because a renderer reference
inside it is the shape of the recursion crash it was written for. That test caught the placement.

## [1.17.0] - 2026-09-09
### Added — every bubble says when it was spawned

A small dim stamp in the lower-left corner of each prompt and each answer, in **both** workspaces and
therefore on the phone too — the cockpit adopts these very nodes rather than rendering its own.

It reads data that already existed: `at` is on every stored row (it is what a bookmark keys on and
what `wsScrollToResponse` finds), so nothing new is recorded or persisted.

Three decisions worth stating:

- **Today's turns show the time; older ones show the date as well.** A long conversation spans days,
  and `3:49 PM` on a turn from Tuesday is worse than no stamp at all. The full local date and time is
  in the title either way — the short form is for scanning, not for citing.
- **A block on its own line, not an absolutely-positioned corner.** Absolute would make every bubble
  reserve bottom padding whether it has a stamp or not — a live-streaming row has no `at` yet — and
  would sit on top of the last line of any message that fills the width.
- **A row without `at` renders nothing rather than a bad date**, which is the state every message
  passes through while it is still streaming.

## [1.16.6] - 2026-09-09
### Fixed — a sent prompt came back as a queued one. My regression, one release old.

*"why was this captured 2 times"* — the same message shown as delivered (`P#778`) **and** sitting
below it in an orange bubble reading "queued — sending once this turn finishes". It would have been
sent a second time.

1.16.5's fix made the queue durable across a **view switch** (not just an unload) by writing it to
storage on enqueue and clearing it on drain. But a pane's queue is cleared in **four other places** —
a repo change, a worktree change, a session change, a repo set — and none of them wrote back. Storage
kept a message that memory had dropped, and `wsQueueRestore` resurrected it on the next view entry,
**after it had already been sent**.

The fix is not four more calls, because the fifth site would forget again. **A pane's queue now
changes in exactly one place** — `wsQueueSet(p, items)`, with `wsQueuePush` on top of it — which
writes memory and storage together, in that order, with nothing in between. Every clear site and every
enqueue site goes through the pair, and a test asserts that **exactly one** `p._queue =` assignment
exists in the file and that nothing pushes onto it directly.

That test is the real repair: the bug was never the four missing calls, it was that a durable
invariant was being maintained by convention across nine call sites.

## [1.16.5] - 2026-09-09
### Fixed — opening a pane with the keyboard up left half a pane to render in

*"if the cursor is in the type space, and I open panes, mobile keyboard also opens … opening the pane
with the keyboard open makes the pane lose size and I don't see anything, and I have to take out the
keyboard every time."*

On a phone the on-screen keyboard takes roughly half the viewport, so a reveal opened over it has half
a screen to draw in. A browser would normally drop focus when you tap something else — but `onTap`
calls `preventDefault()` on the touch (the guard that stops a tap firing twice as a ghost click), and
that is exactly what suppresses the focus change. The reveal never took the caret, so the keyboard
never went away.

Both edge panes, every sheet and both full-page overlays now dismiss the keyboard as they open.

**Only on open.** Blurring on close would fight a caller that wants the caret back, and refocusing is
never this component's decision — a surface that closes and puts the keyboard back up has decided
something about what you meant to do next.

## [1.16.4] - 2026-09-09
### Fixed — four reports from using it, three of them data loss or worse

**A queued prompt vanished on a view switch.** The orange bubble is a message queued while a turn is
running, and Core keeps a durable copy of that queue — but it was written on `pagehide` only, and a
view switch is not an unload. `viewWorkspace` builds a fresh `st` and reloads its panes from storage
on every entry, so the in-memory queue went with the old one and **the message was never sent**. The
queue is now saved when it CHANGES and cleared when it drains, so the stored copy is always current
and a sent message cannot come back.

**A typed prompt was lost when the page came back.** The type box is the cockpit's own element and
nothing ever handed the saved draft back to it, so any rebuild — a reload, or in Core a view switch —
left it empty while the host still had the text. Both workspaces now feed it, and **Pact also
persists it**: it set `a.draft` on every keystroke but never saved, so a reload dropped it. Written
back only when it differs and the box is not focused, or assigning `value` moves the caret to the end
mid-sentence.

**`auto` looked shared between the workspaces — it is not, and the truth was worse.** Measured: tap it
in Pact, the switch stays off; navigate away and back, it is on. The cockpit deliberately renders what
the **host** says is true rather than what was last pressed (a locally toggled control claims a state
that may never have been written), and the price of that honesty is that nothing repaints until the
host pushes state back — and these setters do not run through `paintPane`. So the control answered a
second later, which is indistinguishable from one that is broken, or one that belongs to another
workspace. **Every callback now re-syncs**, in both workspaces; `input` is exempt, because it fires per
keystroke.

**Pact showed no size and ceilings.** `pactPaintStatsRow`'s first line was
`if (!PACT_CHAT || !PACT_CHAT._view) return;` — and on a phone there is no view, because Pact mounts
the chat-shell package only on the desktop. It returned before computing anything. The numbers are now
computed for either consumer and the chips built by the same `buildStatsChips` the package would have
used, inside the package's own scope so they are styled by it rather than by a copy of its rules.

## [1.16.3] - 2026-09-09
### Fixed — the repository map, reconciled against disk (31 → 35)

`dashboard/data/map.json` was generated 2026-07-14 and had drifted. It matters more than it used to:
since 1.15.0 it is not only what the Overview draws but what the **mobile cockpit's repository chooser
lists**, so a stale entry is a repository you cannot open from a phone.

**Two were not missing — they were frozen mid-move.** `ouronet-libs` and `stoa-chain-libs` both carried
the path `"StoaChain/_infra/stoa-js (pre-split)"`, a placeholder written while they were one
repository, while `ouronet-libs`' own movement note already read `✅ Phase-4 done (2026-07-22): split
from stoa-js`. **The record of the move landed; the path it moved to never did.** Both exist on disk,
separately, with their own remotes — and nothing reading this file could find either.

**Four were genuinely absent**, added with the role read from what each contains and `org.current ==
org.target`, so no movement is invented for a repository the greenlit reorg never mentioned:

| repo | role | evidence |
|---|---|---|
| `StoicDigest` | website | `stoicdigest` 0.1.0, under `websites/`, remote `StoaChain/stoic-digest` |
| `DemiourgosMotionPictures` | client | `demiourgos-site` 1.0.0 — a Node app with its own Dockerfile and db |
| `Tago` | client | documents only (assessment v2.4.0), no code, no remote — `status: wip` |
| `StoaVerify` | client | business plan + handoff + tooling, no code, no remote — `status: wip` |

**Fifteen other git checkouts under the workspace are deliberately not listed** — `_upstream/*`,
`_exocortex-study/*`, `_Archive/*` and a vendored font source. That decision is now written into
`meta.reconciledNote`, because a decision that is not written down reads as an omission the next time
someone runs the diff.

`lib/repoMap.test.mjs` guards the shape that hid this for seven weeks: **a finished move may not keep
an unfinished path**, a placeholder must say which honest state it means (`(no repo yet)`,
`(embedded)`), and no two entries may claim the same path. Checked against the pre-fix file: three of
its five tests fail on it.

Verified in both surfaces: the Overview reads **35 repositories**, and the phone's chooser lists 35
across all five organisations.

## [1.16.2] - 2026-09-09
### Fixed — Compact and Wrap now close the surface they were pressed in

*"when clicking compact it should also close that pane that has the compact button."*

Compact acts immediately and its result is the transcript **behind** you; Wrap opens a confirmation
that would otherwise appear **under** the sheet that launched it. Either way the surface has done its
job, and one that stays open asks you to dismiss something you already finished with. Both now close —
in the model sheet and on the context page, whose two buttons change the very window it is describing.

This needed doing twice, because the button is not the same object in the two workspaces:

- **In Pact** it is the cockpit's own button, so the module closes the sheet itself.
- **In Core** it is the chat-shell package's real `Compact│Wrap` split control, **re-homed** into the
  sheet. Its clicks belong to the package, so the cockpit never sees them and cannot know it is
  finished. The mount now exposes `closeSheet()` / `closeOverlay()` for exactly this case, and Core
  listens on the re-homed node in the **capture** phase — the package's own handler stops propagation.

## [1.16.1] - 2026-09-09
### Fixed — Pact's recall came back, and its left pane stopped describing a structure it does not have

Two loose ends from the Pact port, both mine.

**Recall was lost, not deduplicated.** The cockpit hides Pact's exocortex bar because it duplicates the
head medallion and the right pane — and hiding it took the **P#/R# search row** with it. It is now
**moved** into the left pane, under "Find in this conversation", keeping every handler it was built
with. The **worktree pill** moved there too, for the same reason: it lives in the tool row the cockpit
hides, and it is the richest control Pact has (it binds, migrates and merges worktrees), so a rebuilt
row would have been a poorer copy. The module's generic Workspace row is suppressed in Pact rather
than left as a row that taps nothing.

**The pane rendered sections for levels Pact does not have.** Core has a repository above its
conversations; in Pact a CHAT *is* a conversation tab and there is nothing above it. The empty
sections read `No repository · current` over a `⇄ Change repository` button that opened an empty page —
worse than an absent section, because it describes a structure that is not there. Sections are now
driven by the state itself, so no host declares its own shape, and the `1 ·` / `2 ·` numbering only
appears when both levels exist.

**Pact's History page opened empty** over Pact's own sheet — two answers to one question, one blank.
It is fed the saved conversations Pact already holds, named the way Pact names them everywhere else.

### Removed — the mobile tab strip (T5)
`renderMobileTabs`, `syncMobileTabDots`, the `mobileTabs` element, its eight call sites and its nine
stylesheet rules. It painted one tab per pane into a strip `styles.css` has hidden since the ⚙-sheet
overhaul: two painters kept in step with something nobody could see. Deferred deliberately in 1.15.1
because it belonged to the layout you would have fallen back to — the cockpit has been the phone's
layout since 1.15.2, so the deferral's condition is met. The Chats riser is what switches boxes now.

## [1.16.0] - 2026-09-09
### Added — Pact runs on the mobile cockpit

*"the pact workspace isnt wired in on mobile, still looks like the old workspace."* It does now: same
head bar, same seam bulb, same three-strip footer, same rails and panes, same sheets.

Two things are genuinely different in Pact, and both are Pact's nature rather than an omission:

- **Pact does not mount the chat-shell package on a phone.** It builds its own header, tool row and
  compose inside one node and re-renders them freely. So the cockpit adopts **that whole node**, not
  the scroller inside it — `pactChatRender` replaces the scroller on every render, and an adopted node
  that gets replaced is an empty box. Pact's own chrome inside it is hidden by CSS; the transcript
  stays. The auto-compaction **warning card stays too** — it is not chrome, it is the thing you must
  not miss.
- **Pact keeps its `☰`.** In Core it opened the tree column, which on a phone *is* the repository
  chooser the left pane already reaches. Here it moves between **boxes** — the file tree, the editor
  groups, the REPL — which this pane has no equivalent of. It rides a new `slots.buttons`, costing a
  slot in the button row rather than a row of its own.

Everything else is the same decision made once: **Send and Stop come from `ChatShell.sendPresentation`
in all three surfaces now** (Core's pane, Pact's desktop pane, Pact's cockpit — the count is asserted,
because a fourth surface with its own ternaries is how these drifted apart in 1.13.0), the wheels drive
Pact's existing setters, and the type box mirrors into Pact's own `.pc-input` so drafts, attachments
and auto-continue keep reading the field they always read.

**In Pact a CHAT is a conversation tab** — there is no repository level above it, so the second list
stays empty rather than repeating the first.

### Fixed while wiring it
- **The switch class never reached Pact.** Every rule that reaches *out* of the cockpit is
  `body.ws-mobile2 …`, and that class is set by `syncMobile()` — which lives inside the **Core** view
  and never runs in Pact. The module had put the class on its own host, enough for its own descendants
  and nothing else, so every rule hiding Pact's header, tool row and compose silently missed and both
  layouts rendered at once.
- **The running strip read as the wire spells it** — `claude-opus-5 · effort: xhigh · Bypass
  permissions`, wrapped onto two lines. Now `opus-5 · xhigh · Bypass`, using the catalogue both
  pickers share, `prettyModel` as the fallback for a cold load, and the `short` word `WS_MODES`
  already carries for exactly this spot.

## [1.15.6] - 2026-09-09
### Fixed — Send and Stop on the phone were a second reading of the same state

*"the stop and working buttons appear correctly [on desktop], but they didnt change colour on mobile,
so they seem not to be wired on the same thing."* They were not.

The desktop paints those two buttons from `ChatShell.sendPresentation` — one function that decides
amber for a running turn, **red for deep work**, a pulsing ring when a backgrounded agent is still
going while the chat itself is free, and `Stopping…` the instant Stop is pressed. The cockpit painted
`busy ? amber : accent` and nothing else, so the same session showed a plain Send button on a phone
and deep work on a laptop.

`paintPane` now stashes the decision it already computes, and the cockpit is **given** it rather than
deriving its own — one decision, two surfaces. `busy` survives only as the fallback for the first
paint, before `paintPane` has run once.

The pulse ring animates **opacity on a promoted pseudo-element**, not the box-shadow itself: animating
the shadow was measured at 54% of all main-thread work in this app when the same effect was built for
the desktop (`components.css`, `csWorkPulse`). Same look, same timing, no per-frame paint.

## [1.15.5] - 2026-09-09
### Fixed — "Chats" was counting the wrong thing, and a mark showed a timestamp

Two names for two things that had been collapsed into one list.

**A CHAT is a chat box** — one per repository, several open at once.
**A CONVERSATION is a thread inside one repository** — the ★ main and whatever multi-chat has added.

The riser was fed the second and labelled the first, so it read **"Chats 1" with two chat boxes
open**. It now counts `st.panes` (the boxes) and its sheet lists them across repositories and switches
between them; the left pane keeps the conversations of the one repository this box points at. The
module carries the two as separate state (`chats` / `conversations`) with separate callbacks, so they
cannot be confused again by whoever wires the next host.

**Marks showed the handle instead of the address.** `p.bookmarks` stores each bookmarked turn's `at`
timestamp — what the host scrolls to, not something a person reads — so the sheet said
`marked · 1787188479777`. Each mark now resolves to `R#n` plus the turn's first line, exactly as the
desktop's bookmark list resolves it, and tapping one scrolls to that turn (`wsScrollToResponse`) —
previously the rows were inert. A mark is matched to its turn by address with punctuation stripped, so
`R#7,281` and `R7281` are the same turn: the host formats for a reader, the transcript stamps for a
machine.

## [1.15.4] - 2026-09-09
### Fixed — a touch laptop was getting the phone cockpit, with no sidebar and no way to pick a repo

*"if i switch to mobile, the desktop view i think gets broken, and locks me out."* It did, and the
cause was a breakpoint I reused without thinking about what it now decides.

`WS_MOBILE_MQ` is `(max-width: 900px), (pointer: coarse) and (max-width: 1180px)`. That second clause
was written to decide whether a **button bar** swaps — a small, reversible thing. Gating the entire
layout on it meant **any touch screen under 1180px wide** got the phone cockpit: no sidebar, no
repository tree, no history, no way to attach a pane to a repo. Reproduced at 1100×800 with touch.

The cockpit now has **its own, narrower gate**: `(max-width: 900px) and (pointer: coarse)` — phone
width **and** a touch pointer, both. Verified at three shapes:

| viewport | cockpit | sidebar |
|---|---|---|
| 1400×900 desktop | no | yes |
| 1100×800 **touch** | no | yes |
| 412×915 phone | yes | — |

A narrow desktop window now keeps the desktop, which is the safe direction to fail in. Crossing the
boundary (rotating a phone, resizing a touch laptop) re-evaluates, so the body cannot keep a class
describing a layout that is no longer mounted.

The lesson generalises: a media query's meaning is not its text, it is **what it decides**. This one
was correct for a button bar and wrong for a layout, and nothing about the query itself said so.

## [1.15.3] - 2026-09-09
### Fixed — the cockpit now fills the phone, and attachments stop shrinking the type box

Two faults visible the moment it ran on a real device, both of them mine.

**It was drawing a page around a page.** `body.ws-full #main` keeps 10px/18px of padding for the
desktop grid, each pane draws a rounded bordered card, the workspace root adds a gap, and the boot
notice ("Reattached 2 pane(s)…") sits above all of it — a sentence you read once and then look past
forever, costing ~100px of every screen after that. On a phone the pane **is** the screen: the padding,
the side borders and the corner radius are gone, and the notice is hidden (it stays on the desktop,
where a line of prose is free). That is ~110px back.

The rules are `body.ws-mobile2 …` rather than `.ws-mobile2 …` on purpose: `body.ws-full #main` carries
a type selector, so the unqualified form loses on specificity and silently does nothing — which is
exactly what the first attempt did.

**Attachments were squeezing the type box.** `composeExtra` — the attachment thumbnails and the
reply-quote chips — sits inside the compose row, and the row was `display: flex` with the default
direction, so they sat *beside* the box and took its width. The same mistake as the attach button that
started this redesign. The compose row is now a column: they stack **above** the box, which keeps the
full width. Verified in the browser: `flexDirection: "column"`, attachment strip at y=696 against the
box at y=742, box 392px wide inside a 412px row.

## [1.15.2] - 2026-09-09
### Changed — the mobile cockpit is the layout on a phone, not an opt-in

*"why do i have to tap a switch button at all, i thought it goes automatically to this view, when on
mobile."* Fair, and my call to make wrong: I shipped it default-OFF to avoid changing a daily driver
unannounced. The answer to that concern was to **say so**, not to make the phone layout something you
have to find a button for.

**On a phone the cockpit is now the layout.** The way out costs one tap — `⇄` in the app header — or
`?m2=0`. The opt-out is written as `"0"` rather than by clearing the key: an absent key means *never
chose*, which is not the same as *chose the old one*, and reading it as such would have made turning
the cockpit off silently undo itself on the next load.

### Fixed — two symbols deleted by an over-wide edit, both caught by running the page
Rewriting the switch block removed the two declarations that sat inside it: `WS_MOBILE_MQ` (the phone
breakpoint, hoisted to module scope in 1.15.0) and `wsMobile2MountHeaderBtn`. Each took the Workspace
view down with a `ReferenceError`, and **neither was caught by the test suite** — `node --check` sees
only syntax, and a name that is deleted along with its callers leaves nothing for the scope guard to
compare. What caught them was loading the real page and reading its error boundary.

The lesson is procedural, not technical: after any edit to `dashboard/public/app.js`, run
`scripts/mobile-smoke.mjs` before claiming anything. The second of the two was in fact catchable —
`wsMobile2MountHeaderBtn` is called and never defined, exactly what `lib/appScopeLeaks.test.mjs` now
checks — and it was found only because the page was opened.

## [1.15.1] - 2026-09-09
### Fixed — two state mappings written from inference, both wrong

Found by checking them against the shapes their producers emit, rather than by waiting for a phone to
show empty panels:

- **Agents** were mapped as `{name, done}`. They are `{label, status}` (`lib/backgroundTasks.mjs`), so
  every row would have read "agent", permanently running. Retired tasks (`status: "removed"`) are now
  filtered the same way `paintSwarm` filters them — a retired task is not a finished one.
- **History rows** were mapped as `{when, worktreeMissing}` and keyed off `sessionKey`. They are
  `{updatedAt, missingWorktree}` keyed by `workspaceId`; `sessionKey` is the **search result's** key,
  so Resume would have reopened the wrong conversation.

`lib/mobileCockpitWiring.test.mjs` now checks both ends: the field must be read by the mapping AND
emitted by its producer, so the next rename fails here instead of on a phone.

### Removed — mobile controls that stopped matching anything (T4)
- **The `⚙` pane-settings sheet.** It borrowed the pane's `.ws-pane-controls` node into a bottom sheet
  and handed it back on close; that node has not existed since the chat-shell migration, so the lookup
  returned null and the function returned. It opened nothing, silently, for months.
- **The `⌃`/`⌄` compose-expand button** and `WS_COMPOSE_BIG`. Its only rule was keyed to `.ws-prompt`,
  which the migration replaced with the package's `.rg-typebox` — it swapped its own glyph and changed
  nothing else. **Pact's identical-looking button is untouched**: `.pactm-compose-big .pc-input` is
  live, so that one works.
- Eight orphaned stylesheet rules keyed to the same removed class names.

Two buttons therefore left the classic mobile bar. Both were controls in appearance only, and a button
that looks like a control and is not is worse than an absent one.

**Deferred deliberately** (recorded as T5 in the plan): `renderMobileTabs`, `syncMobileTabDots` and the
`.ws-mtabs` strip. They are inert, but removing them touches eight call sites in the layout that is the
**fallback** while the cockpit sits behind a switch. Dead weight is not worth risk landing on the thing
you fall back to; it goes when the cockpit becomes the default.

## [1.15.0] - 2026-09-09
### Added — the mobile cockpit runs in Core, behind a switch (`?m2=1`)

Waves 1–2 of `docs/work/mobile-cockpit/plan.md`. **The transcript now gets 631px of 915 — 68.9% of the
phone, up from 284px / 31%**, measured on the real page with a real pane.

- **`dashboard/public/mobile-cockpit.css`** (T1) — the lab's stylesheet, `.m-*` → `.mc-*`, every rule
  scoped under `.ws-mobile2`. Inert unless the switch is on.
- **`dashboard/public/mobile-cockpit.js`** (T2) — every surface as a component that knows nothing about
  Core: head bar, three footer strips, seam bulb, both rails and panes, the model / conversations /
  marks sheets, the context / repository / history overlays, the scroll-snap wheels. 36 tests.
- **The wiring** (T3) — `?m2=1` (remembered; `?m2=0` clears it) or the `⇄` in the mobile bar.

**Nothing is reimplemented.** The composites move as nodes (`view.els.contextBtn`,
`view.els.wrapWrap`, the attachment strip, the reply chips, the stats chips); the values are *driven*
— a wheel writes through to the real `<select>` and fires its `change`, so Core's own unchanged
listener runs. The type box mirrors into the package's `promptEl`, which keeps drafts, the reply
quote's prepending, attachments and auto-continue working through the paths that already exist.

**The desktop is untouched** — verified by screenshot at 1400×900 — and with the switch off the mobile
layout is what it was.

### Five defects found by building it, each fixed
1. **`mc` read inside its temporal dead zone** — named in the `paneUI` literal, which is built before
   the mount block runs. Took the whole Workspace view down; caught by `scripts/mobile-smoke.mjs`.
2. **The transcript was adopted out of its own wrapper.** `attachStickController` wraps the core and
   the wrapper owns the jump-to-latest pill, so moving the core alone left a **237px empty box** and
   an orphaned controller. Measured, not guessed.
3. **The switch's class was scoped to the workspace root** — which is not an ancestor of the app
   header, where the way back lives. The exit button could never have been styled visible.
4. **`connection` was given the wrong shape** (`{state,label}` vs the module's `{text,tone}`), so the
   medallion rendered empty.
5. **The riser showed raw values** — `bypassPermissions` instead of `Bypass`. A `<select>`'s value is
   an id; the selected option's text is the name a person reads.

### Changed — `WS_MOBILE_MQ` is module-scope
It was declared inside the workspace view, textually after `buildPane`, which now reads it. Correct at
runtime (the function runs later) but indistinguishable from a real temporal-dead-zone bug, and
`lib/appScopeLeaks.test.mjs` fired on it. Hoisted rather than muting the check — the query string is
also the CSS breakpoint and `PACT_MOBILE_MQ`'s, and a comment there already says the three must agree.

## [1.14.8] - 2026-09-09
### Fixed — the repository chooser could not scroll, because its content was being squashed

*"there isn't a scroll bar, and i cant scroll down."* The list was not overflowing — it was being
**compressed**. Every scrolling surface on the page is also a flex column (that is how the sections
stack with a gap), and **a flex item shrinks by default**, so the organisation cards squeezed
themselves down to fit and `scrollHeight` never exceeded `clientHeight`. There was nothing to scroll
because the list had quietly become shorter than its own content.

`flex: 0 0 auto` on the direct children, applied to **every** one of these containers rather than the
one where it was noticed. Measured in Chromium at 412×915, before → after: `scrollHeight` 810 → 910
against a `clientHeight` of 810. The conversation list in the left pane had the same latent bug and is
also fixed (316 vs 232 now scrolls).

### Noted — ☰ is dropped from Core, and kept in Pact
Same glyph, different job. In Core it opened the tree column, which on the phone *is* the repository
chooser — already reachable from the left pane, which is itself reachable from its rail and the Chats
riser. In **Pact** it moves between BOXES (the tree, the editor groups, the REPL), which this pane has
no equivalent of. Dropping it from one is not a reason to drop it from the other; the lab records
that where the port will read it.

## [1.14.7] - 2026-09-09
### Fixed — two callbacks that named functions nobody ever wrote

Found by clicking the desktop 🕐 button in a real browser:
`ReferenceError: wsOpenHistory is not defined`. A scan for the same shape found a second one on the
paste path: **`wsHandlePastedImages`**. Both were passed to the chat-shell package as `on.history` and
`on.paste`, and neither has ever existed.

Neither failure was visible, which is the interesting part. **Core already wires both on the very same
nodes** — its own `promptEl` paste listener attaches the images, its own `histBtn` listener scopes the
history column — so the working handler ran, the dead one threw after it, and the feature looked fine.
Two handlers for one event, one of them broken, and the live one covering for it.

The fix is to delete the dead callbacks. `lib/appScopeLeaks.test.mjs` now fails on any call to a
`ws*` / `pact*` / `exo*` name the file never defines — the check `node --check` cannot do, because a
ReferenceError is a runtime event and no test had ever clicked the button.

### Changed — Mobile Cockpit Lab: no ☰, and History becomes its own page
- **The menu button is gone.** On the desktop it opens the tree column; here the tree column *is* the
  repository chooser, which the left pane already reaches with one button — and the left pane is
  reachable from its rail and from the Chats riser. Three doors to one room, in a row where every slot
  is width taken from Send.
- **History is its own page**, reached from the left pane, and it carries what the sidebar's history
  half carries and a list of open chats does not: a **search** across archived turns, a **scope**
  (this repository / all repositories), and the distinction between **Open** and **Resume** — a
  conversation whose worktree is gone can still be resumed, and says so before you pick it.

## [1.14.6] - 2026-09-09
### Changed — Mobile Cockpit Lab: one state medallion in the header, not three

Five things on a 40px row was crowding, and the three state chips were never equal citizens:

| | was | now |
|---|---|---|
| **Connection** | `● Live` | unchanged — the one state that must always be legible, now alone |
| **Agents running** | `◉ 4` chip | the count rides the **right rail**, which opens the pane that lists them — the number *and* the reason to press, in the pixels the grip was using. The rail turns amber with it. |
| **Reconnected** | `↻` chip, forever | an **event**: it says `↻ caught up` in words, fades in, and clears itself after six seconds |

The `↻` was the clearest mistake: a permanent arrow reads as a **reload button** — it was read as one —
and a thing that has *finished happening* does not deserve a chip that never leaves. In its steady
state the header is now three items: the conversation name, the connection, the context.

Nothing was removed. Each moved to the surface that owns it, one tap away: the agents to the pane
that lists them, the reconnect to the activity it belongs to.

## [1.14.5] - 2026-09-09
### Changed — Mobile Cockpit Lab: the rails straddle the seam and reserve nothing

Two corrections, both of them the same principle applied twice.

- **Position:** each rail is now centred on the **seam between the transcript and the footer** —
  `top: 0; translateY(-50%)` on the low zone, the same trick the Live/Held bulb uses on that exact
  line. It belongs to the boundary rather than to either side of it.
- **Cost:** they **reserve no space at all**. The zone had 24px of padding on each side to keep them
  clear, which is 48px taken from the field you type into in order to protect two corners that had
  nothing in them. They are drawn over those corners instead — the emptiest pixels on the screen: the
  type box's rounded ends and the gap beside the outermost button.

The type box is back to full width, and the transcript never had a gutter after 1.14.4. Both are now
as wide as the phone allows, with the reveals costing zero pixels of either.

**The one trade-off, stated:** a tap inside the outer ~26px of the type box's left or right end now
opens a pane instead of focusing the field. That is padding, not text — the caret starts 12px further
in — but it is a real overlap and the reason the rail is kept small.

## [1.14.4] - 2026-09-09
### Changed — Mobile Cockpit Lab: bubble actions, and the rails move down to the input

- **The rails moved to the input level** — your suggestion, and it is the better answer to the
  question I had been arguing about. At the level of the thing you are typing into they cannot sit
  over a bubble, so the transcript's gutter is gone and **the chat box has the whole width**.
- **Every bubble carries copy · reply · share · star**, one tap away rather than four buttons on
  every turn (~30px × every turn on a phone). Tapping a bubble opens its own row and closes whichever
  was open. `copy` takes the text; `share` takes the *address* (`Claudstermind#R6991`) — the case this
  exists for, handing one agent's answer to another; `star` writes a mark, which is what the
  right-hand riser selects between; `reply` names the turn above the type box so a reply never looks
  like an ordinary message.
- **Stop keeps its slot beside Send and is disabled when there is no turn**, exactly as on the
  desktop. A button that appears and vanishes moves Send sideways under your thumb the moment a turn
  starts or ends, which is how you press the wrong one.
- **The repository chooser has a search field** that filters the grouped list in place, with a
  `3 of 15` count so a filter can never hide a repository silently. An organisation with no match
  disappears rather than showing an empty card.
- **Conversations show the ★ main alone until multi-chat is on** — a repository *means* its main
  conversation; multi-chat is the switch that says "more than one here", and only then is there a
  list to pick from or add to. The list has its own scroll (with the package's scrollbar) so a
  repository with a dozen conversations does not push the workspace controls off the panel.
- **No line numbers on the phone's type box.** The gutter is a desktop affordance: it earns its width
  next to a multi-line prompt on a wide pane and costs a phone width it cannot spare.

## [1.14.3] - 2026-09-09
### Changed — Mobile Cockpit Lab: the bulb goes back on the seam, and repositories get their own page

- **The Live/Held bulb moved to the core's lower border** — the desktop seam, where it already lives
  (`components.css .seambulb`, absolutely placed, zero flow height). It reports on the boundary
  between the transcript and the compose row, so that is the line it sits on. The button row keeps
  nothing in the middle, which gives `auto` / Stop / Send the width they actually need.
- **Conversations and Marks are as small as their contents allow, and equal** — measured after render
  (`fitRisers`) rather than pinned to a round number, so neither label clips and no pixel is spent
  past the wider of the two. Everything left over belongs to the model strip.
- **The left pane names ONE repository and offers ONE button to change it.** Thirty repositories is
  not a section of a panel: `⇄ Change repository` opens a chooser over the whole page, **grouped by
  organisation** with the same colours, scopes and role badges the Overview uses. Picking one moves
  the chat box to that repository's ★ main conversation.

### Known stale — the Overview's map is 7 weeks old (not fixed; needs decisions)
`dashboard/data/map.json` was generated **2026-07-14** and still describes 31 repositories. Compared
against the disk today (48 git repositories under the workspace root):

**Six are real repositories the Overview does not know about:**
`AncientClients/Tago` · `AncientClients/StoaVerify` · `AncientClients/DemiourgosMotionPictures/site` ·
`OuroborosNetwork/_libs/ouronet-libs` · `StoaChain/websites/StoicDigest` · `StoaChain/_infra/stoa-js`
(the map still lists that last one as *"pre-split"*, but it exists on disk now).

**Fifteen more are on disk and probably should NOT be listed**: `_upstream/*` (6 vendored clones),
`_exocortex-study/*` (4), `_Archive/*` (4), and `Media/OuroborosFont/iosevka-src`.

Each map entry carries a role, a layer, an ecosystem, org current/target and package versions —
inventing those would put wrong data on the one page that is supposed to be the map. The diff is
recorded here; the entries need saying, not guessing.

## [1.14.2] - 2026-09-09
### Changed — Mobile Cockpit Lab: four surfaces, each with one job

The panes were carrying two jobs each; splitting them made every surface answer one question.

- **Header — the context medallion opens the breakdown over the whole page.** `21%` tells you there
  is a problem and nothing about what is causing it. The overlay names every part of the window —
  conversation, tool results, attachments, system prompt, memory, and the free space, which a
  breakdown has to account for or it does not add up — as shares of one bar.
- **The middle strip pulls up the MODEL SHEET**, in four zones: model + effort (wheels), permission
  (its own wheel), the two switches that belong to them (ultracode, auto-wrap), and the window
  (context, Compact, Wrap). **No auto-continue** — it belongs on the button row with Send, not in a
  sheet addressed to the agent — and no Full / Star / History, which are pane furniture.
- **Conversations and Marks are the two selectors**, one on each side of the model strip, at the
  **same width** so the strip is genuinely centred: the left one chooses between whole chats, the
  right one between marks made on prompts and answers.
- **Left pane — this chat's repository controls, in the two levels the model actually has.** Level 1:
  the chat box points at a repository, and choosing one opens that repository's ★ main conversation.
  Level 2: a repository holds several conversations, each with its own workspace, plus the multi-chat
  toggle that allows more than one at once. Same arrangement as the desktop cockpit, stacked.
- **Right pane — what this conversation has cost**: the stats chips that used to sit in the header,
  the context meter, and the agent tabs (running vs done, each its own row rather than a count).
- **The expansion button is gone.** The type box already grows with what you type, so it duplicated
  itself. What is centred beneath the box is the Live/Held bulb, and nothing else.
- **One scrollbar design.** Every scrolling surface — transcript, type box, panes, sheets, overlay —
  now carries the package's own `.rg-core` / `.rg-typebox` class, so it gets the thin, inset,
  transparent-track treatment production already uses instead of the browser default. The values are
  not restated on the page; a test fails if a second scrollbar design appears there.

## [1.14.1] - 2026-09-09
### Changed — Mobile Cockpit Lab: the footer is three strips, and the type box owns the width

*"the upload and send button makes the chat not use the whole width, this is a bad design."* Correct,
and it is the same mistake in miniature that the whole page is about: putting things beside the one
element that needs the room. The footer is now, bottom-up:

1. **A strip glued to the navigation** — `💬 Conversations` left, `★ Marks` right, and in the middle a
   **read-only readout of what is actually running** (`Opus 5 · Default · Bypass`). Pull it up or tap
   it and the whole right pane opens. The strip never selects anything; the selector lives in the pane,
   because a strip saying "Opus 5" next to a dropdown saying "Opus 5" makes the difference invisible.
2. **A row of buttons** — menu and upload left, the retractor centred, `auto` / Stop / Send right.
3. **The type box, full width**, expandable, with nothing beside it.

**The Live/Held medallion** straddles the top edge of the button row, above the retractor, deliberately
shorter than the buttons. It is the **scroll stick** — Live means the transcript is pinned to the
bottom, Held means you scrolled up and it is staying there — not the turn state, which is a different
thing that was briefly the same word on the same screen. Tapping it returns to the bottom.

**State medallions moved to the header** and stay there: `● Live`, `◉ 4`, `↻`. A reveal must never hide
the thing that tells you to open it. They are compact by design — three full-text medallions squeezed
the conversation name to `★ Claudstermi…` at 412px; the sentence is one tap away in the left pane.

**The type box pushes, it does not cover.** The core is the only flexing region and every other strip
is `flex: 0 0 auto`, so a taller box shrinks the transcript instead of sitting on top of it — and the
transcript re-pins to the bottom as it grows, but only while the bulb says Live. That re-pin is what
was missing: the layout was already pushing, it just let the bottom slide out of view.

**Left pane** — the conversation and its siblings *in the same repository*: the current one named
`★ Claudstermind · Main` (★ = the repository's main conversation, the same idea Pact already calls
"prime"), its workspace, the other conversations with a multi-chat toggle, the stats chips, and find.
**Right pane** — the model settings, unchanged.

**The rail is now a choice, comparable with a thumb**: `arc` (a half-disc), `tab` (a short bar) or
`none`. Tap `rail: … ▸` in the lab strip to cycle. Whichever is on, the transcript carries a matching
gutter so a rail never covers a bubble — and `none` is a real option, because the footer's own buttons
already open both panes, which makes a permanent rail optional rather than structural.

## [1.14.0] - 2026-09-09
### Added — Mobile Cockpit Lab: a proposed phone layout, at `/mobile-lab.html`

*"we need a rework of the way the mobile view is displayed… maximize the core space… place [header and
footer] in hidden revealable elements on right and left side via wheels and buttons revealers."*

**The measurement first.** At 412×915 the Core cockpit spends its screen like this: pane header 191px,
transcript **284px**, footer 239px — and below the pane sit *three more* control strips (the shell's
own footer rows, the mobile action bar, the riser tabs) before the OS navigation. The conversation
gets **31%** of the phone. An independent walk of the CSS put it at 262px / 29%; the mock's own
rebuild of today's layout measures 271px / 29.6%. Three methods, one answer.

The cause is not neglect, it is inheritance: the chat box is a package designed for a desktop grid of
panes 380–560px wide, and its narrow-width strategy is to **wrap** rows. On a desktop a wrap costs
nothing; on a phone every wrapped row is a band of screen.

**The proposal.** The header and the footer stop being rows and become two **edge panels** — left for
what the header said (identity, status, the stats chips), right for what the footer said (model,
effort, permission, ultracode, auto-wrap, Compact/Wrap) — revealed by thumb-reachable rails on the
screen edges or a swipe from the edge. What stays on screen: one 40px head row, the transcript, and
one compose row with attach and Send in it.

Measured in the mock, live, on the page itself: **701px / 76.6%** for the conversation.

It reuses what this repo already has — Pact mobile's slide-in drawer with a backdrop and its transform
transition, its sheet dismissal, its tap-vs-scroll disambiguation. **One mechanic is new:** the
scroll-snap **wheel** for model / effort / permission (44px rows under a fixed selection band). There
is no `scroll-snap` anywhere in the repo today, and a value you change ten times a day deserves better
than a native `select` popup with a 12px hit target.

The stats chips in the left panel are built by `ChatShell.buildStatsChips` — the real function, inside
a real `.cs-shell` scope — so what the panel shows is what production renders, not a drawing of it.

`lib/mobileLab.test.mjs` executes the page against a DOM shim (it cannot be imported; it boots the
DOM) and asserts both layouts build, both reveals open and close, the three wheels exist with their
selection bands, and the page keeps the Lab's conventions — one inline script last in the file, shared
CSS by root-absolute URL, and nothing on it that the internet should not read (`dashboard/public` is
served without login by the relay).

**Nothing in production changed.** `app.js` is not loaded by this page and does not load it.

### Found while measuring — three live defects in Core's mobile bar (not yet fixed)
- **`⚙` does nothing.** `openSettingsSheet` looks for `.ws-pane-controls`, which the chat-shell
  migration deleted — the button opens an empty sheet and returns.
- **`⌃`/`⌄` (expand compose) does nothing visible.** Its only CSS effect is keyed to `.ws-prompt`;
  the type box has been the package's `.rg-typebox` since the migration.
- **Attach, Send/Stop, the model picker and history each exist twice on mobile** — once in the
  package's footer, once in the bottom bar. Making the bar canonical is worth ~102px on its own.

## [1.13.6] - 2026-09-08
### Fixed — the 1.13.5 deploy failed on the box

```
#14 ERROR: failed to calculate checksum of ref …: "/packages/claude-chat-shell/src": not found
 > [10/11] COPY packages/claude-chat-shell/src/ ./packages/claude-chat-shell/src/
```

1.13.5 taught the relay's Dockerfile to ship the chat-shell package. It did not teach the **tarball**
that carries the build context to the box — that list (`dashboard lib relay package.json`) is
assembled in `lib/deploy.mjs`, and the `COPY` that consumes it lives in `relay/Dockerfile`. Two lists
of "what the relay needs", in two files, and nothing local could notice: the build context only fails
to resolve on the far side of an `scp`.

Nothing degraded — the blue-green pipeline aborted at Rebuild with the live site untouched, which is
what it is for.

`lib/release.test.mjs` now derives the requirement from the Dockerfile itself: **every path the image
COPYs must be inside the tar the deploy ships.** The next `COPY` is covered the day it is added.

## [1.13.5] - 2026-09-08
### Fixed — the phone couldn't open the Workspace at all

Two independent crashes, both invisible from the desk, both reported as one screenshot each.

**1. The online relay never served the chat box.** The chat box IS a package
(`@ancientpantheon/claude-chat-shell`); `index.html` loads it from `/chat-shell/*`, and the dashboard
serves that prefix straight out of `packages/claude-chat-shell/src` rather than copying the files into
`public/` — deliberately, so a copy can never drift. The relay only ever served `public/`, and its
Docker image did not even contain the package. Through the online gateway all three files 404'd,
`window.ChatShellUI` never defined, and every Core pane died on:

```
This view couldn't load — Cannot read properties of undefined (reading 'mount')
```

Invisible from the desk, because the desktop talks to `localhost:3001`, which has the route. And
*intermittent* on the phone: with a live mirror cookie the relay's fallback proxied the misses down
the tunnel to the work machine, so the same page sometimes worked. The relay now serves the prefix
from the same directory the dashboard does, before the mirror fallback, and the image ships it.

**2. Pact mobile threw on its first paint.** `pactChatPaint` computes the shared Send/Stop
presentation once and two branches read it — desktop hands it to the package via `setState`, mobile
applies it to its own buttons by hand. The declaration sat *inside* the desktop branch, and `const`
is block-scoped, so mobile's read was `ReferenceError: pres is not defined` before a single message
rendered. Desktop never ran that branch: `.pc-compose` exists only on mobile.

### Why nothing caught either one

The wiring test asserted the *string* `send.textContent = pres.sendLabel;` appears in `app.js` —
presence, not reachability — and **no test had ever loaded the app at a mobile viewport**. So:

- `relay/staticAssets.test.mjs` — every absolute asset `index.html` loads must resolve; every prefix
  the dashboard routes must be routed by the relay too; the image must ship every directory it serves
  from; and a real relay must hand back the package's own bytes with no mirror cookie in play.
- `lib/pactMobileSend.test.mjs` — a value read from two sibling branches must be declared where both
  can see it, checked by brace depth over the function's own source.
- `scripts/mobile-smoke.mjs` — loads the real dashboard in a phone-sized Chromium (`mobile: true`, so
  the app's own `(pointer: coarse)` branches actually run) and exits non-zero on any console error or
  error boundary. Run it before a deploy.

Also, when the package genuinely can't load (offline, half-loaded page), the error boundary now says
so — "The chat box package didn't load (/chat-shell/*)" — instead of quoting a null-property message.

> **This one needs a relay deploy.** Everything the phone loads — `app.js` included — is baked into
> the relay image, so Admin → Deploy is what puts it on the phone.

## [1.13.4] - 2026-09-08
### Fixed — "would wrap 127 answers · P# none yet"

Asked directly: *"why would wrap show 127 answers and no prompts? that can't be right, right?"*

Two different things were wrong behind that one chip, and a third was right but unexplained.

**1. The kept tail was estimated as half prompts, half answers.** A wrap keeps the last `tailTurns`
**rows** verbatim — and a conversation is nowhere near one answer per prompt. One prompt produces a
whole *run* of assistant rows, one per streamed message between tool calls. Measured on this
machine's own live transcripts (2026-09-08):

| conversation | prompts | answer rows | rows per prompt |
|---|---|---|---|
| OuronetUI | 361 | 2,166 | 6.0 |
| Claudstermind | 747 | 7,161 | 10.0 |
| Khronoton | 23 | 1,030 | 51.5 |

Median 4–6, and a single turn as long as **366 rows**. So on a 25-prompt / 267-answer window the chip
subtracted 100 prompts from 25, clamped to zero, and printed `P# none yet` beside an answer count it
had *simultaneously* inflated ~2× (it subtracted 100 answers where the real tail held ~183). The
server's own preview walks the actual rows (`splitForRoll`) and was right all along, so the chip was
contradicting the dialog it is a preview of. It now splits the tail by the window's own ratio and
lands within a turn or two of the row walk — checked against `splitForRoll` in a test, not by eye.

**2. "N rounds" was `turns / 2`.** Same false 1:1 premise. A round is an exchange and there is exactly
one prompt per exchange, so the round count *is* the prompt count: that window had 25 rounds, not 146.

**3. A window really can contain zero prompts** — and nothing said so. A wrap does not end the work:
it respawns the session with a seed (summary + kept tail) that the agent answers immediately, and
that seed is machine-written, so it is never stored as one of your prompts. Khronoton's live window
is exactly this: **0 prompts, 50 answer rows**, all of them the agent continuing after the wrap. The
header chip already printed empty sides in words; the Wrap dialog still built a range by hand from
the same numbers and rendered it backwards (`P#24–P#23 [0]`). Both now go through one shared
`ChatShell.spanLabel`, and the dialog carries the explanation on the line that shows the number.

### Not changed (worth knowing)
`R#` counts assistant **rows**, not answers — so `R#949` addresses the 949th streamed message, and the
1,000-row auto-wrap ceiling is reached in ~25–160 exchanges depending on how tool-heavy the work is.
Both are load-bearing: archived segments carry absolute `R#` ranges that Recall resolves against, so
renumbering would silently break every existing archive. Left alone deliberately, not overlooked.

## [1.13.3] - 2026-09-08
### Fixed — "TURN FAILED" on a turn that worked perfectly well

Reported with a screenshot of a red bar mid-conversation:

```
⚠ TURN FAILED — [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use
```

…on a turn that had just streamed **21,039 output tokens**, finished, and been followed by the next
prompt. My 1.12.4 rule was too blunt: it treated *every* result carrying `is_error` as a dead turn.

The SDK also flags results that are DIAGNOSTICS about a turn that ran fine, and it sends them with
the **same** `subtype: "error_during_execution"` as a genuinely dead one — so the subtype cannot tell
them apart. What the turn DID can, and it is also the only definition that matches the report the
feature exists for ("the prompts are stuck": no reply at all, ever):

> **A turn failed only if it produced nothing.** No streamed text, no tool call, no output tokens.

A flagged result on a turn that produced something is now an activity-log line instead of a permanent
red bar — surfaced, not shouted. Output is detected either way: content events as they stream, or the
result's own `output_tokens`. The flag clears at every result, so a good turn cannot vouch for the
dead one after it.

Three events land on this path and none of them is the other, so they no longer read the same:

| | | |
|---|---|---|
| **⚠ TURN FAILED** | red | the turn produced nothing |
| **↻ FRESH WINDOW** | amber | the engine replaced a lost window; the turn ran |
| **ℹ ENGINE NOTE** | amber | an SDK diagnostic about a turn that worked |

The diagnostic case is matched in the renderer as well as refused at the source, so the one row
already on disk stops shouting too — without rewriting anyone's transcript.

### Added
4 tests, confirmed red-before-green: a turn with output is never a failure however its result is
flagged; output counted three ways (streamed text, a tool call, usage alone); a turn that genuinely
produced nothing still gets the red bar; and the per-turn flag resets so one dead turn after a good
one is still reported.

## [1.13.2] - 2026-09-08
### Reverted — content-visibility cut the turn numbers and broke scrolling

Reported: "the bubbles numbering are cut" and "the scroll is fucked, it keeps sliding on the top".
Both were mine, both from one change in 1.13.1, and the trade was not close.

`content-visibility: auto` implies `contain: paint`, which **clips anything drawn outside the row's
border box** — and the P#/R# badges sit at `top: -9px`. It also makes off-screen rows fall back to
`contain-intrinsic-size` estimates, so `scrollHeight` shifts as rows render, and the stick controller
reads exactly that value to decide "am I at the bottom". Measured as an ~11% win and reverted anyway:
a speed win that damages what is on screen is not a win. Verified after: 248 of 248 badges render
above their rows, scrollHeight stable.

The codebase already warned about this, in a comment on `.ws-turn`: *"deliberately NOT
content-visibility:auto, whose on-scroll rendering made scrolling feel like it was loading."* I
overrode it without reading it. The note is now in both places, with the badge-clipping reason added.

### Fixed — the 1–2 second freezes: the scroll fix-up thrashed layout across panes

Asked for real-time monitoring, so the profiler grew the two things that turn "it's laggy" into an
answer: **long tasks attributed to a cause**, and **keystroke→paint latency**. The attribution is the
important half — a freeze with no instrumented JS overlapping it is the browser rendering, and no
amount of tuning app.js would touch it.

It named the culprit immediately: `stick.apply`, the scroll-to-bottom controller. It does
`scrollTop = scrollHeight`, and reading scrollHeight forces a synchronous layout — done inline in
`paintPane`, which runs on **every SSE event for every pane**, each read first having to flush the DOM
writes of the pane painted before it. The same cross-pane thrash as the streaming renders, one level
up, and much more expensive.

Fixed with three passes in the only order that works: sample every dirty pane's scroll position
**before** any of them is painted, paint them all, then write every scroll **after**. Plus a guard so
a paint that appended nothing does not touch the scroll at all, and the SSE handler's 14 direct
`paintPane` calls now go through the coalescing scheduler.

Measured at 6× CPU throttle with eight real panes:

| | before | after |
|---|---|---|
| `paintPane` | 2290 ms (84.8 ms avg) | **323 ms (14.7 ms avg)** |
| `stick.apply` | 1784 ms, 33 calls | **6 ms, 6 batched calls** |
| `stick.sample` | 547 ms | **69 ms, batched** |
| `onPayload` | 2428 ms | **133 ms** |

**What is left is honestly not ours.** The remaining long tasks read like
`1302 ms — flushPaints 114 ms + paintPane 109 ms`: ~114 ms of JavaScript, and ~1.2 s of the browser
laying out and painting what was just inserted. Inserting 250 turns of markdown into eight panes
costs that much regardless of how fast our code is. The next lever is chunking that insertion across
frames so no single task exceeds a frame — real work, not attempted here.

### Added — Core's loading state
Reproduced at 8× throttle: 400 ms into a reload, three of four panes showed a blank transcript region
under a header reading `0/1,000 turns · 0 rounds · 0%` and "context: no reading yet". It did not
merely look unloaded — it asserted the conversation was **empty**. Pact has had a loading state since
it was written; Core never did.

Now a bar (`ChatShell.buildLoading`, so both workspaces draw the same one) whenever a pane is bound to
a conversation the server has not answered about yet, and the stats row stays quiet rather than
claiming zero. The predicate is deliberately *not* "is an open in flight": rows arrive by several
paths (a restore's `open`, the `hello` snapshot, a resync) and keying off one left the panes using
another still blank — which is exactly how the first attempt failed.

### Fixed — a false positive in the scope-leak guard
It flagged `INPUT` — the string `"INPUT"` in a tag-name comparison, not an identifier. It strips
string and regex literals before looking now. A guard that cries wolf gets muted, which is worse than
not having one. Confirmed it still catches a genuine leak.

## [1.13.1] - 2026-09-08
### Fixed — ONE CSS animation was 54% of all main-thread work with 8 panes open

"It's so laggy on so many chat views (8 that I have now) that it's hard to use."

I could never reproduce this headlessly — every JS profile came back fast — so I stopped trying to
reproduce it and **amplified** it instead: the same eight real panes at **6× CPU throttle**, which
turns invisible costs into measurable ones. The answer was not JavaScript at all:

```
TaskDuration 4833 ms | Script 351 (7%) | Layout 697 (14%) | Style 292 (6%) | PAINT 3688 (73%)
```

Bisected by disabling one animation at a time:

| | main thread | paint | style recalcs / 20 s |
|---|---|---|---|
| baseline | 4833 ms | 3590 ms | 1412 |
| **box-shadow pulse off** | **2206 ms** | **895 ms** | **366** |
| spinner off | 4853 ms | 3559 ms | 1443 *(free)* |

**One animation** — the "work is happening" ring on the Send button — was 54% of all main-thread work
and 75% of paint. With **one** pane busy. A cockpit with eight busy panes runs eight of them.

`box-shadow` cannot be composited: animating it re-runs style and re-paints the element *and the area
the shadow bleeds into*, every frame, on the main thread. The spinner measured free for exactly the
opposite reason — it animates `transform`. The ring is now a **static** shadow on a pseudo-element
whose **opacity** animates, which the compositor owns outright. Same look, same timing, no
main-thread work.

Four more animations had the same defect and were converted with it: the reconnect dot, the ops
activity dot, the "↓ New output" pill (which blinks in *every* pane whose reader is scrolled up — so
eight at once), and Pact's loading bar, which animated `left` and therefore re-ran **layout** every
frame, worse again than paint.

**Result, same measurement:**

| | before | after |
|---|---|---|
| main thread | 4833 ms | **2211 ms** (−54%) |
| paint | 3590 ms | **1007 ms** (−72%) |
| style recalcs | 1412 | **416** (−70%) |

The control flipped meaning, which is the real proof: forcibly disabling the pulse now changes almost
nothing, where before it halved the workload.

### Also — off-screen transcript rows now cost nothing
`content-visibility: auto` on message rows, with `contain-intrinsic-size: auto` so Chrome remembers
each row's real height and `scrollHeight` (which the stick controller reads to decide "am I at the
bottom") stays honest. Worth recording how this went: measured **first**, showed no benefit, and I
nearly dropped it — the animation cost was swamping it. Re-measured after the animation fix and it is
a consistent **~11% less main-thread work, ~15% less layout** across paired runs.

### Answered — no, a page reload is not a "cold read"
The cold-load bar fires only when the **engine** resumes an SDK session file over **25 MiB** — minutes
of work, worth a progress bar. A page reload is a different thing entirely: sessiond keeps sessions in
memory (it survives web restarts by design) and the browser refetches a capped 250-row window. Nothing
cold-loads, so no bar is correct. Reloading *is* still a full client-side re-render, which is what the
work above makes cheaper.

### Added
- `lib/compositedAnimations.test.mjs` (5) — parses every `@keyframes` block and fails any
  **infinitely-running** animation that touches a property outside `opacity`/`transform`. It earned
  its keep immediately: written for the Send-button ring, it then found `connPulse`, `actPulse`,
  `stickPulse` and `pcLoadSlide` on its own.

## [1.13.0] - 2026-09-07
### Added — ⧉ copy on every message, and an address another agent can read

Asked for: a copy button on each prompt and answer, so one agent's output can be shown to another —
"or reference it somehow. If agents in a chatbox can read answer R#949 of another agent in another
chat." Both halves are here, because the second one is what actually scales.

**⧉ on every message, in both workspaces.** `⤴` already existed but converts to WhatsApp formatting
and only ever sat on ANSWERS — markdown handed to another agent has to survive intact, and a prompt
is exactly as worth copying as a reply. Click copies the **raw text**, verbatim.

**Alt/Shift-click copies the ADDRESS instead** — `AncientPantheon/constructors/Khronoton@main#R949`.
Deliberately the same shape as the archive's existing `<conversationId>#seg14` refs, so it reads as a
sibling of something already there rather than a competing scheme. The tooltip says so, because a
modifier nobody knows about is a feature nobody has.

**`scripts/recall.mjs` turns an address back into text**, and every agent here has a shell:

```
node scripts/recall.mjs 'AncientPantheon/constructors/Khronoton@main#R949'
node scripts/recall.mjs 'Khronoton#R949'          # any unambiguous fragment
node scripts/recall.mjs --list                    # conversations and their P#/R# ranges
node scripts/recall.mjs 'Khronoton#R949' --json
```

So the loop is: point at a turn in one chat, paste the address into another, and that agent reads it
**itself**. An address beats a paste the moment the answer is large, and it stays meaningful later.
Text goes to stdout alone (header on stderr) so it pipes cleanly. Round-trip verified on the real
conversation: the ⧉ button copied 3,793 characters, and `recall 'Khronoton#R949'` returned the same
3,793 characters.

**The numbering had to be got exactly right**, because getting it wrong returns the wrong turn while
looking entirely plausible — the same class of bug that made recall-by-number useless before 1.12.0.
R#n is the n-th assistant row of the LIVE transcript, 1-based. Wrapping never splices that file; it
archives a *copy* of the head. Confirmed against the server rather than assumed: `capTranscript`
hands a full transcript back with `responseOffset: 0`. My first draft added the archived count on top
and was wrong; the archive is now only a fallback for a live file that has been trimmed.

### Added
- `lib/recallCli.test.mjs` (8): exact resolution for answers and prompts, 1-based numbering stated as
  its own test, fragment matching that refuses ambiguity and lists the candidates, an out-of-range
  error that says how many exist, malformed addresses rejected, stdout carrying the text alone, and
  `--json`/`--list`. Red-before-green: an off-by-one fails 5 of 8.
- 3 wiring tests. One earned its keep immediately — Pact's prompt button was built and never
  inserted, which only a live count of rendered buttons caught.

## [1.12.8] - 2026-09-07
### Fixed — the wrap preview printed a backwards range when one side was empty

On screen: `would wrap R#702–R#846 [145] · P#15–P#14 [0]`. The second half is backwards, and reads as
a broken number rather than as what it means.

It is the NORMAL case, not an edge one: the tail a wrap always keeps is counted in **turns**, and
prompts are far rarer than responses — so a window with 145 archivable responses can easily have zero
archivable prompts. 1.11.5 handled only the case where BOTH sides were empty. Each side is now
decided on its own: a side with nothing to archive reads **`P# none yet`**.

### Diagnostic — this had happened to more than one conversation
Swept every conversation's stored resume id against the SDK's session store: **23 with a resume id,
21 present, 2 missing** — `LocalHost@main` and `Tools/AncientWisdom@main`, besides Khronoton. All
three would have been permanently dead in exactly the same silent way; all three now recover on their
next prompt. Khronoton itself is healthy again on session `7c20edd9…`.

## [1.12.7] - 2026-09-07
### Fixed — a pane whose conversation no longer exists sat empty forever

Reported as "the conversation couldn't be opened", with a blank Core pane: repo selected, model row
working, one red line and nothing else.

**I caused this specific instance.** While verifying the dangling-resume fix I created a throwaway
conversation *inside the user's Khronoton workspace* to prompt through the real engine, then deleted
it. Anything still pointing at that key had nowhere to go. The right move was a scratch workspace of
its own; using someone's live one for a diagnostic was careless.

But the dead end it exposed is real and general: **a key can outlive its conversation** in several
ordinary ways — a session file removed on disk, a layout restored against an older store, a
conversation opened from history and later deleted. In every one of them the pane rendered empty
*forever*: one toast you may not have been looking at, then a blank box with nothing to say what was
wrong, and the dead key written straight back to localStorage on the next save.

For a Core pane the canonical key is derivable — repo + worktree + slot — so it now repairs itself:
re-derive, drop the stale rows and their render cache, persist, reopen, and **say so** in the activity
line ("↻ That conversation is gone — reattached this pane to Khronoton's own history"). At most once
per pane: a canonical key that also fails is a real absence, not something to retry in a loop, and the
old toast still fires for the cases that genuinely cannot be repaired.

Reproduced headless against the live engine — a pane keyed to the removed conversation rendered the
exact reported screenshot (one line, key unchanged across reloads); with the fix, the same layout
recovers to `AncientPantheon/constructors/Khronoton@main`, 249 lines, 715 earlier turns available.

### Also — Khronoton itself was already working
The 1.12.4/1.12.5 recovery fired at 22:48:49 on the real conversation: the dangling `b17780e2…` was
dropped, session `7c20edd9…` started, and the agent replied at 22:49:33 — correctly noting it could
not see the earlier turns' context, which is exactly what the notice warns about.

### Added
- `lib/paneKeyRecovery.test.mjs` (5), pinning the derivation, the once-only guard and its ordering
  (recorded BEFORE the reopen, or a failing reopen loops), the state left behind, and that the repair
  announces itself. Confirmed red-before-green against the live engine, not just in source.

## [1.12.6] - 2026-09-07
### Fixed — escaped pipes tore markdown table cells in half

Reported from a real Pact conversation: tables rendering with literal backticks and a stray
backslash, and every column after the first shifted by one. **The engine's markdown was correct** —
the parser was wrong. The source was ordinary GFM:

```
| `ATS\|C_ColdRecovery` | 10 | **130** |
```

`\|` is the ONLY way GFM lets you put a pipe inside a table cell, and it applies **even inside a code
span**, because the table grid is parsed before any inline syntax. `md-mini.js` split rows with a
plain `.split("|")`, so that cell became two — `` `ATS\ `` and `` C_ColdRecovery` `` — leaving a code
span that never closed (hence the visible backticks) and one extra column (hence the shift).

Rows are now split on **unescaped** pipes only, with `\|` turned back into a literal pipe. A trailing
pipe still closes the row unless it is itself escaped — decided by whether the run of backslashes
before it is odd or even. A backslash that is not escaping a pipe is left exactly as it was, so
Windows paths and the like are untouched.

The same one-line bug existed in the WhatsApp text converter (`wsMdTableCells` now shares the rule),
where it flattened the same cells into bogus columns in outgoing messages.

Verified through the live page's own renderer on the reported table: 3 columns per row, three intact
code spans (`DPTF|C_Mint`, `DPTF|C_Burn`, `DPSF/DPNF|C_RepurposeCollectable`), zero stray backticks.

### Checked while in there
Core's chat renders no tables at all (headings, bullets and ordered lists only) — a separate gap, not
this bug. The Chat Shell Lab's own tiny `mdRender` is a mock for design content and has no tables
either, so neither needed the fix.

### Added
- 4 tests: an escaped pipe inside and outside a code span, ordinary rows unchanged with a genuinely
  empty trailing cell preserved, a row ending in an escaped pipe, and a non-pipe backslash left
  alone. Confirmed red-before-green (2 of 12 against the plain split).

## [1.12.5] - 2026-09-07
### Fixed — a recovered turn was being labelled as a failed one

Caught by rendering it rather than by reading it: the recovery bar read **"⚠ TURN FAILED"** for a turn
that had actually succeeded — the dead window was dropped and a fresh one ran to completion. Shouting
FAILED about a turn that worked is a worse lie than saying nothing.

Two tones now: amber **"↻ FRESH WINDOW"** when the engine recovered, red **"⚠ TURN FAILED"** when the
turn genuinely died. The live activity cue and Pact's flash note follow the same split.

### Verified end-to-end on the real engine
A throwaway conversation carrying Khronoton's exact dangling id `b17780e2-…`, prompted through the
real HTTP API against the restarted daemon:

```
user        Reply with ONLY the two characters: OK
turnError   The previous window for this conversation is no longer on disk (session b17780e2…)…
status      thinking
init
assistant   OK
result      OK
```

The notice is **persisted** (the conversation's file holds user → turnError → assistant), so it
survives a reload rather than flashing past — which was the remaining half of the report. Confirmed
rendering in a real Core pane, then the scratch conversation was deleted.

## [1.12.4] - 2026-09-07
### Fixed — a conversation whose SDK session file was gone died silently, forever

"There is a chat opened for the Khronoton repository but the prompts are stuck."

They were not stuck, they were **failing** — every prompt, and silently. Two in a row (22:04 and
22:11) each spawned a session that produced nothing and vanished. The stored resume id
`b17780e2-…` had no SDK session file left on disk, and `claude --resume <missing>` exits at once:

```
No conversation found with session ID: b17780e2-dc9f-44f1-8629-9fb687b601af
{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["No conversation …"]}
```

Reproduced verbatim against the real binary. **Two independent defects made it unreadable:**

1. The SDK's `errors` array was dropped at the event boundary. `isError` survived; the sentence
   explaining it did not — so nothing downstream *could* have told you why.
2. A result carrying `is_error` was treated as an ordinary completed turn: status went idle, no row
   was recorded, and the pane looked exactly like one where nothing had happened. The transcript for
   that conversation contains **zero error rows** across its whole life.

And it was unrecoverable: the id never changes, so every future prompt died the same way.

**Now:** a failed turn records a durable `turnError` row — a red bar drawn by the package's own
`buildMark`, the same builder the compaction and wrap bars use, allowed to wrap onto several lines
because the SDK's reason is a sentence and truncating the one thing that explains a dead conversation
would defeat the point. And a resume id whose session file is genuinely gone is dropped: the turn
starts a fresh window and says so, because the durable history is ours, in the transcript — the SDK
file is only the model's warm window.

**The conservatism that matters.** "Not in `~/.claude/projects`" has two readings: it is gone, or we
are looking in the wrong place. Acting on the second would drop every VALID resume on a machine that
keeps its sessions elsewhere — breaking every conversation at once to fix one. So the store must be
**visible** (present and non-empty) before its silence counts as evidence; otherwise the id passes
through untouched, exactly as before. The path is injectable (`sdkProjectsDir`) so a machine that
keeps them elsewhere can be told rather than guessed at.

### Added
- `lib/resumeMissing.test.mjs` (8): the three store states (invisible / empty / populated) and both
  answers from a populated one, the durable row and its live event sharing one `at`, an ordinary
  result recording nothing, and `is_error` with no `errors` still saying something. Confirmed
  red-before-green.
- The shared `mgr()` helper in `workspace.test.mjs` now points at an empty SDK store, which is what
  keeps the six existing resume tests asserting exactly what they always did.

## [1.12.3] - 2026-09-07
### Fixed — Pact's Send button told you less than Core's, in three ways

Measured side by side against the real engine, and the report was right. Each workspace had its own
chain of ternaries deciding what Send and Stop should say and look like, and they had drifted — every
divergence in the same direction, with Pact showing less:

| | Core | Pact (before) |
|---|---|---|
| agent-spawned task running while the chat is idle | ring pulses | **nothing** |
| Stop pressed, interrupt still in flight | stays amber/red | **drops to resting accent** |
| label while stopping | "Working…" | "Stopping…" |

The middle one is the worst: the turn is not over until the interrupt actually lands, so falling back
to the resting colour reads as "finished" while the agent is still going. The first is the one state
a host cannot signal any other way — the chat genuinely IS free, and the ring is the only thing that
can say "…and something is still cooking".

`ChatShell.sendPresentation` is now the single decision, and all three surfaces read it: Core, Pact
desktop, and Pact **mobile** — which does not mount the shell and had a third chain of its own. That
third one was found by a test I wrote for the first two, not by looking.

The unified behaviour takes the better half of each: the working colour **survives** a pressed Stop
(Core's), and the label reads **"Stopping…"** (Pact's). Core keeps its live elapsed clock, which
rides as a caller-supplied suffix — on a running turn only, never on "Send" or "Stopping…", where
counting up is noise.

Verified live in every state on both workspaces, including Core mid-turn against the real engine
(`Working… 5:02`, amber, pulsing).

### Added
- 5 tests executing the pure decision, plus a wiring test asserting no hand-rolled label chain
  survives anywhere. Confirmed red-before-green by reintroducing the two drifts. Two 1.11.6 tests
  that pinned the old inline ternaries now pin the shared decision instead.

### Note
1.12.0's conditional resync is confirmed live after the sessiond restart: **123,631 bytes → 446** for
an up-to-date pane, with a stale hint still shipping the full transcript.

## [1.12.2] - 2026-09-07
### Fixed — 1.12.0's conditional resync never actually took effect

Verified against the running engine rather than trusting the unit tests, and it was dead: a resync
carrying a deliberately MATCHING `have` still returned all 250 rows, 123 KB.

The cause was in my own change. `_control`'s dispatcher hand-picks the fields it forwards —
`{ scoped, full, limit, around, aroundTurn }` — so a new one is invisible until it is named there. I
taught `_resync` to accept the hint and the client to send it, and the line in between silently
dropped it. Every layer looked right on its own.

Two lessons, both now enforced: the dispatcher forwards `have`, and `lib/resyncHave.test.mjs` drives
the REAL entry point (`handleIn("control", …)`) instead of calling `_resync` directly — the seam that
broke is now inside what the test exercises.

Worth recording how it was found, because it nearly wasn't: the SSE stream is GLOBAL, so a headless
browser measuring "resync sizes" was also capturing the resyncs of the real browser sitting open on
the same machine — which runs the previous client and sends no hint. Those readings looked like the
fix failing when it had not yet been given a chance. The decisive measurement bypassed the browser
entirely: three `curl` POSTs (no hint / matching hint / stale hint) with the stream filtered to one
session key.

## [1.12.1] - 2026-09-07
### Changed — the model row's pairs unstack when there IS room for one line

"We should also allow, in case the width is big enough to fit everything into one row — a lot of
place is free and another row is used non-optimally." Correct: the pairing is the right answer when
the row is tight and the wrong one when it is not. Both workspaces, one mechanism (the package's).

| pane width | Core | Pact |
|---|---|---|
| ≥ ~1000px / ~950px | **flat, 38px** | **flat, 40px** |
| below that | stacked, 64px | stacked, 65px |
| very narrow (430px) | stacked, 2 lines | stacked, 2 lines |

**The hard part is not flipping back and forth**, and it is worth writing down: unstacking makes a
row wider, which can make it not fit, which restacks it, which makes it fit — a loop. The escape is
to measure the CONTROLS rather than the containers. A control is exactly the same width stacked or
flat, so the predicate cannot depend on the current choice; a container's width IS the current
choice. `CS.flatRowWidth` is that measurement, pure and separately tested, and `CS.fitStackedRow`
applies it. Verified live: eight forced relayouts at a width near the boundary produce one state.

It re-evaluates on a WIDTH change, not only on a state change — a resize is precisely the event that
flips it and it carries no state patch — and re-runs the per-line alignment when it flips, because
unstacking changes which groups share a line.

### Added
- 5 tests: the gap arithmetic, an empty group costing nothing (not even a gap, or the row would stack
  earlier than it needs to), the stability property stated as a test, the row-level flag, and the
  wiring. Confirmed red-before-green.

## [1.12.0] - 2026-09-07
### Fixed — the self-heal watchdog was moving ~1.26 MB of JSON every 8 seconds

Two clues cracked this, and the second one ruled out everything I had been chasing:

**"I type a prompt and the bubble appears 5 seconds later."** Core does NOT append optimistically —
there is a comment saying so — the bubble appears when the **server** echoes the accepted turn. So
that five seconds was never the browser. It was the engine being too busy to answer.

**Measured off the live stream: one resync is 158 KB for a 250-row window.** The client's self-heal
watchdog re-asks per pane every ~8 seconds (`WS_HEAL_ACTIVE_QUIET_MS`), so an eight-pane cockpit moved
**~1.26 MB of JSON every 8 seconds** — `JSON.stringify`d by sessiond once per connected terminal, and
`JSON.parse`d by the browser — for a question whose entire content is *"did I miss anything?"*. Both
processes are single-threaded, which is why 32 cores never helped: the work was all on two of them.

The watchdog now says what it already holds — `have: { n, at }`, the row count and the last row's
timestamp. A transcript is append-only, so a matching tail **proves** the client is current, and the
reply drops the rows and keeps everything a dropped event could actually have desynced (status, usage,
mode, liveness). A client that is genuinely behind, or holds a different tail, still gets the full
transcript; a jump/band request never sends the hint, because there the server must choose the rows.

Payload for an up-to-date pane: **158 KB → a few hundred bytes.**

### Added
- `lib/resyncHave.test.mjs` (7) — executes the real `WorkspaceManager._resync`: up-to-date drops the
  rows but keeps the state, behind still heals, same count with a different tail still ships, a
  missing/malformed `at` is never treated as proof, an empty conversation matches on count alone, and
  an older client sending no hint keeps working. Confirmed red-before-green.

### Note
The client half shipped with the dashboard restart; the server half needs sessiond, which is restarted
out-of-band because this session is a child of it.

## [1.11.9] - 2026-09-07
### Fixed — every pane re-rendered its ENTIRE transcript from scratch, every 8 seconds

This is the stall. Not a framework problem, not the transcript size, not the 32 cores sitting idle —
a cache being thrown away for no reason.

The transcript renderer caches one DOM node per finalized turn, keyed by
`turn.start + ":" + turn.items.length` — a CONTENT-derived key that is stable across a re-parse. But
the cache was dropped whenever `p.transcript` was a different OBJECT, and **a resync always builds a
fresh array even when it carries byte-for-byte the same rows**. The self-heal fires one resync per
pane every 8 seconds (`WS_HEAL_ACTIVE_QUIET_MS`), so every pane rebuilt its whole transcript —
markdown parsing, syntax highlighting, every node — eight times a minute, for nothing.

Measured on the live app with eight real panes: **22 full re-renders in 45 seconds.** At ~20 turns a
pane that is 1.66 ms and invisible, which is why it survived so long. The cost is LINEAR in rendered
nodes, so a cockpit whose panes have loaded their history pays it multiplied by hundreds — a
multi-second freeze every few seconds, which is why typing lagged, why a `<select>` took an age to
open, and why the cursor took seconds to change shape over a button. The main thread was never free.

Invalidation is now based on CONTENT (`wsTranscriptIdentity`): the conversation, and the HEAD of the
window, since every cache key is an index measured from it. Same rows re-parsed → reuse everything.
Appended reply → reuse everything before it. A changed head (jump-to-#N, "load earlier" prepending),
a different conversation or slot, `_revealAll` toggling, or a transcript that SHRANK → invalidate, as
before. O(1) — three sampled rows, no walk — because it runs on every paint.

Live result: **renderTranscript 1.66 ms → 0.42 ms per call** on panes showing ~20 turns, and it scales
with revealed history. Verified over several self-heal cycles that content stays intact and new
replies still land (a pane went from "3,907 characters arriving…" to the finalized turn), zero errors.

### Added
- `lib/transcriptCacheIdentity.test.mjs` (7) — executes the real helper: a re-parsed array is the
  same identity, an append is too, a prepend/head-change/slot-change/reveal is not, and the identity
  stays O(1) against a 50,000-row transcript. Confirmed red-before-green.
- The profiler now keeps a RUNNING TOTAL since you switched it on, not just the 1-second window the
  overlay ranks by — a freeze that happens every eight seconds is invisible in any one-second window,
  which is precisely the shape of the bug above. `CMPERF.report()` prints both.

## [1.11.8] - 2026-09-07
### Added — a profiler that runs in the session that is actually slow

"Eight coding chat windows open, typing stalls, hovering the Send button takes seconds to become a
hand." Cursor lag that long means the main thread is BLOCKED for seconds — a different problem from
the per-keystroke costs already fixed, and one I could not reproduce: eight panes on the eight
largest real conversations (18 MB of transcript, 18k DOM nodes) produced **three long tasks totalling
205 ms over thirty seconds**, because those panes were IDLE. The load only exists when eight agents
are actually streaming. Guessing further from a fast machine wastes time, so:

**Ctrl+Alt+P** (or `?perf=1`) opens a live overlay; **`CMPERF.report()`** prints the same numbers as
text. It reports how long the main thread was blocked and ranks the last 5 seconds by TOTAL time —
which is what competes with your keystrokes; a 0.3 ms function is irrelevant until you learn it ran
400 times.

Instrumented: the SSE handler every agent event arrives through, `paintPane`, the transcript
renderer, the coalesced paint flush, the header stats, the 250 ms-per-pane auto-continue tick, the
layout save, and the live-text render. Zero cost when off — one boolean test per call, and the
long-task observer only fires for tasks over 50 ms. It works by rebinding the function bindings
rather than editing call sites, so every caller is covered by one assignment.

### Fixed — streaming panes thrashed layout against each other
Each streaming pane scheduled its OWN animation frame, and inside it did read → write → read: sample
the scroll position, set the live text, re-apply the scroll. Fine for one pane and **quadratic for
several** — pane 2's read forces a layout that must first flush pane 1's write, pane 3's flushes
both, and so on. Eight live agents therefore paid **eight full layout flushes per frame**, each
laying out more freshly-dirtied content than the last, all of it main-thread time competing with
keystrokes and with the cursor changing shape over a button.

Batched across all panes into read-all → write-all → scroll-all, so the flush count is **2 per frame
regardless of how many panes are live**. This is the same failure the existing comment in that
function describes ("2 panes lag but 1 doesn't") — which had been fixed for the SIZE of the live
node but never for the NUMBER of them.

### Added
- 2 tests pinning the batching and the phase order (read before write before scroll), confirmed
  red-before-green against the per-pane version. One existing test matched the live-text call by
  variable name; it matches the field now, since the batched loop renamed the local.

## [1.11.7] - 2026-09-07
### Fixed — per-pane work that multiplied by the number of open panes

"Eight coding chat windows open in Core and typing stalls." Profiled and measured rather than guessed
at; three things scaled with pane count, none of them the transcript.

**The model selector reprocessed the entire catalogue on every paint.** `fillModelSelect` runs from
`paintPane`, so it fired on every event in every pane — and it deduped, grouped and parsed all **468
models** each time to produce the same 14 `<option>`s it already had. Measured against the real
cached catalogue: **0.97 ms per call**. Eight panes repainting on their agents' events is ~77 ms/sec
of pure waste. It now rebuilds only when the catalogue, the OmniRoute toggle, the pick or the
show-all flag actually change: **0.97 ms → 0 ms**, same option nodes, same selection. A build that
fell back to the bare aliases is deliberately *not* cached — the "ask the server for the real
catalogue" retry lives on that path, and caching it would have left a cold-loaded pane showing three
aliases forever.

**A 250 ms timer per pane repainted the whole shell.** `wsAutoEnsure` called `setState`
unconditionally, and `setState` marks the shell's per-line group alignment dirty — a write-then-read
over every group in four rows, i.e. a forced synchronous layout. Eight panes paid **32 full layout
passes a second, forever**, to re-state a decision identical between ticks except in the second
before an auto-send fires. It publishes only when its decision actually changes.

**Two more, smaller:** `modelInfoFor` was a linear scan of all 468 models, called several times per
paint per pane — indexed once per catalogue revision now. The effort and worktree selectors rebuilt
their `<option>` lists on every paint; both go through one shared signature guard (`wsSyncOptions`),
the same idea the package's own `syncSelect` has used all along.

**What I could not reproduce, stated plainly:** eight *live* agents. Panes without a session start no
timers and no stream, so my local eight-pane harness sat genuinely idle. The fixes above are each
measured in isolation against the real app and the real catalogue; whether they close the gap for a
fully loaded cockpit is your call to make from the chair. Two things I ruled out with numbers so we
don't chase them: `.ws-pane` carries `contain: layout paint`, so a forced reflow costs ~1 ms flat and
**does not** scale with transcript size (0 → 6,400 rows measured); and the header's transcript scan
is 0.12 ms on a 7,600-row conversation.

### Added
- 4 caching tests that execute the real fill (identical option NODES on a repeat call, a changed
  signature still rebuilding, no signature meaning no caching, and a fallback build never cached),
  plus 3 pinning the gates. Confirmed red-before-green one guard at a time.
- One of my own new tests was too weak — removing the `wsSyncOptions` early return left every
  shape-based assertion passing. It pins the mechanism now.

## [1.11.6] - 2026-09-07
### Fixed — Pact's Send button never lit up while the agent was working

It stayed the accent colour through an entire turn, beside a visible `● thinking… 5:24`. The paint
that should have driven it was dead on desktop for **two independent reasons**, and both failed
silently:

1. **`.pc-compose` does not exist on desktop at all.** Pact builds that element with no children
   unless it is on mobile — the package owns the compose area — so `if (compose)` was false and the
   whole Send/Stop paint block never ran.
2. Even inside it, the buttons were found by `.pc-send` / `.pc-stop`. On desktop they are the
   **package's** buttons and carry `btn-send` / `btn-stop`; Pact substitutes neither. Both lookups
   returned null, behind an `if (send)` guard.

Pact already aliases `.pc-input`, `.pc-usage`, `.pc-model-now` and `.pact-wrapwrap` onto the
package's nodes for exactly this reason — Send and Stop were the two it never did. Rather than add a
third and fourth alias, the state now goes through the shell's own `setState({ sending })` API, so
there is one vocabulary and the Lab can demonstrate these states. Verified live across the full
sequence:

| status | Send | colour | Stop |
|---|---|---|---|
| idle | `Send` | accent | disabled |
| thinking | **`Working…`** | **amber**, pulsing | enabled |
| deepwork | **`Deep Work…`** | **red**, pulsing | enabled |
| stop pressed | `Stopping…` | accent | `■ Stopping…`, dimmed |

I checked whether the same hole existed anywhere else: `.pc-send`/`.pc-stop` are the **only** two
class lookups in Pact that resolve to nothing on desktop.

### Added
- `stopLabel` / `stopPending` on the shell's sending state, so a pressed Stop reads as pressed in
  both workspaces rather than each host dimming its own button. `stopLabel` is applied only when the
  host supplies it — Core appends stall warnings to that button on a path of its own, and an absent
  key must not stamp over them.

### Note — Core is deliberately NOT migrated
Core drives the same two buttons with the bare `busy` / `deepwork` / `work-pulse` classes, and it
works because the package's CSS matches both spellings. It appends an elapsed label and stall
warnings on separate paths (`wsApplyStall`), so routing it through `setState` risks a later repaint
stamping over a stall warning — a real regression for no visible gain. A test now pins the contract
in both directions, so the legacy arm cannot be tidied away while Core still depends on it.

7 new tests, confirmed red-before-green (3/50 against the pre-fix source).

## [1.11.5] - 2026-09-07
### Fixed — the header counted the whole conversation against a per-window ceiling

`7,668/1,000 turns · 766.8%`, `would wrap R#1–R#6,841`, `0 wrapped · this conversation`. All three
are the same mistake: **every ceiling in that row is per-WINDOW** — the engine measures turns and
bytes since the last wrap (`_rollFrom`) — but the chips were fed the whole conversation. A wrap never
splices the transcript, so "everything the client holds" and "the current window" diverge permanently
after the first wrap, and the row went on reporting a percentage of a ceiling it had supposedly blown
through seven times without ever wrapping.

The boundary is now the transcript's own last `wrapped` mark — the same row `_rollFrom` reads, so
client and server cannot disagree about where the window starts. Live, on the reported conversation:

| | before | after |
|---|---|---|
| turns | `7,668/1,000 · 766.8%` | `81/1,000 · 8.1%` |
| size | 74.0 KiB | 21.7 KiB (this window) |
| would wrap | `R#1–R#6,861 [6,861]` | `would wrap nothing yet · window is inside the ~200-turn tail` |
| wrapped | `0` | `2` |

Three smaller things fell out of it:

- **"0 wrapped" survived a reload as a lie.** The counter only ever incremented on a live `rolling`
  event, so a refresh reset it to zero for a conversation with fourteen archived segments. It is
  derived from the durable wrap marks now, and the tooltip says what it counts so you can check it
  against the ⟳ marks in the transcript.
- **An empty wrap span printed backwards** — `R#6,896–R#6,895 [0]` — which reads as a broken number
  rather than as the ordinary, common state it is. It says so in words now.
- `pFrom`/`rFrom` default to 1, so a conversation that has never wrapped is unchanged.

### Fixed — typing in the compose box was doing a full layout pass per keystroke
Profiled on a real Core pane rather than guessed at: **`alignRowGroups`'s measure pass was 52% of all
script time while typing.** It writes `margin-left` on every group, then reads `offsetTop`/
`offsetHeight` back — a forced synchronous layout — and it ran for all four header/footer rows on
every keystroke, to recompute an answer that cannot have changed. **Typing does not alter the header
or footer rows.** Only a state change, a resize, or the compose box's own "N lines" chip changing
width can, so the pass is gated on exactly those.

`measureWrapRows` (the gutter's wrap measurement, 14%) rebuilt every mirror row per keystroke; it
reuses them and only rewrites lines whose text actually changed.

Measured on the real pane, 30 keystrokes: **median 4.0 ms → 1.0 ms, p90 6.2 → 2.8, worst 8.8 → 5.3.**
The package's own layout was never the problem at scale — it is flat at 0.3–0.6 ms against a 10,000-row
transcript; the cost was the per-keystroke forced reflows, not the DOM size.

### Added
- 3 window-scoping tests in `chatShellDom.test.mjs`, confirmed red-before-green (3/19 against the
  pre-fix chips). Two tests that pinned the hardcoded `wrapSpan({ rFrom: 1` — the bug itself — now
  assert it cannot come back.

## [1.11.4] - 2026-09-07
### Fixed — the wrap bug, applied: sessiond restarted and 62.8 MiB of corrupted archive repaired

The `_rollFrom` fix from 1.11.2 is now actually **running** (sessiond restarted 15:51:17), and the
damage the old code left behind has been repaired on the real data.

**Proof the fix works:** the old code wrapped on the first completed turn after any restart, because
the whole conversation counted as un-archived. `Claudstermind@main` has 7,653 turns against a
1,000-turn threshold. It has been through a restart and ten further rows since — and there is no
seg15.

**The repair**, run with sessiond stopped so nothing could append mid-rewrite, after a 120 MB tarball
of both workspaces:

| conversation | discarded | index claimed | now |
|---|---|---|---|
| `Claudstermind@main` | seg1–seg13 (59.44 MiB) | P#1–9411, R#1–88447 | P#0–711, R#0–6705 |
| `OuronetUI@main` | seg1–seg2 (3.38 MiB) | P#1–886, R#1–5613 | P#1–305, R#1–1901 |

**Recall by number went from 0/9 correct to 23/23**, checked against the live transcript rather than
against the index that was itself wrong.

The repair needed a second draft, and the reason is worth recording. Setting the surviving segment's
range to start at 1 is wrong whenever a segment holds rows the live transcript does not:
`Claudstermind@main`'s seg14 has 7,418 turns of which 7,416 are in the live transcript, preceded by
two that are not — a tunnel health-check exchange. Starting at 1 would have left every recall in that
conversation off by exactly one, permanently, and looking entirely plausible. The range is now
DERIVED by aligning the survivor against the live transcript; rows before the alignment point are
pre-history and take numbers ≤ 0. A survivor that cannot be aligned is refused, not guessed at.

Originals kept as `.bak` beside each file, plus `~/cm-wrapfix-backup-20260907-155113.tar.gz`.

### Changed — the model picker names models, not aliases
"I don't want to see default in the model selector." The SDK's catalogue ships the subscription
aliases as rows of their own and they COLLIDE — measured live, it sends
`{ value: "default", resolvedModel: "claude-sonnet-5" }` *and*
`{ value: "sonnet", resolvedModel: "claude-sonnet-5" }`: one model, two rows. The label appended the
alias to tell them apart, which is how the picker came to read `Sonnet 5 (default)` /
`Sonnet 5 (sonnet)` / `Opus 5 (opus)`.

Rows are now collapsed by the wire id they resolve to, and labelled by the model itself — the picker
reads **Sonnet 5 · Opus 5 · Haiku 4.5**. Which row survives matters, because the survivor's value is
what gets sent: a concrete id beats an alias, and any alias beats `default`, which names no model.
Rows with an unknown exact id are never merged. `default` is gone from the cold-load fallback list too.

A pane still *stored* as `default` selects the option carrying the same wire id — not the first in the
list. Without that it would have silently claimed to be on whatever the catalogue happened to list
first: a pane running Sonnet showing "Opus 5". Option membership is now tracked as options are built
rather than inferred from whether `<select>.value` rejected an assignment, so "did this pick survive"
is answerable without a live DOM.

### Fixed — Bypass now looks dangerous in both workspaces, not only in the Lab
Measured: the Lab painted `--danger` (bg `#2a1114`, border `#ef4444`, weight 700) while both
workspaces rendered Bypass as an ordinary grey select. Same shape as the Send button's dead orange —
`paintPerm` painted the package's NATIVE select, which Pact substitutes its own control for, and Core
carried its own class spelling (`danger`) that no package rule matches. The state belongs to the
ROLE: it now paints whatever element occupies it, both spellings are kept in step, and the CSS matches
a bare `select` as well as `.sel` so a substituted control is styled too. All three surfaces now
measure identical.

This exposed a live trap: Pact still passed `permission: { shown: false }` from before role
substitution existed, meaning "don't mount the native". Once `shown` follows the role, that same line
means "hide Pact's own permission select". Removed, with a test pinning it.

### Added
- 5 model-picker tests and 3 permission-role tests. Red-before-green confirmed: 4/11, 3/43 and 1/9
  against the pre-fix sources.

## [1.11.3] - 2026-09-07
### Changed — the model row is four stacked pairs: a control over its own caption

Your grouping, built: **model select over the running-model medallion · effort over permission ·
ultracode over fast · the auto-wrap tick and its meter over Compact│Wrap.** They are ordinary
groups (`CS.stack`), so they wrap and take their side by exactly the same captured-side rule the
header's groups use — nothing new to learn, and the header/footer now behave alike.

The pairing is the point, more than the width. Side by side, those are eight unrelated widgets, and
`· running Opus 5` floating next to a box that says `Opus 5` reads as a duplicate rather than a
confirmation. Stacked, each bottom row captions the control above it.

The width saving is real and large — a stacked pair is as wide as its **wider** member, not the sum
— which is what collapses the row: the controls need **721–806px flat, 492–544px stacked**.

Height, measured honestly by A/B on the same page (stacking toggled off with injected CSS):

| | flat | stacked | |
|---|---|---|---|
| Core 1248px (maximised) | 1 line, 38px | 1 line, 64px | **costs 25px** |
| Core 878 / 698 / 558px | 2 lines, 68px | **1 line, 64px** | saves 4–5px |
| Core mobile 390px | 118px | 116px | saves 2px |
| Pact 948px | 1 line, 40px | 1 line, 65px | **costs 24px** |
| Pact 598–698px (real pane) | 2 lines, 71px | **1 line, 65px** | saves 7px |
| Pact 428px | 3 lines, 102px | 2 lines, 119px | **costs 16px** |

So it is a height win across the band both workspaces actually run in, and a ~25px cost only where
the flat row already fitted on one line. It is not primarily a height change.

### Fixed — three separate painters were flattening the stack
All three wrap-control painters (the package's own, Core's, Pact's) did
`replaceChildren(autoLabel, meter, split)` **directly onto the group**. Correct for a flat span;
it turns a stack into a three-row column. Measured in Pact exactly that way — a 58px column where
the stack is 47px in two rows. Where the pieces land is the shell's business, so it has one owner
now: `ChatShell.fillWrapGroup`, which fills the two rows (and still degrades to flat for a
non-stacked container).

An empty bottom row collapses rather than reserving height — Core shows no `fast` toggle, so that
pair renders as one row — and a stack with both rows empty is retired like any other empty group.

### Added
- `lib/chatShellStackedGroups.test.mjs` (8), plus rewrites of the two tests that pinned the old flat
  row. Confirmed red-before-green: 8/8 and 30/45 against the pre-change sources.

## [1.11.2] - 2026-09-07
### Fixed — auto-wrap fired on every sessiond restart; header/footer/core all painted one colour; the Send button's orange and red were dead

**The wrapping engine was wrapping far too often, and it had been quietly corrupting the archive.**
Reported as "a wrap before answer #2022 and another before #2070 — that seems aggressive." It was:
those two wrap marks are **57 turns apart against a 1000-turn threshold**.

"Where does the current window start" lived in `_rolledThrough`, an in-memory counter set at roll
time and never persisted. sessiond restarts routinely, and a restart rebuilds the session with the
full transcript reloaded from disk while the counter comes back at **0** — so the "turns since the
last wrap" slice was suddenly the ENTIRE conversation, which for any long-lived workspace is already
far past the threshold. The very next completed turn wrapped. Every restart. Forever.

The boundary is now DERIVED from the transcript's own durable `{kind:"wrapped"}` marks
(`_rollFrom`), so a restart recovers the true window and there is exactly one source of truth — the
same marks the reader can see. Pure, so `wrapPreview` can call it while a dialog sits open.

The damage it had already done, measured on real data:

| conversation | segments | shape | duplicated | index claims | reality |
|---|---|---|---|---|---|
| `OuronetUI@main` | 3 | seg1 ⊂ seg2 ⊂ seg3 | 3.38 MiB | R#1–5613 | R#1–1901 |
| `Claudstermind@main` | 14 | seg1 ⊂ … ⊂ seg14 | 59.44 MiB | R#1–88447 | R#1–6706 |

Every segment begins at the conversation's first prompt — each one re-archiving everything its
predecessor held. `recallByNumber` resolves a number against those inflated ranges, so recalling a
late turn could answer with an early one. Nothing was lost (each survivor is a prefix of the live
transcript), so `scripts/repair-wrap-segments.mjs` cleans it up: it discards only files whose every
row is provably present in the file it keeps, rewrites the ranges from real contents, and re-points
the transcript's wrap marks. **Dry run by default**, `.bak` copies on `--commit`.

**"The header/footer and the core chat space have the same background colour."** They did — measured
`rgb(8,12,24)` for all three regions in Core and `rgb(19,27,38)` for all three in Pact. The shell's
own stylesheet has described the intended tone step since it was written ("CORE = the reading
surface, the LIGHTEST thing in the shell; HEADER/FOOTER = chrome, clearly DARKER") but it existed
only as prose: `--hdr`, `--ftr` and the core background all aliased `--panel`. `--core-bg` is that
step, derived from `--panel` so light mode gets one too.

**"I want the border between them visible, in the same colour the chat has as a whole — pink for
Core, dark grey for Pact, and the same thickness in both."** The seams and the outer frame now read
one token, `--edge`, at one width, `--seam-w`, so they cannot disagree: a focused Core pane's pink
frame gets pink seams for free. (Both were already 1px — what differed was contrast, not width.)

That fix shipped a bug of its own, caught by loading the page rather than by a test: the focus
override `.ws-pane.on` is specificity (0,2,0) and **loses** to the theme file's own
`body[data-theme="dark"] .ws-pane` at (0,2,1), so a focused pane computed the unfocused colour while
every test was green. `--edge` has one owner now, at matching specificity, and
`chatShellRegionEdges.test.mjs` computes selector specificity and asserts the focus rule outranks
every rival — the class of bug, not just this instance.

**"The buttons need to be orange (working) and red (deep work), which they aren't."** Measured: idle
== busy == deep == `var(--acc)` in Core, Pact **and** the Lab. Those colours were keyed to
production's own `.ws-send`/`.pc-send` classes, which stopped existing on the button when both
workspaces migrated to the package's `.btn-send` — and `.cs-shell .btn-send` is the same specificity
and loaded later, so it won even where a class survived. The package owns the states now
(`setState({ sending: { state: "busy" | "deep", pulse } })`), honouring production's existing class
names too so the fix is live everywhere at once rather than only where a call site was migrated. The
work-pulse ring came along; it had never existed in the Lab at all. The Lab gains
**idle / working / deep work / background only** buttons, so all four are visible in the design
source instead of only in production.

### Added
- `scripts/repair-wrap-segments.mjs` — dry-run archive repair for the damage above.
- `lib/wrapBoundaryDurability.test.mjs` (6) and `lib/chatShellRegionEdges.test.mjs` (10), plus 3
  DOM tests for the work states. Confirmed red-before-green: 4/6, 9/10 and 2/3 against the unfixed
  sources.

### Note
- One CSS comment in this change was written unclosed, which in CSS silently eats the following
  rule — the same failure mode as 1.11.1's `--bub-*/etc.`. The existing scoping test caught it.

## [1.11.1] - 2026-09-07
### Fixed — a footer group that wrapped with 880px of free space beside it, and line numbers that named the wrong lines

Two separate reports, two unrelated root causes, both found by measuring the running app rather than
reading the CSS.

**"The auto-wrap line and Compact/Wrap button use two horizontal lines, while the other things are
trying to exist on a single line."** In Core this was not a space problem at all: the model row had
**523px of spare width** and the group wrapped anyway. The meter (`.bar`) is an EMPTY element — a
track with an `<i>` fill — sized only by `flex: 0 1 90px`. A flex-basis does not contribute to a
container's intrinsic (max-content) width, so the group computed itself ~50px narrower than its own
contents and wrapped them onto a second line. Giving the meter a real `width` fixes it at the root:

| | before | after |
|---|---|---|
| wrap group height | 49px | **27px** (one line) |
| Core model row | 60px | **38px** |
| Pact model row (950px chat) | 93px | **40px** |

It keeps `flex: 0 1 auto` with a `min-width`, so it still shrinks when a pane genuinely is tight.

**"Line numbering also doesn't seem to be detected properly."** The compose box wraps, and the gutter
was numbering VISUAL ROWS straight down — so from the first wrapped line onwards, every number named
the wrong line. Two typed lines wrapping onto four rows showed `1 2 3 4` next to a chip that
correctly said "2 lines"; the chip was the half that was right. Now: one number per LOGICAL line, on
the row where that line starts, with its continuation rows blank — what every editor does with
wrapping on. Verified live in a 600px Pact chat: 2 typed lines over 4 visual rows now read
`1 · 2 ·`, two numbers for two lines, agreeing with the chip.

- The row counts are measured against a hidden mirror that copies the box's own typography and
  content width (font, letter-spacing, word-break, tab-size — read from the box, not restated from
  the stylesheet, since anything missed shows up as a number one row out), cached against the value
  and width because the painter runs on every keystroke.
- With no layout engine to measure against (the Node test shim, a detached box) it degrades to one
  row per line — exactly the unwrapped case — so there is no separate code path for it.
- A continuation row carries a non-breaking space rather than nothing: an empty `<b>` collapses to
  zero height and slides every number below it up by a row, which is the same off-by-one again.

**1578 + 74 tests green.** New `lib/chatShellGutter.test.mjs` (13 cases) pins the numbering through
the pure `gutterEntries`: the reported 2-lines-over-4-rows shape, a line wrapping five times, empty
rows below the text continuing to count, text taller than the box not being truncated, and degenerate
row counts never producing a zero-height row. Confirmed red-before-green — restoring the old
visual-row numbering fails 5 of the 13.

## [1.11.0] - 2026-09-07
### Added — two snap-to-default buttons for the Pact workspace layout

Asked for: "since on Ouronet the text viewer boxes can be modified freely, I need a button that snaps
them to their default sizes, which are the equal sizes. There should be 2: one Master Snap that snaps
everything including the size of the chat space, and a secondary one that snaps only the viewer boxes
within their given space, leaving the Pact chat box as is."

Both live in the editor toolbar, beside Save All:

- **⛶ Snap all** — the whole layout goes back to default: viewer boxes to equal sizes *and* the chat
  column to its default share.
- **⊞ Snap boxes** — only the viewer boxes go back to equal sizes, inside whatever space they have
  now. The chat column keeps the width you dragged it to.

Two buttons rather than one with a modifier, because that distinction is the entire point: the chat
column gets tuned once for a screen and then kept, while the boxes get dragged around all day. Having
to re-drag the chat column every time you tidy the boxes would be the same complaint one level up.

- **They dim when there is nothing left to snap**, so they also answer "is my layout still default?"
  without being clicked — and a click can never look like it did nothing. Refreshed at every point
  the layout can go off-default: a box drag, a row drag, a chat-column drag, the grip's double-click
  reset, a box being added or closed, and at mount (a restored layout may already be off-default).
- **Snapping CLEARS rather than restores.** Default is not a remembered layout: every weight is `1`
  (equal shares) and the chat column has no explicit width at all, so the stylesheet's share applies.
- **In place, not a rebuild.** `pactEdApplyWeights` writes the new flex values onto the live
  elements. Going through `pactEdLayout()` would re-create every box's DOM and re-render its editor —
  throwing away scroll position and caret in up to eight open files to change two numbers.
- The "reset to equal" logic that already existed for box-count changes is now the same
  `pactEdResetWeights` the button calls, instead of a second inline copy of the same assignments.

**Verified by driving the running app** — dragging the layout out of shape and clicking, not just
asserting on source:

| step | viewer boxes | chat column | ⛶ | ⊞ |
|---|---|---|---|---|
| after dragging both | 79 / 223 / 149 / 124 | 900px (stored) | live | live |
| **⊞ Snap boxes** | **144 / 144 / 144 / 144** | **900px — untouched** | live | dimmed |
| dragged again | 73 / 215 / 144 / 144 | 900px | live | live |
| **⛶ Snap all** | **219 / 219 / 219 / 219** | **600px (default), stored width cleared** | dimmed | dimmed |

That middle row is the requirement: equal boxes with the chat column exactly where it was.
Zero console errors.

**1565 + 74 tests green**, including a new `lib/pactSnap.test.mjs` (12 cases) covering the equal-share
arithmetic for every box count the split ladder supports (5 boxes split [3,2], 7 split [4,3] — the
answer is per-row, not per-box), that a weight merely *close* to 1 still counts as off-default, that
a missing/zero/junk stored width reads as "no width set", and that the boxes-only snap does not so
much as mention the chat column's width.

## [1.10.0] - 2026-09-07
### Added — click a module's line number to copy the whole module (Pact workspace, read-only view)

Asked for: ".pact files open read-only. If a module starts at line 82, clicking that line number
copies the whole module to the clipboard — same for interfaces — so I can bring it to the deployer.
Before this I had the collapse and had to select the collapsed module by hand, but that isn't
possible any more in view mode."

In the read-only medallion view, the line number of every `(module …)` and `(interface …)` opener is
now a button: blue and bold so you can find the two numbers that do something among the thousand that
don't, with a tooltip naming exactly what it will take — *"Copy the whole module stoic-xchain — lines
82–206 (125 lines)"*. Clicking copies that block's raw source. The number turns into a ✓ and the
block's own rows wash green for a moment, so you can see the module ended where you expected without
pasting it somewhere to find out.

- **Modules and interfaces only.** Every foldable block is a candidate in principle, but marking all
  ~200 defuns in a real contract would turn the gutter into a wall of buttons and bury the two lines
  actually worth clicking. A module or an interface is the unit that goes to a deployer.
- **One scanner, not a new one.** The extent comes from `pactBlockRanges` — the same string- and
  comment-aware scanner already behind the fold view, which counts lines correctly through multi-line
  strings and `\`-at-EOL continuations. It grew `kind`/`name`; `pactFoldRanges` is now a projection
  that drops them, so the fold view's `{ start, end }` shape and all its existing tests are untouched.
  A second paren matcher would have been a second set of rules to keep in step — and a naive one
  fails immediately here: the 1137-line module verified below carries **24 parens inside strings and
  comments**, any one of which would have ended a copy early and silently handed over half a module.
- `pactFoldCopyText` — written and unit-tested a while ago, never wired to anything — is what
  extracts the text. This finishes it rather than adding a third way to slice lines.
- Only the NUMBER is a button. The code column keeps `user-select: auto`, so selecting by hand still
  works everywhere, and clicking an unmarked number does nothing at all.
- Falls back to the old `execCommand` copy path where the async clipboard isn't available (plain
  http on a LAN IP), and reports a red ✕ + wash if the copy genuinely fails, rather than a silent no-op.

**Verified in a real browser against real contracts, comparing the actual clipboard with the actual
bytes on disk** — not just the tests:

| clicked | copied | vs. file on disk |
|---|---|---|
| `module stoic-xchain`, line 82 | 125 lines | **identical** to `stoic-xchainV3.pact` lines 82–206 |
| `module TS01-C3`, line 113 | 1137 lines | **identical** to `04_TS01-C3.pact` lines 113–1249 |
| `interface TalosStageOne_ClientThreeV4`, line 10 | 102 lines | **identical** to lines 10–111 |

Also cross-checked the clipboard against the on-screen rendered text independently of the scanner
that chose the range (they match exactly, which is what proves the line numbers line up), confirmed
an unmarked number leaves the clipboard untouched, and confirmed the code column is still selectable.
Zero console errors.

**1553 + 74 tests green**, including a new `lib/pactCopyBlocks.test.mjs` (18 cases): parens inside
strings and comments, multi-line strings keeping the line count honest, escaped quotes, indented
modules inside a namespace, several modules per file, nested defuns not becoming their own targets,
an unterminated module offering nothing rather than guessing an end, and a round-trip check that the
copied text re-parses as exactly one complete module.

## [1.9.0] - 2026-09-07
### Added — row groups: the side is CAPTURED from the layout, per line; and the context readout moves to the header

Asked for directly: "logical groups of medallions and buttons, that, when due to width settings more
lines are used, these groups would align left and right properly" — and then, precisely: "**not each
declaring which side, but capturing what side is next, due to width settings.** because it may be
that 2 groups align left the next right, and the last group would be alone on the last line, and if
it's alone right is favoured." Plus: put the context readout in the header, because the footer's
Compact│Wrap block was spending a whole extra line while the header had room.

**The mechanism.** Every header/footer row is now built from GROUPS (`CS.grp(kids)` → `.cs-grp`), not
a flat run of controls with a spacer in it. Three things follow, none of which a spacer can give:

- A group never splits across a line break. Its members are one idea (the turn count and the byte
  size; the two compacted/wrapped counters; Stop│Send│auto), and half of it stranded on the line
  above is worse than the whole of it moving down.
- **A group does not declare a side.** The side is a RESULT of the layout: on each line, the last
  group goes right and the ones before it pack left — so three groups on a line read "two left, the
  next right", and a group left alone on a line favours right because it is also the last on it. The
  proof that this cannot be authored is visible in one control: the "would wrap" group is **left** at
  a 950px pane (sharing line 2 with the context chip), **right** at 700px (last on its line), **left**
  again at 520px, and **right** at 430px (alone). Same group, four widths, four sides.
- **Alignment is decided per LINE, not per row.** `.spacer { flex: 1 }` only redistributes space
  among items sharing its own flex line, so it can right-align exactly one group on exactly the line
  it happens to land on — every other wrapped line falls back to packing left. That is precisely why
  a two-line header read as ragged. `CS.alignRowGroups` measures which line each group actually
  wrapped onto, gives that line's last group `margin-left: auto`, and writes the captured side back
  as `data-align` (the only place a side exists) so a right-hand group also packs its own internally
  wrapped lines right. The decision is pure (`CS.rowAlignPlan`) and re-made at every width; there is
  no CSS selector for "did this item wrap", so it cannot live in the sheet.
- Groups whose every member is hidden are retired outright — left in flow they spend the row's gap on
  either side of nothing — and a retired group never counts as the last one on its line.

**Verified live at four Pact pane widths plus Core and the Lab, wide and narrow: 30 wrapped lines,
zero misaligned, zero declared sides.** Every line's last group flush right, everything before it
flush left. Auto margins are treated as zero when flex line-breaking is computed, so applying the
plan cannot change the breaks it was computed from: confirmed by forcing six relayouts and observing
a single stable state.

**The context readout moved to the header stats row**, as its own right-hand group beside the figures
it belongs with, instead of competing for the model row's one line with the controls that CHANGE the
conversation. A/B measured on the running app, not by arithmetic: at a 560px Pact pane the model row
goes from 3 lines to 2 — **one footer line saved** — and at a wide pane Core's whole model row is a
single line. It is a stable node the package re-appends across stats repaints (it carries a click
handler and both workspaces alias `.pc-usage` onto it), so a repaint can never drop it.

### Fixed — three bugs this surfaced, two of them live already

- **Pact's context readout could not open its breakdown at all.** `on.context` was `usageEl.click()`,
  and `usageEl` is reassigned to the package's OWN button right after mount — so the button clicked
  itself: unbounded recursion, not a readout. Its popover anchor (`_visProxy`) pointed at the local
  node the mount replaces, which is not in the document, so there was no valid anchor either. Both
  were wired before the mount, where the visible node does not exist yet. Now wired after, onto the
  hidden real exocortex chip — the same way Core's `on.context` has always done it. Verified by
  clicking it on the running app: the 440×357 breakdown opens, reading "168k / 1M (17%) · opus-5".
- **The context chip was truncated to "167,501 / 1,000,000 tok …"** — a legacy `max-width: 150px`
  from when `.pc-usage` was a small text span in Pact's mobile head, now inherited by the package's
  chip and eating the percentage, the one figure the chip exists to report. Scoped to `.pc-head`,
  where it is still the right call. Reads in full again.
- **Core crashed on every pane render** partway through this work: `identityRow.insertBefore(label,
  els.identitySlot)` throws once rows are made of groups, because the slot is a child of the GROUP,
  not the row. Caught by loading the real page while all 1,533 tests were green — a source-grep test
  cannot see it. The package now hands hosts `els.identityGroup`, and there is a structural test
  (mount, then assert slot→group→row) plus a guard that no host inserts against the row again.

Dead CSS removed with the rules it replaced: the `.spacer ~ .cs-inline` alignment rules (superseded
by groups) and the `.pc-modelbar` block (nothing has carried that class since Pact's chat became the
package). Pact's hand-rolled `buildStatsChips` + `replaceChildren` copy of the stats paint is gone
too — it now goes through the package's own patch like Core, which is also what keeps the context
node alive across repaints.

**1536 + 74 tests green.** New `lib/chatShellRowGroups.test.mjs` (19 cases) covers the plan
exhaustively and the DOM pass against controllable line offsets — including "the SAME group takes a
different side at a different width", which is the property the whole design rests on. Confirmed
red-before-green against the pre-change package. One case pins a bug the unit tests could not have
caught and measuring the running app did: rows are `align-items: center`, so a short group sharing a
line with a tall one starts several px lower — bucketing lines on exact `offsetTop` split one line
into two and mis-assigned the sides outright.

## [1.8.9] - 2026-09-07
### Fixed — Pact's footer still didn't match the Lab: a dead row, and two flavours of "wraps left instead of right"

Reported from two screenshots: the Compact│Wrap block wasn't aligned to the right like the Lab's, and
Pact carried an extra "Auto-continue" bar above the compose box that doesn't exist in the Lab at all.

- **The extra bar is gone.** It used to sit permanently above the compose box (`.pc-contline`,
  holding the suggested-next chip and the ★ bookmark), reading "🔁 Auto-continue" whether or not there
  was anything to say. Its two real jobs move onto controls that already exist, matching how the Lab
  actually represents them: the suggested text is now GHOST TEXT inside the compose box itself (Tab,
  on an empty box, accepts it), and the round count / "why it's paused" reason both ride the shell's
  own auto-continue control's tooltip. Mobile is untouched — it has no shell control for this yet, so
  it keeps its own bar exactly as before.
- **The ★ bookmark star moved into the action row**, at the position the Lab's own ⭐ sits (between 🕐
  and ⇕Full) — via the package's role-substitution mechanism (`bookmarks` is now a substitutable role,
  same as `meta`/`modelPick`/`permission`), not a separate row. Its popup now opens upward from that
  position (the package's default), since the old "opens downward" was specifically for its previous
  home in the head row; mobile, which still keeps it in the head row, keeps opening downward.
- **Two real, separate right-alignment bugs**, both only visible on a genuinely narrow pane:
  1. The `justify-content: flex-end` rule that packs a trailing slot's own children to the right only
     ever covered `.hrow` (header rows) — the model row's auto-wrap/Compact│Wrap slot is a `.frow`,
     so its meter and split packed LEFT the moment they wrapped onto their own line.
  2. Deeper: a flex spacer only redistributes space among items sharing ITS OWN line. Once a narrow
     row is tight enough that the trailing group (Stop│Send, or the wrap-controls block) no longer
     fits beside the spacer and wraps onto a line by itself, the spacer is stranded on the previous
     line and nothing on the new one claims the leftover space — the group defaults to the row's left
     edge. Measured live at a real 400px Pact pane: Send ending 206px short of the row's right edge,
     the auto-wrap/Compact│Wrap block 50px short of it. `margin-left: auto` fixes this because it is a
     property of the item, not the spacer — it claims its own line's leftover space regardless of
     whether the spacer shares that line or was left behind on the previous one.

Verified live against the running service, not just green tests: measured Send/Stop and the
Compact│Wrap split ending at the exact same x (972) on a real 400px-wide Pact pane, in both Core and
Pact; the dead `.pc-contline` row no longer exists in the DOM; mobile's own bar and its downward-
opening bookmark popup are untouched. Zero console errors on Core, Pact desktop, and Pact mobile.

**1516 + 74 tests green**, including a new regression test pinning the `margin-left: auto` fix
specifically (so a future "it wraps left again" can't silently reappear).

## [1.8.8] - 2026-09-07
### Fixed — one state reported as three malfunctions, an invented suggestion, and a chat column nobody could resize

**The big one: "why is the context not being reported? in Pact the model is also not reported."**
Both, plus a model picker offering only aliases, are the SAME ordinary state — and none of the three
said so. `workspace.mjs` calls `s.start()` only from `_prompt`, so a conversation that is open but
has never been prompted has no `claude` process at all: `getContextUsage()`, `getSupportedModels()`
and the `init` event that names the running model have nothing to answer with. The client could not
tell that apart from "a process is running and hasn't answered yet", because nothing ever told it.

- The `contextUsage` reply now carries `live` — the only place that fact is knowable — and both
  workspaces record it. A conversation with no session key at all is settled locally, no round-trip.
- Both readouts word the three states through ONE shared pair of functions (`wsUsageReadout`,
  `wsModelNowReadout`): *nothing running* names the cause and the trigger ("context: starts on your
  first message", "· will run Opus 5") instead of reporting an absence; *running but silent* keeps
  "no reading yet" / "model not reported yet", which is now literally true; *not yet asked* claims
  nothing.
- **Pact never asked for a context reading at all** unless a turn finished, a compaction ran, or a
  resync fired — so a reopened tab sat on "no reading yet" indefinitely. It has Core's ask-once now.
- A THIRD hand-written copy of the usage paint, inside `pactChatPaint`, disagreed with the painter it
  duplicated: `hidden = !usg.text` rendered "no reading yet" as *no control at all*. Deleted.

**"Why isn't this looking similar between the two places?"** — because it genuinely wasn't. Pact was
substituting a bare `span.pc-usage` / `span.pc-model-now` for two roles where Core uses the package's
`chip --acc` button and `chip --far` span, so the same two readouts rendered as plain grey text in
one workspace and as chips in the other. Pact uses the package's own nodes now and aliases its class
names onto them (the trick that already keeps `.pc-input` working), so its by-class updaters are
untouched. Role substitution is for a control that is genuinely richer than the native — a readout
that only shows text is not. Caught while verifying: the package hides that chip on an empty label,
so Pact had to publish through `setState` rather than writing `textContent` onto it — the exact bug
Core was fixed for, reproduced the moment Pact started using the same node.

**The suggested-continue line that shouldn't be there.** `pactSuggestNext` returned "Continue where
you left off." for every conversation that had ever had a reply, so a whole row sat permanently above
the compose box offering a suggestion read from nothing the agent said. It returns `null` now unless
the reply actually named a next step. Auto-continue keeps its own fallback — the loop has to send
*something*, which is a different question from what to advertise, and conflating the two is what put
the row there.

**The Pact chat column is tunable.** It was a fixed 4:1 share with a hard 600px floor — one number
for every screen and every job. The default share is 3:1 now, and a drag grip between the editor and
the chat sets it exactly; the choice is remembered and double-click restores the default. Clamped to
[420px, 75% of the work area] — 420 is the measured width below which the model row falls out of
`.pact-chat`'s `overflow: hidden`. Applying a width also clears the stylesheet's `min-width` floor,
which would otherwise silently refuse anything under 600 and make the drag look broken.

### Verified
- `lib/*.test.mjs` **1514 pass**, `agent`+`relay`+`dashboard` **74 pass**.
- New `lib/engineStateReadouts.test.mjs` (13) executes the shared readouts and drives the real
  `WorkspaceManager._contextUsage`; new `lib/pactChatWidth.test.mjs` (9) executes the clamp. Confirmed
  **6 red** against the pre-fix source. Three stale tests that pinned the old shape were rewritten.
- Live, in a real browser: the grip dragged 600 → 836px, persisted across a reload; both readouts
  confirmed to be `BUTTON.chip --acc` / `SPAN.chip --far`, the same tags and classes as Core's; the
  invented suggestion row gone. Zero console errors.

### Known — NOT yet live on this machine
The agent engine runs in a separate daemon (`claudstermind-sessiond.service`), which the dashboard
restart does not touch. Every server-side change in **1.8.7 and 1.8.8** — the persisted compaction and
wrap marks, and the `live` flag these readouts depend on — is therefore verified by test and by code
but is **not running yet**. Restarting sessiond interrupts in-flight turns, so it is deliberately left
for you to schedule: `sudo systemctl restart claudstermind-sessiond.service`.

## [1.8.7] - 2026-09-07
### Fixed — the model picker's dead end, the header row spent on a count, and a compaction that left no trace

Four reports, three of them the same shape: a control that was technically present and practically
useless.

**1. The model dropdown could offer exactly one option — the model already running.** "I can't seem
to switch to Opus for this chat." When the catalogue is empty (a cold load before any session has
answered `models`, or a cached catalogue holding only `omni/*` entries while OmniRoute is off), the
"keep the current pick visible" branch injects the ACTIVE model as a lone option. A `<select>` with
one option is not a blank `<select>`, so the existing "no options at all" fallback never fired: the
picker named the right model and could do nothing else.

The subscription aliases are now offered whenever the catalogue has no real Anthropic entry, whether
or not an active model was injected beside them — and an empty catalogue also triggers one debounced
request for the real one (the connect-time request legitimately came back empty, because it fired
before any session existed, and nothing ever asked again). Both selector builders were duplicated
line for line; they now share `wsFillModelSelectFrom`, so a fix cannot reach only one of them again.

**2. "N earlier turns" is a medallion in the transcript, not a header row.** It sat in the header as
its own full-width line — a line of chrome spent permanently on a number you act on once. It is now
the package's `cs-coretop` medallion: a zero-height sticky strip pinned to the top of the core
region, so it overlays the first turn rather than displacing it and stays reachable however far you
have scrolled. Verified live at 2,090 earlier turns in Core and 248 in Pact, still pinned after
scrolling. The Lab renders the same control from the same code, and its transcript is now genuinely
windowed so the medallion is actually exercised there.

**3. A successful `/compact` painted its own prompt as INTERRUPTED.** `/compact` produces no
assistant reply, and both clients recognise an interrupted prompt as "the trailing user turn on an
idle conversation with no assistant turn after it" — which is exactly what a successful compaction
leaves behind. So it turned dark blue with ▶ resume / ✕ discard buttons: "the compacting prompt
looked like it didn't process."

**4. Compaction drew no bar.** It was narrated only to the per-client activity rail — transient, not
stored, not shared. Nothing on reload, nothing on another device, nothing telling a reader where the
window was summarised.

Both are one fix: compaction (and wrapping) is now a **transcript row**, recorded server-side beside
the turn it belongs to, stamped with the same `at` the forwarded event carries so a client's
optimistic copy is replaced by the persisted one instead of doubled. It persists, it reaches every
device, and it terminates the trailing-unanswered scan.

The bar itself is `ChatShell.buildMark` — the design already existed in the Chat Shell Lab and, until
now, existed ONLY there. The Lab and both workspaces draw it from that one function.

### Verified
- `lib/*.test.mjs` **1492 pass**, `agent`+`relay`+`dashboard` **74 pass**.
- New `lib/modelSelectFill.test.mjs` (6) executes the real fill against a DOM — confirmed 3 red
  against the pre-fix source. New `lib/compactionMarker.test.mjs` (6) drives the real
  `WorkspaceManager` and both interrupted scans — confirmed 4 red before. Two stale source-text
  tests that counted duplicated fallbacks were replaced by the behavioural ones.
- Live, in a real browser against the running service: Core (a real 124-turn conversation), Pact, and
  the Lab. Zero console/page errors. The compaction and wrap bars were verified end-to-end from
  PERSISTED rows via a scratch workspace, then the scratch workspace was deleted.
- Caught by looking rather than by a test: the medallion rendered "▲ ▲ 248 earlier turns" — the glyph
  belonged to the old button's own label as well as the package's.

## [1.8.6] - 2026-09-07
### Fixed — the Lab rendered its own design wrong, and Pact's footer was still two implementations

Two separate causes behind one report ("the footer of the Pact workspace doesn't resemble the
canonical implementation; the canonical implementation's type box suddenly has 2 rows and the text is
flush to the line-number separator").

**1. A CSS comment in the Lab closed three lines early and ate the next rule.** The lab's `<style>`
opened with a comment documenting the theme variables, containing the text `--bub-*/etc.` — a literal
`*/` INSIDE it. CSS comments end at the FIRST `*/`, so the comment closed early, the remainder became
live CSS, and the parser recovering from that garbage swallowed the very next rule whole:
`*{box-sizing:border-box}`. Every element in the Lab silently fell back to `content-box`.

`chat-shell.js`'s geometry computes **border-box** sizes, so under `content-box` the type box rendered
a full row taller than its content (measured: `style.height` 34px → 50px on screen) and the gutter
rendered wider than its computed width, pushing the line-number divider under the prompt text. Exactly
the two symptoms reported. Production was unaffected because `styles.css` carries its own working
reset — so the Lab, the one page that is supposed to BE the design, was the only page rendering it
wrong.

**2. Pact's footer controls were mounted in the wrong place, by design.** Core migrated to the package
properly and uses its native controls; Pact instead hid the natives with `--gone` and appended its own
to `actionExtra`/`modelExtra` — slots that sit at the END of their rows. Two consequences, both
visible: the row order disagreed with the Lab's (repo/branch after ⇕Full, the model picker after the
effort selector), and because a slot did not wrap its own children, a narrow Pact pane collapsed into
ragged part-empty rows instead of the Lab's tidy ones.

The package now supports **role substitution**: a host whose control for a role is genuinely richer
than the native one (Pact's worktree menu binds/migrates/merges; its model picker is routing-aware)
passes its own element for that role and the package mounts it AT THAT ROLE'S POSITION — the native is
simply never mounted. Pact now substitutes by role (`meta`, `modelPick`, `modelNow`, `permission`,
`context`); only `swarmEl`, which has no native counterpart, remains a trailing extra. `.cs-inline`
also wraps its own children now, matching the rows it sits in.

Verified in a real browser at Pact's actual 600px pane width against the Lab's own narrow-width
preview: both read model → running-model → effort → ultracode → permission → context → auto-wrap →
Compact│Wrap, in that order. New `lib/chatShellRoleSlots.test.mjs` (4 of 5 confirmed red before);
`1474 + 74` green.

Still divergent, stated plainly: Pact keeps its history/bookmark controls in the header rather than
the action row, and its repo/worktree remain a pill + chip rather than two selects — both genuine
Pact features, not drift. Mobile remains deferred.

## [1.8.5] - 2026-09-07
### Fixed — Pact workspace dead on a cold load: "WS_FALLBACK_MODELS is not defined"

Shipped in 1.8.4, reported immediately, and entirely self-inflicted. The fallback model list added
last round was declared `const` **inside the Core view's closure**, but referenced from
`buildMobileModelSelect` — a TOP-LEVEL function which, despite its name, builds Pact's desktop model
selector too. The reference resolved to nothing, threw a `ReferenceError`, and took the whole Pact
view down with it.

**Why nothing caught it, stated plainly:** `node --check` only parses; the 1,466 tests are
source-text or package-level; and the throwing line only runs when the model catalogue is EMPTY —
which any browser session that has already answered `"models"` never reaches. The live verification I
ran last round was in exactly such a session, so it exercised every other path and not this one.

- `WS_FALLBACK_MODELS` is top level now, one list, reachable from both selector builders.
- Core's `fillModelSelect` gained the **no-options** fallback it never had (it only handled the
  no-*selection* case) — on a cold load it was a bare caret naming nothing, the same "there is no
  Claude model here" symptom the other builder was already fixed for.

### Testing
New `lib/appScopeLeaks.test.mjs`: a scope-shape check over the monolith — a SHOUTY constant declared
inside a closure must never be referenced from earlier in the file, because "earlier" is either a
different scope (this bug) or the temporal dead zone (also a ReferenceError). It found exactly one
offender when written — this one — and no false positives. Verified by reintroducing the bug
verbatim: the detector names it, file and line.

Verified live on the real failing path, not a warm session: a browser with every model cache cleared
before `app.js` runs, loading `#workspace/pact` cold. Pact renders, the selector names a real model,
zero console or page errors.

## [1.8.4] - 2026-09-07
### Fixed — the context readout was two measurements printed as one, and Pact's auto ticker was in the wrong control

- **"80,311 tok · 17% of 1000k ctx" was not a rounding error — those halves measured different
  things.** The number was the turn's billed tokens (`usage.input + usage.output`); the percentage
  was how full the context window is (`contextUsage.percentage`). Printed as one sentence, so the
  number never matched the percentage. Caught live in Pact at its plainest: the readout said
  `1,600 tok · 94% of 1000k ctx` while its own tooltip said `942,664 / 1,000,000 (94%)`. A context
  readout now reports the **context**, both halves from the same measurement
  (`942,664 / 1,000,000 tok · 94%`), and the turn figure appears in the breakdown labelled as what it
  is — *"billed for that turn, not the window"*. With no context reading at all, turn usage may still
  be shown, but as `last turn: N tok`, which cannot be mistaken for a window fill. A percentage is
  never used to invent a total, and a total is never printed against a percentage it does not equal
  (pinned by a test that parses the rendered string and checks the ratio).
- The three copies of "paint the context readout" (Core's paint, Core's live-event path, Pact's) are
  one `wsPaintUsage` — the old test literally asserted there were three copies of the wording, which
  enforced the duplication instead of the behaviour.
- **Pact's auto-continue countdown lived in the suggest bar** — a different row, a different shape —
  while its on/off switch sat in the send group. So the switch looked inert while the loop was
  counting down, and the thing about to happen and the thing that stops it were in two places. The
  countdown is now rendered by the package, inside the send group, beside the round count
  (`auto 0/10 · 2s`, the counter going green while armed) exactly as the Chat Shell Lab shows it. The
  suggest bar keeps only what nothing else can say: the suggested prompt and why the loop is paused.
  Mobile keeps its inline ticker (it has no shell control yet).
- The Lab gained a **▸ auto-continue countdown** control that actually runs the loop down to zero, so
  this cannot drift back out of the group unnoticed.

### Testing
`lib/wsUsage.test.mjs` rewritten around the real contract (7 cases, including one that parses the
rendered text and asserts the printed percentage is the printed numbers' own ratio). New package
cases for the countdown. Verified live: the Pact counter ticked `0/10 · 4s` → `0/10 · 2s` and
returned to `—` when unticked; the readout now reads `942,664 / 1,000,000 tok · 94%`. Confirmed red
before green: 29 failures against the unfixed source.

## [1.8.3] - 2026-09-07
### Fixed — the three controls at the end of Core's header: misaligned, and absent from the Lab
Reported with a screenshot: *"that agent tool and x button aren't properly aligned to the right, and
I don't know what those are, they don't appear in the chat lab."* Both halves were real.

- **The alignment was a CSS circularity, measured before it was touched.** `.ws-activity-wrap` capped
  itself at `max-width: 34%` — a percentage, resolved against the shrink-to-fit slot it lives in,
  which had *already sized itself around the chip's full text*. The difference became dead space
  **inside** the slot: measured live as a 273px slot holding 125px of controls, leaving the × button
  stranded 148px short of the header's right edge while the stats row below ended flush. The cap is a
  length now, and any slot that sits after the row's spacer packs its children to the end, so slack a
  slot happens to carry can never re-open as a gap. Both rows now end at the same x (verified: 1252).
- **Two of the three controls existed only in production.** The activity narration and the close ×
  were Core-only markup the Chat Shell Lab had never modelled — which is precisely how they came to
  look foreign and unexplained. They are the **package's** now (`setState({ activity, close })`,
  `on.activity` / `on.close`), so the Lab shows them too, with a rail control that steps through the
  real event sequence and a long-text case — the one that exposed this bug in the first place. Both
  default to OFF: a shell with nothing to narrate must not show "Idle" forever, and a shell that is
  the only one on the page must not offer to close.
- The activity chip is now a **chip** like every other chip in that row (tone rides as a chip
  modifier, `--ok` / `--bad`), instead of a lookalike with its own shape. `logActivity` goes through
  the package: it used to write `className` directly, which wiped the chip's own classes, so the
  shared look survived exactly until the first event.
- The exocortex **agents chip** joins the same vocabulary — it was 27px tall sitting among 22px
  chips, which is most of why it read as a foreign control rather than part of the row.

### Testing
`lib/chatShellPackage.test.mjs` gains eight cases that mount the package and click these controls
(hidden until asked for, tone replaces rather than accumulates, the click reaches the host, the cap
is a length, Core's hand-built versions are deleted, the Lab drives both). Confirmed red before
green: 25 of 27 failing against the pre-fix package.

## [1.8.2] - 2026-09-07
### Fixed — Pact could not send at all, and the context readout opened nothing
Three reports from the live app, all confirmed by driving the running service in a real browser
before touching anything (each one also reproduced as a failing test first).

- **Pact could not send a prompt.** Neither the Send button nor Ctrl+Enter did anything. Both funnel
  into `pactChatSend`, which reads the compose box as `PACT_CHAT.host.querySelector(".pc-input")`.
  When Pact's desktop chat became the package (1.8.0) the mounted textarea carried `rg-typebox`
  instead — so that lookup returned `null`, the typed text read as `""`, and the function returned
  silently. **Seven** independent paths find the compose box by that class (send, the tab-switch
  draft save, the focus/caret restore across a rebuild, the auto-continue "are you mid-typing" gate,
  the offline refill), and every one of them guards with `if (ta)`, which turned a hard breakage into
  a quiet one. The package's textarea now keeps Pact's `.pc-input` identity. Verified end to end
  against the live agent: prompt dispatched, reply received, box cleared.
- **Clicking the context readout appeared to do nothing.** It *was* opening the breakdown — as an
  inline row inside the exocortex bar, which since the package migration lives in the **header**,
  while the control you click sits in the **footer's** model row. The breakdown therefore opened at
  the opposite end of the pane from the cursor. It is now a popover anchored to the control itself,
  flipped above when there is no room below, dismissed by an outside click or Escape.
  It is also **portaled to `<body>` while open**: both hosts (`.ws-pane`, `.pact-chat`) carry
  `contain: layout paint`, which makes them containing blocks for `position: fixed` — left inside the
  pane, the "fixed" popup was positioned against the *pane* and measured at x=1583 in a 1600px
  window, i.e. mostly off-screen.
- **"Which model is actually working" was unreadable in Core.** `paintPane` wrote the correct text
  straight onto the chip while the package kept that chip hidden — it hides it whenever `activeLabel`
  is empty, and Core never passed one, so the readout was correct and invisible in every pane, always.
  Core now publishes it *through* the package. Both workspaces read **"running <model>"** in the same
  words, and say **"model not reported yet"** rather than going blank — the selector states an
  intent, this states the fact the engine reported, and the two genuinely differ.

### Testing
- The exocortex DOM shim gained the fidelity these fixes needed: `append` now *moves* a node
  (detaching it from its previous parent) as the real DOM does, plus `getBoundingClientRect`,
  `contains`, and a `document.body` — without which a portaled node appeared to be in two places at
  once and "did it come back when closed?" was unanswerable.
- New behavioural coverage for the popover (anchors to the visible proxy control, portals to `<body>`,
  returns home when closed, dismissed by outside click and by Escape) and for the two wiring
  invariants. Confirmed red before green: 15 failures against the unfixed source.

## [1.8.1] - 2026-09-07
### Fixed — five controls that had the right shape but were not actually wired
The chat box became a package in 1.8.0 and its layout finally matched the design. Shape is not
wiring, though, and five controls were reported dead or unexplained in the live app.

- **The model selector rendered as a bare caret naming nothing.** `fillModelSelect` builds its
  options from the catalogue `st.models`, which is empty until some session answers `"models"` — and
  is also empty in effect whenever the cached catalogue happens to hold only OmniRoute entries while
  OmniRoute is off. Either way it produced zero `<option>`s. It now falls back to the Claude
  subscription aliases the SDK always accepts (`default`/`opus`/`sonnet`/`haiku`), so the control
  always names something concrete and is never a dead end.
- **The effort selector was absent entirely.** The old rule hid it whenever `supportsEffort` was
  falsy — which includes *"the catalogue has not told us yet"*, i.e. most of a cold load or a resumed
  session. There are three states, not two: the model says it supports effort (use its own list), the
  model says it does not (hide), or nothing is known yet (offer the SDK's own five levels and say so
  in the tooltip). And an unset level now reads **"Default effort"** rather than silently selecting
  `low` — a `<select>` whose value matches no option falls back to the first, so "never chosen"
  was quietly claiming the lowest level.
- **The context readout said "—"**, which is not a fact about anything. It now says
  **"context: no reading yet"** in both workspaces, in the same words, with a tooltip explaining that
  a reading arrives when a turn completes and that clicking asks for one now. Pact used to *hide* the
  readout entirely in this state, which made "no reading" indistinguishable from "no such control".
  A pane that already has a live session now **asks for a reading once**, instead of waiting for a
  turn to end — that is why a resumed conversation showed an empty readout indefinitely.
- **"▲ 7,146 earlier turns · load earlier" had no explanation.** It is real and honest — the
  conversation is longer than the window currently rendered — but a bare count reads as an error. It
  now carries a tooltip saying what it counts, that nothing is lost (those turns are stored,
  searchable and reachable by Recall), and what clicking does.

### Added — auto-continue in Core, on the same engine as Pact's
Core never had an auto-continue loop; Pact has had a working one for a long time. Rather than invent
a second set of rules, Core now drives the **same pure decision function** (`pactAutoDecide` — no
DOM, no Pact state, just inputs), with the same ceiling and the same gates:

- **Off by default.** Capped at 10 rounds per batch; re-ticking at the ceiling grants the next batch,
  so the toggle can never look dead.
- **A human send resets the count** — the ceiling exists to stop a runaway robot, not to ration you.
  An auto send counts toward it.
- **Paused while a round runs, and while you are typing** — a half-written message outranks the loop.
- **Never silent.** The control carries the live countdown, or the reason it is paused, on itself.
- It sends the plainest possible continuation ("Continue where you left off.") — the same text Pact
  falls back to when it has no better suggestion. Auto-continue means "keep going", not "guess what
  I wanted". It appears only once the conversation has produced at least one reply, matching Pact.
- The flag **and** the round count survive a reload, so a refresh cannot silently kill a running loop
  or hand back a ceiling you had already spent.

**In Pact, the same feature moved onto the shell's own control** (inside the send group, beside
Stop/Send, where the design puts it) and the suggest bar's duplicate checkbox is gone on desktop —
both were switching the same flag. The bar keeps what only it can say: the suggestion itself, the
countdown, and why the loop is paused. Pact also gains a **per-tab effort selector and ultracode**;
the `setEffort` control action already existed, Pact simply never offered the control. Both persist
with every other per-tab setting.

### Verified
`node --test lib/*.test.mjs` → **1447 pass, 0 fail**. New `lib/chatShellControlsWiring.test.mjs`
covers all five, confirmed red before this change (10 of its 11 tests failed). Checked live in a
headless browser: Core's model row now reads
`Sonnet 5 (default) · Default effort · ☐ultracode · Bypass · context: no reading yet · ☑auto-wrap · 🗜Compact│⟳Wrap`,
with zero console/page errors.

## [1.8.0] - 2026-09-07
### Changed — the chat box is a PACKAGE now: `@ancientpantheon/claude-chat-shell`, mounted by the Lab and both workspaces
Seven releases tried to make production's chat box match the Chat Shell Lab's by copying the design
across: first the hex values (1.6.4), then one shared palette file (1.6.5), then the layout (1.6.6),
then shared leaf widgets (1.6.8), then a shared frame function (1.7.0), then a shared component
stylesheet (1.7.1). Every one of them narrowed the gap and none of them closed it, for the same
reason each time: there were still **two implementations**, and two implementations drift.

There is now one. `packages/claude-chat-shell/` is a real, self-contained, drop-in UI package, and
the Chat Shell Lab, Core and Pact are all just consumers of it.

```html
<link rel="stylesheet" href="/chat-shell/chat-shell.css">
<script src="/chat-shell/chat-shell.js"></script>
<script src="/chat-shell/chat-shell-ui.js"></script>
```
```js
const view = ChatShellUI.mount(hostEl, { kind: "core", on: { send(text) { … } } });
view.setState({ identity: { label: "my-repo" }, context: { tokens: 93016, ceiling: 1000000 } });
view.core.appendChild(myTranscriptNode);
```

- **`ChatShellUI.mount(host, opts)` builds the entire chat box** — header identity/tabs, the live
  conversation-stats row, the transcript region, the seam Live/Held marker, attachments, reply-quote
  chips with their token cost, the compose field with its line-number gutter and ghost suggestion,
  the jump/recall drawer, the action row (attach · lines · repo/worktree · history · bookmarks ·
  expand · Stop/Send as one group), and the model row (model · effort · ultracode · fast ·
  permission · context · auto-wrap meter · Compact│Wrap). The host supplies data and callbacks only.
- **`setState(patch)` is a patch, not a snapshot**, and nodes are built once at mount and updated in
  place — so a host can push `{ stats }` on every streamed token without the compose field losing
  focus or caret, or the transcript losing scroll.
- **`view.core` stays the host's**, on purpose. Rendering a live agentic transcript (incremental
  append, node caching, tool blocks, streaming, scroll anchoring across thousands of turns) is a
  genuinely app-specific performance problem; both workspaces hand their real transcript node to
  `mount()` by reference (`core:` / `existingCore:`) so nothing about that engine changed.
- **Both workspaces' hand-built chrome is deleted, not left duplicated beside it.** Core's
  `buildPane` and Pact's `pactChatRender` no longer construct a single chat control; they mount the
  package, wire callbacks, and alias its nodes so every existing paint path reads unchanged.
  `wsAutoResizePrompt`/`pactChatAutosize` are now two-line shims that ask the shell that owns a
  textarea to re-measure itself — the geometry has one owner.
- **The Lab is a consumer too**, not a mock: ~550 lines of its own header/footer assembly are gone.
  It supplies synthetic transcript turns and callbacks; everything else it renders is the package.
- **Served, never copied**: the dashboard serves `packages/claude-chat-shell/src` at `/chat-shell/*`,
  and the Lab and the live app load those same bytes from that same directory. There is no build
  step and no second copy to fall out of sync.
- **`README.md`** documents the whole contract: state keys, callbacks, slots, and the design
  invariants the package holds for you (Core is the only flexing region; P#/R# colours are identical
  in every theme; Live/Held is observed, never chosen; Send/Stop can never be collapsed away; the
  context readout always names its ceiling; nothing here deletes anything).

### Fixed
- **The compose text was invisible in Core.** The package's ghost-suggestion overlay used the class
  `.ghost`, which this dashboard already had as a legacy button style with an opaque background — so
  an empty overlay painted right over what you were typing. Renamed to `.cs-ghost` and given an
  explicit `background: transparent`. A drop-in package cannot assume the app it lands in has no
  class by that name; this is the first real collision and the reason the scoping rules are now
  explicit rather than inherited.
- **Two Live/Held markers.** The stick-scroll controller's own bulb and the package's seam marker
  both rendered, reporting the same thing in two places. The controller's is retired on desktop in
  both workspaces; mobile still docks it in the header, where the seam has no room.
- **The joined Compact│Wrap control wrapped its own labels** into a two-line slab whenever the model
  row was tight. `white-space: nowrap` on both halves.
- Core no longer shows an auto-continue tick it has no loop for, or an empty "running model" chip
  before a session has reported one.

### Tests
`lib/chatShellPackage.test.mjs` replaces six files (`coreShellFrame`, `pactShellFrame`,
`chatShellLayoutParity`, `chatShellGutterExpand`, `composeWidthAndScroll`, `chatShellFrameCss`).
Those tested "each workspace hand-builds the chat box correctly" — a property that no longer exists —
and did it by grepping app.js, so they went stale whenever markup moved, reproducing inside the test
suite the exact drift they existed to catch. The replacement **mounts the real package against a DOM
and clicks its controls**: three regions in order, the type box on a row of its own, Send/Stop as one
group, expand labelling the action not the state, ultracode forcing xhigh, a select that never
renders blank, `setState` not disturbing an unrelated control, and the callbacks actually firing.

### Verified
`node --test lib/*.test.mjs` → **1436 pass, 0 fail**; `agent`/`relay`/`dashboard` → **74 pass**.
Checked in a real headless browser against the running service, not from source: the Chat Shell Lab,
a Core pane and a Pact conversation all render as the package's three regions with its own footer
order, the compose box measures **98% of the pane** with a live line gutter, and all three report
**zero console/page errors**.

## [1.7.1] - 2026-09-07
### Changed — the Chat Shell Lab's COMPONENT design now runs in production; the shell is the Lab's three regions, not a flat stack
1.6.5 unified the palette, 1.7.0 unified the region structure — and the live workspaces still did
not look like the Lab, because every WIDGET inside the shell was still two independent
implementations: the Lab's `.chip`/`.msg`/`.num`/`.sel`/`.btn-send`/`.sendgrp`/`.split` and
production's parallel `.exo-chip`/`.ws-line`/`.ws-num`/`.wsel`/`.ws-send`. They agreed on placement
and disagreed on everything else. This release removes the second copy.

- **New shared file: `dashboard/public/chat-shell-components.css`** — the Lab's own component rules,
  moved verbatim out of `chat-shell-lab.html`'s `<style>` block. The Lab `<link>`s it; production
  `<link>`s the identical URL from `index.html` (after `styles.css`, so it wins). Bubbles, prompt
  states, P#/R# medallions, header chips and tabs, the seam bulb, the gutter, the type box, the send
  group, the split control, the busy bands and event markers, the agent panel — one copy, two pages.
- **Every rule is scoped `.cs-shell`** — the class the Lab's `#shell`, a Core pane, and Pact's chat
  host all now carry. That is what keeps a bare `button {}`/`.chip {}` rule from restyling the file
  editor, the rail and the landing page, and what lets `.cs-shell .msg.--u` (0,3,0) win against
  production's own `.ws-line.ws-user` (0,2,0) without renaming a class ~1,450 tests are keyed to.
- **Production's real elements now carry the Lab's own class names, additively** — transcript lines
  map onto `.msg.--u`/`.msg.--a` and the four prompt states, medallions onto `.num.num-p`/`.num-r`,
  the compose field onto `.tawrap`/`.gutter`/`.rg-typebox`, Send/Stop onto `.btn-send`/`.btn-stop`
  inside one `.sendgrp`. Both workspaces' stats chips and Compact│Wrap control now ask
  `buildStatsChips`/`buildWrapControls` for the LAB's class names instead of overriding them.
- **New `buildShellFrame` slot: `footerLeadContent`** — everything the Lab's footer carries above its
  action row (seam bulb → attachments → reply chips → the full-width type box row → the search
  drawer). Both workspaces are now EXACTLY the Lab's three children: `[header, core, footer]`. Core
  went from nine top-level siblings to three; Pact from ten to three. Conversation tabs and the
  exocortex strip became header rows, matching the Lab's "header is max 3 rows".
- **The Lab's `f-meta` group is back on the action row** (repo + worktree pickers, beside
  attach/lines/history/bookmark/expand). Safe now, and only now: the 1.6.6 regression was these
  flex-growing selects sitting BESIDE the textarea; the type box has had its own full-width row
  since 1.7.0. Their flex-grow is explicitly neutralised on this row, and pinned by a test.
- **Addressing-scheme colours moved to `chat-shell-theme.css`'s `:root`** — P# blue / R# violet are
  identical in Core, Pact and the Lab by construction now, because they are one declaration.

### Fixed — two real clipping bugs found by measuring the running app, not by reading source
- **Core's footer was clipped by the pane's own `overflow: hidden`.** `.stick-wrap-ws` carried a
  220px floor, which contradicts the shell's own model ("the footer grows, taking height FROM
  Core"). Measured on a real 1×1 pane: header 84 + floor 220 + footer 185 = 489px inside a 472px
  pane, so the model row — Compact│Wrap, auto-wrap, the context readout — fell off the bottom.
  The transcript yields instead, exactly as the Lab does.
- **Pact's chat column could be squeezed to ~215px** by the file editor (`min-width: 0`), far below
  anything the shell is designed for: at that width the transcript collapsed to 0px and the model
  row was clipped by 63px. Measured across widths, 600px is the first at which the transcript
  survives at all, so that is now the floor (`min(600px, 40vw)`); the editor gives up the space.

### Verified
`node --test lib/*.test.mjs` → 1451 pass, 0 fail; `agent`/`relay`/`dashboard` suites → 74 pass.
New `lib/chatShellComponentsCss.test.mjs` (confirmed red before this change: 5 of 6 failing) pins
the single-source property — both pages load the one file, neither re-declares it locally, every
selector is scoped, and production's elements really do carry the Lab's class names. Checked in a
real headless browser against the running service, not from source: both workspaces render as the
Lab's three regions with the Lab's own footer child order, the compose box measures 98% of the pane,
zero console/page errors.

## [1.7.0] - 2026-09-07
### Changed — Core's and Pact's own header/footer construction is torn out; the Chat Shell Lab's real construction runs in production
1.6.8 shared LEAF widgets (the stats-row chips, the compose gutter, the Compact│Wrap+auto-wrap
control) between the Chat Shell Lab, Core, and Pact — but the actual page-construction code around
those widgets was still three separate hand-written implementations that merely called the shared
functions. This release removes that gap: **the Lab's own header/footer assembly ORDER now runs
in production, literally, not a lookalike.**

- **New: `window.ChatShell.buildShellFrame(opts)`** (`dashboard/public/chat-shell.js`) — the Lab's
  `build()` header-row1→row2, footer-action-row→model-row assembly, extracted into one real,
  parameterized function. Fed real live data via `opts`, not the Lab's mock `S` object.
- **Core's and Pact's own hand-assembled header/model-row `el(...)` trees are deleted**, not left
  duplicated alongside the new call — `dashboard/public/app.js`'s pane-building code (Core) and
  chat-building code (Pact, desktop only) now both call `buildShellFrame` to construct their real
  header + model row, wiring in their own real widgets (repo/worktree/model/effort/permission
  selects, the Compact│Wrap+auto-wrap control, identity/status badges) as content.
- **New shared file: `dashboard/public/chat-shell-frame.css`**, loaded by both the Lab (`<link>`)
  and production (`styles.css`'s `@import`) — the same pattern `chat-shell-theme.css` established
  for color in 1.6.5, one level up, for structure: the three shell regions, the header/footer row
  layout, and the narrow-pane wrap rule.
- **Real, confirmed bug fixed as part of this, not a side effect:** production's identity row
  (`.ws-pane-hd`) never declared `flex-wrap`, so at a real narrow multi-pane width (a 4-pane grid
  puts a single pane around 330-400px) it had no way to avoid clipping — where the Lab's own
  `.hrow` has always worn `flex-wrap: wrap` specifically for that width, per its own header comment
  ("the cockpit runs four of these side by side ... Header and footer rows wrap"). Verified by
  screenshotting the live app in a real 4×1 pane layout: the identity row now fits its real content
  (status dot, identity, multi-chat, agents pill, saved badge) on one line without overflowing the
  pane edge, the same way the Lab's own preview does at that width.
- **What deliberately stayed separate, and why:** the actual transcript/message-content renderer
  (Core's incremental `renderTranscriptInto`/turn-node caching, Pact's `pactChatMsgNode` caching) —
  untouched. That engine solves a real problem (a live conversation with 7,000+ turns must not
  freeze the browser or lose scroll position on every event) the Lab's mock generator was never
  built to handle; `buildShellFrame`'s `core` region is an empty mount point that renderer fills,
  exactly as it did before this change. The footer's "action row" concept (attach/lines/history/
  bookmark/expand buttons beside the compose box) was also NOT forced through `buildShellFrame` —
  Core's and Pact's real compose areas (the type box, image previews, the search drawer) have a
  shape that doesn't fold into one `.frow` the way the Lab's simpler mock footer does, and forcing
  it would have risked breaking a real, working layout for no verified visual gain. Mobile is
  untouched, same as every prior round in this migration — still deliberately deferred.
- Verified against the live running service (`claudstermind.service`, not just `node --test`):
  screenshotted the Lab, a live Core pane in a real 4-pane grid, and a live Pact pane; clicked the
  real multi-chat checkbox, auto-wrap checkbox, and Compact button on a live pane and confirmed each
  fired its real state change with zero console errors.
- 9 test files updated, 5 new (`lib/chatShellFrameCss.test.mjs`, `lib/chatShellFrame.test.mjs`,
  `lib/coreShellFrame.test.mjs`, `lib/pactShellFrame.test.mjs`, plus behavioral coverage folded into
  the existing header/footer suites) — confirmed red-before-green against the pre-refactor code, not
  just green after.
- **Caught by review, fixed same pass:** the identity row's class list was `"hrow hrow--r1"` (one
  compound token) where `chat-shell-frame.css`'s row-1 sizing rule is the compound selector
  `.hrow.--r1` (two separate tokens) — the exact kind of silent mismatch this whole effort exists to
  prevent, in the very row it was fixing. Also: `buildShellFrame`'s `core` mount point was being
  built and discarded by both real callers (Core's `transcriptEl`/Pact's `.pc-scroll` were never
  actually routed through it) — added an `existingCore` option so the caller's real, already-
  populated transcript container is reused by reference instead. Both fixed and covered by new
  behavioral tests, not just corrected source text. Full suite: 1441 + 74 nested = 1515 green.
- OmniRoute untouched, per the standing constraint on this whole migration.

## [1.6.8] - 2026-09-07
### Changed — the chat chrome is now ONE implementation, not three that happened to agree
Every round from 1.6.1 through 1.6.7 fixed a specific visual mismatch between the Chat Shell Lab and
production by hand-copying the Lab's markup into Core's and Pact's already-separate app.js code paths.
Each round genuinely closed the gap it targeted, and each one re-opened a new one, because "copy the
Lab's decision into two other files" is not the same guarantee as "there is one function" — a future
edit to any one of the three could silently drift the others apart again, which is the exact complaint
that triggered this pass: *"why can't you just copy-paste it — the same code that outputs it on the
Lab must be used, such that editing the Lab updates Core and Pact automatically."*

- **`chat-shell.js`** (previously pure layout math, "no DOM here on purpose") gained a DOM layer:
  `el()`, `paintGutter()`, `buildStatsChips()`, `buildWrapControls()`. These are not new features —
  they are the Lab's existing header-stats-row, line-gutter, and Compact│Wrap-split-plus-auto-wrap-
  meter logic, extracted verbatim into one shared, tested module.
- **The Lab, Core's `app.js`, and Pact's `app.js` all now call these same four functions.** `chat-shell-
  lab.html` no longer defines its own `el()`/`paintGutter()`/inline stats-chip loop/inline wrap-control
  markup — it calls `CS.el`/`CS.paintGutter`/`CS.buildStatsChips`/`CS.buildWrapControls`, same as
  production. Editing the shared function now changes the Lab and both live workspaces at once, which
  was the actual, repeated ask.
- **Real gap closed as a side effect, not a separate feature bolt-on:** the Lab's auto-wrap checkbox +
  progress meter — flagged missing back in the original migration-plan audit and never built — now
  ships in both Core and Pact for real, backed by an actual server-side flag: `ClaudeSession.autoWrap`
  (default `true`) gates `WorkspaceManager._maybeRoll()`, settable per-session via a new `setAutoWrap`
  control action (mirrors the existing `setFastMode` pattern exactly). Unticking it stops the automatic
  threshold from firing on that session; a manual Wrap is completely unaffected either way, since it's
  an explicit action, not the threshold this flag gates.
- **Found and fixed while wiring the checkbox for real:** the auto-wrap meter had no CSS at all
  (`.ws-wrapmeter`/`.ws-autowrap` didn't exist in `styles.css`) — the DOM node was correct, the
  percentage was correct, and it was still invisible, because a `width: N%` div with no declared
  height/background renders as nothing. Caught by actually screenshotting the live app rather than
  trusting the passing tests, which only proved the markup existed.
- Verified the whole thing by taking real screenshots of the running service (`chat-shell-lab.html`,
  a live Core conversation, a live Pact conversation) side by side, not by re-reading source — the
  failure mode this whole arc kept hitting was "described as fixed, never actually looked at."
- 12 test files updated (several `html.includes(...)` checks now correctly point at `chat-shell.js`
  since the logic they were checking moved there) plus one new file, `lib/chatShellDom.test.mjs` —
  15 real behavioral tests (built DOM, fired real clicks/changes, asserted results) against the four
  new shared functions directly, confirmed red-before-green against the pre-refactor file. Full suite:
  1417 + 74 nested = 1491 green.
- OmniRoute untouched, per the standing constraint on this whole migration.

## [1.6.7] - 2026-09-06
### Fixed — 1.6.6 broke the compose textarea itself; reverted the one change that did it
- 1.6.6 moved `repoSel`/`wtSel` into the action row beside the textarea (`composeBtns`), reasoning it
  matched the lab's grouping. It did not account for the CSS those two selects already carried:
  `.wsel-sm` gives repoSel `flex: 1`, `.wsel-wt` gives wtSel `flex: 0 1 auto` — both written for the
  full-width model row they used to live in. `.ws-compose` has no `flex-wrap`, so placed beside
  `.ws-tawrap` (which has `min-width: 0`, correctly, so it can shrink instead of overflowing), the two
  growing selects took the row and squeezed the textarea toward zero width — the compose box rendered
  as one character per line, unusable. Shipped and seen live; this should have been checked in an
  actual layout before being called done.
- **Reverted the one change that caused it.** `repoSel`/`wtSel` are back in the model row
  (`controlsBar`), which has `flex-wrap: wrap` and was never at risk. `composeBtns` keeps only the
  small, fixed-content controls added in 1.6.6 (lines chip, history) alongside attach/bookmark/expand/
  Stop/Send — none of which carry flex-grow.
- Added a regression test asserting repoSel/wtSel are never listed inside `composeBtns` again, on top
  of updating the two array-literal assertions 1.6.6 had left pointing at the broken arrangement. Full
  suite: 1396/1396 green.
- The rest of 1.6.6 (activity chip in the header, multi-chat in the header, seam-centred Live/Held
  bulb in both workspaces, the lines chip, the ultracode checkbox) is unaffected by this — this entry
  narrowly reverts the repo/worktree-selector placement, nothing else.

## [1.6.6] - 2026-09-06
### Changed — the panes are RESTRUCTURED to match the lab's DOM, not just its colors
- 1.6.1-1.6.5 shared the palette and shipped the wrap engine, but never touched the actual shape of
  the pane. Compared side by side with the lab, production still read as a stack of extra rows: Core's
  pane had `topBar, statsRow, convTabsRow, activityLine, activityLog, exo.root` as SIX separate
  full-width siblings before even reaching the transcript, where the lab has exactly two rows in one
  `.rg-header` block. That's the concrete reason the two never looked alike, no matter how well the
  hex values matched.
- **The live activity feed is now a header CHIP** (`.ws-activity-wrap`), not a permanent full-width
  row the lab never had. Same element, same click-to-expand behaviour — `activityLog` now docks under
  its chip as an anchored dropdown (like the bookmark popover) instead of always costing a row.
- **Core's multi-chat checkbox moved from the footer's model row into the header**, beside identity —
  matching the lab's r1 exactly. The lab never put it in the footer.
- **The Live/Held bulb now docks centred on the SEAM between transcript and footer**, in both Core and
  Pact — matching the lab's placement (and an earlier explicit request: "the middle of the border").
  It was docking above Send instead, a corner neither the lab nor that request specified.
- **Core's footer is a real ACTION row + a real MODEL row, not one grab-bag.** repoSel/wtSel/histBtn
  moved out of the model row (`controlsBar`) into the action row beside Attach/Bookmark/Expand/Stop/
  Send — matching the lab's actual grouping (repo/worktree/history are things you check before you
  send, not model settings). The model row is now model/effort/ultracode/fast/permission + context +
  Compact│Wrap, and nothing else.
- **Two real gaps closed, not just moved:** a "N lines" chip on the action row (the honest signal of
  prompt length once the 40% cap hides the rest — computed from the textarea's real value on every
  keystroke), and an **ultracode** checkbox in the model row that forces the effort selector to xhigh
  and locks it there, matching the lab's own rule (`if (S.ultracode) S.effort = "xhigh"`) — a real
  client-side effect, not a decorative box.
- **Not done, disclosed rather than silently skipped:** the auto-wrap countdown band + meter bar
  (automatic wrapping is still silent/server-side only; no client-driven countdown-and-cancel exists
  yet) is a real new behavior, not a restructuring, and shipping a checkbox that does nothing when
  ticked is exactly the "wired to nothing" bug class this migration has hit before — left out on
  purpose rather than shipped half-working. Pact does not get the ultracode checkbox either: Pact has
  no reasoning-effort selector at all yet (a pre-existing gap, not part of this pass).
- Guarded by a new `lib/chatShellLayoutParity.test.mjs` (9 tests) plus one stale exact-string
  assertion fixed in each of `lib/chatShellGutterExpand.test.mjs` and `lib/pactHeaderStats.test.mjs`
  (they pinned the OLD array literals). Full suite: 1395/1395 green.

## [1.6.5] - 2026-09-06
### Changed — the chat palette is now ONE shared file, not two copies that happen to agree
- 1.6.4 made production's hex values match the lab's exactly, but they were still two independent
  copies — the lab's own `<style>` block hardcoded one set, `styles.css` hardcoded another set that
  happened (as of that commit) to equal it. That is not "the same code"; it is two files a person has
  to remember to edit together, and it will silently drift the next time either is touched alone.
- **New file: `dashboard/public/chat-shell-theme.css`.** This is now the ONLY place the Core/Pact
  chat palette (accent, full dark-mode palette, bubble tokens) is defined. `styles.css` reaches it via
  `@import url("/chat-shell-theme.css")` as its very first rule; `chat-shell-lab.html` reaches the
  SAME file via a real `<link rel="stylesheet">`. Editing a colour in this one file now changes both
  the lab and the live app, because it is loaded by both, not copied into both.
- **Neither side needed its component rules touched.** Both already read the same token *names*
  (the lab's `.msg.--u{background:var(--bub-u)…}`, production's `.ws-line.ws-user`/`.pc-user` reading
  `var(--bub-u, …)`) — what was never shared was the *values* those names resolved to. So this is a
  values-only extraction: the lab's hardcoded `body[data-theme="core"|"pact"]` blocks and production's
  `body[data-theme="dark"] .ws-pane`/`.pact-right` blocks were deleted from their own files and
  replaced by one combined rule in the shared file, matched against both documents' selectors at once
  (production's `data-theme` axis is light/dark; the lab's is core/pact — they never collide, since
  they're different HTML documents reading the same custom-property names).
- **The lab's shorter token names (`--acc`, `--dim`, `--hdr`, `--bg`, `--chip`, `--field`, `--seam`,
  `--panel2`) are now aliases onto the canonical production names** (`--accent`, `--ink-soft`, `--panel`,
  etc.), defined only in the shared file — so `chat-shell-lab.html`'s own 380-line `<style>` block
  needed ZERO rule changes, only the redundant hardcoded values removed.
- Guarded by a rewritten `lib/chatShellPaletteMatch.test.mjs` (now asserts the stronger property: no
  hex duplication in either consuming file, `@import`/`<link>` both present and pointed at the same
  file) plus fixes to `lib/workspaceThemeIdentity.test.mjs` and `lib/chatShellLabRender.test.mjs`,
  which read `styles.css`/the lab directly and needed to follow the palette to its new home. Full
  suite: 1386/1386 green.
- **What this does NOT yet cover, stated plainly:** the DOM-construction code (which JS builds the
  header/footer/bubble/gutter markup) is still two separate implementations — the lab's mock `build()`
  renders synthetic turns for design exploration; production's Core/Pact renderers handle real
  streaming, tool calls, images, and session state the lab never modeled. Sharing the *palette* removes
  the "looks like a different app" complaint; sharing the *rendering logic* itself would mean either
  extracting production's real turn-renderer into a module the lab also calls (feeding it mock data
  shaped like real turns), or the reverse — a genuinely separate, larger project, not a CSS fix, and
  not started here.

## [1.6.4] - 2026-09-06
### Fixed — production still didn't have the lab's COLOURS, only its layout; the 1.6.1 "theme" pass never actually carried the palette across
- Direct side-by-side comparison against the real lab showed the header/footer/gutter/wrap structure
  now matching, but the background/panel/bubble colours still visibly different. Checking
  styles.css's own comment confirmed why: the 1.6.1 "WORKSPACE IDENTITY" block only ever overrode
  `--accent`/`--accent-dim`, explicitly leaving `--bg`/`--panel`/`--panel-2`/`--line`/`--ink` on the
  app-wide "Pantheonic" tokens the rest of the dashboard (Overview/Map/Activity/etc.) uses — a
  scoping decision that was reasonable at the time but isn't what "same colours" means.
- **Both workspaces now get the lab's exact dark-mode palette** (`chat-shell-lab.html`'s
  `body[data-theme="core"|"pact"]` blocks), scoped to `body[data-theme="dark"] .ws-pane` /
  `.pact-right` so light mode (which the lab has no design for) is untouched: header/footer/hstats
  chrome, the pane body/transcript background, chips and the compose field, borders, and both text
  colours all now read the lab's literal hex, not an approximation.
- **Message bubbles now use the lab's own flat colours directly**, not a derived guess: new
  `--bub-a`/`--bub-a-line`/`--bub-u`/`--bub-u-line`/`--bub-u-fg` tokens (set alongside the palette
  above) replace the `color-mix()` formula from 1.6.1 on `.ws-line.ws-user`/`.ws-line.ws-assistant` —
  that formula was theme-CONSISTENT (right accent) but not colour-IDENTICAL to the lab, and "same
  colours" means the literal values. The color-mix formula remains only as a graceful fallback for
  contexts these new tokens aren't defined in (light mode).
- **Found and fixed a real bug while doing this: Pact's `.pc-user` (its own user-bubble rule) was
  still the old hardcoded loud blue (`#2f6feb`)** — Core's equivalent was fixed back when the theme
  pass first shipped, but Pact's copy was missed entirely and nobody caught it since. Same tokens,
  same fallback-only treatment, now applied to both `.pc-user`/`.pc-asst` as `.ws-line.ws-user`/
  `.ws-line.ws-assistant`.
- **Confirmed, not rebuilt: answer-arrival already uses counter mode in production.**
  `wsLiveCounterText()` ("N characters arriving…", no partial text, matching the lab's settled
  choice) is genuinely wired into both Core's `scheduleLiveRender` and Pact's `pactChatPaintLive` —
  checked the call sites directly rather than assuming, since this session's pattern has been
  "claimed done, actually not" often enough to warrant verifying rather than repeating the claim.
  Mobile remains the one place still deferred, as already disclosed.
- Guarded by `lib/chatShellPaletteMatch.test.mjs` (5 tests, confirmed 3 of 5 red against pre-change
  `git stash` before the fix — the other 2 pinned facts that were already true) — pins the exact hex
  values against the lab file itself, not a hardcoded guess of what the lab says, so this can't drift
  the two apart silently again. Full suite: 1384/1384 green.
- **Not touched, and likely still visible if compared pixel-for-pixel:** popups/code-blocks/terminal
  backgrounds (`.ws-bm-pop`, `.ws-codeblock`, `.pact-terminal`) keep their own hardcoded dark values —
  the lab doesn't render any of these specific widgets, so there is nothing in it to copy from; the
  lab's `--seam` border tint (a third shade distinct from `--line`, used only for the header/footer
  divider) also wasn't introduced separately — production's existing `--line` is used for that border
  instead, a minor nuance rather than a colour mismatch.

## [1.6.3] - 2026-09-06
### Added — the line-number gutter and the ⇕ Expand (40% ⇄ full) toggle, the last two pieces the migration-plan flagged as still missing from BOTH workspaces
- **Line-number gutter.** A real `.ws-gutter` column now sits inside the compose field, left of the
  textarea, in both Core and Pact — numbering every typed line, dimming the untyped slots below the
  current content, sized to the widest digit count actually shown, and scroll-synced to the textarea.
  Matches the lab's `paintGutter` exactly, including WHY it's absolutely positioned rather than a flex
  sibling: as a flex sibling with `align-items: stretch` its own height would come FROM the textarea,
  whose height in turn depends on the left-padding IT reserves for the gutter — a circular dependency.
  Taking it out of the sizing path breaks that; it just stretches to match via top/bottom.
- **⇕ Expand toggle.** A real button in the never-collapsing action row (beside Attach/Stop/Send in
  Core, Attach/Stop/Send in Pact's action bar) that switches the compose box's growth cap between
  chat-shell.js's `SWALLOW_PCT` (40% of Core) and `SWALLOW_PCT_MAX` (100% — Core may vanish). The label
  is the ACTION clicking performs ("⇕ Full" while capped, "⇕ 40%" while expanded), not the current
  state — matching the lab's `f-expand` exactly. Core's toggle is per-pane (`p.expanded`); Pact's is
  per-tab (`t.expanded`), since Pact is always-multi.
- **Both workspaces now cap the compose box against the real CORE region, not a stand-in.** This
  replaces the two divergent, pre-existing rules the migration-plan's own audit named: Core's fixed
  "40% of the VIEWPORT" and Pact's fixed "80% of the whole `.pact-chat` CONTAINER". Core measures its
  `.ws-transcript`; Pact measures `.pc-scroll` (the actual scrolling transcript, not the header-bearing
  box around it). Both feed the SAME shared, already-tested pure function (`ChatShell.swallowCap`) —
  reconstructing the Core height the box is growing against from what's on screen right now (current
  Core height + however much the box has already grown past its floor), so there's no separate
  header/footer measurement needed and no circular dependency on the box's own not-yet-computed height.
  The old rules remain, unchanged, as a fallback for the one path that's explicitly still deferred
  (`WS_COMPOSE_BIG`'s mobile collapse call site passes no Core element on purpose).
- Guarded by `lib/chatShellGutterExpand.test.mjs` (7 tests, confirmed red against pre-change `git
  stash` before the fix, green after) — wiring-presence checks in the same convention as the rest of
  this migration (`lib/coreHeaderStats.test.mjs`, `lib/exoRelocation.test.mjs`), since the underlying
  pure math already has full behavioral coverage in `lib/chatShell.test.mjs`.
- **Still open, still tracked openly:** the auto-wrap on/off toggle + countdown band, and the
  `ultracode` checkbox — both need real backend wiring (server-side suppression of the automatic wrap
  threshold; a real SDK session flag), not just layout, so they weren't folded into this pass.

## [1.6.2] - 2026-09-06
### Fixed — the header stats row (1.6.1) was sitting on top of the OLD exocortex bar, not replacing it
- 1.6.1 added a real, lab-matching header stats row, but left the pre-existing `.exo-bar` (context
  chip, agents chip, jump/recall inputs, "N earlier turns" edge, cue strip) rendering directly below
  it as its OWN full-width, differently-styled block — background, border, boxy `.exo-chip` pills that
  don't match the lab at all. Two header-ish rows stacked on top of each other is why it still didn't
  look like the lab.
- Re-homed the exocortex's REAL chips (same nodes, same click handlers, same live `sync()` — nothing
  rebuilt or faked) into the lab's actual slots, in both Core and Pact:
  - **Agents chip** moves into the header row, beside pane identity.
  - **Context chip** is hidden (never deleted — its click is what polls the server for a fresh
    reading) and proxied from the existing raw-number readout (`badge` in Core, `usageEl` in Pact),
    which already carries the thousand-separator figures from an earlier explicit request — a second,
    percentage-only chip beside it would have been duplication, not fidelity.
  - **Jump/Recall** moves into a real search drawer on the compose field itself (`⌕` toggle on the
    field's right edge, closed by default, costs nothing while closed), matching the lab's design —
    not a mock: the same `exoJumpTo`/`exoRecall` calls that were already live.
- What's left in `.exo-bar` (mainly the "⤓ Latest" pin-release, usually hidden, and the "N earlier
  turns" edge/cue strip, which have no lab equivalent — they're real signals the lab's mock design
  never needed to solve) no longer paints its own background/border, so it sits in the flow instead of
  reading as a third stacked block.
- Guarded by `lib/exoRelocation.test.mjs` (5 tests) — asserts the SAME DOM nodes are grabbed and moved
  (not recreated), that the ctx chip is hidden rather than deleted, and that both workspaces get the
  identical treatment.
- **Still not done, still tracked openly:** the line-number gutter on the compose field, the ⇕
  expand-to-full toggle, the auto-wrap on/off toggle + countdown band, and the `ultracode` checkbox —
  none of these exist in production yet for either workspace.

## [1.6.1] - 2026-09-06
### Fixed — 1.6.0 ported the wrap ENGINE into Core, not the lab's actual header/footer layout
- User comparison of the lab vs. live Core showed no visual resemblance — correctly. Checking both
  files directly: 1.6.0 grafted the new functionality (wrap dialog, reply/quote, multi-chat, counter
  streaming) onto Core's *pre-existing* header/footer structure, plus an accent-color change. The
  lab's defining second header row (turns/rounds/%, size, `🗜 N compacted`, `⟳ N wrapped`, a "would
  wrap" preview, all as chips with the nearest ceiling highlighted) had no counterpart in production
  at all — what existed instead was a bare `"🗜 3 · ⟳ 1"` string tucked into the model row.
- Added a real `.ws-hstats` header row to Core, built in `wsPaintStatsRow()` from actual transcript/
  usage data via the SAME shared, tested pure math the wrap dialog itself uses
  (`window.ChatShell.rollTriggers`/`wrapSpan` — never a second, driftable computation). The "would
  wrap" chip is explicitly labelled approximate; the wrap dialog's server-round-tripped preview stays
  the source of truth.
- Compact and Wrap are now visually joined into one `.ws-split` control (shared border, single
  divider) instead of two disconnected buttons — matching the lab's design, which treats them as one
  decision ("shrink now" vs. "start fresh") with two options.
- Fixed a real color bug the comparison surfaced: `.ws-num-r` (the R# badge) was riding
  `var(--accent)`, contradicting the workspace-identity CSS's own comment two lines above it, which
  says P#/R# tags are deliberately fixed outside the theme system "or a user could never learn them
  once." Pinned to the lab's fixed violet. The user bubble's fixed, generic `#2f6feb` blue (unrelated
  to either workspace's identity) is now theme-tinted via `color-mix(in srgb, var(--accent) 26%, …)`,
  matching the lab.
- Pact got the identical treatment, not deferred: `pactPaintStatsRow()` (its own `.ws-hstats` row,
  inserted right after Pact's tab header) reuses the exact same `rollTriggers`/`wrapSpan` calls against
  Pact's real per-tab fields (`t.msgs`, `t._promptOffset`/`t._compactCount`/`t._wrapCount`), and its
  Compact/Wrap buttons are joined via `.pact-split`, matching Core's `.ws-split`. Desktop only — Pact's
  mobile view was already explicitly deferred before this pass (see the `mob` branch in `app.js`) and
  stays that way.
- Guarded by `lib/coreHeaderStats.test.mjs` (7 tests) + `lib/pactHeaderStats.test.mjs` (4 tests), plus
  an updated count in `lib/manualWrapUi.test.mjs` (`wrapSpan` now has 4 real call sites, not 2: both
  wrap-dialog previews, both header stats rows).
- **Not done yet, tracked openly rather than silently left out:** the lab's auto-wrap on/off toggle +
  countdown band, and the `ultracode` checkbox, do not exist anywhere in production for either
  workspace. Those need real engine/session wiring (suppressing the automatic wrap server-side, wiring
  ultracode into the SDK session config), not just UI, and were never actually built past the lab
  mockup — a CSS/layout pass cannot close that gap honestly.

## [1.6.0] - 2026-09-06
### Added — `chat-shell.js` now loads in production (inert)
- `dashboard/public/chat-shell.js` was written to be shared between the prototyping lab and
  production, but `dashboard/public/index.html` never actually loaded it — only the lab did, so
  `window.ChatShell` never existed in the real app. Added `<script src="/chat-shell.js">` before
  `/app.js` (same precedent as `md-mini.js`/`deploy-helpers.js`). No behavior change yet: nothing in
  `app.js` calls it yet. This unblocks reply/quote and manual-wrap, which reuse its
  `replyQuote`/`buildReplyPreamble`/`replyCost`/`wrapReadiness`/`wrapSpan`/`wrapSeedEstimate` instead
  of a second implementation. Guarded by `lib/chatShellProdWiring.test.mjs`, asserting the script
  tag exists and loads before `app.js`.
### Added — distinct Core / Pact visual identity
- Core and Pact shared exactly one `--accent` value app-wide, feeding 130 rules (buttons, focus
  rings, links) — no visual way to tell which workspace a pane belonged to beyond its layout.
  `.ws-pane` (Core) now gets its own accent (violet), `.pact-right` (Pact) its own (teal), in both
  dark and light mode, additive to the existing `data-theme="light"|"dark"` switch — `--panel`/`--bg`
  are untouched, since their light/dark contrast was independently tuned and isn't being redone here.
  P#/R# addressing-tag colours are deliberately unaffected — they're an addressing scheme, not decor.
  Guarded by `lib/workspaceThemeIdentity.test.mjs`.
### Added — reply/quote a turn, both workspaces
- Every prompt and answer now has a `↩` button (next to `★`/`⤴` on answers, inline next to "you" on
  prompts). Tapping it queues that turn as a removable chip above the compose box; sending prepends
  the queued quotes to the message **visibly**, like a WhatsApp reply — not hidden the way the
  existing discarded-message note rides the payload only, since a reply is content the user chose to
  attach, not an instruction about prior turns. Built on `ChatShell.replyQuote`/`buildReplyPreamble`
  (already tested, now reachable from `app.js` since the foundation topic wired `chat-shell.js` in).
  Pending references are a one-shot per send, same treatment as attached images.
  Guarded by `lib/replyQuote.test.mjs`: 8 behavioral tests for the pending-reference list and chip
  labelling, plus 2 wiring-presence tests (Core/Pact bookmark and share buttons have no equivalent
  DOM-interaction test in this codebase today — button placement isn't proven by these, only that the
  call sites and the preamble-building/clearing exist and can't silently regress unnoticed).
### Added — Core's multi-chat toggle (confirmed absent before this)
- Core has always been exactly one conversation per (repo, worktree) — `wsWorkspaceId(repo, worktree)`
  is the session/bookmark/image identity for a pane, with no notion of "conversation N of this repo."
  Extended it with an **optional, backward-compatible** third `slot` argument: slot 0 (the default) is
  **byte-identical to the id this always produced** — every existing bookmark, image path, and saved
  session keeps resolving exactly as before, so turning this on cannot touch existing data. A non-zero
  slot is a genuinely separate id (`repo@worktree#N`) — its own session, bookmarks and images, not a
  filtered view of one conversation.
- New per-pane toggle (`☐ multi-chat`, off by default) reveals a tab strip — Master first (★, can't be
  removed, mirrors Pact's own "first tab is prime" rule), a `＋` to start a new conversation for the
  same repo, click to switch. Switching to an existing slot reuses the exact restore mechanism
  `restorePanes()` already relies on at boot (`beginPendingOpen` + control `open`), not a new one.
  Turning the toggle off collapses back to Master without deleting the other slots — they reappear if
  it's switched back on.
- Every other call site that derives a workspace id from a pane (bookmarks, image lookups, transcript
  backfill — 6 sites) was updated through one shared `wsPaneSlot(p)` helper, guarded by a test that
  fails if any call site regresses back to the old 2-argument form.
  Guarded by `lib/coreMultiChat.test.mjs`: 12 tests covering the pure slot-list helpers, the
  byte-identical-at-slot-0 guarantee, save/load persistence, and the slot-consistency invariant.
### Added — a pane-scoped dialog primitive
- Desktop's only existing dialog primitive, `showModal`, is viewport-fixed (`.modal-overlay {position:
  fixed; inset:0}`) — wrong for the 4-pane cockpit, where it would open nowhere near the pane that
  raised it and dim the other three while it does. New `wsOpenPaneDialog(paneEl, opts)` appends its
  overlay **inside the pane** instead: `.ws-pane` already establishes a containing block for it via its
  existing `contain: layout paint`; `.pact-right` was given `position: relative` for the same reason.
  Escape and clicking the dimmed backdrop both close it. Built for manual wrap's confirmation dialog
  (next), reusable by anything else that needs to ask before doing something in-pane.
- Includes `wsDialogArmed(elapsedMs, armDelayMs)` — a confirm button armed with no delay is a misclick
  trap (double-clicking the button that opens a dialog can land the second click on the button that
  confirms it, the instant it paints); this is the pure timing check a caller uses to keep a confirm
  button disabled until a short delay has passed.
  Guarded by `lib/paneDialog.test.mjs`: the arm-delay logic tested directly, plus wiring checks that
  the overlay is appended to the pane (not `document.body`) and that Escape/backdrop-click both close.
### Changed — answer-arrival style: counter, both workspaces
- Settled by direct comparison in the lab (raw vs. calm vs. counter): no partial text shown while an
  answer streams, just a live "N characters arriving…" count, then one full reveal when the turn
  finishes. Shipped as the new default behavior everywhere a live answer renders (4 call sites across
  Core and Pact), not a per-pane toggle — the user's verdict was a definitive pick, not a preference
  to keep both options open for.
- Neither workspace had the reflow/scroll-jump bug the lab was originally built to diagnose (both
  already updated live text as plain `nodeValue`/`textContent`, markdown applied once at the end) —
  this is a deliberate display choice, not a bug fix.
- Unexpected bonus: this also retires `liveTail`'s 6000-character cap on the live preview, a
  workaround for a real, previously-measured performance bug ("2 panes lag but 1 doesn't" — laying
  out one big growing text node is expensive, and any pane's textarea-height read forces a
  document-wide layout that re-triggers it). A fixed-length counter string can't reproduce that cost
  at any streamed length, so the cap — and the now-dead code implementing it — was removed rather
  than left stale.
  Guarded by `lib/liveCounterStyle.test.mjs`: the counter-text formatting tested directly, plus
  wiring checks that all 4 real call sites use it and that none of the old raw-text rendering
  survives alongside it.
### Added — manual wrap, both workspaces (the largest item in this migration)
- Production had **no way to trigger a wrap at all** before this — `Workspace._maybeRoll` only ever
  fired automatically, silently, past a fixed turns/bytes/context threshold. No confirmation, no
  preview, no manual override, and — separately — no way to see what a wrap would even archive
  before committing to one.
- **Engine (`lib/workspace.mjs`)**: `_maybeRoll`'s body was extracted into `_performRoll(s, slice)` —
  archive, seed, respawn — unchanged in behavior, now callable from two places instead of one. New
  `manualRoll(sessionKey)` calls the exact same `_performRoll`, bypassing the automatic threshold
  entirely, so a manual wrap can never drift from what an automatic one does. New `wrapPreview
  (sessionKey)` is fully read-only — same head/tail split, zero mutation — so the confirmation dialog
  can show real numbers before anything happens. Eligibility (is this conversation heavy enough to be
  worth it) is a client-side gate on `ChatShell.wrapReadiness`'s 60%-of-context threshold, mirroring
  how Compact already has no server-side gate either.
- **Protocol**: two new control actions, `wrapPreview` and `wrapNow`, added to the fixed allowlist in
  `lib/protocol.mjs`.
- **Client, both workspaces**: a split `🗜 Compact │ ⟳ Wrap` control (they answer the same question —
  "this is getting heavy, what do I do?" — with genuinely different tradeoffs, so a split control
  rather than a menu). Wrap opens a confirmation dialog — scoped to the pane via topic 5's
  `wsOpenPaneDialog`, not the viewport — showing a live preview (`Responses R#a–R#b [n]`, `Prompts
  P#a–P#b [n]`, total characters archived, turns kept verbatim) fetched from `wrapPreview` and
  rendered through the already-tested `ChatShell.wrapSpan`. The confirm button starts disabled and
  only arms after 600ms (`wsDialogArmed`, topic 5) — a misclick cannot fire a wrap.
- **Two counters**, visible next to the buttons: `🗜 N` compactions in the **current window** (resets
  to 0 the moment a wrap commits — tracked on the client, incremented on `"compacted"`, reset on
  `"rolling"`) and `⟳ N` wraps this **conversation** has ever had (cumulative, incremented once on
  `"rolling"` — the one event that fires for both automatic and manual rolls, which is also why the
  count is NOT incremented a second time on the manual-only `"wrapResult"` reply; that would have
  double-counted every manual wrap).
  Guarded by `lib/workspace.test.mjs` (+7 tests: manual rolls past/below the automatic threshold,
  preview non-mutation and its numbering matching a real roll exactly, the full control-action wire
  path via `handleIn`) and `lib/manualWrapUi.test.mjs` (9 wiring tests, including the single-increment
  invariant that prevents double-counting).

### Scope-locked — porting the Chat Shell Lab into production, both workspaces
- ~48 rounds (1.5.96–1.5.144) of chat-UI design and behavior work happened entirely in
  `dashboard/public/chat-shell-lab.html`, a standalone lab, against zero production risk. Nothing in that
  arc has shipped to the real, running Core or Pact workspace yet except a handful of unrelated production
  bugs found and fixed along the way (1.5.97, 1.5.98/100, 1.5.101, 1.5.123, 1.5.135).
- **Decision: this migration is Claude-only.** OmniRoute/other-provider support is explicitly out of
  scope — whatever exists for it in production today must keep working exactly as-is; nothing new needs
  to account for it. Re-wiring OmniRoute into the redesigned shell is deferred to a later, separate pass
  (tracked against `spec.md` §9's provider-axis proposal from round 26).
- This entry opens the 1.6.0 line. It will accumulate one entry per wave as the migration lands in
  production for Core and Pact — a staged plan for those waves is being written now
  (`docs/work/chat-shell/migration-plan.md`) before any production file is touched, given the number of
  silent-failure classes this same work surfaced repeatedly while it was still lab-only.

## [1.5.144] - 2026-09-06
### Decided — answer-arrival mode: **counter**, not calm
- After comparing all three side by side in the lab, the call is **counter**: no streamed text, a
  fixed-height bubble with a live glyph count, then one reveal. Reasoning given: calm still carries the
  same underlying readability issue raw and calm share — reading partial, mid-sentence text as it grows —
  where counter sidesteps it entirely by not showing partial text at all. `S.streamMode` default changed
  from `calm` to `counter`; no test asserted a specific default, so nothing else needed to move.
- This is a **lab decision, not yet a production change.** Porting it (and the reflow-fix, scroll-pin fix,
  and turn-content-persistence work from 1.5.140–143) into `app.js`/`styles.css` is still open.

## [1.5.143] - 2026-09-06
### Fixed (lab) — the simulated answer vanished after arriving instead of staying in the chat
- Reported directly: *"the answer actually simulated should appear in the chat."* Root cause: every
  regular transcript turn is synthesized on the fly from its index — `"An assistant answer. ".repeat(...)`
  — because no per-turn content store ever existed; only a bare `S.rounds` counter. So when the stream
  finished, its cleanup did nothing but `S.rounds++`. The next render included that round, but rendered it
  through the same generic template as every other synthetic turn — the real streamed markdown (headings,
  bold, lists) was never written anywhere and was simply gone.
- **Added `S.turnOverrides`** — a sparse `{ [round index]: { text } }` map. The stream's cleanup now
  records the real text under the index the finishing round is about to occupy, *before* clearing
  `S.stream`. The regular render loop checks it first and renders the real markdown via `mdRender()`;
  everything else still falls back to the generic filler, since nothing ever recorded what those said
  either.
- Guarded with a test using Node's mock timers to fire the 900ms cleanup deterministically (rather than
  racing a real timer), asserting the finished round shows the actual simulated content and never the
  generic placeholder text.

## [1.5.142] - 2026-09-06
### Changed (lab) — the simulated answer is ~10x longer, on request
- The old fake answer streamed in well under a second (402 chars at 22 chars/45ms) — too fast to actually
  watch arrive. It's now **~4,075 chars (≈10x)**, built from repeated structured sections so raw mode
  still has fresh headings/bold/lists to reformat no matter where its checkpoints land. At the same tick
  rate the simulation now runs **~8 seconds**, long enough to actually observe.
- Test loop guards (which drive ticks manually rather than the real interval) were tuned against the old,
  much shorter length and had gone tight enough to risk future flakiness; both given real headroom.

## [1.5.141] - 2026-09-06
### Fixed (lab) — the transcript snapped back to the FIRST turn on every interaction
- Reported directly: *"whenever I do something, it's always pushed in the beginning… the default state
  should be last, not first."* Root cause: `build()` calls `shell.replaceChildren()` and constructs a
  brand-new `.rg-core` transcript element on **every single `render()`** — a click, a checkbox, a tick of
  the stream simulator. A freshly created element always starts at `scrollTop: 0`, and nothing restored
  it, even though **`S.live` (follow-the-newest-turn) defaults to `true`.** The two existing scroll-sets
  (the Live/Held bulb's click handler, and the mid-stream reflow jump) were opportunistic, not general —
  neither fires on the vast majority of renders, so the transcript reset to the oldest turn constantly.
  This is also why the answer-arrival simulator from 1.5.140 looked broken: every tick rebuilds the page.
- **Fixed at the source, not with another one-off patch.** `build()` now snapshots the outgoing core's
  scroll state (`scrollTop`, and whether it was at the very bottom) *before* wiping the shell, then — once
  the new core is built and attached — restores it: pinned to the newest turn when `S.live` or the reader
  was already at the bottom (the default, and now the correct behaviour on the very first paint too), or
  the same held offset otherwise, so Held genuinely means "don't move me" across a rebuild, not just
  across a scroll event.
- Guarded with a test that renders repeatedly (including driving the stream simulator's ticks, the exact
  scenario reported) and asserts the transcript never relocates to the top.

## [1.5.140] - 2026-09-06
### Fixed (lab) — raw and calm answer-arrival modes were indistinguishable
- Asked to add a way to actually feel the three streaming modes, a check found the "simulate an answer
  arriving" button and mode selector were already wired — but **raw and calm rendered through the
  identical branch**: same plain-text block, no reflow, no markdown, ever. The fake answer text also had
  no markdown in it at all, so even a correct implementation would have had nothing to reformat.
  Comparing them side by side would have shown no difference, which defeats the entire point of the lab.
- **Raw now genuinely reflows.** The simulated answer carries a heading, bold text and a list; raw mode
  re-renders everything streamed so far into real markdown at three fixed checkpoints while still
  arriving, then snaps the scroll to match — a faithful, felt version of what a naive per-delta markdown
  re-render costs. A live **"reflows so far: N"** chip makes the cost a number, not just a feeling.
- **Calm still never reflows before the terminal morph** — same fixed pre-wrap block as before, now
  proven by a test that drives real ticks and asserts `reflows === 0` all the way to done, not just that
  the CSS rule exists.
- The streaming tick was pulled out of its `setInterval` closure into `advanceStream()` so a test can
  drive it directly — calling the interval itself hangs the test process, a lesson from round 21.
- Guarded with **real DOM tests**, not string-matching: clicking `#simStream` is asserted to actually
  start a stream (and a second click while one runs is asserted to no-op), and raw vs. calm are asserted
  by running real ticks and inspecting the rendered bubble — the two mode tests that existed before this
  only grepped the page source and would have stayed green through this entire bug.
- Also fixed a latent gap in the render-test DOM shim: attribute selectors (`[data-turn="…"]`) crashed
  when the search tree contained text nodes, which carry no `.attrs`. Findable only once a test actually
  queried by attribute past a text node — which none had, until now.

## [1.5.139] - 2026-09-06
### Added (lab) — three modes for how an answer arrives
- The diagnosis was right: production streams raw characters into a live node, then **re-renders the
  whole bubble with markdown** on the final event. That second render **reflows** everything already on
  screen — which is both the visual stutter and, because the content above moves, the scroll jump.
- Three modes, selectable in the rail, so the trade can be **felt rather than argued**:
  - **raw** — what production does today. Kept so the stutter can be compared against, not just
    described from memory.
  - **calm** *(default)* — the characters stream into a **fixed, unformatted, `pre-wrap` block that
    cannot reflow**; markdown lands in **one** morph at the end. You can still read along; nothing
    already on screen moves until that single settle.
  - **counter** — the requested design: no text, a **fixed-height** bubble with a live glyph count, then
    the reveal. The smoothest possible, because **a fixed height cannot move the scroll at all**.
- **Counter mode states its cost rather than only its smoothness**: you give up reading along, and on a
  thirteen-minute answer that is a real loss, not a detail — it is exactly the "is it still thinking?"
  problem in a different shape. `calm` is the default because it removes the reflow *without* removing
  the content.
- The reveal is **one** transition at the end, never per-character — animating every delta would be
  worse than the stutter it replaces. The arriving bubble also carries its `R#` from the first frame, so
  jump and reply work on an answer that is still being written.

## [1.5.138] - 2026-09-06
### Added — optional multi-chat in Core
- **`slotsFor(kind, { multiChat })`** — Core is single-conversation by **default** and gains tabs plus a
  multi-conversation history when switched on. Pact is always multi and cannot be made single.
  A test asserts the flag changes **exactly three** things (`multiChat`, `header.tabs`, `history.multi`)
  and nothing else — Core keeps its repository picker and does not inherit Pact-only slots.
- **The toggle sits in the Core header, off by default**, because one repository usually means one
  thread and tabs you did not ask for are clutter.
### Verified — this is cheaper than it looks
- Checked before agreeing: **the store has always written one file per conversation.**
  `appendTurn(dir, id, sessionId, record)` writes per session, and both reads already exist —
  `readSession()` for one conversation and `readWorkspace()` for the merged set, which even tags every
  record with its `_sessionId`. **Core simply chooses the merged view.**
  So enabling multi-chat **creates nothing, splits nothing and migrates nothing** — it stops merging
  conversations that were always stored apart. The toggle says so, rather than implying a migration.

## [1.5.137] - 2026-09-06
### Added (lab)
- **A wrap counter beside the compaction counter — with their different SCOPES made explicit**, because
  the two behave oppositely and that is easy to get wrong:
  - **`🗜 N compacted · this window`** — compactions belong to the **current window** and **reset at
    every wrap**. The ones that happened before a wrap belong to the segment that was archived, not to
    the window you are now in. Confirmed as the boss guessed.
  - **`⟳ N wrapped · this conversation`** — wraps are **cumulative** and only ever go up, because each
    one is an archived segment Recall can still reach.
  - **Both render at zero.** A counter that appears only when non-zero makes its own absence ambiguous:
    *"none yet"* and *"not tracked"* would look identical.
### Documented
- **`spec.md` §10 — migration.** Answering *"do we wrap the long conversations when this ships?"*:
  **no.** The chat shell is a UI change; wrapping is an engine action costing a session respawn and a
  prompt-cache invalidation. Paying that on every long conversation because the CSS changed would be
  indefensible. Migration is **read-only with respect to conversation state** — transcripts, segments,
  attachments, `_rolledThrough` and segment numbering all untouched, sessions keep running. The engine
  already decides when to wrap, from real measurements, and needs no help.
  Two consequences recorded before they surprise anyone: **markers will not appear retroactively**
  (compaction boundaries still are not persisted — roadmap 4.12 — so an old conversation shows none),
  and **the roll thresholds already changed in 1.5.123**, so the first wrap after upgrading arrives
  later and carries five times as much context. The one thing migration *should* do is **read the
  existing segment count** so the wrap counter is correct from the first render instead of looking like
  the history was lost.

## [1.5.136] - 2026-09-06
### Added — the background-agents panel, and how it goes away
- **`pruneFinished()` in `lib/backgroundTasks.mjs`** (engine, 5 tests) answers the question the old
  panel never did: *how does a finished agent leave?* The rules, each for a stated reason:
  - **running** — kept always. This is the question the panel exists to answer.
  - **done** — kept ~3 minutes after finishing, then dropped. **A success nobody read is not
    information**, and 23 of them from nine hours ago buried the 3 failures that mattered.
  - **error** — **never auto-dropped; leaves only when dismissed.** A failure that disappears on a timer
    is a failure you never find out about.
  - **unknown end time** — kept. If we never learned when it finished we cannot know if it has aged out,
    and guessing would drop rows arbitrarily.
- **The lab's panel is built on those rules.** The header chip shows **live work only** (`●●● 2 running`,
  or `⚠ 1 error`, or `✓ idle`); everything settled is behind it. Expanded, rows sort running → errors →
  recent successes, each with the clock that fits its state — a live agent **ticks**, a finished one says
  **"took 4s"**, and one whose duration we never learned says so. Errors carry a dismiss button, and the
  panel states the retention rule in words rather than leaving it to be discovered.

## [1.5.135] - 2026-09-06
### Added — engine: document attachments
- **`document` content blocks are now emitted.** `claudeSession._input()` builds a `document` block for
  a document attachment: **base64** source for PDF (the API's native PDF handling) and a **text** source
  for `txt`/`md`/`csv`/`json`, with an optional `title` so the model can refer to the file by name.
  Images are unchanged and mixed attachments keep their order — asserted by 5 tests, including that a
  text-only prompt still sends a plain string rather than becoming an array.
- **`workspaceStore.saveDocument()`** stores documents content-addressed under
  `<workspace>/documents/`, exactly like images (identical bytes stored once), refusing unknown media
  types rather than inventing an extension. Images keep their own path space so the `IMAGE_PATH_RE`
  security guard is untouched. **`attachmentKind()`** classifies what the engine will accept.
- **Still to wire:** the upload UI, and a **context estimate before sending** — the one place documents
  genuinely differ from images, since a PDF is charged by its extracted pages.
### Fixed — a finished agent's clock kept running
- The background-agents panel reported `elapsedMs = now − startedAt` **whatever the status**, so a
  four-second task read **"9h 17m"** nine hours later. That is not a duration — it is "how long ago it
  began", growing forever, under a label that says otherwise. Three separate facts are now three
  separate fields: **`elapsedMs`** (live time, **null** once it is not running — a stopped clock must
  not tick), **`durationMs`** (how long it took, fixed forever), **`finishedAgoMs`** (how long ago it
  ended).
- `finishedAt` defaults to **null, not `Date.now()`**. Stamping the moment we happen to process the
  event would invent a finish time, and the reducer can run well after the fact (a replay, a reconnect
  catch-up) — so the invented number would be confidently wrong. Unknown stays unknown.

## [1.5.134] - 2026-09-06
### Corrected
- **"Document attachments are unsupported" was wrong, and wrong in a misleading way.** It described our
  code but implied a platform limitation. The boss pushed back — Claude Desktop and DMP both attach
  documents — and he was right.
  The Agent SDK's own typing of a user message says: *"a MessageParam with role 'user' whose content is
  a string or an array of content blocks (text, image, **document**, tool_result, …)"*. **The API takes
  document blocks and the SDK passes them straight through.** DMP can do it because it calls the
  Messages API directly.
  **We never send one.** Exactly two places decide that: `workspaceStore.IMAGE_EXT` whitelists
  `png|jpeg|webp` and `saveImage` throws on anything else, and `claudeSession.mjs:373` only ever builds
  `{ type: "image", … }` blocks. So this is a gap in our implementation, and a much smaller one than
  "new feature" suggested — roadmap 4.14 rewritten accordingly, including the part that *is* genuinely
  different from images: **a PDF is charged by its extracted pages**, so the attachment strip needs to
  show a context estimate *before* sending.
- Also distinguished the third case that was being conflated: Claude Code's usual "attach a file" is the
  agent **reading it with a tool** — stores nothing, costs context only while in the window. **That path
  already works here.** Uploading is what is missing.

## [1.5.133] - 2026-09-06
### Added (lab)
- **The wrap dialog now states what a wrap does NOT free.** "Wrapped" reads like "reclaimed", and that is
  untrue of everything on disk. It distinguishes the two kinds of attachment explicitly:
  **images attached · kept on disk** and **files referenced · paths only**.
### Documented — what actually happens to attachments (read from the code)
- **Images are uploaded and kept permanently.** `workspaceStore.saveImage` writes them to
  `<workspace>/images/<sha256-24>.<ext>`, **content-addressed** — the same picture pasted twice is
  stored once. A wrap never touches them, which is *why* a recalled turn can still show its pictures.
- **"Documents" are not uploaded at all.** A referenced file is a **path in the prompt text**; the agent
  re-reads the file when it needs it. It costs context, but nothing is stored and nothing is carried
  through a wrap.
- 🔴 **Roadmap 4.13 — images are never garbage-collected.** Nothing deletes them: `deleteSession`
  removes a conversation's JSONL only, so **deleting a chat orphans its images**, and a wrap never
  touches them either. Content-addressing limits the damage but the store grows monotonically forever.
  Needs a reference-counted sweep (an image is dead when no live transcript **and no archived segment**
  references its hash) or an explicit "images are permanent by design" decision.
- 🔴 **Roadmap 4.14 — document attachments are unsupported.** `saveImage` accepts `png|jpg|webp` and
  throws on anything else, so a PDF or text file cannot be attached at all. Real document upload is new
  work rather than a widened mediaType list: documents need extraction, chunking and their own recall
  path. Both found while answering *"what happens to documents and images when a conversation wraps?"*.

## [1.5.132] - 2026-09-06
### Fixed (lab)
- **"New window starts at" was a constant, not a measurement.** It used the module's default
  chars-per-turn, so it printed the same figure whatever was actually being wrapped — and could even
  exceed the whole conversation. It is now derived from **this** conversation: the per-round cost is the
  context actually in use divided by the rounds carrying it, and the kept tail can never be longer than
  the conversation itself. The dialog also states **"kept verbatim: 40 of 60 rounds"**, so the figure
  can be checked rather than trusted.
- **The wrap dialog had a horizontal scrollbar.** `.chip` is `white-space: nowrap` — correct for a badge,
  wrong for a paragraph — so the long explanatory note forced the whole box sideways. Notes inside a
  dialog wrap now.
### Added — automatic wrap, resolving the conflict with confirmation
- Raised by the boss: *if a wrap needs confirming, what does auto-wrap do — and doesn't cancelling just
  re-trigger it?* Both halves are real, so a modal is the wrong instrument:
  **an automatic action that stops to ask is not automatic**, and cancelling a modal would only re-arm it
  moments later — a nag loop.
- **The tick is the consent.** An automatic wrap now **announces itself with a 10-second countdown in
  flow** — no modal, nothing blocked — offering **"⟳ Wrap now"** or **"✕ Stop and turn auto-wrap off"**.
- **Cancelling also unticks auto-wrap**, exactly as the boss reasoned, and says why: leaving it on would
  re-arm it immediately and "cancel" would have meant nothing. The button states that side effect
  **before** it is pressed rather than surprising you with it.
- Arming is idempotent, so re-crossing the threshold cannot stack timers. A test asserts a wrap is
  counted on exactly **three** legitimate paths (manual confirm, countdown's "wrap now", countdown
  expiry) and that each count is immediately followed by the wrap actually running.

## [1.5.131] - 2026-09-06
### Fixed (lab)
- **Dialogs stopped appearing at all.** Scoping them to the chat box had been done by **re-parenting**
  them into `#shell` on every rebuild — so their visibility depended on build order and on
  `replaceChildren` not having orphaned them first. `--open` was being set on a node that was no longer
  where it needed to be: the class was right, nothing appeared.
  Replaced with **one `openPop(sel)`** that leaves dialogs in the body and **pins the overlay to the
  shell's bounding rectangle**. Scoped exactly as tightly, but impossible to detach by a re-render and
  indifferent to the order `build()` appends things in. A test asserts **only `openPop` may set
  `--open`**, so no caller can bypass the scoping.
- **A page-visible error surface.** *"Nothing happens"* has been the report three times, and each time
  the cause was a silent throw the browser swallowed. Uncaught errors and unhandled rejections now
  render in a red bar at the bottom of the lab, and `openWrap` reports its own failures. A lab you
  cannot debug from a screenshot costs a round every time something breaks.
### Changed (tests)
- The DOM shim gained `getBoundingClientRect` and `getElementById` — both were missing, and the missing
  `getElementById` is exactly why the shim could not reproduce this failure. Every gap in the harness is
  a class of bug it silently cannot see.

## [1.5.130] - 2026-09-06
### Fixed (lab)
- **The Wrap button read as broken when it was actually refusing.** At 9% of the window a wrap is
  correctly declined — but the reason lived only in a tooltip, and a disabled control with no visible
  cause is indistinguishable from a dead one. The button now states the threshold on its face:
  **"⟳ Wrap at 60%"**.
- **The rail's "wrap… (asks first)" appeared to do nothing** for the same reason: it opened the confirm,
  but the wrap underneath was refused. Simulating a wrap now simulates the **situation** too — it fills
  the window to 72% (past manual, short of automatic), says so, and *then* opens the confirm. It still
  never wraps without asking, which is asserted.
- Added a test that **clicks** the rail button and asserts the dialog opens. "Has a handler" and "the
  handler works" are different claims and only the second one mattered here.
### Documented
- **`spec.md` §9 — portability against a non-Claude provider.** Most of this UI is Claude-shaped because
  it was designed against the Agent SDK. Three tiers recorded: **provider-agnostic** (layout, turn
  addressing, reply/quote, and the whole wrap/archive/recall chain, which is ours and not an SDK
  feature); **provider-dependent** (context usage, compaction markers, effort, ultracode, fast mode,
  background agents, permission modes, model identity); and **Claude-only** (`/compact`, `--resume`
  semantics, deep-work states).
  The rule written down: **a capability the provider lacks must disappear or say it is unreported — never
  render a plausible-looking default.** Every one already has an honest "unknown" state, so this is
  wiring rather than redesign. `slotsFor()` should gain a *provider* axis alongside its workspace axis.

## [1.5.129] - 2026-09-06
### Changed (lab)
- **The jump / recall search moved out of the header into a drawer under the type box.** A **⌕** button
  sits on the right edge of the compose field (mirroring the line-number gutter on the left); clicking
  it reveals a row beneath the field with the search input, **Go** and **⌕ Recall**. The header is now
  a single slim stats row.
  - Two reasons beyond space: a control used occasionally does not deserve permanent header height, and
    **what you search for usually becomes what you reference in the prompt you are writing** — so it
    belongs with the compose box, not three rows away from it.
  - **Closed, the drawer does not exist** — it is not rendered rather than merely hidden, so it costs
    nothing at all. Asserted by a test.
  - **Escape** closes it, and closes the dialogs. The type box reserves room on the right so the toggle
    can never sit on top of your text.

## [1.5.128] - 2026-09-06
### Changed (lab)
- **The context actions moved onto the MODEL row**, into the space that was empty beside the model
  controls. They belong next to the context readout they act on — auto-wrap, the meter and
  Compact│Wrap are all answers to the number sitting immediately to their left — and it removes a whole
  row of footer height. The dedicated context row is gone.
- **The redundant agents chip is gone from the header** — the live figures in the title row already say
  it, and the same fact in two places is one place too many for them to disagree.
- **Header stats are left-aligned; the wrap RANGE is pushed to the far right.** It answers a different
  question from the rest — *"what would I lose?"* versus *"how big is this?"* — so it reads better
  separated than bunched in with them.

## [1.5.127] - 2026-09-06
### Added (lab)
- **A build stamp in the rail.** "Is this the new copy?" has cost two rounds — the footer controls were
  reported missing twice while the tests proved they rendered. The rail prints the build and says
  plainly that a mismatch means a cached page.
### Changed (lab)
- **The header is ONE split row instead of two half-empty ones**: search, Go and Recall on the left; the
  numbers on the right — agents, `turns · rounds`, size, **compactions**, wraps, and the **wrap range**
  (`would wrap R#1–R#20 [20] · P#1–P#20 [20]`).
- **The context chip is gone from the header** — the footer already carries the same figure, and the
  same number in two places is one number too many.
- **The compaction count renders even at zero**, so its absence is not ambiguous.
### Fixed (lab)
- **The cold-load progress strip had been sliced out by accident** with the old rollup row. Restored and
  covered by a test — it is invisible when idle, which is exactly how it went missing unnoticed.
- **Removing the header medallion took the context breakdown with it.** The wiring guard caught it
  immediately: the breakdown had no opener left. The footer readout — now the only context figure — is
  the button that opens it.
- The dead "rollup bar" rail toggle (it controlled a row that no longer exists) is now **＋ event
  marker**, which drops a compact/wrap line into the transcript without waiting out an animation.

## [1.5.126] - 2026-09-06
### Added — reply to a turn (WhatsApp-style quoting)
- **Every prompt and answer can now be replied to.** A `↩` button sits with the turn's other actions;
  the pending reference appears **above the type box** with its quoted text and **what it will cost in
  tokens**, and can be removed. Multiple references are allowed.
- **`buildReplyPreamble()` / `replyQuote()` / `replyCost()`** in the shared module, with 6 tests. The
  design point: **a reference cannot be a bare turn number.** `R#219` is *our* addressing scheme, not
  something the model can resolve on its own, and after a wrap the referenced turn may not be in the
  window at all. So a reference carries the turn's **own words** — capped at 280 chars (~70 tok) and
  truncated on a word boundary — plus who said it.
- **An archived reference says so**: *"from the archive, segment #2, not in the current window"*, because
  the model must not assume it can see the turn being referenced.
- **Reply directly from a recall result** — that is usually why you recalled it — and **preview exactly
  what will be sent** before sending, rendered from the shared builder rather than a second copy.

## [1.5.125] - 2026-09-06
### Changed (lab)
- **The auto-wrap fill METER moved to the footer too**, next to the tick it describes. The controls had
  already moved; the meter had been left behind in the stats strip, separated from the checkbox it
  belongs to. The upper bar is now purely numbers.
- **The rail buttons say what they actually do.** "⟳ run a wrap" opened a confirmation dialog rather
  than running anything — so it looked like nothing happened. Relabelled **"⟳ wrap… (asks first)"** and
  **"🗜 compact now"**, since compaction is ungated and a wrap is not.
### Added (tests)
- **A test that DRIVES a wrap and asserts the line actually appears in the transcript.** The existing
  guards only checked that a renderer and a record both existed — neither proves a wrap puts anything on
  screen, which is exactly what was reported missing.
  - Two things were learned writing it. `runEvent()` cannot be called from a test: it starts a
    `setInterval` that keeps the process alive forever, and the first version **hung**. And the DOM shim
    does not aggregate `textContent` up the tree, so the assertion has to walk descendants — a failure
    that was about the harness, not the page.

## [1.5.124] - 2026-09-06
### Changed (lab)
- **Every context ACTION moved out of the stats bar and into the footer.** The auto-wrap tick and the
  Compact│Wrap split control now sit on their own footer row with the other controls; the upper bar is
  **read-only statistics**. A strip you skim while reading is the wrong place for an irreversible
  action, and the footer had the room. The duplicated "would wrap" chip moved down with them.
### Fixed (lab)
- **Recall was misrepresenting itself.** It printed *"searching the archive for R#46"* for any input,
  implying a single text search. The engine has **two** modes (`lib/conversationArchive.mjs`):
  - **`recallByNumber`** — fetch **one** archived turn *in full* by its absolute `P#`/`R#`
  - **`recallByQuery`** — substring hits across archived segments, **newest segment first**
  The lab now routes to the right one, shows a real result panel, and states plainly that it searched
  **the archive** — turns already wrapped *out* of the live window — which is the entire reason Recall
  exists alongside Jump. It also says *"a substring scan, not a ranked search"* rather than implying
  relevance ranking, and explains an **empty archive** instead of showing zero hits.

## [1.5.123] - 2026-09-06
### Changed — engine
- **`ROLL_DEFAULTS.tailTurns` 40 → 200, `maxTurns` 400 → 1000**, on measured evidence.
  ⚠️ **First, a correction:** the proposal that prompted this was **wrong**. It measured Claude Code's
  own session JSONL and concluded we carry 93% re-derivable tool output. **We do not** — `s.transcript`
  only ever receives user/assistant turns, and `buildSeedText` already renders tool rows as
  `[tool: name]`. The seed has always been prose-only; that work was already done.
  Measuring **our own** store (8,287 turns) gives **546 chars ≈ 137 tokens per carried turn**, so the
  40-turn tail cost ≈5,500 tokens — not the 87,000 claimed. **The error was ~16x**, from applying a
  per-turn figure taken from a transcript that includes tool output to one that does not.
  - `tailTurns` 200 ≈ 27,300 tok — **5x the carried context for ~2.7% of a 1M window**.
  - `maxTurns` 1000 because **a turn is one ROW**, so 400 was only ~200 exchanges and fired long before
    the context window was anywhere near full.
  - New test asserts the **prose-only property** directly (a 200 KB tool result must not reach the
    seed) — that property is what makes a large tail affordable, so it is now guarded rather than
    assumed. Every test that hardcoded 400/40 now derives from `ROLL_DEFAULTS`.
### Fixed (lab)
- **`25 MiB` was displayed as `26.2MB`** — a number that appears nowhere in the code and reads like a
  typo. Byte ceilings now use a binary formatter and say **MiB**.
### Added (lab)
- **Queued/interrupted bubbles now show their attachments** — pasted images *and* referenced files, as
  chips that ellipsise so a long path cannot blow the bubble open. Without them a queued message is
  indistinguishable from one whose attachments were dropped.
- **The permission-mode selector** (Default / Accept edits / Plan / **Bypass**) was missing entirely
  from the model row, despite being the most-changed control. Bypass renders red and Plan indigo, so the
  mode is visible at a glance rather than needing to be read.

## [1.5.122] - 2026-09-06
### Fixed
- **A wrap could be triggered by a misclick.** The preview popup alone was not a gate: a double-click on
  the bar's Wrap button lands the second click on the confirm button the instant the popup paints, so
  the two-step collapses into one. The confirm now **starts disabled and arms after a short beat**, an
  explicit **Cancel** takes the calm default weight, and **Escape closes any dialog** — a gate with no
  easy exit is a trap. The rail's mock button now goes through the **same** gate; a mock that skipped
  the confirmation would be testing a flow that does not exist.
- A confirmed wrap is counted **once** — the counter moved to the confirm handler, since `runEvent` was
  also incrementing it.

## [1.5.121] - 2026-09-06
### Documented — wrapping is OUR design; Claude Code does not do this
- Checked against `sdk.d.ts`: the SDK/CLI answer to a long conversation is **compaction, repeatedly, in
  place** — it exposes `isAutoCompactEnabled`, `autoCompactThreshold`, a compaction **reserve buffer**
  inside the window (`kind: 'buffer'`), and `compact_boundary` events. There is **no auto-roll**: it
  never respawns a session onto a fresh one. The only session-splitting primitive is `forkSession()`,
  which is a user-initiated branch, not an automatic size remedy.
- So **wrapping is ours**: compaction shrinks the window in place and leaves its summary inside it,
  while a wrap moves onto a fresh session and archives the head verbatim for recall. That is why a
  session can carry several compactions *and* still be heavy — and why the compaction counter matters.
### Added
- **`wrapSeedEstimate()` — a wrap does not start from zero, and the UI now says where it does start.**
  The new session is seeded with a mechanical summary **plus the last `tailTurns` turns verbatim**, and
  that tail is a fixed number of TURNS while the window is not. The wrap preview now reports
  *"New window starts at ~108,000 tok · 10.8% of 1,000,000"* instead of implying a clean slate.
  - **The consequence, now surfaced as a warning:** the same 40-turn tail is ~11% of a 1M window but
    **over half of a 200k one** — so on a 200k model a wrap reclaims little and costs a respawn plus a
    cache reset. The preview turns amber and says *"the carried tail alone fills most of this window —
    a wrap will not free much here."*
  - The lab's simulated wrap now **computes** the post-wrap figure from the carried tail instead of an
    invented 12%, so the mock cannot flatter the feature.
- **A 200k / 1M context-window switch** in the rail, which preserves the current fill percentage while
  changing the ceiling — so the difference can be seen rather than argued about.

## [1.5.120] - 2026-09-06
### Added (lab)
- **Compact and Wrap are now one split control** on the rollup bar, sharing a divider so they read as
  two halves of a single decision rather than unrelated adjacent buttons. They are the two answers to
  the same question — *"this is getting heavy, what do I do?"* — and they differ in cost and in what
  they discard, so putting them side by side makes the choice explicit instead of hiding compaction in
  another corner of the UI.
  - **Compact** is never gated: it is cheap and always valid (production sends `/compact` as the next
    turn). **Wrap** stays refused while the conversation is light, and says why.
- **The wrap preview now states what a wrap actually is**, because the word could plausibly mean "close
  this and start a new chat" — and it does not.
### Documented — how a wrap really works (read from `workspace.mjs _maybeRoll`)
- It stays **ONE conversation**. The store remains keyed by the same conversation, so the display and
  the P#/R# numbering are unbroken. Only the underlying **SDK session** is respawned — onto a fresh,
  tiny one, which is what keeps `--resume` fast forever.
- The new session is **seeded with a summary plus the last 40 turns verbatim**, so the model keeps
  context across the boundary.
- The head is **archived verbatim** to `<workspace>/_segments/` as `<conv>#segN`, with **absolute**
  P#/R# ranges so recall of a late turn cannot answer with an early one.
- Those segments **do not appear as separate conversations** in the repository's history — they are
  deliberately archived *inside* the workspace directory rather than the transcript root, precisely so
  the conversation list does not treat each segment as its own chat.
- **Worth knowing:** the carry-forward summary is **mechanical**, not model-written — the first line of
  each of the head's user prompts. That is deliberate (a roll must never stall on summary quality) but
  it means the seed is a list of what you asked, not a synthesis of what was concluded.

## [1.5.119] - 2026-09-06
### Fixed
- **Dialogs were centred on the page, not on the chat box.** `.pop` and `#hist` were `position: fixed;
  inset: 0`, so they dimmed the whole window and centred on the viewport — which looked off here and
  would be plainly wrong in production, where the cockpit runs four panes side by side and a pane's own
  dialog would open nowhere near the pane that raised it. They are now `position: absolute` inside
  `#shell` (which became the positioning context) and are **re-homed into the shell after every
  rebuild**, since `replaceChildren` would otherwise orphan them. Asserted structurally.
### Changed
- **The chat box now takes all the width it is offered.** The 960px cap was a lie about the space it
  will actually run in — cockpit panes are narrow and variable. Added a **width control (380 / 560 /
  760 / full)** to the rail so narrow-pane behaviour can be judged rather than assumed. Production
  wiring will inherit this for free; the point of testing it here is to find what breaks first.
- **Dialogs now fit the pane they belong to** — `width: min(460px, calc(100% - 20px))` instead of a flat
  460/520px, which would have hung over the edge of a 380px pane. Header and footer rows wrap, so
  nothing escapes at narrow widths.

## [1.5.118] - 2026-09-06
### Removed
- **Dictation dropped** on request. Recorded rather than silently deleted: the Agent SDK exposes **no**
  audio, microphone or transcription API, so it could only ever have been a browser (Web Speech) feature.
### Fixed
- **The state bubbles finally carry their colour.** `.msg.--queued` and `.msg.--u` had *equal*
  specificity, so which one won depended on source order — which is why they kept rendering as a dark
  navy box with only the label tinted. Rewritten at `.msg.--u.--queued` specificity with explicit
  values: warm orange field, solid orange border, orange text; the same for pink, blue and red.
### Added (lab)
- **Compaction is modelled properly.** Answering the question directly: with auto-wrap **off** and the
  window full, the engine **does** compact — the SDK emits `compact_boundary { trigger, pre_tokens,
  post_tokens }` and `claudeSession.mjs` already translates it. A session can therefore carry several
  compactions, each leaving a summary in the window that a wrap would clear.
  - **A per-session compaction counter** on the rollup bar, whose tooltip explains *why* it matters:
    compaction leaves luggage; wrapping is what actually clears it.
  - **Event markers drawn in the transcript where they happened** — compaction a thin dashed blue rule,
    a wrap a heavy double violet rule. Deliberately different weights: one is routine housekeeping, the
    other is a boundary you will want to find again.
  - **An in-flow progress band** while a compact or wrap runs, stating that nothing is deleted — a pause
    you can see, rather than a silence indistinguishable from a hang. Both are runnable from the rail.
### Documented
- **Roadmap 4.12 — compaction boundaries are never persisted.** `workspace.mjs` has zero references to
  `"compacted"` and only pushes `assistant` rows, so a compaction is live-only and lost on reload —
  the same class as 4.11. This **blocks** transcript markers in production, since a line can only be
  drawn where a record says the event happened.

## [1.5.117] - 2026-09-06
### Fixed
- **The context readout still said `1000k`.** My earlier "fix" only ever reached the **tooltip**, and the
  test I wrote matched that tooltip string — so it passed while the visible label was untouched. A test
  that asserts on the wrong string is worse than no test: it converts an open bug into a closed one.
  The label now reads `93,016 / 1,000,000 tok · 9%`, and the guard asserts on the rendered children.
- **The two workspace themes never switched.** The Pact handler set `data-theme="pact"` and then reset it
  to `"core"` on the same line — a duplicate left by an earlier double-patch — so Pact always rendered
  in Core's palette. Both palettes existed and only one was ever reachable.
- **The state bubbles were a dark box with coloured text, not coloured bubbles.** Production tints at
  16%, which on the darker Core surface reads as no tint at all. Raised to 34% with a 2px state border
  and legible body text, so the state is *recognised* rather than read. Recorded as a deliberate
  proposal for production rather than allowed to look like drift; the discarded red is also brightened
  from near-black `#3a0d0d`/`#7f1d1d` to `#b91c1c`/`#ef4444`, and the divergence is listed explicitly in
  the drift test.
- **Effort had a "Default" level that does not exist.** The SDK's `ModelInfo.supportedEffortLevels` is
  exactly `low | medium | high | xhigh | max`. **Ultracode is not a level either** — the SDK declares it
  as its own boolean ("xhigh effort plus standing dynamic-workflow orchestration; requires workflows
  enabled and an xhigh-capable model"), so it is now a separate toggle that forces xhigh. Both are
  asserted against `sdk.d.ts` itself, so a future SDK change turns the test red.
- **The line-number column now widens with the digit count** (one glyph costs one glyph) and the numbers
  no longer hug the divider.
### Added
- **Prompts are bookmarkable and shareable, not only answers** — backwards for the common case, since
  you more often want the *question* you asked than the reply. Bookmarks are keyed by kind.
- **The bookmark list has two tabs, Answers and Prompts**, each with counts, per-row jump and remove, and
  its own empty state. Answers and prompts are looked for in different moods; one mixed list makes you
  filter by eye.
- **Press-and-hold dictation.** The Agent SDK has **no audio API whatsoever** (grepped `sdk.d.ts`), so
  this cannot come from the engine — it is the browser's Web Speech API. The button pulses red while
  live so it can never record silently, and where the browser has no such API it is **disabled and says
  why** rather than sitting there dead.

## [1.5.116] - 2026-09-06
### Fixed
- **The type box grew but never shrank back.** The line-number gutter was a flex sibling under
  `align-items: stretch`, so the textarea was stretched to the flex container's height — and that height
  was itself set *from* the textarea. A circular dependency: `height: auto` could never collapse the
  box, so deleting the text left an empty tall box. The gutter is now **absolutely positioned, outside
  the sizing path entirely**, and no longer takes its height from the textarea. The box's height is
  driven only by its own content again.
- **An empty type box is one line, not two.** A `<textarea>` defaults to `rows="2"`; it was never set.
- **The ghost suggestion rendered underneath the line numbers.** Both the textarea and the ghost overlay
  are now padded past the gutter column.
- **The gutter now numbers empty line slots too** — written lines bright (`#8fa0c8`), unwritten slots dim
  (`#39435f`). The dim ones are the honest "how much room is left before this starts scrolling" signal,
  and the column no longer looks half-drawn. An empty box reports **0 lines**, not 1.
### Added (tests)
- Structural guards for all four: `.tawrap` must not be flex, the gutter must be absolutely positioned
  and must not derive its height from the textarea, `rows="1"` must be explicit, and both the text and
  the ghost must clear the gutter.

## [1.5.115] - 2026-09-06
### Fixed
- **The lab's queued bubbles were invented, not copied — so the thing being judged was not the thing
  that ships.** They are now built exactly as production builds them (`app.js` ~11493 +
  `styles.css .ws-queued`): a bold **you** label, then the attached-image thumbnails, then the text,
  then the status line **last**. Real colours throughout — queued `#f59e0b` orange, queued-behind-deep-work
  `#f472b6` pink, interrupted `#172554`/`#3b5bbf` blue, discarded `#3a0d0d`/`#7f1d1d` red.
- **A queued message now shows its attached images**, as production does — they are still local blobs at
  that point and travel with the message when it finally sends.
- **Production's exact wording**, including the case that was missing entirely: several queued messages
  are merged into ONE prompt, so with more than one waiting the tag reads *"queued — will be merged with
  the others into one message once this turn finishes"* rather than implying they send separately.
### Added (tests)
- **A drift guard tying the lab's prompt-state colours to `styles.css`.** Each of the six production
  hexes must appear in **both** files, so the lab cannot quietly diverge from what ships — and if
  production changes a colour, the lab goes red instead of silently becoming a lie.
  Mutation-checked: altering one hex in the lab fails with *"the lab is missing the production colour
  #f59e0b for queued (orange)"*.

## [1.5.114] - 2026-09-06
### Fixed
- **The image strip is never hidden again.** It was collapse step 1, so at the moment you were writing
  the long prompt the images belong to, the evidence that you had attached them disappeared — an
  attached image became indistinguishable from a forgotten one. Removed from `COLLAPSE_STEPS` and added
  to the never-collapsible set (`imageStripVisible`), tested at every height and both toggle states.
  **Only inline metadata may collapse now**, which frees no row at all — the honest outcome: this footer
  contains no row that is safe to take away mid-compose.
- **Bookmark and share are now always visible, beside their P#/R# medallion** on the bubble's top edge —
  answers to the right of the R# pill, prompts to the left of the P# pill. Hover-to-reveal hid the one
  thing a bookmark exists to tell you (*which* answers are marked) and was unusable on touch.
- **The footer context readout shows both figures with thousand separators** — `93,016 / 1,000,000 tok`
  rather than `1000k`, which forced a mental conversion to compare it with the number beside it.
- **Bookmarks can be removed from the bookmark list.** Previously removal meant finding the answer and
  un-starring it, which requires that answer to still be loaded — impossible once it has been wrapped
  out. The list now has a ✕ per row, keeps its heading count, and says "No bookmarks left" instead of
  showing an empty box.
- **The wrap summary in the requested `R#a–R#b [n]` form had never actually been applied** (a silent
  patch failure from an earlier round — the popup still showed the old flat rows). It is in now, R
  before P, each in its tag colour, with `chars = r + p = total`.
- **The two popups shared a heading.** A stray title assignment had landed inside `openBm`, and
  `openWrap` had none — so opening Wrap after Bookmarks showed "★ Bookmarked answers". Each popup sets
  its own title, guarded by a test.

## [1.5.113] - 2026-09-06
### Fixed
- **The turn counter read `930/400` no matter which ceiling you picked** — `maxTurns` was never passed to
  `rollTriggers`, so it always compared against the engine default of 400.
- **The counters and the transcript were separate state and disagreed permanently.** `prompts`,
  `responses` and `turns` were independent fields, so "+6 turns" moved the transcript while the counters
  sat still. There is now ONE source of truth — `rounds` — and prompts/responses/turns/characters are
  **derived**, asserted by a test that fails if `S.prompts`, `S.responses` or `S.turns` ever reappear.
  - **Definitions, since they were ambiguous:** a **ROUND** is one prompt plus its answer; a **TURN** is a
    single row, prompt *or* answer. The engine counts rows, so **turns = 2 x rounds** — a 400-turn ceiling
    is 200 exchanges. The chip now says both: `412/1000 turns · 206 rounds`.
  - The transcript is now **windowed** like production: it renders the newest `renderCap` rounds with
    absolute numbering, so a conversation can be 500 rounds while only 60 are in the DOM.
- **Live / Held is now driven by the actual scroll position**, not a rail toggle: measured at the bottom
  edge of the transcript, repainted **alone** rather than via a full rebuild. A `render()` on scroll would
  reset `scrollTop`, snap you to the bottom and make Held unreachable — the indicator would destroy the
  state it reports. Clicking now only ever means "take me back to live", because Held is a *consequence*
  of scrolling, not a mode to pick. Guarded by a test that fails if a scroll handler calls `render()`.
- **The disconnected / reconnecting chips never rendered** — the patch that added them had silently
  failed to match, so the rail buttons toggled state nothing displayed.
### Added (lab)
- **The four prompt states as real bubbles**: **QUEUED** (orange, waiting on the current turn),
  **QUEUED BEHIND DEEP WORK** (pink, background agents still running), **NEVER ANSWERED** (blue, with
  working **▶ Resume** / **✕ Discard**) and **DISCARDED** (red, kept visible on purpose — a killed prompt
  is never silently deleted). Colours match production `.pc-queued` / `.pc-interrupted` / `.pc-discarded`.
- **A line-number gutter in its own column beside the type box**, scrolling in lockstep with it, plus a
  total-lines chip in the action row. At the 40% cap you cannot see the whole prompt, so the count is the
  only honest signal of how large it has become.
### Changed (tests)
- The render shim now **parses element ids out of the page markup** instead of a hardcoded list. The
  hardcoded list went stale the moment a control was added and produced a shim failure that looked
  exactly like a page bug.

## [1.5.112] - 2026-09-06
### Added
- **Live / Held now sits centred ON the Core/Footer seam**, straddling the border rather than living in
  a header corner. It reports whether the transcript is following the newest turn, so it belongs on the
  edge of the region it describes — at the point the eye already returns to between reading and typing.
  Clicking it toggles, and going back to Live scrolls to the newest turn. **Held** pulses; **Live** is
  steady. It hides when Core has vanished at the 100% toggle, since there is then no transcript to be
  live against.
  - **Anchored to the FOOTER, not to `.rg-core`** — deliberately. `.rg-core` is the scroll container, so
    an absolutely-positioned child of it would scroll away with the very content it describes. The
    footer is `position: relative` and does not scroll, and its top border *is* Core's bottom border.
### Fixed
- **The Live/Held marker had never actually rendered.** It was claimed as added in an earlier round;
  `S.live` and its rail toggle existed while **nothing drew it** — the fourth silently-failed patch in
  as many rounds. Now built fresh and covered by a test asserting both that it exists and that it hangs
  off the footer rather than the scrolling region. Mutation-checked: deleting the append turns the test
  red with "the Live/Held marker is missing entirely".

## [1.5.111] - 2026-09-06
### Fixed
- **The lab's whole footer disappeared.** `S.worktrees` was read by the new worktree picker but never
  defined — the patch that added the state field had silently aborted before writing, while the patch
  that added the *consumer* succeeded. `S.worktrees.forEach` threw inside `build()`, so the footer was
  never appended: the page rendered a header and a transcript and simply stopped, with the geometry
  readout blank. Third instance of the same root problem in as many rounds — **I could grep the file but
  I could not run it.**
### Added
- **`lib/chatShellLabRender.test.mjs` — a render smoke test that actually EXECUTES the lab.** It
  evaluates the page's real inline script against a minimal DOM shim and asserts the shell builds: all
  three regions present, the footer's seven controls present, and every state field the script reads is
  defined. It is not a browser and proves nothing about pixels, but *"the script throws halfway through
  building the UI"* is now unshippable.
  - **Verified by mutation**: reintroducing the exact missing-`S.worktrees` bug turns all three tests
    red, and removing it turns them green again. A guard that cannot fail is worthless, so it was made
    to fail on purpose before being trusted.

## [1.5.110] - 2026-09-06
### Fixed
- **The lab's Go button was never wired — and neither was the context medallion.** `doJump()` existed and
  was correct, and *nothing ever called it*. A string replacement had silently failed to match (the file
  held a literal glyph where the patch used an escape), so the input and button were still the original
  handler-less ones. Across several rounds I "verified" by checking that `doJump` existed — which proves
  nothing about whether anything invokes it. The same silent no-op had left the context medallion a
  static chip that looked clickable and did nothing.
  - **New guard: `lib/chatShellLab.test.mjs`.** Ten interactive controls must each have a handler
    attached, `doJump` must be *called* from at least three places, every turn bubble must carry the
    `data-turn` marker jump queries, and the outcome must be reported inline. The test found the
    medallion immediately. A control that renders but is wired to nothing looks identical to a broken
    feature *and* to a working one that is refusing — this makes that state unshippable.
- **Jump now reports its result inline and persistently**, beside the control that produced it, instead
  of only via a toast. An auto-dismissing toast is indistinguishable from nothing happening, which is
  exactly how a working control gets reported as broken.
### Added (lab)
- **Worktree picker** — was a dead `⑂ main` label. Now lists the available worktrees plus an explicit
  "＋ create a new worktree…".
- **Bookmark count on the star** — empty ☆ when there are none, filled **★ with the number** when there
  are, and clicking opens a list of bookmarked answers, each with a jump button.
- **Recall now responds**, stating what it would search and how many wrapped answers are in scope,
  rather than being an inert button.

## [1.5.109] - 2026-09-06
### Fixed
- **Jump appeared to do nothing.** The code was correct — the lab only held 8 turns, so `R#23` genuinely
  did not exist, and the failure message was too quiet to notice. Three fixes: the lab now starts with a
  realistic 60 turns; a miss states **the range that actually exists** (`R#1–R#60`) instead of the
  useless "not in the loaded window"; and a non-numeric entry now says it is not a turn number and
  points at Recall, rather than silently returning.
### Changed
- **Every ceiling keeps a permanent slot on the rollup bar.** Previously a far-away ceiling was removed
  entirely, so the bar changed shape when one became relevant. Now a far ceiling is dimmed and compact
  and simply **brightens in place** when it becomes the binding one — the layout never reflows.
### Added (lab)
- **Turn-ceiling selector (400 / 500 / 1000 / 2000)** plus a **"push turns near the ceiling"** button, so
  the near-ceiling state can be seen rather than imagined.
- **Connection simulation** — ok / disconnected–retrying / reconnecting — and a **history-load progress
  bar** with a one-click cold-load animation. The strip is in flow and zero-height when idle.
### Measured (answers to open questions)
- **The 25 MB ceiling is TEXT ONLY.** `bytes` is the UTF-8 length of `JSON.stringify(transcript)`, and
  images are written to disk with only their **paths** in the transcript — roughly 100 bytes each, not
  megabytes. So 25 MB is **6.2x** a 1M-token context window and **31x** a 200k one, and cannot bind
  first. Raising it would change nothing.
- **400 turns genuinely is low.** On a 1M window at ~6k chars/turn, context fills at ~667 turns, so a
  400-turn ceiling fires **before** context and wraps a conversation that had room left. 400 and 500
  both bind early; **1000 does not**. Recommendation: raise `ROLL_DEFAULTS.maxTurns` to **1000** —
  a one-line engine change, deliberately NOT made yet.

## [1.5.108] - 2026-09-06
### Changed
- **The rollup bar was showing ceilings that can never fire.** Measured against a real context window,
  the 25 MB byte ceiling is **6.2x further away on a 1M window and 31x on a 200k one** — it cannot bind
  first, so it was pure clutter. Ceilings are now filtered by *relevance*: shown only when nearest or
  close enough to overtake. `turns` therefore appears only where it genuinely can bind (a large window
  with short turns); `bytes` effectively never does. All three are still **computed**, so they stay
  checkable — hidden because irrelevant, not because we pretend they do not exist.
- **The context figure no longer appears twice.** The footer already carries it; the bar now shows the
  fill meter plus **what a wrap would actually take** — `would wrap R#1–R#179 [179] · P#1–P#98 [98]` —
  which is the question you are asking when you look at that bar.
- **The chat box offers Claude subscription models only.** OmniRoute is deliberately not selectable
  until it is verified end to end (`slotsFor().footer.omniRoute === false` in both workspaces, tested).
  A selectable route that might not work is worse than no route — you would find out mid-conversation.
### Fixed
- **Jump now works.** `R#35`, `r35`, `P#12` or a bare `35` (read as a response) scrolls that turn into
  view and flashes it so you can see where you landed. A turn that is not in the loaded window says so
  and points at Recall, instead of silently doing nothing.
- **Medallion parity.** Conversation medallions and header chips were different constructions
  (3px/14px vs 2px/11px), so the two workspaces' header rows sat at different heights. They are now one
  rule — same height, padding, radius, border and font — differing only in length. Core's identity
  medallion is built the same way and carries the ★, since it *is* the master conversation.

## [1.5.107] - 2026-09-06
### Fixed
- **The wrap bar implied a cause that does not exist.** It drove everything off context %. Read from
  `lib/conversationRoll.mjs`: the engine rolls when **`turns >= 400` OR `bytes >= 25 MB`** — context %
  is what the *model* is squeezed by (and what drives SDK compaction) but it **does not fire our roll**.
  All three ceilings are now shown with the **nearest one marked**, since that is the one that will
  actually trigger. New `rollTriggers()`, with the constants asserted against `ROLL_DEFAULTS`.
- **P#/R# tags now render exactly as production does** — the corner pill from `styles.css` `.ws-num`:
  R# violet on the LEFT of an answer, P# blue on the RIGHT of a prompt, overlapping the bubble edge.
  The lab had invented a different inline label.
- **Header height parity.** Pact's header was taller than Core's (conversation tabs vs a single identity
  chip), so switching workspaces shifted the whole layout. Both now reserve the same header row height.
### Added
- **Two themes, one structure.** Regions, sizes and behaviour are identical; only the palette changes.
  **Core = "Midnight Violet"** (deep near-black chrome, violet accent — the cockpit).
  **Pact = "Harbour Slate"** (visibly lighter slate surfaces, teal accent — the workshop).
  **The P#/R# tag colours are declared OUTSIDE both themes on purpose**: they are an addressing scheme,
  not decoration, so they must be learnable once and identical in both workspaces.
- **Wrap summary in the requested form**: `R#1–R#179 [179]` / `P#1–P#98 [98]`, characters as
  `1,086,080 + 362,560 = 1,448,640`, R before P, each in its own tag colour so the line is scannable
  without reading the labels. Plus what is kept verbatim (the last 40 turns) and the nearest ceiling.
- **Hover preview on image thumbnails** — a larger panel above the strip, keyboard-reachable via focus.

## [1.5.106] - 2026-09-06
### Fixed
- **The three regions were not visible without the debug outline — because the tone step ran the WRONG
  WAY.** The header was `#121a2e` against a core of `#101827`: the *chrome was lighter than the reading
  surface*, at a measured **1.03:1** — indistinguishable, so the shell read as one flat slab and the
  debug outline was doing all the work. Rebuilt as a deliberate material hierarchy:
  - **CORE is the lightest thing in the shell** — it holds the content, so it gets the light.
  - **HEADER and FOOTER are chrome and are clearly darker**, now **1.27:1** against the core.
  - Each seam is a hard line **plus a 1px inner highlight**, which is what actually makes an edge legible
    on a dark UI — a low-contrast border alone simply disappears.
  - Every dependent surface was re-tuned against the new base and **verified numerically**, not by eye:
    answers 1.12:1 and prompts 1.20:1 against the core, and the type box 1.16:1 against the footer (it
    was 1.03:1 — the same flat-slab mistake one level down) with an inset shade so it reads as a field.
- **The boundary-highlight tick now defaults OFF.** What you see is the shipping design, not a debug view
  of it. If the regions are not obvious with it off, the tone step is wrong and *that* is the bug — a
  debug outline must not be allowed to paper over it. With it on it also labels the regions.

## [1.5.105] - 2026-09-06
### Fixed
- **The model row vanished while typing a long prompt.** It was collapse step 1 — so the model, effort,
  fast-mode and context controls disappeared at exactly the moment a big prompt makes you want to
  confirm which model is about to receive it. Removed from `COLLAPSE_STEPS` entirely and added to the
  never-collapsible set (`modelBarVisible`) with Stop, Send and the expand toggle. Only rows carrying no
  control you need mid-compose may collapse now (image strip, inline metadata).
- **Scrollbars were inconsistent.** The transcript used the browser default while the type box had its
  own, so the two sat at different widths, colours and insets. One rule now covers every scrolling
  surface: thin, rounded, inset inside the rounded container with a transparent track, so it reads as
  part of the chat graphic instead of browser chrome bolted to the edge. Firefox matched via
  `scrollbar-width`/`scrollbar-color`.
- **The rollup metrics were cryptic.** `P 138 · R 219 · 🖼 12 / 4,272,000 chars` now reads
  **`138 prompts · 219 answers · 12 images · 4.3M characters`** — these are the counts that make a
  conversation heavy, so they must read as counts, not codes.
### Added (lab)
- **Live / Held marker** in the header — whether the view is following the newest turn or holding your
  scroll position, with a rail toggle to see both states.
- **Bookmark + share on every answer** (hover, keyboard-reachable), plus a bookmark button with a live
  count in the footer action row. Bookmarks are what make a long conversation navigable, so they belong
  on the turn itself, not only in a toolbar elsewhere.

## [1.5.104] - 2026-09-06
### Fixed
- **The expand toggle disappeared exactly when you needed it.** It lived in the model row, which is
  collapse step 1 — so a long prompt collapsed the row and took the control for un-collapsing it with
  it. Moved into the never-collapsing action row and added to the invariant set alongside Stop/Send
  (`expandVisible`), with a test across every state. General rule now recorded: **anything needed to
  ESCAPE a state must not be hidden BY that state.**
### Added (lab)
- **The context medallion opens a real breakdown** — per-category tokens summed so the parts account
  for 100.0% of what is used, with free space listed as its own row rather than folded in.
- **The one-line advice text is replaced by a ROLLUP BAR** carrying the ceilings that actually drive a
  wrap: a fill meter, `used / ceiling · %`, prompt count, response count, image count, total characters,
  a wraps-so-far chip, an **auto-wrap tick (on by default)** and a **Wrap now** button.
- **Manual wrap is refused while the conversation is light** (<60% of ceiling) and the tooltip explains
  *why* — wrapping discards a warm prompt cache for no gain — rather than just being dead. Automatic
  wrap fires at 85%.
- **Wrap preview popup**: states exactly what is being wrapped (context tokens, prompts, responses,
  images, characters in prompts, characters in responses) **before** you commit, and says plainly that
  nothing is deleted and numbering CONTINUES (`next is P#139 / R#220`).
- Context-fill slider so the whole wrap flow can be driven from empty to full.
### Verified
- **A wrap does not renumber anything.** Checked against the engine, not assumed: `workspace.mjs` only
  advances `_rolledThrough` and never splices the transcript, and turn numbers are derived from the
  whole array — so R#219 stays R#219. The wrap is virtual; the conversation just continues.

## [1.5.103] - 2026-09-06
### Fixed
- **Chat Shell Lab: overlapping text in the type box.** Two independent bugs in the same spot.
  1. **Ghost suggestion vs. placeholder.** The ghost overlay is absolutely positioned on top of the
     textarea, so on an empty box the browser's own `placeholder` rendered *underneath it* and the two
     strings overlapped into unreadable mush ("Message the agent…" + "Continue with the next item…").
     Only one may show at a time; the ghost is the more useful, so it wins and the placeholder is
     suspended (and restored the moment the ghost goes away).
  2. **`--gone` styled nothing on inline elements.** It was only ever *defined* for `.rg-core` and
     `.frow`, but JS applies it to chips and spans too (`#f-modelchip2`, `#f-imgchip`, `#f-meta`). So
     "hide this chip" was a silent no-op, and the collapsed-state stand-in chips (`Opus 4.5`, `🖼 0`)
     showed permanently *next to the very rows they stand in for*. Now one global `.--gone` rule.

## [1.5.102] - 2026-09-06
### Fixed
- **Chat Shell Lab: the footer was clipped at 100%, cutting off the Stop/Send row.** Root cause was in
  the layout module, not the rendering: `COLLAPSE_STEPS` carried **hardcoded** `frees` values
  (34/30/26 px) while the renderer only hid *inline spans*, which free almost no row height. The module
  therefore granted the type box ~90 px it never received, the footer overflowed the shell, and its
  bottom row was cut off. Steps are now **measured by the caller and passed in**; the fallback table
  declares `0` rather than a plausible-looking guess. Two guards added: `freed` can never exceed the
  footer chrome that actually exists (reported as `freedOverPromised`), and the footer can never be
  taller than the space beneath the header. Both are asserted against a deliberately lying caller.
- **"At 100% Core vanishes" did not actually vanish** — it left `minTypeH` of Core on screen. The
  percentage caps how much the type box may **grow** (how much of Core it takes), not the box's total
  height; the two differ by exactly the box's resting height.
- **The shell-height slider capped at 900 px**, so on a tall screen "max" left dead space below the
  shell. It now tracks the real available stage height, with a **Fit** toggle on by default.
### Changed (lab)
- **Context readout states its ceiling**: `93,016 / 1000k tok · 9%` instead of a bare percentage that
  never said *of what*.
- **A real model selector** in the footer (plus effort and fast-mode), not a static chip.
- **Auto-continue no longer eats a row.** It moved into the same bordered rectangle as Stop and Send,
  with its tick box and round counter, so the whole send cluster reads as one control.
- **The continuation-line row is gone.** The suggested next prompt is now **ghost text inside the type
  box, Tab to accept** — reclaiming a row and putting the suggestion where you would type it.

## [1.5.101] - 2026-09-05
### Added
- **Chat Shell Lab — `/chat-shell-lab.html`.** A mockup page for agreeing the unified
  Header/Core/Footer chat shape **before any production box is edited**. Controls for workspace
  (Core vs Pact), the 40%→100% toggle, shell height, prompt length, mock conversations/turns, running
  agents, reconnect chip, cue strip, image strip and the per-repository history popup, plus a live
  geometry readout. It runs the **real** `dashboard/public/chat-shell.js`, so the shape approved in the
  lab is literally the code that will ship — not a lookalike that drifts.
- **`dashboard/public/chat-shell.js`** — the pure layout maths (no DOM), with `lib/chatShell.test.mjs`
  (12 tests). Percentages are of **CORE's height**, fixing the two divergent rules production has today
  (Core capped the type box at 40% of the *viewport*; Pact at 80% of the *container*).
  - Collapse order is data, not luck: model bar → continuation line → metadata → attach.
    **Stop and Send are not collapsible slots at all** — the invariant is asserted across every state.
  - Hysteresis so typing on a boundary cannot flicker the footer. Writing the test caught a real
    inversion: the release threshold was computed from the *post*-collapse cap, which put it **above**
    the engage threshold — worse than no hysteresis.
### Fixed
- **Auto-continue was rendered twice.** Every desktop branch drew a lead span reading "🔁 Auto-continue"
  / "🔁 Auto-continue on" and *then* a checkbox whose own label said "Auto-continue" again — so the bar
  read "🔁 Auto-continue on … ☐ Auto-continue (4/10)". The checkbox now shows only the round counter
  when a lead span is present, and keeps its full wording when it stands alone (mobile).

## [1.5.100] - 2026-09-05
### Changed
- **Models are now named the way a human names them — "Opus 4.5", not `opus-4-5-20250929`.** 1.5.98
  fixed the selector hiding the model behind "Default"/"Opus", but replaced it with the raw wire id,
  which is a coordinate, not a name. New `parseModelId()` decodes it properly:
  `claude-opus-4-5-20250929` → family `opus`, version `4.5`, **build `20250929`** → **"Opus 4.5"**,
  matching what Claude Code's own model picker shows.
  - The 8-digit tail is the model's **build/snapshot date**. It says *which build* of that version you
    are on, so it belongs in the tooltip ("Build 2025-09-29 — which build of Opus 4.5 this is."),
    not in a label you have to decode at a glance.
  - Both id orders Anthropic has shipped are handled: modern `claude-opus-4-5-…` (family first) and
    legacy `claude-3-5-sonnet-…` (version first) both yield "Opus 4.5" / "Sonnet 3.5".
  - **Alias rows name themselves AND what they are**: "Opus 4.5 (opus)", "Sonnet 4.5 (default)".
  - **Non-Anthropic rows keep the catalogue's curated name** — "Auto · best coding" beats a derived
    "best-coding". Only Anthropic's own family-version ids are ours to parse; inventing a version for
    a third-party id would be a fabrication.
  - The model-switch prompt-cache warning now reads "Opus 4.5 → Opus 5" instead of two wire ids.

## [1.5.99] - 2026-09-05
### Fixed
- **The control app's DMP Start/Stop buttons could never have worked — root-caused at two layers.**
  Surfaced by the DMP agent bouncing a live complaint back to our side.
  1. `lib/dmpControlPlane.mjs` is **dead code**: complete, documented, unit-tested, and imported by
     nothing but its own test. No server route, no UI, no `control/cli.mjs` verb.
  2. Even once wired, systemd would have refused it — `control/polkit/49-claudstermind.rules`
     allowlisted only the three Claudstermind units and **no DMP units at all**. Now allowlists
     `dmp-main` / `dmp-tunnel` / `dmp-snapshot.service` / `dmp-snapshot.timer` (`dmp-remote.service`
     deliberately excluded: it lives on the VPS and cannot be systemctl'd from this box).
     ⚠ **Needs re-installing to take effect** — it is a repo file, not a live one:
     `sudo cp control/polkit/49-claudstermind.rules /etc/polkit-1/rules.d/ && sudo systemctl restart polkit`
  Layer 1 (the wiring) is roadmap item 3.4 and is not done yet. This is the "tested module that was
  never mounted" class: a green suite proves a module works, never that anything calls it.
### Changed
- **Renamed `dmpControlPlane.DMP_MAIN_URL` → `DMP_MAIN_LOCAL_URL`.** Ours is a *loopback probe target*
  (`http://127.0.0.1:4002`) and has nothing to do with the `DMP_MAIN_URL` env var from the rejected
  http-proxy design — which the DMP agent has now confirmed does not exist on their side (zero hits in
  any `.mjs`). Two different things sharing one name is a large part of why a settled architecture
  decision looked unsettled for weeks.

## [1.5.98] - 2026-09-05
### Added
- **The model selector now names the EXACT model you are running.** The SDK's `ModelInfo` has always
  carried `resolvedModel` ("canonical wire model id this row's `value` resolves to") and we were
  **dropping it on the floor** in `modelOptionGroups`. So the picker showed "Default", "Opus",
  sometimes "(recommended)" — none of which tell you which build you are reasoning with and being
  billed for. New sentinel-marked MODEL IDENTITY helpers (`lib/modelIdentity.test.mjs`, 7 tests):
  - No option can render a bare alias any more: **"Opus — opus-4-5-20250929"**, **"Default
    (recommended) — sonnet-4-5-20250929"**. Hovering any option shows the full wire id, how it was
    selected, and the SDK's own description.
  - An alias the engine could **not** resolve renders **"— exact model unknown"** rather than
    silently implying the family name is the answer.
  - The date suffix is deliberately **kept** (unlike `prettyModel`): it is the only thing that
    distinguishes two builds of the same version, and it was exactly what was being hidden.
- **Core panes now have a resolved-model readout at all.** Core had a selector saying "Opus" and
  *nothing* saying which Opus; Pact had a readout but it stripped the date. Both now show the exact
  build next to the picker, with an honest muted-italic "model unreported" state that cannot be
  misread as a model name.
- **Switching model mid-conversation now warns about the prompt-cache cost.** The provider's cache is
  keyed to the model, so a switch means the whole conversation is re-read at the new model's input
  rate on the next turn. Claude's own CLI says this; we said nothing, so a switch looked free. The
  warning names both builds and the token volume, and states plainly that **the switch still applies**.
### Changed
- `modelOptionGroups` options now carry `title` and `exact` alongside `value`/`label`; the four
  grouping tests were updated to compare grouping fields and let `modelIdentity` own label wording.

## [1.5.97] - 2026-09-05
### Fixed
- **"parts.filter is not a function" — a red error that KILLED THE WHOLE TURN.** A message's
  `content` is either a plain string OR an array of blocks; the Messages API allows both and which
  one arrives varies by model and by turn. `toEvent()` did `(msg.message?.content) || []`, and a
  non-empty string is **truthy**, so it sailed past the `|| []` guard straight into `.filter` and
  threw. Because `toEvent()` runs *inside* the `for await` stream loop, the throw escaped to the
  catch, set status `"error"` and ended the turn. Normalised once in a new `contentBlocks()` helper
  (a string becomes one synthetic text block, which is what the API means by it; anything else
  degrades to `[]`). Both the assistant and user paths had the identical bug.
  `toolResultText()` already handled the string case — `toEvent()` never got the same treatment.
### Added
- **A translator hiccup can no longer destroy a live turn.** `toEvent()` is now called inside a
  per-message guard: an unexpected message shape is skipped and surfaced as a new non-fatal
  `kind: "warning"` event, and the turn keeps streaming. Rendered in both Core and Pact (worded
  "— the turn continued." so it does not read as a failure) rather than silently dropped, because a
  quiet skip would trade a loud bug for an invisible one.

## [1.5.96] - 2026-09-05
### Fixed
- **Two unhandled promise rejections on session respawn/stop** (`ProcessTransport is not ready for
  writing`, seen 4× in one afternoon in the journal). `try { q.interrupt(); } catch {}` catches
  nothing — `interrupt()` is **async**, so a bare try/catch only traps a *synchronous* throw. During
  a roll the transport is already down (the normal case — we just closed the stream), so it rejects,
  escapes, and becomes an `unhandledRejection`; only sessiond's keep-alive net kept the engine up.
  The second occurrence, in `stop()`, was found by the regression test, not by inspection.

## [1.5.95] - 2026-09-05
### Added
- **Exocortex Phase 2 — the context viewer, threshold indicators, jump-to-#N, agents panel and recall
  cue are now actually in the UI** (Core + Pact, desktop + mobile). Five pure, separately-tested modules
  (`contextPopover`, `thresholdIndicator`, `transcriptWindow`, `scrollCache`, `agentsPanel`, `recallCue`
  — 231 tests between them) mounted behind one shared bar.
  - **Jump to any turn #N in a huge conversation, without deleting anything.** Sends `aroundTurn` AND
    `around` together (the contract makes that unambiguous): a current engine answers in one exact hop,
    an older one still converges via interpolate-then-bisect. Already-on-screen and cached-band jumps
    cost ZERO requests. Windows are cached in a byte-bounded LRU (not entry-bounded — a band is 1..501
    rows and a row is 40B..200KB, so an entry cap bounds nothing).
  - **Context breakdown popover.** "Unavailable" renders as explicitly NOT "0% used". Percentages are
    summed from integer tenths so the slices genuinely account for 100.0%.
  - **Threshold indicators with actionable advice**, not just a number — the tier tells you what to do
    (roll / new chat / compact) and renders real buttons for the actions that exist. Anything inferred
    is prefixed "Possibly:", tagged as a guess and dashed-bordered, because the SDK gives NO live
    compaction signal — only a post-hoc one. One timer from `nextIndicatorDeadline`; no polling.
  - **Background agents panel** — the fix for "you said agents were working and I had no way to tell".
    "No fleet data" and "the live set is empty" render DIFFERENTLY. A stalled agent is called out
    explicitly, labelled as a heuristic.
  - **Recall cue** with provenance (absolute turn # + segment). A miss says "Nothing matched" and why;
    an image that can't be located says so instead of offering a link that 404s.
  - The client bundle (`dashboard/public/exocortex.js`) is GENERATED from the `lib/` sources by
    `exocortex.gen.mjs`, with a drift test that fails with the exact regenerate command — so the
    browser copy can never silently diverge from the tested modules.
### Fixed
- **Pact PDF export produced only the first page.** Root cause was CSS clipping a fully-populated DOM,
  NOT editor virtualization: `body.ws-full { height:100vh; overflow:hidden }` (set for the Pact view)
  plus `html { overflow-x:hidden }` — which blocks overflow propagating to the viewport and turns that
  into a hard clip — made the body a ONE-PAGE-TALL clipping box at print time, so nothing past page 1
  was ever laid out. Measured in real headless Chromium: a 400-line file went 1 page -> 8 pages, a
  300-line .md 1 -> 9. The code print also now renders on white paper with a darkened same-hue palette,
  because it used to rely on the dark theme background for contrast — unprintable with "Background
  graphics" off, which is the default. Page density improved 42 -> 50 lines.
- **The cold-load cue could stick ON forever.** If a cold load ended without producing output, the only
  event that would ever arrive was `{status:"ended"}` — and it was being filtered out. Terminal events
  now flush the cue with `ok:false`.
- **`sessionOpen` ignored its `full` argument** — found by converting `capTranscript` to an options
  object, which forced every call site to be re-examined.
- **Two long-standing "pre-existing, unrelated" test failures were real defects.** The Pact static
  highlighter coloured diff lines with the WRONG families (a v1.4.55 fix had been applied only to the
  generated file, never its generator, so any regenerate silently reverted it — now fixed in the
  GENERATOR); and the relay restart-trigger test was environment-dependent, building its bridge against
  the real repo tree so a cold snapshot blocked the event loop for a measured 3688ms past a 3000ms
  deadline. No assertion was weakened — one was strengthened.
### Changed
- **`recall` events carry a machine-readable `reason`** (`not-found`/`no-archive`/`refused`/
  `internal-error`). Previously a miss was distinguishable only by string-matching English messages.
- **`panel.agents[]` carries `startedAt`**, so a reconnecting client can show a trustworthy elapsed
  clock instead of a browser-local timer that resets on reload.
- **BREAKING (deliberate): `elapsedMs` is `null`, not `0`, when unknown.** `0` was emitted for both
  "no startedAt" and "no now"; a truly 0ms-old agent is unobservable, so a frozen "0s" forever was
  exactly what made the fleet look dead.
- `promptTotal`/`responseTotal` on every window mode; `windowEnd` documented as EXCLUSIVE and locked by
  a test; `clamped` reported rather than inferred; roll-retention promoted to a stated GUARANTEE with a
  test that fails if a roll ever starts splicing the transcript (jump-to-#N depends on it).

## [1.5.94] - 2026-09-05
### Added
- **`docs/work/agentic-chat-engine/CONTRACT.md` — the FROZEN server contract** the five parallel Phase-2
  client tasks build against (roadmap 2.0 item 1.4). Exact key names, exact types, concrete JSON for every
  event and control action they consume: the `contextUsage` breakdown, the background-agents panel, each
  indicator state, the `around` window, and `recall`. Each item is marked **GUARANTEED** (shipped, tested,
  additive-changes-only) or **PARTIAL**, and the two known holes are stated up front rather than left to be
  discovered mid-task: there is **no agent-side recall tool**, and context usage is **poll-only** (no push).
  It also records, with the evidence, that the `⟳ Compacting context…` indicator has no live server signal —
  the SDK only emits a *boundary* after the fact — so a client must not present a local threshold heuristic
  as server truth.
### Fixed
- **Roadmap item 4.7, the suspected `deepwork` deadlock: investigated, NOT REAL, and now written down so it
  stops being re-litigated.** Post-`result` events genuinely do occur — that is exactly why the branch
  exists — but `deepwork` is not terminal: the query loop has only four exits and every one rewrites
  `status` (`result`→idle, generator ends→ended, generator throws→error, respawn→thinking), while
  `interrupt()` explicitly accepts deepwork and `_stop` force-idles after its 6s race. All six paths are now
  locked down by the `4.7:` tests in `lib/claudeSession.test.mjs`, and the verdict is recorded at the branch
  itself. What remains is a genuinely **hung SDK turn**, where reporting busy is the honest answer and
  `_stop`'s timeout is the existing remedy. **No silence-based self-heal was added, deliberately**: it would
  have to fire on silence, legitimate deep work is silent for minutes, and it would therefore un-busy live
  sessions and let a prompt interleave into a running turn — precisely what the single-writer turn lock
  exists to prevent.
- **`contextUsage` now carries `contextBreakdown` on EVERY path**, including the no-live-session answer,
  where it is the zeroed `ok: false` shape. A missing key was indistinguishable at the client from a zeroed
  one, i.e. "unavailable" rendered as "0% of the window used".

## [1.5.93] - 2026-09-05
### Added
- **The `recall` control action** (roadmap 2.0 item 1.3 / T2.5) — read a turn that has rolled off the
  active window back out of the archive, by absolute `P#`/`R#` ("what did you say at #1237") or by
  substring query. The lookup logic already existed in `lib/conversationArchive.mjs`; the action that
  reaches it did not.
  - Per the locked design decision, recall is **visible, not silent magic**: a `lookingUp` event turns
    the "🔍 Looking up historical turns…" cue ON before the disk scan and the terminal `recall` event
    turns it OFF — always exactly one of each, including on the not-found and unknown-conversation
    paths, so the cue can never be left stuck on. A call with neither a number nor a query is refused
    outright and emits no cue at all.
  - Every hit carries `workspaceId` alongside its image refs, which is exactly what the existing image
    route needs to actually render a recalled screenshot.
  - Recall resolves the archive for a conversation that is **no longer live** (the common case — you are
    asking about something you rolled off long ago), via the store, falling back to the session key
    itself when only the archive survives.
### Fixed
- **The `around` jump action is now covered end-to-end.** It was built but never exercised past
  `conversationWindow`'s own unit tests: a `control open`/`resync` with `around: N` on a 1200-row saved
  conversation returns the 501-row band `[N-250, N+250]` with `windowStart`/`windowEnd`, `truncated`,
  and the absolute `promptOffset`/`responseOffset` the client needs to label the band `P176…`. This is
  the server half of jump-to-#N.

## [1.5.92] - 2026-09-05
### Added
- **Background-agent telemetry is now actually wired** (roadmap 2.0 item 1.2 / T2.3). `lib/backgroundTasks.mjs`
  and its tests already existed and were sound; nothing consumed them. Now:
  - `ClaudeSession` keeps a reduced `backgroundState` and exposes `backgroundPanel()` →
    `{ count, running, done, agents:[{ id, label, description, elapsedMs, tokens, status }], totalTokens }`.
  - Every `background` / `taskStarted` / `taskDone` event carries that model as `panel`, and
    `sessionSummary` carries it as `backgroundPanel` — so a client that RECONNECTS gets the fleet
    state without having to replay events it already missed. That reconnect gap is the literal
    complaint ("you said work was happening in the background and I couldn't tell").
  - `session.background` stays the RAW array and `event.tasks` stays the raw list: additive on
    purpose, because both current renderers index them as arrays.
  - The SDK's task shape is richer than the three fields `toEvent` was keeping. `subagentType`,
    `workflowName` and the settle-time `tokens` are now read defensively (several spellings, neutral
    defaults when absent) — that is what turns "something is running" into "which agent, how long,
    how many tokens".
  - `reduceBackground` now accepts a `startedAt` riding on a task in the authoritative
    `background_tasks_changed` set. An agent first *seen* there rather than via `task_started`
    otherwise rendered with elapsed 0 forever. A known start time always wins, so a REPLACE of the
    same set never restarts the clock.

## [1.5.91] - 2026-09-05
### Fixed
- **The conversation ARCHIVE the auto-roll writes was not addressable, and was one row-order
  coincidence away from duplicating a whole conversation.** Roadmap 2.0 item 1.1 (T2.1). The task as
  written ("wire `imageStore` into the transcript persist path") was misscoped and is now closed as
  **not needed**: the store has externalized images since `saveImage()` existed — verified on the live
  install, where `Claudstermind@main` is 55 MB of `images/` blobs against 4.1 MB of JSONL text, with
  **zero** inline base64 image blocks in any transcript. `lib/imageStore.mjs` is a second, unused
  implementation of that same job. The real gaps were in the ROLL path around it:
  - **Chained segments all claimed `P1..`/`R1..`.** `_maybeRoll` passed no `promptOffset`/
    `responseOffset`, so segment 2's index range overlapped segment 1's — and `recallByNumber` takes the
    FIRST entry whose range contains the number, so recalling a late turn silently answered with an
    early one. The offsets now chain, and are re-seeded from the on-disk index, so they also survive a
    process restart (which previously restarted numbering at `seg1`/`P1` and **overwrote** the existing
    segment file).
  - **An archived turn's images could not be resolved.** An image reference is `images/<hash>.<ext>`
    *relative to the workspace dir*; the archive recorded no workspace, so a recalled turn had a path
    and nothing to hang it off. Every index entry and every recall hit now carries `workspaceId` (and
    the image refs themselves), which is exactly what the existing image route needs.
  - **`_segments` was enumerated as a conversation.** `workspaceStore.eachSession` treats every
    top-level directory as a workspace and derives its id from `transcript[0].workspaceId` — and
    archived rows keep their original stamp. On the live install 6204 of 6206 archived rows carry it;
    only the first row happening to lack one kept the whole rolled-off head from being merged straight
    back into the pane by `readWorkspace`. `_segments`/`_images` are now skipped by exact name (a real
    workspace slug may legitimately start with `_`, e.g. the repo `_Archive/…`).
  - **One-time backfill on load** — `migrateLegacyRootSegments()` relocates an archive an earlier build
    wrote to the transcript ROOT into its owning workspace dir (recovering the owner from the rows' own
    stamp), rewriting the index and leaving anything it cannot attribute untouched. Idempotent. This is
    what makes the 6206-row head already on disk recallable instead of orphaned.
  - `lib/workspace.mjs` imported `readdirSync` but not **`statSync`**, which `_sdkSessionBytes` calls —
    so the ReferenceError was swallowed by its own guard, the function always returned 0, and the
    big-conversation cold-load cue (`loadingHistory`) could never fire at all.
  - **`control models: empty with no live session…`** — one of the three long-standing failures, and an
    environment leak, not a product bug: with `OMNIROUTE_KEY` set (as it is on the dev box) `_models`
    merges a live gateway fetch and answers asynchronously, so the test's synchronous assertion saw
    nothing. The test now pins the Claude-only lane and restores the variable.

## [1.5.90] - 2026-09-05
### Fixed
- **Two of the three long-standing "pre-existing / unrelated" test failures — root-caused, both real,
  both fixed at the source rather than waved through** (roadmap 2.0 item 4.2). Neither test was stale:
  each was catching something true.
  - **The static `<pre>` Pact highlighter had silently regressed to the OLD colour bands** (deleted diff
    lines coloured differently from the editable CodeMirror view). 1.4.55 fixed exactly this by routing
    `pactHighlight()` through the wrapped global `pactClassifyWord` — and the 1.5.84 checkpoint,
    which regenerated `dashboard/public/pact-highlight.js` from `packages/stoicsyntax-pact`, quietly
    reverted it, because the fix lived only in the GENERATED file and never in the generator. The proof
    was a bare `pactHighlight("URH_ScanAll") === "URH_ScanAll"` — no `<span>` at all, since the package's
    band table has never known `URH_`, `URCx_`, `CT_`, `UEV_IMC` or `A_`/`C_` → RECIPE. The routing now
    lives in `build-vendor.mjs`'s browser shim, so a regenerate reproduces it instead of erasing it. The
    package's tokenizer stays pure and framework-agnostic; word tokens render through the (possibly
    wrapped) global, everything else keeps the tokenizer's own type — with no wrapper loaded the output
    is byte-identical to `toHtml()`.
  - **The relay↔bridge restart-tunnel integration test was snapshotting THIS repo.** It called
    `createBridge()` without `paths`, so the bridge defaulted to the real working tree; because that test
    runs the bridge in the same process as the relay (in production it is a separate machine), the first
    cold snapshot blocked the event loop for a measured ~3.7s. `waitFor`'s wall-clock 3s deadline expired
    *while the loop was blocked* — one single poll got in — so `localConnected` was asserted false even
    though the bridge had connected (the bridge's own "connected — pushing snapshot" log proved it). The
    two restart tests now point the bridge at a scratch workspace exactly as the first tunnel test always
    has. No assertion was weakened: the sibling pre-flight-refusal test, which silently swallowed the same
    timeout, now *asserts* the connection too, and the file dropped from 5.8s to 0.9s.

## [1.5.87] - 2026-09-05
### Fixed
- **Pact auto-continue: ticking the box did not reliably continue turns.** Fifth report, fourth set of
  patches (1.5.47 / 1.5.48 / 1.5.49 / 1.5.80) — because every previous pass added a gate instead of fixing
  the shape. The decision "should the loop send the next prompt now?" was spread across two places that
  checked *different* conditions: the renderer (`pactChatUpdateSuggest`) and the countdown tick inside
  `pactAutoStart`. Four concrete failures fell out of that split, all now fixed at the root:
  - **A hard crash that killed the whole chat.** The tick treated `_suggestDismissed` as a stop condition;
    the renderer did not. So pressing **✕** on the suggestion while Auto was on produced
    renderer → arm → tick → stop → renderer → … without bound: `RangeError: Maximum call stack size
    exceeded`, thrown out of `pactChatPaint` — i.e. out of *every* repaint, on every subsequent stream
    event. Reproduced in a harness before touching anything. Dismissing the chip now cannot gate the loop
    at all, which is what the ✕'s own tooltip has always said it does.
  - **The countdown could restart forever and never reach zero.** The 6-second deadline was re-minted by
    whoever re-armed last. A turn fires dozens of repaints and the ~4s self-heal resync can momentarily
    flip the tab busy, so any flicker faster than the window reset it. A live deadline is now *kept* across
    re-evaluation and cleared only when a round actually starts.
  - **Two silent stops.** (a) Any text in the compose box hid the *entire* bar — so a leftover draft, or the
    text the failed-send path itself puts back in the box, made Auto-continue vanish with no state and no
    explanation. Worse, `t.draft` persists across reloads, so the loop stayed dead after a restart, and a
    single offline blip during an auto-send was enough to trigger it. (b) Reaching the rolling ceiling
    stopped the loop with the checkbox still ticked and only a small `(10/10)` as the cue — and the count
    persists, so a reload came back permanently dead. Both now *pause visibly*, with the reason on screen,
    and an auto-continue send that fails no longer refills the compose box.
  - **The countdown outlived its tab.** Switching tabs only ever stopped the tab that was passed in, so the
    previous tab's interval kept running — against the new tab's compose box and writing into the new tab's
    countdown element.
### Changed
- **Auto-continue is now a state machine, not a chain of patches.** One pure decider
  (`pactAutoDecide`) is the only thing that decides whether the loop runs and, when it doesn't, *why not*;
  one imperative shell (`pactAutoEnsure`) owns the single interval and fires the send; the renderer draws
  from the same decision object. Calls go one way only — renderer → ensure → decide, never back — so the
  ping-pong that produced the stack overflow is structurally impossible rather than patched out.
- **The loop is self-correcting.** `pactAutoEnsure` is idempotent (it derives everything from current
  state), so it is also run from the existing ~4s self-heal heartbeat. Every past auto-continue bug was a
  re-arm that some code path forgot to do; a missed one now costs ≤4 seconds instead of stranding the
  sweep. Typing in — or clearing — the compose box also re-evaluates it immediately, since a keystroke
  repaints nothing else. A deadline that expired while the tab was backgrounded (throttled timers, slept
  phone) fires on wake instead of sitting at "sending in 0s".
- **The suppression reason is always shown.** "a round is running…", "paused at 10/10 rounds — ▷ Continue
  grants the next 10", "paused — send or clear your message to resume". An autonomous loop that has stopped
  must say so; every version of this feature so far stopped silently, which is the entire reason it kept
  reading as broken.
### Added
- `lib/pactAutoContinue.test.mjs` — 15 tests over the newly extracted pure helper (sentinel-sliced from
  `dashboard/public/app.js`, same pattern as `lib/coldLoadStatus.test.mjs`). The feature had **zero**
  coverage across four fix attempts. Includes a named regression test for each stuck state above, plus two
  structural guards that fail if the renderer edge is ever re-added or the dismissed flag ever re-enters
  the arming decision.
### Notes
- Suite: 1034 tests, 1031 pass, **the same 3 pre-existing failures** (static diff highlighter,
  control-models catalog cache, tunnel restart-trigger) — none touch Pact chat. Baseline before this
  change was 1019/1016/3; this adds 15 tests, all green, and no new failures.

## [1.5.86] - 2026-09-05
### Added
- **OmniRoute model test bench (Admin → Model routing).** 1.5.84 fixed a catalog bug that had been silently
  dropping Cursor (~220 models) and Kimi entirely — which meant the models you most wanted to test weren't
  in any list to test. This is the tool that actually tests them. Two modes over one server primitive:
  - **Manual** — pick any exposed model (Auto combos, per-provider groups, or Anthropic direct), fire one
    prompt, see the raw reply or the **raw provider error, verbatim** (`402 insufficient credits`,
    `model not found`, a timeout…). A failure that produced partial text before dying shows both — that's a
    different diagnosis from one that produced none.
  - **Sweep** — the same prompt at every model in scope (all, one provider, or just the combos), with a
    live pass/fail table streamed row by row over SSE, a progress bar, a failures-only filter, and a
    "Copy report" TSV dump. Stoppable mid-run; models already in flight still finish and still report.
  - Concurrency is **bounded** (default 3, hard-capped at 8 server-side): a 200-model sweep must not hit
    every connected provider at once. Only one sweep can run process-wide; a second start is refused.
  - **Every test spawns a BRAND-NEW session pinned to the model under test.** Switching a live session's
    model does not re-route the provider — the base URL and auth token are fixed at spawn
    (`lib/claudeSession.mjs`) — so a bench that reused a session would report on the wrong provider
    entirely. Test sessions are never registered, never resumed, deny all tool use, and are torn down the
    moment they settle or time out.
  - New: `WorkspaceManager#testModel` + `#modelCatalogSnapshot` (`lib/workspace.mjs`); `runModelSweep` /
    `summarizeSweepRow` / `createSweepRun` (`lib/modelSweep.mjs`, 20 tests); endpoints `/api/omni/models`,
    `/api/omni/test`, `/api/omni/sweep` (GET snapshot, POST start), `/api/omni/sweep/stop`,
    `/api/omni/sweep/stream`; `viewModelTest()` in the client. Local-dashboard only — the bench needs this
    machine's Claude token and the loopback OmniRoute gateway, so the relay answers a plain 404 for it.
### Changed
- **The Master (prime) Pact conversation is now pinned FIRST in the tab bar** — desktop strip and the mobile
  "Conversations" sheet alike — no matter when it was created or promoted. This is a render-only reorder
  (`pactTabsDisplayOrder`, `lib/pactTabsDisplayOrder.test.mjs`): `PACT_CHAT.tabs` itself stays in creation
  order, because that array's order is what `pactChatCloseTab` falls back to when deciding which tab becomes
  active after a close — reordering it in place would silently change close behaviour. The sort is stable, so
  every other conversation keeps its relative position.

## [1.5.84] - 2026-09-05
### Fixed
- **OmniRoute was silently dropping entire connected accounts from the model catalog.** `keepOmniId` (added
  when OmniRoute first shipped) only ever allowed through the curated `auto/*` combos, `cc/claude-*`, and
  `groq/*` — despite the file's own header comment listing 5 connected accounts (Claude/Cursor/Groq/Kimi/
  OpenRouter). Cursor (reported: ~220 models exposed) and Kimi had **no branch at all** and were dropped
  entirely; OpenRouter's `:free` tail was dropped on purpose. Now every connected account's individual
  models pass through — this is what made "does OmniRoute actually work for other models?" untestable:
  the models in question weren't in the list to test. Raised the live-catalog fetch cap 200 → 500 to fit
  a single account's full catalog. Regression-tested (`lib/omniRoute.test.mjs`, extended).
### Changed
- **Model selector: no more ambiguous "Default" entry, and OmniRoute no longer floods the default view.**
  Both the Core desktop selector and the shared mobile/Pact-desktop selector:
  - With no explicit pick, the dropdown now shows/selects the REAL model actually running (resolved by id
    against the live catalog), instead of a synthetic `Default` / `Default · sonnet-5` stand-in.
  - Anthropic-key models and OmniRoute models are grouped separately (`<optgroup>`), never one flat list.
  - OmniRoute's default view shows only the curated Auto combos — not the (now much larger, post-fix)
    individual-model catalog. A `▸ More models (N)…` row expands it, grouped by provider (Claude via
    OmniRoute / Groq / Cursor / Kimi / OpenRouter); a `▾ Fewer models` row collapses back. Neither row is a
    real pick — selecting one just toggles the expansion locally, no server round-trip, no pin change.
  - New pure helper `modelOptionGroups` (`lib/modelOptionGroups.test.mjs`, 6 tests) drives the split so
    Core and Pact/mobile can't drift from each other.
- **Pact chat history panel: Open vs Retired.** The history panel (desktop) and the mobile "Chat history"
  sheet used to list every saved conversation in one flat pile, so a long-running repo's history buried the
  handful of chats you actually have open under months of finished ones. Both now split into two tabs:
  **Open** (a saved chat whose tab is currently loaded) and **Retired** (everything else — closed tabs,
  or never (re)opened this session). Nothing new is deleted or moved on disk; this is purely a view filter.

## [1.5.83] - 2026-09-05
### Changed
- **Model selector: no more ambiguous "Default" entry.** Both the Core desktop selector
  (`fillModelSelect`) and the shared mobile/Pact-desktop selector (`buildMobileModelSelect`) used to show
  a synthetic `Default` (or, when it could resolve one, `Default · sonnet-5`) option for "no explicit
  pick" — a wrapper name that wasn't how the model actually appeared anywhere else, and stayed a bare,
  uninformative `Default` whenever resolution failed. With no explicit pick, the dropdown now selects the
  REAL model actually running (matched by id against the live catalog) directly, by its real name — same
  as Claude Code's own picker never inventing a stand-in label. Explicitly picking a different option still
  pins it exactly as before; nothing changes there.
- **Model selector: Anthropic-key models and OmniRoute models are now visually grouped**, via native
  `<optgroup label="Anthropic">` / `<optgroup label="OmniRoute">`, instead of one flat list where an
  OmniRoute entry (`omni/...`) could only be told apart by reading its id.

## [1.5.82] - 2026-09-05
### Fixed
- **Core cockpit: Stop button stayed enabled on an idle pane while Send already read "Send"** — the two
  controls visibly contradicted each other. Root cause: `wsApplyStall()` unconditionally set
  `stopBtn.disabled = false` for any pane not in the brief post-click "Stopping…" state, with no check for
  whether the pane was actually busy. `wsSelfHeal()`'s 4-second tick calls `wsApplyStall()` for every open
  pane (busy or not), so within a few seconds of a turn finishing, this re-enabled Stop right over the
  correct `disabled = !busy` that `paintPane()` had just set — permanently, on every tick. Guarded the
  function to leave `disabled`/`hidden` untouched when the pane isn't busy (mirrors Pact's own stall-cue
  timer, which already returns early on `!pactChatBusy(t)`); it now only manages the stall label/coloring
  while a turn is genuinely in flight.

## [1.5.81] - 2026-09-05
### Fixed
- **Pact workspace crashes to "This view couldn't load — Cannot access 'mob' before initialization".** The
  desktop header/model-bar split introduced a temporal-dead-zone bug in `pactChatRender()`: `mob` was read in
  `headKids` (header composition) and `modelBar` while its `const mob = pactIsMobile()` declaration still sat
  ~60 lines *below*, at the composer. A `const` used above its own declaration throws on every render, so the
  whole Pact view failed to mount. Hoisted the single declaration above its first use and removed the now-dead
  duplicate — one `const mob` per function, no TDZ. `node --check` clean.

## [1.5.80] - 2026-09-05
### Fixed
- **Stuck "Working…" after opening a big conversation — "the pact workspace is dead", auto-continue never
  fires, Stop+Send both live with no turn running.** One root cause behind all three symptoms, in **both**
  Core and Pact. Opening a large conversation triggers a *cold-load* (the SDK streams the whole session file
  in); while it runs we force the tab's status to `"thinking"` so nothing is sent into a half-loaded tab.
  `loadingHistoryDone` cleared the loader spinner but **never restored the status** — so the tab stayed busy
  forever: `● thinking…` timer climbing, composer reading "Working…", and auto-continue permanently gated
  (it only arms when `!busy`). This is why "it worked before" — the cold-load mechanism is recent; before it,
  opening a conversation never forced busy.
- The flip is now **tagged synthetic** and reverted on load end — and *only* our own flip: a conversation
  reopened with a genuine turn in flight is already `"thinking"` when the load starts, so its real busy state
  is untouched. Idempotent against a duplicate/late `done`.
### Added
- **Cold-load watchdog** (both self-heal loops, ~4s): if a `loadingHistoryDone` is ever *dropped*, a load
  stale past ~3 min is ended locally and reconciled with a resync so the server's authoritative status wins —
  the tab can no longer be stranded by a lost event. This is the "account for it so it can't happen again".
- Regression coverage: `lib/coldLoadStatus.test.mjs` — the cold-load lifecycle was extracted to a pure,
  sentinel-marked helper (`coldLoadBegin`/`coldLoadEnd`/`coldLoadStale`) and now has 6 tests. The feature
  had **zero** coverage, which is why it regressed silently; the suite fails if the restore is ever removed.
### Notes
- Suite: 816 lib tests, 813 pass (+6 new, all green). Same 3 pre-existing failures (OmniRoute lane-switch,
  static diff highlighter, model-catalog cache) — unrelated to this work, none touch cold-load.

## [1.5.79] - 2026-09-05
### Changed
- **Unified chat box — one layout for Core and Pact (desktop).** The Pact header carried **12 controls on one
  row** and overflowed; Core put its controls ABOVE the composer while Pact put them inline. Both are now the
  same composition, bottom-up:
  1. **Model bar** (bottom) — model selector · running model · context · agent swarm ··· Compact · Bypass.
     Readouts left, actions right. Core's `.ws-pane-controls` moved from above the composer to the bottom and
     gained `--modelbar`; Pact gained `.pc-modelbar`.
  2. **Action bar** (directly under the type box) — upload · worktree · repo · left; **■ Stop · Send** right.
  3. **Type box** — full width, its own row.
  4. **Continuation line** — suggested-next chip + ★ bookmark (bookmark moved off the header).
  5. **Header** — conversation identity only: tabs left, `+` / history / sync right-aligned.
- **■ Stop is now always visible on desktop**, switching enabled/disabled instead of appearing and vanishing,
  so the row never reflows mid-turn and Send never jumps sideways under the cursor. Mobile and read-only panes
  keep the hide-when-idle behavior (there, horizontal space is the binding constraint).
### Added
- **Agent swarm indicator in the model bar.** One figure per LIVE subagent, lit while it works, with a numeric
  badge. Pact never consumed the engine's `background` event at all (Core did), so it had no data source; Pact
  now handles it. **One shared renderer** (`paintSwarm`/`swarmState`) serves both workspaces — the point of
  unifying is one implementation, not two that drift.
### Fixed
- **"History for this repo" was a one-way trap.** It set `st.historyRepo` and no control anywhere cleared it,
  so the tree stayed scoped for the rest of the session with no visible reason. It's now a real toggle
  (click again → all history) and the button renders `--on` while a scope is active — a filter you cannot see
  is the reason this felt broken.
- **Mobile settings sheet would have silently undone the new layout.** It re-homes the live
  `.ws-pane-controls` node and restored it *before* `.ws-compose-extras` — the bar's OLD position. After one
  open/close the model bar would have jumped back above the type box. It now appends to the pane end.
### Notes
- `paintPane`/`pactChatPaint` looked up Send/Stop with `compose.querySelector(...)`. With those buttons moved
  into the action bar that query would have found nothing and the buttons would have silently stopped
  updating — both lookups are now host-scoped, which covers desktop and mobile.
- `swarmState` counts only entries whose status is not `"removed"`: `lib/backgroundTasks.mjs` MARKS finished
  tasks rather than dropping them, so counting raw length would leave dead subagents lit forever after a
  fan-out. Verified by mutation — relaxing that filter fails the new suite.
- Suite: 874 tests, 871 pass (+5 new, all green). Same 3 pre-existing failures as 1.5.78, unrelated to this work.
- **Mobile is deliberately untouched** in this pass — it keeps its existing compact composition until the
  desktop layout is confirmed.

## [1.5.78] - 2026-09-05
### Added
- **Reload → "Also restart the session engine" tick.** Reload decides whether to restart `claudstermind-sessiond`
  from `deployChangedFiles()`, which only sees **git-tracked** changes. Bumping the bundled Claude CLI
  (`node_modules/@anthropic-ai/claude-agent-sdk`) changes zero tracked files, so `daemonAffected` came back false,
  Reload skipped the engine, and sessiond kept running the OLD binary in memory — the "I reloaded but the engine
  kept running old code" case `deployProcesses.mjs` already warned about. The only fix was SSH'ing to AncientIntel
  (in practice: hub → terminal → paste `systemctl restart`), which is not available mid-session.
  - The reload dialog now offers an explicit opt-in tick, shown **only when git did NOT already detect an engine
    change** (when it did, the engine restarts anyway and a tick would imply a choice that doesn't exist).
  - `forceDaemon` only ever **adds** the engine restart — it can never suppress an auto-detected one.
  - Threaded through all four layers so it works **remotely as well as locally**: client → `/api/dashboard/restart`
    → relay `sendWsIn("restart", …, { forceDaemon })` → `agent.mjs` `runRemoteRestart(frame.data)` →
    `startSelfRestart({ forceDaemon })`. The relay previously sent a hard-coded `{}`, which would have made the tick
    a silent no-op over the tunnel — the exact case it exists for.
  - `showModal` grew an optional `checkbox` param. With it the promise resolves `{ ok, checked }` instead of a bare
    boolean; without it every existing caller keeps its current true/false/"third"/null contract untouched.
### Fixed
- **Deploy → "Running locally" showed "Process list unavailable." over the tunnel.** The backend was fine — the
  client fetched `/api/admin/processes` with a plain **GET**, and the relay has no GET route for it, so remotely it
  404'd → `ok:false` → the misleading message. Added a relay POST forwarder (ancient-only, connection-required)
  that relays a `deployProcesses` cmd to the bridge, an `agent.mjs` handler, and a `processes` provider on
  `createBridge` (reusing the now-exported `gatherDeployProcesses`). All four client call sites go through one
  `fetchProcesses()` helper that picks GET-local vs POST-remote, so local and remote render identically.
### Notes
- The `forceDaemon` test needed a `daemonAffectedFn` injection seam. Without it the test passed **even with the
  feature deleted** — any working tree with uncommitted engine edits reports `daemonAffected: true` on its own,
  masking the flag entirely. Verified by mutation: removing `if (forceDaemon) restartDaemon = true;` now fails the
  suite (it did not before the seam). A test that cannot fail is not a test.
- Suite: 869 tests, 866 pass. The 3 failures are **pre-existing** — an identical 3 fail with every change here
  stashed (verified), and the relay integration one reproduces consistently across runs, so it is a real
  pre-existing defect rather than flake. Net +3 tests, all green.

## [1.5.77] - 2026-09-05
### Fixed
- **Model list was four months stale — Opus 5 and Fable 5.1 were invisible to the engine.** The engine spawns the
  CLI bundled inside `@anthropic-ai/claude-agent-sdk`, which was pinned at **0.3.216 (binary dated Jul 23)**. That
  build's newest Opus was `claude-opus-4-8`; `claude-opus-5` and `claude-fable-5-1` did not exist in its catalog at
  all. Meanwhile the OmniRoute gateway (whose catalog is fetched **live**) correctly served `cc/claude-opus-5`, and
  the desktop Claude Code GUI listed Opus 5 / Fable 5.1 — so the model a user picked and the model the engine could
  actually resolve had drifted apart. Symptom: picking Opus 5 showed a `sonnet-5` header readout, and Core sessions
  reported a 200k context window instead of 1M.
  - Bumped `@anthropic-ai/claude-agent-sdk` **0.3.216 → 0.3.261**. The new bundled CLI knows `claude-opus-5`
    (`context: {window: 1e6, native_1m: true}`, knowledge cutoff May 2026), `claude-opus-5[1m]`, `claude-fable-5-1`,
    `claude-mythos-5-1`, and `claude-opus-4-8[1m]`.
  - Updated the standalone CLI on AncientIntel **2.1.143 → 2.1.261** via `claude update` (it is a versioned binary
    under `~/.local/share/claude/versions/`, NOT an npm global — `npm i -g @anthropic-ai/claude-code` fails on
    permissions and is the wrong tool here).
### Notes
- **The 1M-context gate is data-driven, not a hardcoded model list.** `rGc()` resolves it in this order: an explicit
  `[1m]` suffix in the model id → the 1M beta header on an eligible model → the model's own catalog entry carrying
  `context.native_1m` → otherwise the 200,000 default. Any model whose catalog entry has `native_1m: true` gets 1M:
  Opus 5, 4.8, 4.7, 4.6, Sonnet 5, Sonnet 4.6, Fable 5. There is no special-cased single model id.
- **`CLAUDE_CODE_DISABLE_1M_CONTEXT` is a global kill switch.** When set, every one of those branches short-circuits
  and EVERY model silently reports 200k. Check this first if a known-1M model ever reads 200k again.
- Two pre-existing test failures are unrelated to this bump (it touched only `node_modules` + `package.json`):
  both reproduce with `lib/`+`dashboard/` stashed and stem from earlier uncommitted work.

## [1.5.76] - 2026-09-05
### Fixed
- **■ Stop looked like it did nothing.** `_stop` awaited the SDK interrupt (up to a 6s timeout on a wedged turn)
  and only emitted state AFTER it — so for those seconds the UI still read "Working…" with an unchanged button,
  and the turn appeared to stop "at some point" later, unprompted. The engine now emits a **`stopping` receipt
  immediately**, before the interrupt is awaited, and the client ALSO flips locally on click (never waiting for
  the round-trip): Send reads "Stopping…" and the Stop button goes disabled+dimmed, cleared when the turn truly
  ends. Fixed in **both** workspaces — Core and Pact, desktop and mobile. Regression-tested (the receipt must
  precede a deliberately slow interrupt).
  - In Core, the fix had to live in `wsApplyStall` — it repaints the Stop label every tick and would otherwise
    have overwritten the acknowledgement right back to "■ Stop".

### Added
- **Model selector for Pact (desktop).** Pact only ever had the read-only `· model` readout, so a Pact chat was
  stuck on whatever it defaulted to (typically Sonnet) with **no way to move it to Opus** — Core had a selector,
  Pact didn't. The header now has a real picker using the same catalog and the same live `setModel` control action
  as Core and Pact-mobile, so all three stay in step.
  - Pact now **requests the model catalog itself** on stream (re)connect and caches it to the shared `cm_models`.
    Previously only Core's `primeControls` ever asked — so on a Pact-only session the picker would have listed
    nothing but "Default".
  - The per-conversation model override is now **persisted** (snapshot + restore), so a chat you deliberately
    moved to Opus doesn't silently fall back to the default on the next reload.

## [1.5.75] - 2026-09-05

### Fixed
- **Auto-roll would have leaked archived segments into the Pact conversation list.** The roll archived head segments
  to `<transcriptDir>/_segments/`, but `eachSession` treats every subdir of `transcriptDir` as a workspace — so each
  archived segment would have shown up as a bogus conversation. Now archived under the workspace's OWN dir
  (`…/<workspace-slug>/_segments/`), which `eachSession` skips. So a rolling conversation stays **one** conversation
  in the list — no "wrapped conversation" clutter, ever. (No segments existed yet, so nothing to clean up.)

### Added
- **"Make Master" (☆) control on Pact conversations** — a non-prime tab (desktop) and each row in the mobile
  Conversations sheet now have a ☆ that promotes it to the Master (prime/undeletable), demoting the previous one.
  Exactly one Master at all times; persisted across reloads/devices. (`pactChatMakePrime`.)

## [1.5.74] - 2026-09-05

### Added (Agentic Chat Engine — cold-load progress cue)
- **A first prompt into a big, not-running conversation now shows it's LOADING, not stuck** — with the size and a
  "done" flash. When the engine cold-loads a large SDK session file on resume (a one-time multi-minute grind until
  the auto-roll trims it), the server emits `loadingHistory` (with the file's byte size, globbed by session id) and,
  on the first real output, `loadingHistoryDone`. Both Pact and Core render:
  - **"⟳ Loading a large conversation (164 MB) — one-time, fast after this…"** during the load, and it **suppresses
    the false "likely stuck"** cue while loading;
  - a brief **"✓ loaded, continuing"** the moment output starts, then the normal timer.
- Note: opening/viewing a conversation does NOT cold-load (that just reads the display store); only the first
  *prompt* into a not-live session spawns `--resume`. `lib/workspace.mjs` is a DAEMON_PATH → **engine restart**;
  the client cue ships with a **deploy**.

## [1.5.73] - 2026-09-05

### Added (Agentic Chat Engine — auto-roll: conversations are now effectively immortal)
- **A conversation automatically rolls onto a fresh, tiny SDK session once it gets big** (past 400 turns / 25 MB
  since the last roll), so `--resume` cold-loads fast **forever**, however long the overall conversation grows —
  the fix for the "thinking… 13:33" grind on resuming a huge thread. How it works, safely:
  - `ClaudeSession.roll(seedText)` respawns onto a brand-new session (resume cleared), seeded with the
    carry-forward (summary + last 40 turns verbatim) so the model keeps context; the lane-switch respawn path is
    untouched. Mock-tested (fresh session id adopted, old session NOT resumed, seed delivered).
  - `WorkspaceManager._maybeRoll` fires at turn-end: it archives the head to `_segments/` (via
    `conversationArchive`, for recall), emits the `⟳ rolling` cue, and rolls — measured SINCE the last roll so it
    fires once per window, never every turn. Integration-tested.
  - **Display is never broken:** the transcript store is keyed by the stable conversation key (not the SDK session
    id), so the full history stays visible; each turn stamps the new session id, so resume uses the small session.
    The seed is queued directly (bypasses the prompt path), so it never shows as a user message.
- These are engine files (`lib/workspace.mjs`, `lib/claudeSession.mjs` — DAEMON_PATHS) → **need an engine restart**
  to take effect. After the reload, the current heavy Ouronet Pact thread will resume fast on its next turn.

## [1.5.72] - 2026-09-05

### Added (Agentic Chat Engine — Phase 1 server foundations, cont.)
- Two more tested engine modules: **`lib/conversationArchive.mjs`** (archive a rolled-off head segment + an index
  + `recallByNumber`/`recallByQuery` over the archive — 6 tests) and **`lib/backgroundTasks.mjs`** (reduce the SDK
  task events into a "▶ N agents working" panel model — 9 tests). Six engine modules now total 64 passing tests.
- **Context breakdown forwarded** — the `contextUsage` event now carries `contextBreakdown` (the SDK's full
  category/grid/memory/mcp/system/free split, shaped via `contextUsage.mjs`) so the client can render the
  Claude-GUI context popover. `usage` kept for the compact badge.
- **DMP contract** written: `HANDOFF-DMP-CHAT-ENGINE.md` — the locked engine contract translated to DMP's
  per-request `ai/agent.mjs` architecture (lifetime/roll, storage, windowed nav, telemetry, recall), for the DMP
  agent to implement.

### Note
- Finding: Claudstermind's own store already externalizes images (`saveImage` → `{path}` refs; store ~5.7 MB) — the
  164 MB is the SDK's own session log, so the real cure is the auto-roll (fresh small session), not a persist-path
  image rewrite. Image work refocused onto the roll seed (`buildSeedText` already drops image bytes).
- These are engine files (`lib/workspace.mjs` is a DAEMON_PATH) → **need an engine restart** to take effect.

## [1.5.71] - 2026-09-05

### Added (Agentic Chat Engine — Phase 1 foundations)
- Four new, unit-tested engine modules (built in parallel; see `docs/AGENTIC-CHAT-ENGINE.md`):
  **`lib/conversationWindow.mjs`** (windowTail/windowAround/index-of-# — 15 tests),
  **`lib/imageStore.mjs`** (content-addressed image externalization + backfill — 9 tests),
  **`lib/conversationRoll.mjs`** (roll thresholds 400t/25MB + seed assembly — 14 tests),
  **`lib/contextUsage.mjs`** (shapes the SDK's full context breakdown for the Claude-GUI popover — 11 tests).
- **Integrated `conversationWindow` into the engine:** `capTranscript` now delegates to the shared module and
  supports a server-side **jump (`around` index → a band around a turn)**, plumbed through resync/open — the
  foundation for jump-to-#N and paging shared by Core + Pact (+ later DMP). `windowStart`/`windowEnd` returned.
- Exocortex research completed (`docs/EXOCORTEX-LEARNINGS.md`): Hermes-agent + 3 code-graph repos studied; the
  brain rides on this engine (segment-archival = ingest trigger; `recall` queries the archive index + FTS).

## [1.5.70] - 2026-09-04

### Added
- **Markdown preview now renders inline colored text + tables** (`md-mini.js`). The Ouronet worksheets use
  `<span style="color:#…">` and pipe tables; the preview previously escaped both, showing raw tags and `| … |`
  lines. Now: a SAFE inline subset — only `<span style="color:…">…</span>` (hex / rgb() / bare color word) — is
  un-escaped and rendered; every other tag (script, other attributes, img) stays escaped, so there's no injection
  path. Added GitHub-style **table** rendering (`<table class="md-table">`, colored cells), styled for screen and
  print. Regression + safety tests added.

### Fixed
- **Pact print of a `.md` no longer hangs at "Loading preview…".** It was hitting Ctrl+P, which tried to print the
  entire full-screen cockpit (152 KB doc as thousands of wrapped source lines → frozen preview). The 🖨 export
  button is now shown for `.md` too and routes to a **rendered** print: the markdown (colors + tables) laid out on
  **white** with dark text — light to paginate, and it prints the colors even with "Background graphics" off
  (inline text color isn't a background graphic). `.pact`/`.repl` keep the medallion (source) print.

## [1.5.69] - 2026-09-04

### Fixed
- **Core "Show earlier" loaded the ENTIRE conversation at once — froze the page on a long thread.** One click set
  `_showAllTurns=true`, which rendered every loaded turn AND made resyncs fetch `full:true` (the whole 5000-prompt
  history), stalling the UI until a manual reload. Replaced with true incremental paging:
  - **Client (`renderTranscriptInto`)**: the render window is now `_revealTurns` (starts at `WS_TURN_RENDER_CAP`,
    grows `WS_TURN_REVEAL_STEP=30` per click) instead of all-or-nothing — revealing already-loaded turns is cheap
    and never dumps the whole history into the DOM.
  - **Server (`capTranscript` + resync/open plumbing)**: added a `limit` param. When the reveal outruns what was
    shipped, the client requests the **next window** (`_loadWindow += 250`), not the whole thing — so the server
    pages the history out incrementally.
  - **Loading cue**: the button shows **"⟳ Loading earlier messages…"** (disabled) while a window is in flight,
    and all periodic/reconnect resyncs preserve the reader's expanded window (`limit: _loadWindow`) instead of
    snapping back to the tail. Bookmark-jump keeps its explicit reveal-all path (`_revealAll`).

  Note: the client incremental reveal ships with a deploy, but the **windowed server fetch needs the engine
  restart** (`capTranscript` lives in sessiond / `lib/workspace.mjs`, a DAEMON_PATH).

## [1.5.68] - 2026-09-04

### Fixed
- **Preemptive sweep for the "failed load → save the emptiness over the truth" class of bug** (the same shape as
  the Pact ide-state clobber). A codebase audit found and hardened the real instances:
  - **Model routing (HIGH — global, cross-device config).** `saveRouting` sends the FULL config, and the boot
    `GET /api/routing` swallowed failures into a hardcoded default with no gate — so a flaky-boot admin save could
    overwrite the real global routing/omni/permission-mode settings for every device. Now: the boot fetch
    **retries**, a `ROUTING_LOADED` flag gates `saveRouting` (refuses until a confirmed read), and the Model-routing
    panel shows a **"couldn't load — saving disabled, Retry"** banner that auto-recovers.
  - **Core bookmarks / routing.json / relay.json (server-side read-merge).** A *corrupt* (present-but-unparseable)
    file used to read as empty/DEFAULTS, so the next partial write silently dropped the other workspaces' bookmarks
    (or reset untouched config fields). Now the writers distinguish **missing (fresh — fine)** from **corrupt
    (back up + refuse the write)**: `setCoreBookmarks` returns `{ok:false, corrupt:true}`; `writeRoutingConfig` /
    `writeRelayConfig` throw and their route handlers return a clean error instead of clobbering. Regression tests
    added for all three.
- The audit also confirmed the already-safe stores (model cache, workspace queue, conn id, client bookmarks,
  token/key readers, and all read-only display fetches) don't have this footgun.

## [1.5.67] - 2026-09-04

### Fixed
- **Pact conversations silently failed to restore on a flaky link — and a save could then overwrite them.** The
  boot restore fetches your saved tabs from the server (`/api/pact/ide-state`); a single failed fetch fell into a
  bare `catch {}` → you got a fresh empty "Chat 1" (showing "Conversations [1]" when you had 2), with no loading
  or error cue. Worse, it still set `PACT_STATE_READY = true`, so the next layout change PUT the empty state back
  and **overwrote your real conversations** (data loss). Now `pactRestoreState`:
  - **Retries** the fetch (4 attempts, backoff) before giving up.
  - On ultimate failure, **does NOT arm saving** (`PACT_STATE_READY` stays false) so your server-side state is
    never clobbered by this device's empty view.
  - Surfaces the restore state via the sync cue: **"⟳ Loading your conversations…"** while fetching, and a
    tappable **"⚠ Couldn't load your conversations — tap to retry"** (`pactRetryRestore`) on failure — instead of
    masquerading as an empty workspace.

## [1.5.66] - 2026-09-04

### Fixed
- **Admin section tabs were clipped on mobile** — the nav was a horizontal `overflow-x:auto` strip whose pills
  could shrink/wrap, so "Model routing" split across two lines and "Tokens" scrolled off-screen as "To" with no
  scroll affordance. On narrow screens the pills now **wrap onto multiple rows** (every tab always visible) and
  each label stays on one line (`flex:0 0 auto; white-space:nowrap`). `styles.css` only.

## [1.5.65] - 2026-09-04

### Added
- **Pact: a visible "Syncing… / Reconnecting…" cue so a stale display can't masquerade as a finished turn.** On a
  flaky mobile link the SSE stream silently drops events (or whole ~25s heartbeats), so a turn that's genuinely
  running on the server looks finished and a queued message won't drain — with the green "Live" badge (which only
  means "socket open") giving no hint. A fixed banner now appears whenever the stream has gone quiet past the
  heartbeat window: **amber "⟳ Syncing… catching up"** after a missed heartbeat (>32s), **red "⟳ Reconnecting… your
  display may be behind"** on a socket error or past the ~65s zombie-stream window. It also **proactively fires a
  catch-up resync** (throttled to every 12s) so the latest actually arrives instead of waiting out the 65s
  watchdog. Cleared on any real message/hello and removed on leaving Pact. (`pactSyncCue`, driven by the 1s tick;
  `PACT_STREAM_ERR` set from the new `es.onerror`.)

## [1.5.64] - 2026-09-04

### Fixed
- **"Reload engine" restarted the web but NOT sessiond when the engine change was uncommitted — so server-side
  fixes silently never went live.** `changedFilesFromGit` returned early on a non-null `diffOut`, and
  `deployChangedFiles` passes `""` (empty string, not null) for an empty committed diff (`liveSha..HEAD`) — the
  normal case when engine edits are in the working tree, uncommitted. Result: the working-tree (`git status
  --porcelain`) branch was unreachable, `daemonAffected` came out `false`, and the reload skipped the sessiond
  restart. This is why the 1.5.62 turn-clock fix appeared dead: the client had it, but the 4-day-old engine never
  sent the timestamps. Now `changedFilesFromGit` **unions** the committed diff AND the working-tree changes (what a
  reload actually loads from disk), so an uncommitted edit to `lib/workspace.mjs` / `lib/claudeSession.mjs` (or any
  `DAEMON_PATHS` entry) correctly triggers the engine restart. Regression tests added.

## [1.5.63] - 2026-09-04

### Added
- **Core workspace now shows a live, server-backed "Working… M:SS" elapsed — full parity with Pact.** The Send
  button's busy label ("Working…" / "Deep Work…") now carries a running elapsed, ticked once a second
  (`WS_TICK_TIMER`) and read from the server-authoritative `turnStartedAt` adopted on resync — so it shows TRUE
  time-in-turn and, like Pact, never restarts from zero across reload/re-entry. The stall cue continues to key off
  server `lastActivityAt` (silence). Falls back to the local "busy since" only until the first resync lands.

## [1.5.62] - 2026-09-04

### Fixed
- **The "thinking" counter restarted from zero when you left the Pact workspace and came back** (and on reload) —
  proof the readout couldn't be trusted. Root cause: the turn clock and busy state were **entirely client-local**,
  so a rebuilt tab had no idea when the turn actually started and stamped "now". Fixed by making the **server the
  source of truth**:
  - `claudeSession` now tracks `turnStartedAt` (when the current busy phase began; cleared on `result`) and
    `lastActivityAt` (bumped every time the subprocess emits output — the honest liveness heartbeat). Locked with a
    new regression test.
  - `workspace.mjs` ships both in every `sessionSummary` and resync/live-snapshot payload.
  - The client (**Pact** `pactAdoptServerClock` on `state`/`resync`, **Core** on `resync`) adopts the server's real
    `turnStartedAt`/`lastActivityAt` — so the elapsed counter shows TRUE time-in-turn and the stall cue reflects
    TRUE silence after any navigation/reload, instead of restarting. `turnStartedAt` is adopted only when a turn is
    actually running, so an idle session never shows a phantom elapsed.

  Net: the counter is now a trustworthy answer to "is it *really* thinking, and for how long" — backed by the
  daemon, not a per-tab guess.

## [1.5.61] - 2026-09-04

### Fixed
- **False "⚠ likely stuck" on long but healthy turns (Pact AND Core).** The stall cue measured time since the
  turn *started*, so any opus deep-work turn that legitimately streams for 12+ minutes got branded "likely stuck"
  **mid-stream** — while output was actively filling in (caught on a live screenshot: a turn streaming a coherent
  answer with a red "13:42 ⚠ likely stuck" under it). "Stuck?" is now judged by **silence** — time since the last
  *real* streamed event — not total duration:
  - **Pact** (`pactChatTickTimer`): keys off `_lastActiveAt` (bumped by every delta/tool event but NOT by the
    ~20s self-heal resync, so it can't be masked), using `max(_lastActiveAt, _turnStartedAt)` so a send after a
    long idle gap doesn't instantly read as stuck. The visible elapsed timer still shows total turn time.
  - **Core** (`wsApplyStall`): keys off `_lastEventAt` (already resync-immune — the resync handler returns before
    the stamp) instead of `_busyAt`, which also makes its "No output for Xm" tooltip finally accurate.
  A turn that's genuinely wedged (no output for 5/12 min) still surfaces exactly as before.

## [1.5.60] - 2026-09-04

### Fixed
- **Core workspace on mobile: chat boxes past the 2nd vanished on refresh.** Mobile lays panes out as a flat
  1×N list (`addPaneMobile` sets `rows = panes.length`), but `loadLayout` re-clamped `rows` to the desktop
  grid's `WS_MAX_ROWS` (2) and then sliced the restored panes to `cols*rows` — so a 3rd/4th/… chat box was
  silently dropped on every reload. Restore now honors the persisted pane **count** (the real source of truth):
  it keeps all saved panes up to a new absolute `WS_MAX_PANES` cap and, when the saved grid can't hold them,
  falls back to the same flat 1×N shape mobile builds live. `addPaneMobile` now enforces the same cap so live
  behavior and persistence agree. Desktop is unaffected (it already keeps `panes.length === cols*rows`).

## [1.5.59] - 2026-09-04

### Added
- **DMP portless reverse tunnel (Step 2 of the DMP build).** New `lib/reverseTunnel.mjs` — a generic, app-agnostic
  reverse HTTP tunnel over ONE WebSocket, same mechanism as Claudstermind's brain relay: the NAT'd side **dials
  out**, so nothing inbound is opened on AncientIntel and **no extra port / ufw rule** is needed on the DMP VPS.
  - `attachReverseTunnel(server, { path:"/dmp-agent", secret })` → `{ isBridgeConnected(), forward(req,res) }` runs
    inside `dmp-remote` (VPS). `forward()` streams a request through the live WS to the bridge's target and resolves
    `true` if relayed, `false` if no bridge — so the caller falls back to its read-only replica.
  - `startReverseTunnelBridge({ url, secret, targetOrigin })` → `{ stop() }` runs on AncientIntel, auto-reconnects.
  - Protocol: JSON control frames (`req`/`req-end`/`abort`/`res`/`res-end`/`res-err`) + binary `[4-byte id][chunk]`
    body frames, multiplexed by request id; hop-by-hop headers stripped both ways; WS upgrade authed by a shared
    secret (`Bearer`, constant-time compare); single bridge (newest wins).
  - **Proven end-to-end** — `lib/reverseTunnel.test.mjs` (5/5): no-bridge fallback, wrong-secret rejection, GET
    relay with header pass-through, POST body round-trip, and drop→fallback.
- **Bridge runner + deploy artifacts (AncientIntel side).** `agent/dmp-tunnel.mjs` (reads `DMP_TUNNEL_URL` /
  `DMP_TUNNEL_SECRET` / `DMP_TUNNEL_TARGET`), plus `deploy/dmp-tunnel.service`, `deploy/dmp-tunnel.env.example`,
  and `deploy/DMP-TUNNEL.md`. Replaces the earlier **autossh** sketch (retired) — WebSocket, not SSH.

### Changed
- **DMP control tab blurb** now describes the `dmp-tunnel` unit as the portless WebSocket bridge (no more autossh /
  `DMP_MAIN_URL` language) in `lib/dmpControlPlane.mjs`.

## [1.5.58] - 2026-09-04

### Fixed
- **Pact PDF export no longer hangs at "generating preview."** The first cut printed a hidden **1px-wide iframe**,
  so `pre-wrap` wrapped every character into (effectively) billions of lines and the print preview never
  finished. Reworked to print the **main window** with an isolated print container (a print-only stylesheet
  hides everything except the code and lets `@page` set a sane width) — no iframe, no popup/permission, content
  wraps at the page width and paginates normally.

## [1.5.57] - 2026-09-04

### Added
- **Core workspace stall cue (parity with Pact).** A wedged turn in the normal workspace now surfaces on the
  **Stop button** (already shown while a pane is busy): past ~5 min it reads "■ Stop (stuck? Xm)" in amber, past
  ~12 min "⚠ Stop — likely stuck Xm" in red, with a tooltip pointing to Stop / reload-engine. Keyed off a
  `_busyAt` "busy since" stamp (which the self-heal resync can't reset, unlike `_lastEventAt`) and refreshed on
  the existing 4s self-heal tick — so you're never again staring at a silent "Working…" unsure if it's dead.
  This completes the both-workspaces parity: reliable ■ Stop (shared), queued-message persistence (both), and
  now the stall cue (both).

## [1.5.56] - 2026-09-04

### Added
- **Export a Pact file's read-only view as a paginated PDF.** Each `.pact`/`.repl` box gets a **🖨** button that
  renders the *whole* file (every line, coloured medallions + gutter, matching the read-only view) into a
  standalone print document in a hidden iframe and opens the print dialog → **Save as PDF**. Because it prints a
  dedicated document (not the live page), it captures **only the code, the entire file** — not the app chrome,
  and not just the scroll viewport — and the browser paginates it, so a 7,000-line file just becomes a
  multi-page PDF. Long lines wrap at the page width; `print-color-adjust:exact` keeps the colours + dark
  background; each `.pml-row` avoids splitting across a page break. Zero new dependencies.

## [1.5.55] - 2026-09-04

### Fixed
- **A stuck Pact turn can no longer trap you — ■ Stop always works, and a stall is now obvious.** A wedged turn
  (a stalled model stream that never returns) used to leave the tab "thinking…" forever, and the old
  `await s.interrupt()` in the server Stop could itself hang, so the ■ Stop button never returned. Now `_stop`
  **races the interrupt against a timeout and force-flips the session to idle**, so Stop always returns and
  un-sticks the UI (the guaranteed hard kill for a truly-wedged subprocess remains the engine reload). The Pact
  timer also **surfaces the stall**: past ~5 min → "· ■ Stop if stuck" (amber); past ~12 min → "⚠ likely stuck
  — ■ Stop or ↻ Reload engine" (red), keyed off elapsed time (the self-heal resync can't mask it).
- **Queued (orange) chat messages persist across a refresh — no more vanishing, in BOTH workspaces.** The
  save-on-unload now runs on **every** unload (including a bfcache `pagehide` and a `visibilitychange → hidden`),
  not just `!e.persisted` — for the **Pact** outbox *and* the **Core** workspace queue — so a message queued
  mid-turn is always persisted and sent when the tab next goes idle, instead of being silently dropped on a
  mobile back/forward or backgrounded reload.
- **Reliable ■ Stop applies to both workspaces** — the non-hanging `_stop` fix lives in the shared
  `WorkspaceManager`, so Core panes get it too. (The stall-timer cue is currently Pact-only; the Core
  equivalent is queued as a follow-up.)

### Known / pre-existing (not from this change)
- One `lib/workspace.test.mjs` case ("control models … real catalog is cached … even after it ends") fails
  independently of this change (verified by stashing) — a separate model-catalog-cache issue, tracked separately.

### Added
- **Default permission mode is now a global setting (Admin → Model routing) — and defaults to Bypass.** New
  chats in the Core workspace previously always started in "Manual" (ask before every tool), which on a flaky
  mobile link could strand a turn on an unanswered prompt. There's now a **"Default permission mode for a NEW
  chat"** selector in the Admin routing panel, stored in the global `routing.json` (`defaultPermissionMode`), so
  it applies on **every device including mobile** — not just per-browser like the workspace's "New panes:"
  dropdown. Shipped set to **Bypass** (no per-tool prompts, best for long autonomous runs); each chat can still
  be switched from its own mode selector, and existing chats keep their mode. The Core default now reads this
  global value on load instead of the per-device saved one, so an admin change propagates.

## [1.5.53] - 2026-09-03

### Fixed
- **A turn blocked awaiting permission no longer hangs forever after a reload.** When a session in ask-mode
  ("Default") calls a tool, the SDK blocks inside `canUseTool` until the browser answers the Approve/Deny
  prompt. That prompt (`_ask` → `permission` event) was sent **once**; if the browser reloaded / the PWA
  reopened / the relay flapped before answering, the prompt was gone but the SDK stayed blocked — the turn sat
  "stuck for hours, reload is the same," with the partial reply held live and never persisted. Now the server
  **re-sends every still-pending permission prompt when a client (re)attaches** (`open` and `resync`), so the
  Approve/Deny UI comes back and the turn can be unblocked. `_ask` now also keeps the tool+input with the
  pending resolver so the re-sent prompt is complete. (Immediate unstick for an already-hung turn: tap the red
  ■ Stop, which settles the pending permission and ends the turn, or switch the pane to Bypass and send.)

## [1.5.52] - 2026-09-03

### Fixed
- **THE root cause: a mobile-picked repo saved the wrong session key, so the conversation vanished on refresh.**
  Binding a repo from the **☰ drawer / sidebar** (`pickRepoForActive` — the mobile path) set the pane's `repo`
  but never called `assignKey()`, so its `sessionKey` stayed the random `newPane()` uuid instead of
  `repo@worktree`. `dispatchPrompt` fixed the key in memory on send but never persisted it — so `saveLayout`
  stored a `sessionKey` that matched **no server session**. On refresh, `restorePanes` reattached to that dead
  uuid → "could not open" → an empty box ("disappeared"), even though the real conversation was alive under
  `repo@worktree` and still openable from **History** (which is exactly why reopening from there worked). The
  desktop `<select>` path always called `assignKey`, so this only ever bit the phone. Fixed by making
  `pickRepoForActive` bind the key (and reset worktree/status like the desktop path), plus a belt-and-braces
  `saveLayout()` in `dispatchPrompt` whenever `assignKey` corrects a stale key. This is the actual fix behind
  1.5.49/1.5.50's symptoms; the 🐞 restore log from 1.5.51 will now show `reopen … known=true` and a non-zero
  `openReply … tx=`.

## [1.5.51] - 2026-09-03

### Added
- **Restore diagnostic (temporary).** A `localStorage` ring buffer records the Core-workspace boot/restore path
  (route gate pass/park, `loadLayout` result + saved-panes summary, per-pane reattach decisions, `open` reply
  transcript lengths) and **survives the reload**. Read it on mobile via the **🐞** button on the workspace tab
  row (or `window.wsDiagDump()` in a console). Added to pin down the "conversation disappears on refresh" report
  with ground truth instead of inference; will be removed once the cause is confirmed.

## [1.5.50] - 2026-09-03

### Fixed
- **A brand-new Core conversation no longer comes back empty on refresh.** On boot, `restorePanes` only
  reattached panes whose `sessionKey` was already in the saved **history index** (`known`). A freshly-created
  conversation (e.g. a new "stoa explorer" chat — still live, or not yet flushed into that index) was in
  neither history nor the live-session map for a beat, so its pane was **skipped and came back empty** — which
  reads as "the chat box closed / disappeared." Reattach now fires for **any repo-bound pane with an empty
  transcript**, not just indexed ones; the server returns the transcript if the session exists on disk and
  resolves silently if it doesn't (restore-mode `open` timeouts/errors no longer nag), so a never-prompted box
  just stays empty and ready. Combined with the 1.5.49 route fix, a reopened conversation now both *lands on
  the right view* and *rehydrates its messages*.

## [1.5.49] - 2026-09-03

### Fixed
- **Workspace chat no longer "closes" on refresh / PWA reopen (mobile).** The app's `start_url` is `#workspace`,
  but that section is gated behind the live connection. On a cold load the relay + work machine take a beat to
  connect, so the gate briefly fails — and the old code responded with `location.replace("#overview")`, which
  **destroyed the hash** and stranded you on Overview even after the connection landed (you had to re-open your
  chat by hand). Now a gated deep-link is *parked* (hash kept intact, Overview shown as a transient fallback)
  and re-applied the instant the gate passes — a fast recovery poll bounces you back to your chat within ~1s of
  the connection coming up, so a reopened conversation stays open.
- **Auto-continue is now a rolling ceiling, not a hard wall.** The round counter used a fixed cap of 10, so a
  manual "continue" at the limit read a nonsensical **11/10** and auto stayed stopped. The cap is now a dynamic
  ceiling: continuing at the limit (the **▷ Continue (+10)** button, or re-ticking Auto) grants the next batch —
  `10/10 → 11/20 → …` — and auto resumes for that batch, pausing again at each boundary so it still can't run
  away. The ceiling persists across reloads and resets to 10 on any human message.

## [1.5.48] - 2026-09-03

### Added
- **Auto-continue control is always visible + persists.** The Pact-chat suggestion bar now shows the
  Auto-continue toggle at all times once a conversation has a reply — on/off, idle *or* mid-round — with an
  **■ Stop auto** while a round runs, so you can see and change the state at any moment (not only between
  rounds). The Auto state + round count now survive reloads. On **mobile**, the Auto controls fold onto the
  same row as the worktree (`⌂ main`) pill (`pc-toolrow`), compactly, to save a vertical row.

## [1.5.47] - 2026-09-03

### Added
- **StoicSyntax medallion Pact viewer.** `.pact`/`.repl` files render a read-only medallion view by default
  (`pact-medallion.js`), with a per-box **✎ Edit / 👁 Read-only** ticker to switch to the editable
  caret-safe medallion editor. Read-only view has a line-number gutter (fixed width, scales to the file's
  line count) and **word-wraps** long lines (no horizontal scroll), flagging wrapped lines. Read-only **search**
  scrolls the `<pre>` to the match. Pact text size default + minimum is now 11.
- **Idle "suggested next prompt" chip + bounded Auto-continue** in the Pact chat: when idle it offers the
  agent's next step with ↳ Use / ▷ Send; an **Auto** toggle auto-sends when idle (capped at 10 rounds). The
  Auto control is **always visible while running** (with a ■ Stop auto), and its state now **persists across
  reloads** (the loop re-arms and stays controllable).

### Fixed
- **Held scroll is now bulletproof.** A `MutationObserver` re-asserts a Held reader's exact position after any
  DOM change (streaming, full rebuilds, resync, cross-pane), so no paint path can yank you down. Added an
  opt-in scroll-movement logger (`window.scrollDebug(true)` → `window.dumpScrollLog()`).
- **Cursor auto-reveal no longer fires in read-only** (guards for read-only/detached CMs + cancel on read-only render).
- **Cap-colouring classifier** (`pact-medallion.js` + previews, aligned to `StoicSyntax-Prefixes.md`): trivial
  `true` caps (metadata-ignored) and compose-of-bronze stay **bronze**, winning over placement; a non-trivial
  **`GOV`-named cap in the GOVERNANCE region → gold**; `CT_` folds into Construct (`UDCc`) colour; a scope
  prefix like `P|UR_` colours by its real prefix (`UR_`→read), and a **bare prefix** (`P|UR`, `UEV`) colours by
  its class too.

## [1.5.46] - 2026-08-31

### Added
- **Seamless mid-conversation model switching across lanes (native Claude ⇄ OmniRoute), like Cursor.** The
  routing endpoint (`ANTHROPIC_BASE_URL`) is fixed when a session's subprocess spawns, so switching between Direct
  Claude and an OmniRoute model used to only take effect on a *new* conversation. Now `ClaudeSession` re-spawns
  the query on the new lane **resuming the same conversation** (`resume: <sessionId>`) — full context and
  transcript preserved, no interruption. The switch is deferred to the next prompt (any in-flight turn finishes
  undisturbed on the old lane), the queued prompt is handed to the fresh generation via a spawn-generation guard,
  and the session is never ended/errored in between. Switching *among* OmniRoute models (or among Claude models)
  stays a live `setModel` — same gateway lane, no re-spawn — and now passes the lane-native id (drops the
  `omni/` prefix so the gateway recognises it). Covered by new `claudeSession.test.mjs` cases.
- **Mobile model selector for BOTH workspaces.** Core and Pact mobile views had no way to change the model;
  added a shared picker (`buildMobileModelSelect`) docked in each mobile mode strip, flanked by the
  Conversations/Bookmarks bars. It reads the same global catalog the desktop selectors use and applies the pick
  to the live session immediately via the `setModel` control action (and rides the next prompt otherwise). Stays
  in step with the active tab/pane on every paint.
- **OmniRoute readout shows WHICH account served a model.** The header readout now appends the routing origin for
  OmniRoute sessions — e.g. `opus-4-8 · via OmniRoute · Claude (bica.mihai.g)`, `· via OmniRoute · Groq`,
  `· via OmniRoute · Auto` for combos — derived from the picked `omni/<id>` prefix (mirrors the 5 connected
  accounts: Claude/Cursor/Groq/Kimi/OpenRouter). Direct-Claude readouts are unchanged.

### Changed
- **Curated the OmniRoute model catalog to what actually works, labelled by provider.** The selector no longer
  dumps a long list: it now shows the built-in **`auto/*` combos** first (self-healing — route to the best
  connected provider healthy *right now*: best-coding/reasoning/chat/fast/vision/free, cheap, smart,
  Claude-opus/sonnet), then **Claude** base models, then **Groq** chat models — each labelled `Provider · model`
  (e.g. `Auto · best coding`, `Claude · opus-4-8`). Dropped the churny `:free` tail (use `auto/best-free`),
  Claude effort-tier duplicates (`-high/-low/…` — Claudstermind owns effort), and Groq audio/moderation models.
  Entries now carry `provider`/`providerLabel`/`account` metadata for the readout.

### Added
- **Open OmniRoute's admin from anywhere (no new tunnel).** OmniRoute is already registered in
  `LocalHost/registry.json` (port 20128), so it's in the bridge's `mirrorablePorts` and the relay's mirror
  already proxies it — meaning `/mirror/20128/` serves OmniRoute's own dashboard/login **identically from the
  local dashboard and from the relay** (behind the ancient gate), with OmniRoute never leaving loopback. Added a
  one-click **"Open admin ↗"** link in the routing panel's OmniRoute row pointing at `/mirror/20128/`, so you can
  attach accounts / pick combos while away from home. (Also already reachable from the 🪞 Mirror view.)

### Changed
- **The Pact file viewer now runs on the published `stoicsyntax-pact` package.** The read-only highlighter
  (`window.pactHighlight`), the editable CodeMirror mode's classifier (`window.pactClassifyWord`), and the band
  legend (`window.pactBandLegend`) are all generated from `packages/stoicsyntax-pact` — the package is the single
  source of truth. `dashboard/public/pact-highlight.js` is now a **generated** browser build (run
  `npm run highlight:vendor` after changing the tokenizer, never hand-edit it). Aligned the viewer + legend band
  colours to the package palette (compute teal, read cyan, ctor yellow, enforce amber, cap gold, client green,
  orch orange, admin salmon, write red) so the web viewer matches VS Code/Cursor and the explorer. Also
  re-synced the **editable editor** palette (`.CodeMirror .cm-pk-*`), which had silently drifted to an older
  scheme (pastel-blue compute, magenta write, purple orch) despite a comment claiming it matched — the editor
  now renders the same locked palette as the read-only viewer. Tests: 6/6 `pactHighlight` + 4/4 package tokenizer.

### Fixed
- **Held is now absolute — nothing but you moves the scroll.** While scrolled up (Held), the transcript kept
  yanking back to the bottom (Live), especially mid-stream. **Root cause:** the stick-to-bottom controller's
  `sample()` re-derived Live/Held from the scroll position (`pinned = atBottom()`) on *every paint* — so as output
  streamed in and the content grew/clamped near the tail, a repaint read "at bottom" and flipped you to Live.
  Fixed by making `pinned` **owned solely by the user** (the scroll listener sets it); a paint only *reads* it and
  never re-derives it. Also: the controller records the scrollTop each paint leaves and **ignores scroll events
  that land there** (so a reflow/clamp/anchor-restore can't flip the mode), and the Core resync **keeps the live
  streaming buffer while a turn is still running** so a mid-turn heal doesn't blank + shrink the transcript.
- **The "New output" pill stops blinking.** It now appears **only when the content actually grew** (real unseen
  output) rather than on every repaint, and once you scroll to the bottom it's cleared for good — it won't
  re-appear unless *more* new output arrives.
- **Compact now actually works (and confirms itself).** In the Pact workspace, `/compact` was being wrapped in
  the skill preamble / discarded-messages note on any tab whose `started` flag had reset (optimistic-retract
  paths, resume-not-yet-messaged), so the CLI never saw it as a command — it read as plain text and nothing
  compacted. Slash commands are now sent **raw** (no preamble, no wrap, `fresh:false` so they run against the
  existing/resumed conversation). Added a **compaction confirmation**: `toEvent` surfaces the SDK's
  `compact_boundary` system message as a `compacted` event, so both workspaces show **"🗜 Context compacted —
  N→M tokens"** and immediately re-request `contextUsage` (the header badge visibly drops — proof it ran).
  Previously a compact that *did* run looked like it did nothing (the transcript is unchanged; only the hidden
  context window shrinks).



## [1.5.45] - 2026-08-31

### Added
- **OmniRoute in the control app + a system service, so it stops dying.** Installed OmniRoute as a systemd
  service (`omniroute.service`, auto-start on boot, `Restart=on-failure`), so it survives reboots on its own —
  it had no auto-start and kept going down. Wired it into the Claudstermind control app / CLI (`controlPlane`):
  a non-critical `omniroute` unit with **Start/Stop/Restart** buttons and a **health-probe dot**
  (`:20128/api/health` — green = online AND serving, not merely "systemd active"). Its being down never makes
  the overall status "failed" (only critical units do). The polkit rule now covers `omniroute.service` so the
  buttons work with no password.
- **Handoff doc** (`control/OMNIROUTE-LOCALHOST-HANDOFF.md`) for wiring the same Start/Stop into the separate
  LocalHost aggregator repo — status via the health probe, actions via `systemctl` (polkit-allowed), with
  `lib/controlPlane.mjs` as the working reference. So OmniRoute is operable from both faces.

## [1.5.44] - 2026-08-31

### Changed
- **Enabling OmniRoute now needs only a deploy — no systemd/env-file editing.** sessiond reads `OMNIROUTE_KEY`
  from the secret file the user already has (`<secretsDir>/omniroute.txt`) when the env var isn't set, and puts
  it on `process.env` so `workspace._models` (catalog) and `claudeSession` (routing) pick it up unchanged. So a
  normal deploy (which restarts sessiond) makes the `omni/…` models appear — no `EnvironmentFile`, no
  `systemctl edit`. (The `.secrets/omniroute.env` + unit `EnvironmentFile` route still works and takes
  precedence if set.)

## [1.5.43] - 2026-08-31

### Fixed
- **Model dropdown showing only "Default" after a deploy.** The model catalog is answered by the engine only
  while a session is live (`getSupportedModels` needs a running `claude`), and a sessiond restart clears its
  in-memory cache — so right after every deploy the selector was empty until the next turn. The client now
  **caches the catalog in the browser** (`cm_models`) and seeds the dropdown from it on load, so the models
  persist across restarts; the engine's fresh answer replaces the cache whenever one arrives. (Separately: the
  OmniRoute `omni/…` models only appear once `OMNIROUTE_KEY` is set on the sessiond service — that engine env
  step is still required, and the per-turn model readout still needs a live session to report what served.)

## [1.5.42] - 2026-08-31

### Changed
- **Model routing is now a GLOBAL server setting, writable from the remote browser too — not per-device.**
  Reverting 1.5.41's localStorage stopgap: the config lives once on the work machine (`dashboard/data/routing.json`)
  and every client (localhost and every relay browser) reads/writes the SAME value over the tunnel. Implemented
  with the proven `coreBookmarks` pattern — a `routingGet`/`routingSet` bridge handler (agent.mjs) + a
  `/api/routing` GET/POST forward on the relay (`link.relay`, ancient-only for writes). The client is
  server-authoritative again. So enabling OmniRoute or switching the default path on your phone shows up on the
  desktop, and vice-versa.

### Deploy
- Web (dashboard restart) + relay redeploy. agent.mjs is engine-classified, so restart sessiond when idle to be
  safe — though the routing handler runs in the web/bridge, so a web+relay deploy is what actually activates it.

## [1.5.41] - 2026-08-31

### Fixed
- **Model-routing save now works from the relay (remote site), not just localhost.** The relay only proxies a
  fixed set of API paths and has no `/api/routing` handler, so the POST failed there ("Could not save"). Since
  the routing choice is a CLIENT-applied preference, the client now treats **localStorage as the source of
  truth** (works everywhere), with a best-effort POST to sync the local dashboard. Save can no longer fail on a
  missing/blocked endpoint. Trade-off: the preference is now **per-device** (per browser); cross-device sync
  would need the relay→bridge tunnel plumbing, a later option.

## [1.5.40] - 2026-08-31

### Fixed
- **"Could not save" in the Model-routing panel.** The `GET /api/routing` handler had no method guard, so it
  also caught the `POST` — the save hit the read path, returned the UNCHANGED config with no `ok` field, and
  the write never ran (the client read that as "could not save"). Reordered so the POST branch is matched
  first. Also surfaced the server's failure `reason` in the panel's status line (e.g. read-only/cross-origin)
  instead of a bare "could not save".

## [1.5.39] - 2026-08-31

### Added
- **Admin → Model routing panel (the two-path control, wired end to end).** The Admin space gains a "Model
  routing" section: **Direct Claude Code** shown as *Built-in · always on* (no toggle — you can never disable
  your way out of Claude), **OmniRoute** an enable/disable switch, a **default-path** picker (Direct Claude /
  OmniRoute) and a **default OmniRoute model** selector (e.g. auto/best-reasoning). Saved via `/api/routing`.
  Applied client-side: when OmniRoute is disabled its models are hidden from the selector; a NEW chat starts on
  the chosen default path (Core panes AND Pact tabs — Pact now carries a per-chat model and sends it, so the
  default path works there too). Default is **Direct Claude**, so it's dormant/no-change until you flip it,
  and existing chats keep their model. Web-layer — dashboard restart to serve `/api/routing`, no engine restart
  to flip the setting. (Requires the OMNIROUTE_KEY engine env from 1.5.35 for omni models to actually exist.)

## [1.5.38] - 2026-08-31

### Added
- **Model-routing preferences (backbone) — the two-path admin control.** New `lib/routing.mjs` (pure, unit-
  tested) + a `/api/routing` GET/POST on the dashboard persist a per-installation choice: **Direct Claude Code
  is built-in and can never be disabled** (the reliable base), while **OmniRoute is an optional path you enable/
  disable**, and you pick which enabled path a NEW chat defaults to (`defaultPath`: claude | omni, with an
  `omniDefaultModel`). `normalizeRoutingConfig` enforces the invariants (can't default to a disabled path);
  `routingDefaultModel`/`routingFilterModels` are the pure helpers the client will apply (hide omni models when
  disabled; start new chats on the chosen path). This is the persistence + API layer; the Admin UI + selector
  wiring (Core & Pact) land next. Stored in dashboard/data (gitignored); applied client-side, so flipping it
  needs no engine restart.

## [1.5.37] - 2026-08-31

### Added
- **The model selector now offers OmniRoute's LIVE catalog** — pick any useful model your gateway key exposes,
  per chat, with the readout showing exactly what served. `fetchOmniModels` (in `lib/omniRoute.mjs`, unit-tested
  with an injected fetch) pulls `/v1/models` from the gateway, keeps the models from YOUR connected providers —
  `cc/claude-*` (your Claude abo through OmniRoute, incl. effort variants), `auto/*` (incl. `auto/best-coding`),
  `groq/*`, and OpenRouter `:free` — and drops the 300+ unconnected/web-scraper noise. Cached (5 min TTL) with a
  static fallback, so `workspace._models` stays fast and never breaks. **Only active when `OMNIROUTE_KEY` is set;
  a Claude-only setup takes the original synchronous path unchanged.** Confirmed live: real Claude answers through
  `omni/cc/claude-*` (served-as `claude-opus-4-8` → "Anthropic"). Claude-direct stays the default/primary.

## [1.5.36] - 2026-08-31

### Fixed
- **Held no longer jumps your scroll** — a regression from 1.5.34. That change made every resync (including the
  ~20s idle self-heal) fetch context usage, and the answer ran a full `pactChatPaint`/`paintPane` — whose
  `replaceChildren` nudges a scrolled-up (Held) reader's position. A contextUsage answer changes NO messages,
  so it now updates only the header token/context badge + model readout IN PLACE (new `pactUpdateUsageNow`;
  Core updates `usageEl`/selector directly), never repainting the transcript. Held stays held.

## [1.5.35] - 2026-08-31

### Added
- **OmniRoute model routing — run a session on a non-Claude (free/other) model, picked from the model
  selector.** Proven end-to-end: the real `claude` binary completes turns through the local OmniRoute gateway
  (OpenRouter free tiers etc.) via Claude Code's `ANTHROPIC_BASE_URL` override + the OmniRoute gateway key.
  New `lib/omniRoute.mjs` (pure, unit-tested): a model id `omni/<omniroute-id>` (e.g. `omni/auto`,
  `omni/z-ai/glm-5.2:free`) makes `claudeSession` spawn THAT session pointed at OmniRoute instead of Anthropic;
  the selector catalog (`workspace._models`) gains a short curated set of omni picks — but ONLY when
  `OMNIROUTE_KEY` is set, so Claude-only setups are untouched. Config via `OMNIROUTE_KEY`/`OMNIROUTE_URL` on
  the sessiond service (an optional `EnvironmentFile` in `.secrets`). Applied at spawn, so pick an omni model
  on a FRESH chat (a live Claude session can't change its base URL mid-flight). Honest scope: good for cheap
  drafts/chat, weak/flaky for agentic coding — a side lane, not a Claude replacement.

## [1.5.34] - 2026-08-30

### Fixed
- **Context size, fill %, and the model now actually SHOW — the 1.5.31/1.5.32 readouts were invisible in
  practice.** Root cause: `contextUsage` was only requested AFTER a turn's result, so a reopened/idle
  conversation had `contextUsage: null` → no "% ctx", no size, and (since the `init` event had already passed
  before the browser connected) no model either. Now BOTH Core and Pact request context usage on
  load/resync, and read the model straight out of the `getContextUsage()` response (which carries
  `{ totalTokens, maxTokens, percentage, model }`). So on reload an existing conversation immediately shows
  e.g. "1,816,006 tok · 41% of 200k ctx" and "· opus-4-1" — no new turn or engine restart needed.
- **Compact button was easy to miss** (bare 🗜 glyph). Both Core and Pact now label it "🗜 Compact".

## [1.5.33] - 2026-08-30

### Changed
- **Chatbox unification, step 0 (groundwork, no visible change):** extracted the model-name logic into ONE
  pure, unit-tested helper (`chatModelLabel`/`prettyModel`, sentinel-sliced like `wsUsageLabel`) shared by the
  Core selector and the Pact readout, so the "what model is this" label can never drift between the two
  surfaces again. First step toward a single shared chat-controls component (model / context / compact / mode)
  used by both the normal workspace and Pact — today they are separate implementations that diverge.

## [1.5.32] - 2026-08-30

### Added
- **A Compact button in both Core panes and the Pact header.** Clicking it sends `/compact` as the next turn,
  so the CLI summarises the conversation and shrinks its context window (the Agent SDK has no programmatic
  `compact()` — compaction is driven by the slash command). Core queues it while a turn is running (runs right
  after) and refuses on a read-only/no-repo pane; Pact only offers it once a conversation has actually started
  (so `/compact` isn't buried under the skill preamble on a fresh tab).

### Changed
- **The context readout now shows the window SIZE, not just the fill %** — e.g. **"34% of 200k ctx"** instead
  of a bare "34% ctx" — in both the Core pane badge and the Pact header (shared `wsUsageLabel`), with the exact
  `used / max tokens` still in the hover tooltip. So "how full, of how big" is legible at a glance in both
  workspaces. (Model readout landed in 1.5.31; this completes the "what am I on / how full is it" trio.)

## [1.5.31] - 2026-08-30

### Fixed
- **You can finally SEE which model a conversation is running — and "Default" is now Opus.** Three real bugs
  compounded: (1) the client **dropped the model entirely** — the running `claude` subprocess reports its
  actual model in the SDK `init` event (and again on any live switch), the engine forwarded it, but neither
  the Core nor the Pact event router had a handler, so it fell into a catch-all that pushed it as a blank
  transcript row and was never shown; (2) **Pact had no model control or readout at all**; (3) the intended
  Opus default was set as `CLAUDE_WORKSPACE_MODEL=opus` on the **web** service, but sessions run in
  **sessiond**, which never sees that var and whose client forwards no model — so every "Default" session
  silently used the Claude CLI's default (Sonnet-tier), never Opus.
  - **Web (safe to deploy anytime):** both routers now capture `init`/`model` and store the active model.
    Core's selector shows it on the Default option (e.g. **"Default · opus-4-1"**) and the Pact header shows a
    live **"· opus-4-1"** readout. Also fixed a latent `fillModelSelect` bug where an off-catalog picked model
    was never appended to the DOM (so it silently reverted to Default).
  - **Engine (needs a sessiond restart — interrupts in-flight turns, do it when idle):** the versioned
    `deploy/claudstermind-sessiond.service` now sets `Environment=CLAUDE_WORKSPACE_MODEL=opus`, the only place
    a default actually reaches the engine. After the restart, every "Default" session runs Opus.

## [1.5.30] - 2026-08-30

### Fixed
- **The server app is now single-instance.** A second launch (double-click again, or a launcher plus
  `npm run app`) no longer stacks a second tray/window — it hands focus to the already-running copy and exits,
  via Electron's `requestSingleInstanceLock()` + a `second-instance` handler that re-shows the existing window.

## [1.5.29] - 2026-08-30

### Fixed
- **Tunnel probe now works with zero config — the grey "n/a" is gone.** It previously stayed grey unless you
  set `CM_RELAY_URL`; now it reads the **local dashboard's `/api/relay`**, which reports whether the bridge is
  *actually connected* (a better signal than pinging the VPS — that only says the gateway is up, not that the
  tunnel is live). Connected → green, enabled-but-disconnected → amber/red with the state, bridge disabled in
  config → grey **"off"** (not an error). An explicit `CM_RELAY_URL` still overrides with a raw gateway ping.
  New pure `interpretRelay()` (unit-tested) + `probeTunnel()` in `lib/controlPlane.mjs`; CLI hint updated.

### Changed
- **The tray icon is now the circuit-brain mark with a small health-coloured badge** in its corner — so it's
  recognisably Claudstermind while its colour still shows stack health at a glance. Composited in the main
  process from the mark's bitmap; falls back to a plain coloured dot if the mark can't load.

## [1.5.28] - 2026-08-30

### Changed
- **The server app now wears the circuit-brain brand mark.** The window/taskbar icon and the desktop-shortcut
  icon use `claudstermind-mark.png` (copied into `control/electron/brand-mark.png` so the control app is
  self-contained) instead of a plain dot. The **tray** icon deliberately stays the coloured health dot
  (green/amber/red) — its whole job is showing stack health at a glance. Icon-only change; no behaviour moves.

## [1.5.27] - 2026-08-30

### Added
- **Tray icon + live status dot, minimize-to-tray, and a real desktop shortcut for the server app.** The
  Electron control panel now lives in the system tray with a coloured health dot (green/amber/red) that a
  single main-process poller keeps current — so status is visible **even when the window is closed**, and the
  window itself just listens for pushes instead of polling on its own. Closing the window **hides it to the
  tray** (right-click → *Open control panel* / *Quit app*); the two systemd services keep running regardless,
  and only *Quit* exits the app. Ships an app icon (`control/electron/icon.png`, generated by the same pure-
  Node PNG encoder as the tray dot) wired into the window and the `.desktop` launcher, and the launcher is now
  installed to both the app menu and the Desktop as a double-clickable shortcut. Purely additive — nothing in
  the running dashboard or engine is touched; `npm install` once (adds only Electron; existing deps stay
  lockfile-pinned) then `npm run app` or double-click the shortcut.
- Launches with `--no-sandbox` (baked into `main.cjs` and both launchers): Ubuntu 24.04+/26.04 restrict
  unprivileged user namespaces via AppArmor, which otherwise aborts a run-from-source Electron at startup.
  Safe here — the renderer only loads our own local HTML with `contextIsolation` on, no remote content.

## [1.5.26] - 2026-08-30

### Added
- **The "server app" Electron window (Phase 2)** — a single desktop window on the work machine that shows the
  whole stack at a glance and starts/stops it. It's a thin shell over the same `lib/controlPlane.mjs` core the
  CLI uses (so they can't disagree): green/amber/red status dots per unit (engine + dashboard/tunnel) with
  live PIDs, dashboard/internet/tunnel health probes, and **Start / Restart / Stop** (all, or per unit) behind
  a styled confirm — no native popups. It's a **control panel over systemd**, so opening it adopts the running
  services with **zero downtime** (nothing respawns), and closing the window quits only the app, never the
  stack. Ships with a `.desktop` launcher (a Linux "shortcut"), a polkit rule for password-free start/stop,
  and `control/README.md`. Run-from-source (`npm install` once → `npm run app`); no Windows-style installer.
  Purely additive — doesn't touch the running dashboard or engine.

### Added
- **Control-plane core for the forthcoming "server app"** (`lib/controlPlane.mjs` + `control/cli.mjs`) — the
  single on/off + status face for the work machine. The local stack is two **systemd** services (the
  dashboard+bridge/tunnel, and the agent engine), so this is a control panel *over* systemd, not a new
  supervisor: it READS their status + runs health probes, and (with privilege) can start/stop/restart them.
  Because it controls the *same* running services rather than respawning them, adopting a live stack is
  **zero-downtime** — no cutover, no process juggling. Phase 1 is the headless CLI (`node control/cli.mjs
  status` — read-only, safe) and the tested systemctl parser; the Electron window will be a thin shell over
  this same core. **Purely additive** — a standalone tool that touches neither the running dashboard nor the
  engine, so it needs no deploy of the live app.

### Fixed
- **The real reason Sync didn't bring back the last reply: the resync guard compared RAW message counts.**
  The local transcript also holds **live-only rows the server never persists** — `tool_use` / `tool_result`
  (⚙ command + output rows), notes, and migration markers — so its raw length is *always* larger than the
  incoming (persisted-only) transcript. So `pactResyncDecision`'s `incoming ≥ local` guard **rejected the
  replace after any tool-heavy turn**, regardless of conversation size — which is why 1.5.23's "request full"
  didn't help (full was still shorter than the tool-inflated local). The comparison now counts only
  **persisted messages (user prompts + assistant replies)** on both sides, so a genuinely-newer server state
  replaces — while an un-persisted optimistic prompt (a user row, still counted) is still protected. Applies
  to the Sync button, the stale-stream watchdog, and reconnect catch-up. Core was never affected.

### Fixed
- **The Pact chat's Sync (↻) button didn't bring back a just-spawned reply on a big conversation** (a page
  reload did). The manual sync re-opens the stream, which resyncs each tab with a *capped* transcript (last
  250 msgs). On a conversation longer than the cap, that capped transcript is *shorter* than what's already on
  screen, so the `incoming ≥ local` guard rejected the replace and the missed reply never landed — whereas a
  reload starts from an empty transcript, so the same capped tail is accepted. `pactChatResyncAll` now requests
  the **`full`** transcript when the local conversation exceeds the cap, so incoming ≥ local and the missing
  reply surfaces. (This also improves automatic reconnects on big conversations.) The Core cockpit was never
  affected — its resync replaces the transcript unconditionally. Web-only — no engine restart.

### Fixed
- **Your last prompt could scroll out of view in the Pact chat when a turn produced a lot of output.** The
  render window kept the last ~50 *readable* messages, so a single turn that emitted more than that (many
  assistant lines + tool rows) pushed your own most-recent question off the top — you had to hit "Show earlier"
  just to see what you'd asked. The window now **always reaches back to your last prompt** (and everything
  after it), regardless of how many responses the turn produced — bounded only by the hard node ceiling for a
  pathologically huge single turn. (The Core cockpit already caps by whole *turns*, so it was never affected.)
  Web-only — no engine restart.

### Fixed
- **The mobile compose ⌃/⌄ size button looked broken** — it toggled between "autosize" and "collapse to one
  line", but on an empty box autosize *is* one line, so nothing visibly changed. It's now a clear
  **NORMAL ⇄ BIG** toggle in both workspaces: **⌃ enlarges** the typing box to a tall fixed height (42vh — a
  roomy area for composing a long prompt), **⌄ shrinks** it back to the normal auto-sizing box. The box now
  visibly jumps every time. Web-only — no engine restart.

### Changed
- **Mobile workspace controls: Core now flush like Pact, Live/Held moved to the header, both identical.**
  - **Core flush fix:** the empty permission host sat in the flex flow after the mode strip, and `ws-root`'s
    gap added a phantom band below it — so the Core riser tabs never reached the footer nav. It now collapses
    when empty (`.ws-perm-host:empty { display:none }`), so the tabs sit flush on the nav, matching Pact.
  - **Live/Held moved up to the conversation header** (by the title/identity — the "workspace medallion",
    where there's already space) in BOTH workspaces, instead of the bottom controls row. The bottom row is now
    just the two corner tabs — **💬 Conversations [n]** bottom-left, **★ Bookmarks** bottom-right — exactly
    like Ouronet (Controls left, handle right). Both workspaces now use the same structure. Web-only.

### Fixed
- **The riser tabs still had a gap to the footer nav, and were bigger than Ouronet's.** The gap was because
  `--cm-tabbar-h` was hardcoded to 56px while the real footer nav renders ~46px, so the workspace column
  ended ~10px above the bar. Now the actual bar height is **measured** (like Ouronet's `--mobile-tabbar-h`)
  via a ResizeObserver and pinned into `--cm-tabbar-h`, so the workspace column ends exactly at the nav's top
  edge and the tabs sit **flush** on it. Also shrank the tabs (19px tall, 9.5px text) and the Live/Held bulb
  to match Ouronet's compact size. Web-only — no engine restart.

### Fixed
- **The Core workspace's Conversations/Bookmarks riser tabs sat ABOVE the icon control bar instead of on the
  footer nav.** The mode strip was ordered before the icon bar in the DOM, so the tabs floated up a row rather
  than attaching to the footer nav bar like Ouronet's "Controls [N]". Reordered it to render LAST (below the
  icon bar), so the tabs now dock **directly onto the footer nav's top edge**, in the bottom corners. (Pact
  was already ordered correctly.) Web-only — no engine restart.

### Changed
- **Conversations/Bookmarks controls now render as riser tabs glued to the footer nav bar** (both Pact and
  Core mobile), matching the Ouronet "Controls [N]" pattern the design was modelled on. Instead of floating
  pills, they're thin tabs with rounded *tops* and no bottom border — **"💬 Conversations [n]"** docked to the
  bottom-left, **"★ Bookmarks"** to the bottom-right — sitting directly on the top edge of the fixed footer
  nav, with the Live/Held bulb centered between them. (Closed `#main`'s bottom padding on the cockpit views so
  the workspace column reaches the nav's edge, which is what lets the tabs attach.) Web-only — no engine
  restart.

### Changed
- **Core workspace mobile: Conversations + Bookmarks are now thin labeled bars too** (matching the Pact view).
  The icon row had too many square buttons to fit — they overflowed (Send got pushed off-screen). Moved
  **"💬 Conversations"** (with the open-chat-box count) and **"★ Bookmarks"** out of the icon row and into the
  strip below, as thin labeled control bars flanking the centered Live/Held bulb. The icon row now holds only
  ☰ · ⚙ · 📎 · ⌄ · ↻ · ■ · ➤, so everything fits. Web-only — no engine restart.

## [1.5.15] - 2026-08-29

### Fixed
- **Two Live/Held indicators showed at once on the Pact mobile view** (one floating over the transcript text,
  one in the bottom bar — often disagreeing, e.g. "Held" over the text while the bar said "Live"). Cause: a
  chat re-render builds a fresh scroll area with its own fresh bulb, while the previously-docked bulb keeps
  living in the modebar (which sits *outside* the re-rendered area), so they piled up. The bulb is now cleared
  and re-homed on every paint, so **exactly one** shows — the one in the bottom bar.

### Changed
- **Pact mobile: Conversations + Bookmarks are now thin *labeled* bars, not lone icons** — "💬 Conversations"
  with the open-chat count, and "★ Bookmarks" — flanking the centered Live/Held bulb (Ouronet-Controls style).
  Tapping Conversations still opens the full conversations sheet. Reads as a compact controls row and makes it
  obvious what each does. Web-only — no engine restart.

## [1.5.14] - 2026-08-29

### Fixed
- **The Admin page was unreachable on mobile** — the only way in was typing `#admin` into the URL. Admin lives
  in a separate space (not a content SECTION), so it never appeared in the mobile bottom tab bar, and the
  desktop identity-area "Admin" link isn't shown in the phone layout. Added an **Admin tab** at the end of the
  mobile bottom bar (a hairline sets it apart), gated exactly like the desktop link — the local dashboard, or
  the `ancient` role on the live site — so admins never see it missing and non-admins don't see it at all.
  Web-only — no engine restart.

## [1.5.13] - 2026-08-29

### Added
- **Tool output now shows in the reply view — REPL/Bash results are finally visible.** When the agent ran a
  `.repl` test (or any Bash/Read), you saw the collapsed `⚙ Bash` command row but never its *output* — the
  engine had reduced each tool result to a bare count and threw the text away. Now the engine carries each
  result's output (capped, head+tail kept so a giant dump can't bloat the stream), and both surfaces render
  it: the **Pact chat** shows a collapsed **`▤ output · <preview…>`** row you tap to expand the full stdout
  (red-tinted on error); the **Core cockpit** shows it inside the turn's expandable tool group. Live-only
  (like the tool-call rows themselves — not persisted, so it's the running turn's output you're watching).

> ⚠ **Engine change** (`lib/claudeSession.mjs`) — needs a sessiond restart to take effect (hard-kills
> in-flight turns). Deploy when nothing is mid-turn.

## [1.5.12] - 2026-08-29

### Changed
- **Mobile workspace layout cleanup (Pact + Core).**
  - **Pact:** the Live/Held indicator no longer floats over the prompt text — it now sits **centered in the
    row beneath the control bar**, flanked by the **Conversations (💬, left)** and **Bookmarks (★, right)**
    buttons (each still opens its full sheet). The redundant top **tab strip** is gone: only the **current
    conversation's name** shows as a title (with its worktree marker). The compose box no longer has the
    **worktree pill eating a column of the textarea** — on mobile the pill sits on its own short line above a
    **full-width** prompt box.
  - **Core:** added the **compose collapse (⌄/⌃) button** the normal workspace was missing — tap to shrink the
    prompt box to one line (and back), so a long draft stops pushing the transcript up. State persists.
  - Web-only — no engine restart.

### Notes
- **Why REPL/tool output never appears in the reply view:** the agent's *tool results* (Bash/REPL stdout) are
  intentionally **not surfaced** — the engine reduces each tool result to a bare count (`lib/claudeSession.mjs`),
  and the chat only renders the tool *name/command* (the collapsed ⚙ rows), never the output. You see the
  agent's text *summary* of a test run, not its raw output. Wiring the actual output through (capture + an
  expandable row) is a separate feature (an engine change) — noted for a follow-up.

## [1.5.11] - 2026-08-28

### Fixed
- **A lost connection showed a blank void instead of saying so.** When the work machine went offline (home
  internet / dashboard / bridge down), opening Claudstermind on the remote site rendered the header + nav but
  a completely empty content area — no explanation. Root cause: boot fetched `/api/map` unguarded and read
  `MAP.meta.model`, but an offline relay answers with a minimal snapshot (`{ repos: [] }`, no `meta`), so that
  line threw and **aborted boot before any view rendered**. Now: (1) the map load falls back to a safe empty
  shape and every read is guarded, so boot always completes; (2) the live cockpit views (Core, Pact, Mirror,
  Localhost, Usage) — which are useless without the tunnel — render a clear **"🔌 Work machine offline"**
  screen (with a Check-the-connection button) instead of a blank shell; (3) an **error boundary** around view
  rendering turns any unexpected throw into a clear card, never a void; (4) the initial render is wrapped too.
  It **recovers automatically** — the 10s connection poll re-renders the real view the moment the work machine
  is back. The cached Overview / Map / Activity views still work offline (last data + the existing banner).
  Web-only — no engine restart.

## [1.5.10] - 2026-08-28

### Added
- **Pact "Acknowledge (changes)" — a per-worktree diffstat of what the agent modified.** A new footer pinned
  to the bottom of the file-tree column shows one row per worktree the agent has touched: `⌂ main` / `⌥ name`
  with **`+adds −dels · N files`** and an **Acknowledge** button. The count is measured against a baseline you
  advance only when you click Acknowledge — so it **grows across the agent's own commits** (it's a
  commit-agnostic tree-vs-tree diff) and resets to 0 when you acknowledge, exactly matching "if I don't clear
  it, the numbers keep climbing as the agent keeps working." Acknowledge never touches git (the agent's edits
  are already saved/committed) — it just clears the review overlay for that worktree's open files and resets
  the counter. The baseline is stored in the Pact IDE-state, so it **syncs across your devices**. The old
  ambiguous global **"Keep All"** is gone; the per-box **"✓ Keep (N)"** stays for quick in-box review.
- **Core cockpit bookmarks now sync across devices.** A ★ set on your phone shows on your desktop and vice
  versa — the store lives on the work machine (beside the conversation history), keyed by conversation, and
  two boxes on the same conversation stay in step. Offline, the local copy still works and reconciles on
  reconnect.

> ⚠ **Partial engine change** — both features work fully on the **local** dashboard with just a web restart.
> The **remote** (tunnelled) website reaches them through `agent/agent.mjs` (the bridge), which the engine
> loads — so for the diffstat + bookmark sync to work from the remote site, deploy needs a **sessiond restart**
> (hard-kills in-flight turns). Deploy the engine part when nothing is mid-turn; the web half is safe anytime.

## [1.5.9] - 2026-08-28

### Changed
- **Resuming a conversation from History into a new box now actually brings it in — editable.** Two things
  were in the way: (1) only the tiny **▶** icon resumed a row — clicking the row itself did nothing, so
  "click the conversation to continue it in the selected box" silently failed; the **whole row is clickable**
  now (▶ and 👁 still work as before, 👁 = explicit read-only). (2) If the conversation was already open in
  another box, resuming it into a new box forced it **read-only** with a note. That's now dropped: the box
  opens **editable** and both boxes drive the one shared session (updates fan out to both; the server's
  single-writer turn-lock serialises sends), so you can genuinely continue the discussion in the new box.
  Web-only — no engine restart.

## [1.5.8] - 2026-08-28

### Fixed
- **Typing in the Pact compose box got interrupted — focus was thrown out of the field repeatedly**, forcing
  a re-click to keep typing (worst while composing a long prompt). Root cause: every time an agent **turn
  finished** (`result`), the client called `pactEdLoadWorktrees()`, which **unconditionally** rebuilt the
  entire chat (`pactChatRender()`) — recreating the compose `<textarea>` and dropping your keyboard focus. If
  the agent was working while you typed, this fired again and again. Two fixes: (1) `pactEdLoadWorktrees` now
  rebuilds the chat head **only when the worktree list actually changed**, not on every turn — so an ordinary
  turn no longer touches the compose box at all; (2) `pactChatRender` now **preserves compose focus + caret**
  across any rebuild (only when you were actively typing in it), as a safety net for the rarer cases that do
  legitimately rebuild (a worktree created/removed, a tab rebound to main). Your draft text was never lost —
  only focus — and now that's kept too. Web-only — no engine restart.

## [1.5.7] - 2026-08-27

### Fixed
- **A prompt failed with "Path … does not exist" after its worktree was removed/merged out-of-band.** A live
  Pact session pinned to a worktree keeps its original working directory; the server's existing-session path
  reused that cwd without re-checking it. So when a worktree was merged + deleted *by another agent* (outside
  the dashboard's own worktree-remove flow, which never got to clean up the session), the next prompt launched
  claude in a checkout that no longer existed and crashed — even though the chat had correctly reconciled to
  main (migration marker shown, worktree selector on main). The engine now, on the next prompt for an **idle**
  session, retires it when the requested worktree differs from where it's running *or* its cwd has vanished, so
  the conversation is re-homed to the correct checkout and continues there — the same thing that already
  happens when migrating a not-yet-live tab. (A busy turn is never disturbed.) Regression-tested in
  `lib/workspace.test.mjs`.

> ⚠ **Engine change** (`lib/workspace.mjs`) — deploying it needs a sessiond restart that **hard-kills any
> in-flight turns**. Deploy when nothing is mid-turn.

## [1.5.6] - 2026-08-23

### Added
- **A ⤴ Share button on every response** (next to the ★), in both the Core cockpit and the Pact chat. It
  hands the reply off for sharing — on a phone it opens the native share sheet (pick WhatsApp, Messages,
  anything); on desktop it copies to the clipboard (the button flashes ✓ / "paste into WhatsApp"). Because
  WhatsApp understands only a small, *different* formatting set than Markdown, the text is **converted** on
  the way out so it pastes in looking right instead of showing raw Markdown: headings → *bold*, `**x**` →
  `*x*`, `*x*` → `_x_`, `~~x~~` → `~x~`, `[text](url)` → `text (url)`, code fences kept (language tag
  dropped), bullet/numbered lists and `>` quotes preserved, tables flattened. The converter is a pure,
  unit-tested helper (`lib/wsWhatsApp.test.mjs`). Web-only — no engine restart.

## [1.5.5] - 2026-08-23

### Fixed
- **A prompt queued mid-turn (the orange bubble) vanished on reload in the Core cockpit.** When you send a
  prompt while the agent is still working, it's held as an orange "queued" bubble and auto-sent when the turn
  finishes. But that queue lived only in memory, and on a refresh the old unload handler quietly folded it
  into the compose box's draft and cleared the queue — so the orange bubble disappeared from the conversation
  and the message was *not* sent (it was sitting in the input box, easy to miss). The queue is now saved to a
  durable, consume-once store on unload and restored on the next load, so the orange bubble survives a refresh
  and **auto-sends the moment the running turn ends** (via the existing resync→drainQueue path) — matching the
  Pact chat's outbox behaviour. Text always survives; attached images ride along too, and are dropped only if
  they'd bust the storage quota (so at minimum the prompt text is never lost). Web-only — no engine restart.

## [1.5.4] - 2026-08-23

### Fixed
- **Bookmarking a *just-finished* response did nothing (the ☆ button "didn't engage").** Bookmarks are keyed
  by a response's `at` timestamp, but the engine only stamped `at` when it *persisted* a turn — the live
  `assistant` event it broadcast had none. So a freshly-finished reply had no `at`, and the star's click
  handler bailed on its `typeof at === "number"` guard. (Reloading the conversation fixed it, because the
  reloaded transcript *did* carry `at` — which is why older responses could be bookmarked but the newest one
  couldn't.) The engine now stamps `at` **once** and puts it on both the persisted turn and the broadcast
  event, so a reply is bookmarkable the instant it lands — and because it's the *same* value that gets
  persisted, the bookmark survives the next resync (which replaces the message list wholesale). Affects both
  the Pact chat and the Core cockpit (same broadcast path).

> ⚠ **Engine change** — this touches `lib/workspace.mjs`, which the always-up `sessiond` engine loads, so
> deploying it requires an engine restart that **hard-kills any in-flight turns**. Deploy it when nothing is
> mid-turn. The web/app.js half is a normal safe web restart on its own, but the fix only fully works once the
> engine restarts too.

## [1.5.3] - 2026-08-22

### Changed
- **The Pact worktree menu (the ⌥ button in the file-tree header) is now a switcher, not just a manager.**
  Previously it only listed the *named* worktrees (each with merge/remove), and deliberately left `main` out —
  so once the tree was on a worktree like `swp` there was no obvious way to get back to `main` from that menu.
  Now the top of the menu is **"Switch box + tree to:"** listing every worktree **including ⌂ main** (a ✓ marks
  the current one); clicking one switches the active box, and the file tree follows it. The lifecycle actions
  (create, and merge-into-main / remove) moved below into **"Merge / remove a worktree…"**. The per-box footer
  dropdown (which already had ⌂ main) still works the same way; this just makes switching to main reachable from
  the tree header too.

## [1.5.2] - 2026-08-20

### Added
- **A per-box "✓ Keep (N)" button in the Pact editor**, so you can accept the agent's edits to *just that
  box* — the one tied to its worktree — instead of only the global "Keep All". When a box (e.g. one bound to
  the `dpdc` worktree) shows agent edits, a green **✓ Keep (N)** appears in its footer that accepts only that
  box's changes and leaves other boxes' pending diffs alone. The global **Keep All** stays as a convenience
  for accepting every box at once.



### Fixed
- **Switching to a conversation on a phone now lands on its latest response.** The real cause the earlier
  fixes missed: on mobile every Core pane is in the DOM but CSS-hidden, and a pane whose transcript loaded
  *while hidden* can't scroll (its `scrollHeight` is ~0), so it sat at the top — and switching to it (which
  just un-hides it) never re-scrolled. Now activating a pane on mobile **re-follows the tail** once it's
  visible (only when it was pinned to the bottom, so a pane you'd deliberately scrolled up in keeps its
  place). Also force the bottom on a desktop Pact tab switch, which had the same gap.

## [1.5.0] - 2026-08-20

### Fixed
- **Opening the app now lands the Core conversation at the bottom (latest), not scrolled up at the top.**
  1.4.98 fixed view-*switching*, but on a fresh app open the transcript loads *asynchronously* (via the
  resync on stream `hello`) AFTER the grid is built, and that path never forced the scroll. It now lands at
  the bottom on that initial load, with a next-frame re-pin so it can't land a few lines short while the
  layout settles.

### Added
- **Delete a bookmark from the list** — each row in the ★ bookmark list now has a **×** to remove it (the
  star on the response itself still toggles too). Works on desktop and mobile, and updates the list in place.
- **Bookmarks now work in the Pact chat too** (previously Core-only). Every Pact response has a **☆ star**;
  a **★ button** — in the chat head on desktop and the Pact mobile bar — opens the list of starred responses;
  picking one reveals + scrolls to it (fetching full history first if it's older than the loaded window).
  Pact bookmarks are stored in the IDE-state blob, so they **sync across your devices**.



### Fixed
- **A Pact editor box whose worktree was removed now falls back to main instead of showing "⚠ worktree not
  found".** 1.4.94 taught the *chat* to return to main when its worktree is merged & removed, but the
  *editor* boxes (and the file tree) kept pointing at the dead checkout. Now the same reconcile covers them:
  when the live worktree list no longer contains a box's worktree, the box flips back to main and **reloads
  its open files from the main checkout**, and the file tree snaps back to main too. Runs on load, after any
  worktree operation, and after each turn — so a worktree the agent merges & deletes itself is picked up.



### Fixed
- **Entering the Core workspace now lands each conversation at the bottom (latest message).** Rebuilding the
  pane grid (on view-enter / a layout change) makes fresh transcript DOM, which starts scrolled to the TOP —
  so the conversation opened scrolled up instead of at the newest turn. It now force-scrolls to the bottom.

### Added
- **Bookmark responses in the Core cockpit + jump to them.** Every response has a **☆ star** (top-right of the
  bubble); tap it to bookmark (fills gold). A **★ button** — in the pane's compose row on desktop and in the
  mobile bottom bar — opens a list of this conversation's starred responses (each shown as `R#n` + a snippet).
  Picking one **reveals and smooth-scrolls the chat to that answer** (fetching the full history first if it's
  an older one beyond the loaded window) and briefly flashes it. Bookmarks persist per conversation (browser
  storage, per-device). (Pact chat can get the same treatment — say the word.)



### Fixed
- **A dropped reply on a big Pact conversation now recovers instead of staying invisible.** Root cause: the
  Pact resync only replaces the on-screen transcript when the incoming one is `>=` as long (to avoid
  clobbering an optimistically-shown prompt). But a big conversation is loaded as its capped 250-message
  tail, and your just-sent prompt made the local copy 251 — so the self-heal's *capped* resync (250) was
  `< 251` and got **rejected**, even though it carried the reply that had actually been generated and saved.
  The result: the answer was on disk but never appeared. Now, when a tab's local transcript exceeds the cap
  (`PACT_RESYNC_CAP`), the self-heal (when stuck on an unanswered prompt) and the catch-up-on-switch request
  the **full** transcript, which is guaranteed to be `>=` local, so the dropped reply surfaces within seconds.
  (The Core cockpit was unaffected — it replaces unconditionally and doesn't optimistically append.)



### Added
- **Interrupted-prompt management, in both the Core cockpit and the Pact chat.** A prompt whose turn was cut
  off before any reply (engine restart / dropped connection) is now **recognised automatically** — the tab is
  idle, it's the trailing message, nothing answered it — and rendered **dark blue**. It gets two corner
  buttons: a **green ▶ (resume)** on the left and a **red ✕ (discard)** on the right.
  - **▶ Resume** tells the agent it was interrupted and to continue it — it sends a short *"resume my message
    P#n, complete what it asked"* instruction (never a re-paste of your text), the agent picks the work back
    up, and the prompt **stays dark blue** as a "was-interrupted, recaptured" record.
  - **✕ Discard** marks it **red** (dead in the workflow); your **next prompt then tells the agent to
    disregard it**, so it isn't included in processing.
  - State (`interrupted` / `discarded`) is per-prompt and **persisted** — Pact via the IDE-state blob (syncs
    across your devices), Core via browser storage (per-device). Once a reply lands the action buttons drop
    but the colour stays, so the history of what was interrupted/discarded is preserved.



### Added
- **An engine-restarting deploy/reload can now WAIT for running agents to finish instead of only offering
  "do it anyway (lose their work)".** The busy-agent guard used to be two choices — cancel, or interrupt the
  live turns. It's now three: **"Wait for them, then deploy"** (the primary action — drains to idle, then
  deploys, so nothing gets cut off), **"Deploy now anyway"** (the old behavior), or Cancel. Picking "wait"
  opens a small live panel that polls the engine's busy count until it hits zero (a new turn starting just
  extends the wait), with "Deploy now anyway" / Cancel escape hatches. This is the fix for the recurring
  "I deployed an engine change and it killed the turn I was waiting on." Same three-way choice on the
  local Reload guard. (`showModal` gained an optional third button to support it.)



### Fixed
- **A Pact conversation whose worktree gets merged & removed now flips back to `main` automatically**, instead
  of staying stuck showing the dead worktree. When the agent (or you) merges a worktree into main and removes
  it, the tab's binding was left pointing at a checkout that no longer exists — so its next prompt would fail
  "worktree not found". Now the client reconciles every conversation's worktree binding against the live
  worktree list — on load, after any worktree op, and after each turn finishes — and any tab bound to a
  removed worktree returns to `main` with a note. The worktree self-heal was also taught not to re-bind a
  conversation to a worktree that no longer exists. (Merging via the UI's "Merge & return" already did this;
  this covers the case where the agent runs the git merge/remove itself, which the client can't observe live.)



### Fixed
- **Restarting the engine mid-turn no longer loses the reply.** `sessiond`'s shutdown handler used to just
  close its socket and exit — so a `systemctl restart` (SIGTERM) killed any in-flight turn and dropped the
  response blocks it had already produced (the "P#97 got no R#350" incident). It now **flushes every live
  session to disk before exiting** (`WorkspaceManager.persistAll()`), inside the ~90s graceful SIGTERM window.
  The turn is still cut short, but nothing generated so far vanishes.
- **The deploy-safety classifier was under-reporting engine changes.** `DAEMON_PATHS` (the list that decides
  whether a deploy "restarts the agent engine — agents interrupted" vs "web-only — agents keep running")
  omitted several files the engine actually loads via `lib/workspace.mjs`: **`workspaceStore.mjs`,
  `worktrees.mjs`, `claudeKeys.mjs`, `protocol.mjs`, and `agent/agent.mjs`**. A deploy changing one of those
  (e.g. the persistence store) would have been mislabeled "web-only — safe with agents running" when it
  actually needs an engine restart. Now all engine files are listed, so the deploy page's warning + working-
  agent count is accurate. Regression test pins the full set.

### Note
- The deploy page **already** distinguishes engine-affecting deploys ("agents interrupted") from web-only
  ones and shows how many agents are working — so deploying through the UI is guarded. The interruption that
  hit P#97 came from a **manual `systemctl restart claudstermind-sessiond`** (the ats/swp-merge command),
  which bypasses that UI guard entirely; the graceful flush above is what now protects even that raw path.



### Changed
- **The P#/R# position medallions are bigger and easier to read**, and their numbers now use **thousand
  separators** (`R#1,349` instead of `R#1349`). Applied in both the Core cockpit and the Pact chat.

## [1.4.91] - 2026-08-19

### Added
- **Every prompt and response now carries an absolute position number you can refer to** — `P#12` on a
  prompt, `R#34` on a response — a small non-interactive corner tag, in **both** the Core cockpit and the
  Pact chat. The counters are independent (prompts vs responses) and count the WHOLE conversation, including
  turns not currently on screen: the server reports how many prompts/responses precede the loaded window
  (`promptOffset` / `responseOffset` on the capped transcript), so a number means the same thing whether the
  history is fully loaded, truncated to the tail, or partly hidden behind "Show earlier". So you can say
  "re-read R#34" or "go back to P#9" and it's unambiguous.
- **Agent responses now sit in their own rectangle**, like prompts do, so one response = one box = one number
  (a turn that streams several answer blocks gets one numbered box each). Prompts keep their blue box; the
  orange/red queued-prompt boxes are unchanged. Tool-call rows are not boxed or numbered — only prompts and
  responses. Test: `lib/workspace.test.mjs` (offsets on a capped transcript).



### Fixed
- **A reply whose stream events were dropped now shows up in ~8 seconds instead of up to ~25.** The
  "round looks done but nothing appeared after my prompt" desync is recovered by the self-heal re-verify, but
  on the **desktop Core cockpit** that only ran on the 25-second heartbeat (it had no fast local timer like
  the Pact chat's), so a dropped reply could sit invisible for up to ~25s. Added a fast **~4s local self-heal
  timer** (`WS_HEAL_TIMER`) to the Core cockpit — armed on stream open, cleared on leave — and tightened the
  idle-looking-but-recently-active re-verify throttle to **~8s** (`WS_HEAL_ACTIVE_QUIET_MS`) on both Core and
  Pact. The "busy but silent" recovery keeps its 20s threshold (a pane legitimately mid-thought can be quiet
  briefly). Net: a dropped reply/`result` surfaces roughly 3× faster, whether or not the stream is still
  delivering heartbeats.



### Fixed
- **The Pact chat box now populates fast on load instead of sitting blank for ~5 seconds.** The load path
  (`sessionOpen` → `_openSession`) shipped the *entire* saved transcript uncapped — a Master tab's history
  was **2.2 MB on disk**, transferred whole through the tunnel on every page load, which is the mobile stall.
  It also looked up by `repo@<worktree>`, so after the storage-stability fix a migrated tab's file wasn't
  even found there (it populated only via the later resync). Both fixed: the client now loads each tab with
  the scoped `open` (find-by-session-key, so it's worktree-agnostic **and** capped to the last 250 messages,
  same as resync); older turns still load on demand via "Show earlier". `_openSession` is capped too as a
  backstop. Regression test in `lib/workspace.test.mjs`.
- **A loading indicator in the chat box while a conversation is being fetched.** Instead of a blank box for
  the seconds a big/tunnelled transcript takes to arrive, the tab shows an indeterminate progress bar +
  "Loading conversation…", cleared the moment the transcript (or a resync) lands. It self-clears after a
  timeout so a dropped reply never wedges it up.
- **"I had to refresh to see the latest reply" — switching to a conversation now catches it up.** A
  background tab only updated from live stream events, so any dropped on a flaky link left it stale until a
  reload. Activating a tab (top strip or the mobile switcher) now re-asks the server for its authoritative
  state (`pactChatCatchUp`) — `full` when the tab already holds its complete history so the length-guard
  can't reject a new tail turn — so simply *looking* at a conversation shows its newest turns.



### Added
- **A live per-conversation status light in the mobile Pact "Conversations" switcher**, so you can see at a
  glance which agents still need you without opening each one. Each row now leads with a non-clickable dot
  that mimics the send button's colour: **accent/pink = idle** (done — ready for your next prompt), **amber =
  working**, **red = deep work** (still producing after the visible turn ended). It updates live while the
  sheet is open (including background conversations, not just the active one) and carries a tooltip naming the
  state. Colour-blind-friendly fallback aside, the amber/red states also pulse; the pulse respects
  `prefers-reduced-motion`.



### Fixed
- **Migrating a Pact conversation to a worktree no longer splits its saved history or lets the tab silently
  revert to "main".** Two root-cause bugs behind "my ATS/SWP tabs reverted to before I migrated them":
  - **Split storage.** A Pact conversation was persisted under `repo@<worktree>`, so migrating it wrote the
    post-migration turns to a *different* file than the pre-migration ones (same session key, two files),
    and the lookup — which returns only one file and never merges — showed just one half. Now a Pact
    (`scoped`) conversation always persists under the **canonical `repo@main`**, regardless of which worktree
    its agent runs in; the worktree still sets the working directory (edits land in the right checkout), it
    just no longer fragments the history. One conversation, one file, always.
  - **Lost binding.** The worktree binding lived only in the IDE-state layout blob; if that dropped it, the
    tab fell back to "main". Each turn now **records the worktree it ran in**, so the binding self-heals from
    the transcript on reload (`pactChatHealWorktree`), and the "migrated to worktree …" separators are
    **reconstructed from the turns themselves** (`pactDeriveMigrations`) rather than depending solely on the
    layout blob — deduped against any stored markers. Tests: `lib/pactMigrationPlace.test.mjs` (derivation +
    round-trip + dedup), `lib/workspace.test.mjs` (scoped turn persists under `repo@main`, runs in the
    worktree checkout, records its worktree).

### Data
- Recovered and re-unified two conversations (**ATS Audit**, **SWP Audit**) whose histories had been split by
  the old migration bug: each was merged back into a single continuous transcript under `repo@main` with its
  post-migration turns tagged with the worktree, and its tab binding + migration marker restored. Full
  pre-change backups kept under `recovered-chats/migration-restore-backup-2026-08-18/`.



### Fixed
- **A conversation that's still working no longer gets stuck showing "done" after a flaky-connection blip.**
  A turn's `result` flips a tab/pane to idle, but the agent can keep producing in a "deep work" phase whose
  status update is easy to miss on a mobile link — leaving the chat looking finished while the agent works
  on. The self-heal that re-verifies against the server was keyed to the last `result` with only a 2-minute
  window (Pact) or didn't check idle-looking panes at all (Core cockpit), so a long autonomous build or a
  >2-minute drop outran it. Now both surfaces re-verify an idle-LOOKING but recently-active conversation
  against the server for up to 10 minutes (`WS_HEAL_ACTIVE_WINDOW_MS`), keyed to the last real activity (not
  just the last `result`); once a resync catches the deep-work status the normal busy-watchdog takes over. The
  recovery is unchanged if you'd rather force it: tap the **↻** sync button. Also: self-heal/sync resyncs now
  preserve a pane that's showing its full history (`Show earlier`) instead of re-truncating it to the tail,
  and the Core "Reconnected — caught up" note only appears when the resync actually changed something (no
  spam from the periodic verification).



### Fixed
- **The "migrated to worktree …" separator now stays where the migration happened instead of sliding down
  under the latest answer on every reload.** The marker is placed by timestamp — it's spliced in before the
  first message with a later `at` — but `pactTranscriptToMsgs` was **dropping the persisted `at`** off every
  message when it rehydrated the transcript from the server. With no message carrying a timestamp, the
  placement search always came up empty and appended the marker at the very end. Now the conversion carries
  each turn's `at` through, so the separator anchors at its real point in the conversation. Also hardened the
  record side: the marker is stamped strictly after the newest message it follows (`max(now, lastAt+1)`), so
  a small clock skew between the phone and the work machine can't sort it above the answer it belongs under.
  Extracted the placement into a pure `pactPlaceMigrations` helper with regression tests
  (`lib/pactMigrationPlace.test.mjs`).



### Fixed
- **Creating / merging / removing a worktree now works from mobile (through the relay), not just the local
  dashboard.** The "Couldn't create worktree — worktree management isn't available on the running dashboard
  yet, restart it" popup on the phone was misleading: the worktree *lifecycle* action (`POST
  /api/pact/worktree`) had **no route on the relay at all** and no handler in the tunnel bridge — only the
  local dashboard could run it. So on mobile the POST fell through to a 404, which the client reported as
  "restart the dashboard" (restarting couldn't have helped). Now the relay forwards `pactWorktree`
  (create/remove/merge) down the tunnel and the bridge runs it on the work machine, gated ancient-only +
  connected — the same model as the remote file-save (`pactWrite`). The conflict-safe merge is unchanged.



### Changed
- **A big conversation now appears in a fraction of a second on mobile instead of after a 5–20s blank
  wait.** The cause: every page load / reconnect made the work machine ship the *entire* transcript back
  down the relay (a real conversation's mirror was **842 KB on disk**) even though the client only ever
  renders the last ~20 turns — so on a phone you stared at an empty chat while hundreds of KB transferred.
  Now a resync/reopen sends only the **last 250 messages** by default (`WS_RESYNC_MSG_CAP` in
  `lib/workspace.mjs`), tagged `transcriptTruncated` with the true total. Clicking **"Show earlier"** on a
  truncated conversation fetches the rest whole (`full: true`) on demand — so the full history is always
  one click away, but the initial paint no longer waits on it. A pane already showing the full history
  re-requests it whole on reconnect, so a dropped connection never silently drops the revealed older
  messages back off the top. Applies to both the Core cockpit and the Pact chat.



### Changed
- **Worktree create / migrate / merge use in-app modals instead of native browser popups,** and failures
  are surfaced clearly instead of doing nothing. The prompt for a new worktree name, and the migrate /
  merge / remove confirmations, now use the styled `showModal` dialog (⌘/Ctrl+Enter to confirm, Esc to
  cancel). Errors — including **"worktree management isn't available on the running dashboard yet, restart
  it"** when the `/api/pact/worktree` endpoint 404s (the create/merge/remove endpoints ship in an update
  that may not be deployed to the running dashboard yet) — now pop a clear message rather than silently
  failing (the "tried to add a worktree, nothing happened" report). `pactWorktreeAct` detects a 404 /
  non-JSON response and reports it plainly.



### Fixed
- **Worktree migrate/merge no longer reads leftover UNTRACKED scratch files as "your work is at risk".**
  The change-count uses `git status -uall` (includes untracked files), so new scratch/probe/draft files
  (`?` status) that a plain `git commit` doesn't add kept the "N uncommitted changes" popup showing even
  after you'd committed your real edits — looking like a bug.
  - The migrate confirm now **distinguishes** modified tracked files (real edits — commit them to carry
    them) from new/untracked files (names listed; "scratch — safe to leave"). When it's only untracked
    files, the dialog says exactly that and you can just proceed.
  - `mergeWorktree` no longer lets untracked files in **main** block a merge — only tracked, uncommitted
    modifications do (it now checks main with `-uno`). Untracked work in the **worktree** is still flagged
    (it must be committed to be part of the merge). New regression test.

## [1.4.80] - 2026-08-18

### Fixed
- **Mobile layout now triggers on touch devices up to 1180px, not just ≤900px.** A phone/foldable whose CSS
  viewport reports just over 900px (wide/large-screen phones, some foldables) was falling through to the
  full desktop cockpit. The mobile breakpoint is now **width ≤900px OR a coarse-pointer (touch) device
  ≤1180px** — applied to both the CSS media queries and the JS `matchMedia` gates, with the complementary
  desktop `min-width: 901px` rules narrowed to `(pointer: fine)` or ≥1181px so they don't fight it. Desktop
  with a mouse is unchanged (still 900px). If a phone still shows the desktop layout after this, its browser
  is in "Desktop site" mode (reporting a desktop-width viewport) — turn that off.

## [1.4.79] - 2026-08-18

### Fixed
- **Core cockpit: a queued message could get stranded when the turn's `result` event was dropped.** If a
  turn's completion event was lost (a stream hiccup — common on a flaky mobile connection), the pane sat on
  "Thinking" until the heartbeat self-heal **resynced** it to idle. But the resync path never called
  `drainQueue`, so a message you'd typed-ahead (the orange "queued — sending once this turn finishes" box)
  never sent — you'd resend it, leaving a stuck duplicate. The resync handler now drains the queue once the
  true (idle) status is known, so a typed-ahead message always goes out. (The Pact chat already did this on
  resync; this brings the Core cockpit in line.)

## [1.4.78] - 2026-08-18

### Fixed
- **Core cockpit: your own just-sent message now scrolls into view.** The strict dead-bottom threshold
  (1.4.62) exposed a latent gap — the Core pane never force-scrolled to a message you just sent (unlike the
  Pact chat, which always did). So if you were even slightly scrolled up, your prompt landed BELOW the fold
  and looked like it "didn't show" until a reload snapped you to the bottom. Sending now forces the scroll
  (on dispatch AND when the server echoes your turn back), so you always land on your message + the
  "Working…" state — matching the Pact chat.
- **A throw in one pane's paint can no longer freeze all live updates.** `flushPaints` now isolates each
  pane's `paintPane` in a try/catch and logs failures, so a single bad paint can't abort the loop or bubble
  out of the animation frame and stall every future scheduled repaint until a reload.

## [1.4.77] - 2026-08-18

### Changed
- **A conversation's worktree is now an always-visible pill in the compose bar (lower-left).** Previously the
  worktree control only appeared in the chat header, and only once a worktree existed — so you couldn't tell
  what a conversation was tied to (or bind it) before creating one. Now every Pact conversation shows a
  **⌂ main** / **⌥ <worktree>** pill at the bottom-left of the compose box, always. Click it for a
  state-aware menu: **before the first message** → pick which checkout it starts in, or **＋ New worktree…**
  to create + bind one on the spot; **after it's started** → migrate to another worktree, or merge back to
  main & return. The old header selector/⇄ button were removed (folded into the pill).

## [1.4.76] - 2026-08-18

### Fixed
- **HOTFIX: the Pact workspace failed to load on a fresh page.** The tree-header worktree chip added in
  1.4.73 wired itself onto `PACT_ED` (`PACT_ED.treeHdWt = …`) during the tree shell build — which runs
  BEFORE `pactEdInit()` creates `PACT_ED`. On a fresh load `PACT_ED` is still `null`, so the assignment
  threw and took the whole Pact view down with it (a stale `PACT_ED` from a prior in-session view masked it
  until a real reload). Moved the assignment to just after `pactEdInit`, with the other `PACT_ED.*` wiring.

## [1.4.75] - 2026-08-18

### Added
- **Conversation worktree migration — Stage 2: merge to main & return, + persistent markers.** The head
  **⇄** control on a started conversation is now a menu:
  - **"Merge <worktree> into main & return"** — runs the conflict-safe merge (aborts + leaves main
    untouched on conflict; needs both checkouts committed-clean), returns the conversation to main, drops a
    green **⌥ returned to main (merged "ats")** separator, and offers to remove the merged worktree.
  - **"Return to main (no merge)"** — flip the conversation's cwd back without merging.
  - **"Migrate to another worktree…"** — the Stage-1 move.
  This completes the round-trip you drive from the chat: move a running conversation into a worktree, work
  in isolation, then merge it back and return — context unbroken the whole way, each hop marked by a line.
- **Migration markers now persist across reloads.** Each move is recorded on the conversation
  (`t.migrations`) and re-spliced into the transcript in chronological order on every rehydrate/resync — so
  the separator lines survive a reload and a reconnect, not just the live session.

## [1.4.74] - 2026-08-18

### Fixed
- **Pact chat "Show earlier" reveals 100 at a time and keeps your scroll put** — instead of loading the
  ENTIRE conversation and jumping you to the very top. Each click loads the previous 100 messages above
  while the message you were reading stays exactly where it is (the stick controller's anchor now skips
  the "Show earlier" chip, so it holds a real message in place as older ones load in). The chip shows how
  many older messages remain.

### Added
- **Migrate a running conversation to a worktree (worktree migration — Stage 1).** A started Pact
  conversation now shows a **⇄ <worktree>** button in its head: migrate it to another git worktree — or
  back to main — WITHOUT losing context (the SDK session continues; only the agent's `cwd` changes for
  future turns). A **labeled separator line** is dropped into the transcript marking the move
  (`⌥ migrated to worktree "ats"`), and uncommitted work in the current checkout is flagged (it stays
  behind — commit first to carry it). A new worktree name creates it on the spot. (Stage 2: "merge to main
  & return" with the conflict-safe merge + the return marker.)
- **Commit-before-migrate baked into the Pact agent's skill preamble** — the agent is now instructed that
  if asked to move/switch a conversation to another worktree (or merge one back), it must FIRST commit all
  uncommitted changes so nothing is lost, and never migrate/merge a dirty tree.

## [1.4.73] - 2026-08-18

### Added
- **Pact IDE worktree binding — Stage 3 polish: the file tree follows the active box's worktree.** The file
  tree, its change-coloring, and the **Changed** panel now reflect the **active editor box's worktree** — so
  browsing shows the checkout you're actually working in, and clicking a file opens the right copy. It only
  re-scans when the active worktree genuinely changes (ordinary box/tab focus within one worktree doesn't
  thrash the tree; expanded folders are preserved). A small **⌥<name>** chip in the tree header shows when
  you're browsing a non-main checkout. **Pact chat history** rows now show a **⌥<worktree>** badge for a
  conversation that ran in a worktree, and reopening one restores its worktree binding (the session rows
  already carried the worktree — now it's surfaced and honored end-to-end). This completes the worktree
  feature's polish.

## [1.4.72] - 2026-08-18

### Added
- **Pact IDE worktree binding — Stage 3: manage worktrees + merge-to-main from the workspace.** A new **⌥
  Worktrees** menu in the Pact tree header lets you, without leaving the workspace:
  - **Create** a worktree (an isolated checkout + branch off HEAD) — its selectors then appear on boxes/chats.
  - **Merge a worktree into main** — the deliberate, visible answer to "how do I patch the parallel
    work-streams together". It's **conflict-safe**: both checkouts must be committed-clean first (a merge
    only takes committed work), and if the merge would conflict it is **aborted and main is left exactly as
    it was**, with the conflicting files reported for a manual resolution — never a half-merged tree.
  - **Remove** a worktree (keeps its branch + commits; unbinds any box/chat that pointed at it).
  New `worktrees.mergeWorktree` (+ tests: clean merge, uncommitted-refusal, conflict-abort-safety), a
  local-only `POST /api/pact/worktree` (create/remove/merge), and `pactFs.pactWorktreeAction`. This
  completes the worktree feature (Stages 1–3): bind a box + a chat to a worktree, let its agent work in
  isolation, then merge it back on your terms. (Deferred polish: the file tree + change-coloring following
  the active box's worktree, and Pact history rows carrying each session's worktree.)

## [1.4.71] - 2026-08-18

### Added
- **Pact IDE worktree binding — Stage 2: each chat conversation runs in its own worktree.** A conversation
  can now be bound to a git worktree from a selector in the chat head — its agent runs with `cwd` set to
  that checkout, so its Edit/Bash act on the isolated worktree's files (and an editor box bound to the same
  worktree, from Stage 1, shows those edits). This is the piece that lets 3 parallel agents work without
  touching each other's files: bind conversation A → `ats`, B → `swp`, C → `main`, and they're physically
  isolated. The binding is **set before the first message and locked once the conversation starts** (its
  `cwd` can't shift mid-chat), threaded through the prompt, session-open, and delete; persisted in the
  saved layout; and shown as a small `⌥<worktree>` marker on the tab. The engine already resolved
  `repo@worktree` → cwd (shared with the Core cockpit), so this is client-only — a reload picks it up.
  Pair a chat + an editor box on the same worktree for a fully isolated work-stream; merge the branches
  when done (Stage 3 will add an in-IDE merge helper).

## [1.4.70] - 2026-08-18

### Added
- **Pact IDE worktree binding — Stage 1: each editor box can be tied to a git worktree.** When the Ouronet
  repo has a worktree beyond `main`, every editor box's control strip shows a small worktree selector.
  Bind a box to a worktree and **every file you open in it reads and saves from that checkout** — so you
  can keep "all my ATS files in box 3 (ats worktree)" fully isolated from "all my SWP files in box 2 (swp
  worktree)". The whole editor read/write path is now worktree-scoped:
  - New `/api/pact/worktrees` lists the repo's checkouts; `pactFs.pactRootFor` maps a worktree name → its
    folder (main, or `.worktrees/<repo>/<name>`), returning **null for a missing worktree — never silently
    main**, so an isolated box can't leak writes into the primary checkout.
  - `worktree` threaded through tree/file/changed/head reads, the save (POST), the agent-edit re-read, and
    the HEAD-diff — locally AND through the relay + bridge, so remote works the same.
  - Each tab remembers its box's worktree; switching a box's worktree reloads its open files from the new
    checkout (and refuses if the box has unsaved edits, so nothing is lost). The binding persists in the
    saved IDE layout. The conflict guard from 1.4.69 now applies per-worktree automatically.
  Scope note: the file **tree** and its change-coloring stay `main`-scoped for now (paths are shared across
  worktrees); binding the **chat/agent** to a worktree so it edits that checkout is Stage 2.

## [1.4.69] - 2026-08-18

### Fixed
- **Pact editor could silently overwrite on-disk edits (shared-worktree data loss).** The editor saved
  files with a blind write — no check that the file still matched what it had loaded — and a silent
  5-minute autosave fires unattended. A tab you'd edited (dirty) is deliberately NOT resynced from disk,
  so if the agent (or another session sharing the same `repo@main` checkout) changed that same file, the
  autosave would write the box's stale buffer over those edits, reverting the file to an old snapshot with
  no prompt. This matches the reported "uncommitted work reverted to a mid-session snapshot" loss. Added
  an on-disk **conflict guard**: `pactFs.writeTextFile` now takes `{ expected, force }` and refuses to
  overwrite a file that diverged from the editor's baseline (returning the current bytes to reconcile),
  threaded through the local endpoint, the relay `pactWrite` forward, and the bridge so remote saves are
  guarded too. Autosave can never force (it warns and stops on a conflict); a manual Save-All/⌘-S asks
  before overwriting. New regression test in `lib/pactFs.test.mjs`. Note: the agent-edit review + "Keep
  All" were already safe (they treat disk as the source of truth and write nothing). Recommendation for
  concurrent work: run each session in its own `repo@<worktree>` rather than several on `repo@main`.

## [1.4.68] - 2026-08-18

### Fixed
- **Core mobile overhaul — Stage 3 (polish).**
  - **New folder / New repo** are reachable again on a phone — relocated into the ☰ drawer (their desktop
    toolbar home is hidden on mobile), wired to the same handlers.
  - The **conversations / settings sheet is now a true modal** — raised above the fixed bottom nav
    (`.ph-tabbar`) so the nav can no longer poke through the bottom of an open sheet.
  - **Removed a redundant bottom inset** on the control bar: `body.ws-full` already reserves the bottom
    nav's height, so the extra `safe-area-inset-bottom` was leaving a dead gap under the bar.
  - Bar buttons get `touch-action: manipulation` (no double-tap zoom).
  The per-pane background-work badge and activity line were never lost — they live in the pane's own
  header, which stays visible. This completes the Core mobile overhaul (Stages 1–3); the desktop cockpit
  is untouched throughout.

## [1.4.67] - 2026-08-18

### Changed
- **Core mobile overhaul — Stage 2: switcher + settings move to bottom sheets, reclaiming the top rows.**
  Building on Stage 1's bottom bar:
  - **💬 Conversations** button opens a slide-up sheet listing every open pane (switch · close · ＋ new),
    replacing the top tab strip — which is now **hidden**, reclaiming that row. A count badge on 💬 shows
    how many conversations are open.
  - **⚙ Settings** button opens a sheet with the active pane's own controls (repo · worktree · model ·
    effort · mode) — the live `.ws-pane-controls` node is borrowed into the sheet (all its handlers intact)
    and returned on close.
  - The **desktop toolbar is hidden on mobile** too, so the active pane now owns nearly the whole screen.
  Single-pane focus and the repos/history drawer (☰) are unchanged; desktop is untouched. Stage 3 (polish:
  background-work badge, activity feed, new-repo access, safe-area tuning) follows.

## [1.4.66] - 2026-08-18

### Added
- **Core workspace mobile overhaul — Stage 1: a Pact-style bottom control bar.** On a phone, the active
  pane's actions now live in a fixed **bottom bar** (☰ drawer · 📎 attach · 🕐 history · ↻ sync · ■ stop ·
  ➤ send) instead of the vertical round-button column crammed inside the compose row — so the **compose
  textarea gets the full width**, matching the Pact mobile chat. A thin strip above the bar hosts the
  active pane's **Live/Held** scroll bulb. The bar drives whatever pane is active and reflects its
  working/deep-work state; single-pane focus, the top tab switcher, and the repos/history drawer are
  unchanged. Desktop is untouched (the bar is mobile-only). Stages 2–3 (controls drawer, history sheet,
  moving the switcher into the bar, polish) follow.

## [1.4.65] - 2026-08-18

### Changed
- **The Live/Held scroll-mode bulb moved off the transcript text.** It used to float bottom-left over the
  messages, obstructing text. Now:
  - **Desktop (Core + Pact):** it docks just **above the Send button**, where there's nothing to obstruct.
  - **Pact mobile:** it sits in a thin **mode strip directly under the control bar** (bottom of the chat),
    so on a phone you can still tell at a glance whether an incoming reply will scroll the chat or hold
    your scrolled-up position.
  The controller now exposes `dockMode(mountEl, cls)` so each surface can home the one bulb where it fits;
  placement variants are `--dock` (above Send), `--bar` (mobile strip), and `--float` (legacy bottom-left).

## [1.4.64] - 2026-08-18

### Fixed
- **Pact chat "show earlier" cap now counts READABLE messages, not tool rows.** The 1.4.59 cap sliced the
  last 60 raw messages — but collapsed tool_use rows (the Read / Bash / Edit lines) counted toward that 60,
  so a tool-heavy turn filled the window with collapsed rows and left only a handful of actual text
  replies visible above the "show earlier" ceiling. The window now guarantees the last **50 readable
  (user/assistant) messages**, with interleaved tool rows riding along for free, bounded by an absolute
  **400-node** ceiling so a pathological tool-row flood still can't blow up the DOM. New pure helper
  `pactVisibleStart` (+ `lib/pactVisibleStart.test.mjs`, 6 cases).
- **Scroll anchor capture is now O(log n).** With the larger window, the stick-to-bottom controller's
  anchor capture switched from an O(n) `getBoundingClientRect` sweep to a binary search over `offsetTop`
  (~9 reads for 400 nodes), so sampling stays cheap even mid-stream on a long conversation — the smooth
  scrolling from 1.4.62 is preserved.

## [1.4.63] - 2026-08-18

### Added
- **Scroll-mode "bulb" — a persistent, always-visible readout of the chat's follow mode (Core + Pact).**
  A small badge at the bottom-left of every transcript shows which mode you're in: green **● Live** (you're
  at dead bottom — incoming messages scroll into view automatically) or amber **● Held** (you've scrolled up
  — incoming messages stay put and won't move your view). Unlike the "↓ New output" pill (which only appears
  when new output lands while you're scrolled up), the bulb is always shown, so you can tell at a glance how
  incoming replies will behave. Click it to jump to the latest and go Live. It's driven from the exact same
  `pinned` state the scroll behavior uses, updated on every scroll and every render, so it can never
  disagree with what actually happens.

## [1.4.62] - 2026-08-18

### Fixed
- **Scroll no longer gets dragged down by an incoming reply unless you're at dead bottom (Core + Pact).**
  Two fixes to the shared stick-to-bottom controller:
  - **Strict dead-bottom detection.** The Core transcript used a 48px "near bottom" band, so scrolling up
    even a line or two still counted as "at the bottom" and re-snapped you down on the next streamed
    chunk. Lowered to a 4px rounding tolerance (what Pact already used) — now only a genuine dead-bottom
    position follows the tail; any scroll-up holds your spot until you return by hand or tap "↓ New output".
  - **Anchor preservation when scrolled up.** `apply()` used to just leave `scrollTop` untouched, which is
    only correct when new content lands BELOW the viewport. When content changed ABOVE the fold — the
    Core transcript evicting its oldest turn past the 20-turn render cap, the live→final node swap, a full
    re-render — a scrolled-up reader's view still jumped. The controller now snapshots a visual anchor in
    `sample()` (the first child crossing the scroller's top edge) and restores it in `apply()`, so the
    exact content you're reading stays put no matter where the DOM changed. For the common below-append
    case the restore is a no-op, so following-the-tail behavior is unchanged.

## [1.4.61] - 2026-08-18

### Fixed
- **Pact chat typing hang — the actual root cause (follow-up to 1.4.59's message cap).** Only the Core
  cockpit's panes had `contain: layout paint`; NONE of the Pact containers did. So every keystroke in the
  Pact compose box — whose autosize does `height:auto` then reads `scrollHeight` — forced a whole-page
  synchronous reflow that re-laid-out **every open CodeMirror editor box** (the heavy DOM), which is why
  Pact hung while Core stayed smooth. Added `contain: layout paint` to `.pact-ed-group` (each editor box)
  and `.pact-chat` / `.pact-term`, fencing the editor grid's layout off from the compose reflow — the same
  isolation Core has had. The 1.4.59 message cap still helps (smaller chat list); this fixes the real
  multiplier. CSS-only — a normal reload (the service worker fetches `.js`/`.css` network-first) picks it up.

## [1.4.60] - 2026-08-18

### Fixed
- **A prompt sent right before an interrupt/crash/restart no longer disappears from the conversation.**
  The dashboard replays each conversation from its own on-disk **mirror**, which was only written at a
  turn boundary (`_persist`, on the `result` event or a clean stop). So a prompt whose turn never reached
  one — you hit Stop and the SDK interrupt hung, the daemon was restarted mid-turn, or the turn crashed —
  lived only in memory and vanished from the mirror on the next reload, even though Claude's own session
  log still had it. Reloading history couldn't bring it back (the UI replays the mirror, not the SDK log).
  Now the user turn is **persisted the instant it's accepted** (persist-on-send, in both the new-session
  and existing-session paths), closing that window. New regression test: a prompt whose turn hangs with no
  `result` is still on disk for the display path. The real SDK session id now rides on the assistant reply
  (always present in a real turn) and, for resumed sessions, is stamped on the prompt at send time.



### Fixed
- **Typing in the Pact compose box no longer hangs on a big conversation.** The Pact chat rendered
  *every* message of a tab into the DOM, so a long Master conversation stood up thousands of nodes —
  and each compose-box autosize (`height:auto` → read `scrollHeight`) then forced a layout of that whole
  giant tree on every keystroke. The Core cockpit stays smooth because it caps rendered turns
  (`WS_TURN_RENDER_CAP`); Pact now does the same via `PACT_MSG_RENDER_CAP` (60 messages) with a "▲ Show N
  earlier messages" chip (`t._showAll` lifts the cap). The tail always shows; the standing DOM stays small.

### Added
- **Reveal-in-tree in the Pact IDE (VS Code-style auto-reveal).** Selecting a file — switching editor
  tabs, opening from the tree, or clicking into a box — expands the file tree down to that file, scrolls
  it into view, and flashes + accents its row. Also available via the tab right-click menu ("Reveal in
  tree"). Walks ancestor dirs shallowest-first, awaiting each lazy folder load; a newer reveal cancels an
  in-flight one. New: `pactTreeReveal()`.
- **Usage tab now labels each key with the Claude account it authenticates as** (email · subscription)
  when the SDK surfaces it, via a new `ClaudeSession.getAccountInfo()` (SDK `accountInfo()`), recorded
  per key at turn-end alongside usage.

### Changed
- **Corrected the "plan usage unavailable" guidance.** Research (SDK bundle + Anthropic issue tracker)
  confirmed `claude setup-token` mints a token with only the `user:inference` scope, while plan
  rate-limits (and account email) require `user:profile` — a scope only the interactive `claude /login`
  / Claude Desktop OAuth flow grants, and one that re-minting a setup-token cannot add. The Usage tab's
  unavailable notice now says exactly this instead of the earlier (wrong) "re-mint with setup-token" hint.

## [1.4.58] - 2026-08-18

### Fixed
- **Usage tab now tells the truth when plan usage is unavailable.** The SDK's experimental rate-limit
  surface returns `rate_limits_available: false` (and null limits) for API-key / Bedrock / Vertex auth
  **or an OAuth token minted without the plan-usage scope**. The card used to show a misleading "fills in
  once this key runs a turn" in that case — it never would. It now distinguishes three states: live
  usage bars, **"plan usage isn't available for this key"** (with the `claude setup-token` re-mint hint),
  and "no usage recorded yet — run a turn or Refresh". The engine records the `available` flag + a
  `checked` timestamp so the tab can pick the right one.
- **Usage is auto-recorded at every turn-end**, not only when a client asks. Previously only the Pact
  chat requested `usageLimits` (and the Core cockpit never did), so prompts run in Core populated
  nothing. `_onEvent` now fires a fire-and-forget `getUsageLimits()` on each `result` — the streaming
  session's SDK query is still open at that point, so it works — keeping the Usage tab and the proactive
  percentage-based failover current regardless of which surface ran the turn.

## [1.4.57] - 2026-08-17

### Added
- **Workspace → Usage tab: multi-key OAuth store with automatic failover + a plan-usage viewer.** A new
  Tier-2 **Usage** button sits alongside Core / Pact / Mirror / LocalHost, so account usage no longer
  burdens the Core and Pact workspaces. It shows every configured OAuth key as a card — name, a safe
  fingerprint (never the raw token), **● active** / **⚠ exhausted** badges, and 5-hour + 7-day utilization
  bars with reset times (plus per-model Opus / Sonnet when present). A refresh button re-polls live.
- **Multiple, named OAuth keys.** Keys live in `.secrets/claude-oauth-keys.csv`, one per line as
  `<token> ; <name>` (comma also accepted; name optional → "Key N"; `#` comments and blanks ignored;
  duplicate tokens deduped). The legacy single-token `.secrets/claude-oauth-token.txt` still works and is
  read as one key ("Key 1"). New store: `lib/claudeKeys.mjs` (`parseClaudeKeys`, `serializeClaudeKeys`,
  `readClaudeKeys`, `keyFingerprint`, `usageExhaustion`, `pickActiveKeyIndex`) with `claudeKeys.test.mjs`.
- **Automatic failover to the next key** when the current one's **5-hour or weekly** limit is exhausted.
  Exhaustion is detected two ways: the SDK's experimental rate-limit surface reporting a window at ≥100%,
  or a mid-turn rate-limit / quota error (the key is then blocked until its known 5-hour reset, or a
  1-hour cooldown if unknown). Each turn's `_prompt` picks the first non-exhausted key; if all are blocked
  it uses the one that frees soonest. The Usage tab reflects the active pick and each key's block window.

### Changed
- The plan usage-limits **badge was removed from the Pact header** (added in 1.4.56) — that data now lives
  in the dedicated Usage tab. The Pact stream still requests `usageLimits` on connect so the engine keeps
  the active key's per-key usage record fresh.

## [1.4.56] - 2026-08-17

### Added
- **Plan usage-limits badge in the Pact workspace.** The header now shows the account's rolling rate-limit
  utilization — a compact **"5h X% · 7d Y%"** badge, with a full breakdown in the tooltip (5-hour + 7-day
  windows with reset times, plus per-model / Opus / Sonnet usage). It tints **amber** as you approach a
  limit (≥80%) and **red** when nearly capped (≥95%). This is the same account-wide data the Core cockpit
  already surfaced, now in the Pact chat too. Refreshed when a turn finishes and on stream (re)connect;
  hidden until there's a live session to read it from. (The data is the SDK's EXPERIMENTAL usage surface, so
  it can change or be unavailable — the badge just hides itself then.) Pure formatter `pactUsageLimits` +
  `lib/pactUsageLimits.test.mjs`.

### Fixed
- **The 10-family Pact coloring is now exact everywhere — including the deleted lines of a diff.** Those red
  removal lines are rendered by the static `<pre>` highlighter (`pact-highlight.js`), which used its own
  internal classifier and so kept the old bands (the one gap noted in 1.4.54). It now routes each word
  through the wrapped global classifier (`root.pactClassifyWord`), so the static highlighter and the editable
  CodeMirror view share ONE source of truth — the StoicSyntax families. New/renamed prefixes (`URH_`,
  `URCx_`, `CT_`, `UEV_IMC`, aux dimming, `A_`/`C_`→RECIPE, `URD_`→HEAVY-READ amber) now color correctly on
  removed diff lines too. Falls back to the local band classifier if the wrapper isn't loaded. Verified by a
  test that runs the real `pactHighlight()` through the wrapper.

### Changed
- **Pact syntax coloring reworked to the 10-family StoicSyntax taxonomy** (source of truth:
  `OuronetInformational/StoicSyntax-Prefixes.md` §4). Every function/capability prefix now colors by its
  semantic family, with two rules enforced by the palette:
  - **HEAVY-READ is LOUD (amber, bold)** — `URH_`/`URHC_` (and the live `URD_`/`URDC_` migration spelling)
    scans jump out so a reviewer instantly spots one and checks it's off the execution path.
  - **`…x` auxiliaries inherit their base family's hue, dimmed + italic** — they read as "the helper of the
    thing above," never a new colour.
  - Families: **COMPUTE** (`UC_/UCk_/UCx_`) · **READ** (`UR_/URC_/URCx_/URU_`) · **HEAVY-READ ⚠**
    (`URH_/URHx_/URHC_/URHCx_`) · **ENFORCE** (`UEV_/CAP_`, red) · **CONSTRUCT** (`UDC_/UDCx_`) ·
    **CONSTANT** (`CT_`) · **WRITE** (`WI_/WU_/WW_`, magenta) · **RECIPE** (`A_/C_/CC_`, one bold green
    hue) · **PROTECTED** (`XI_/XE_/XB_`, purple) · **STRUCTURAL** (`GOV/P|/SECURE/UEV_IMC`, dim grey).
  - Migration spellings colored identically (`URD*≡URH*`, `UCK≡UCk`, `*X≡*x`). Module/table scopes
    (`SWP`, `AQP`, `DPNF`, …) are never colored as classes — only the class token is. Legend + the deleted-
    diff-line fallback re-pointed to match. Full family classifier tested in `lib/pactAuxColors.test.mjs`.
  - Applies to the editable editor and diff view (which read the family classifier). The deleted lines in a
    diff render via the read-only base highlighter (`pact-highlight.js`, not editable) — their legacy classes
    are re-hued to approximate the new palette, but a few (e.g. `URD_` amber, `A_`/`C_` green) can't be as
    precise there without editing that file.

## [1.4.53] - 2026-08-17

### Added
- **Copy button on the Pact chat's code blocks.** A code block in an agent reply (e.g. a handoff / copy-paste
  window) now has a ⧉ copy button in its top-right corner — one tap copies the block. The Pact chat renders
  markdown via `mdRender`, which (unlike the Core cockpit's own renderer, which already had copy buttons) had
  no copy affordance. On touch the button stays clearly visible (no hover).

## [1.4.52] - 2026-08-17

### Added
- **Pact coloring: URD/URC auxiliary prefixes now share their parent's color.** `URDX` / `URDXX`
  (auxiliaries of a `URD` function) now color the same as `URD` (derived-reads blue, `pk-readd`), and
  `URCX` / `URCXX` (auxiliaries of a `URC` function) color the same as `URC` (reads blue, `pk-read`). Added
  to the editable/diff editor's classifier wrapper (same mechanism as the earlier `CC_`/`AA_` doubled
  prefixes), matching the base band boundaries (segment start, optional write-count digits, `_`/`>`/`|`
  trailer). Covered by `lib/pactAuxColors.test.mjs`.

### Changed
- **Core cockpit: the live turn no longer re-renders every item on each event.** The Core transcript was
  already well-optimized (finalized turns are cached whole, old turns hide behind "show earlier", only the
  growing last turn re-renders) — but *within* that last turn, every item (including markdown-heavy assistant
  messages) was re-parsed on every event. Now each item's rendered node is cached on the message (the same
  per-node caching added to Pact chat in 1.4.50), so a big in-flight turn with lots of tool calls + long
  replies stays smooth. Finalized-turn caching and the render cap are unchanged; a resync/reopen still swaps
  the transcript array (fresh objects, no stale nodes).

### Changed
- **Pact chat is much smoother on a long conversation — no more stall on every event.** Each incoming event
  (your echoed prompt, a tool call, the reply, the result, a status flip, a resync) re-rendered the ENTIRE
  transcript — re-parsing every message's markdown + code-highlighting and rebuilding the whole DOM. Now each
  message's rendered node is **cached on the message** (its content is immutable once shown; the "Thought
  for…" stamp busts the cache for just that one reply), so a paint only renders the NEW message and reuses
  the rest. That removes the drag when sending a prompt / mid-turn on a big chat — and, as a bonus, a
  tool-call you expanded stays expanded across updates instead of collapsing on every event.
- **Faster app loads on mobile — vendored CodeMirror is now cached.** The service worker treated the large,
  never-changing CodeMirror library + addons (`/vendor/…`, ~15 files) as part of the always-fresh app shell,
  re-downloading them over the tunnel on every load. They're now served **cache-first** (fetched once, then
  instant), while the actual app code (app.js/styles.css/etc.) stays network-fresh so a deploy still shows up
  immediately. Cache name bumped to `cm-shell-v3`.

### Fixed
- **A Pact chat no longer shows a different name on phone vs. desktop (e.g. "[Pact IDE — auto-skill] You are
  working…" on one, "SWP Audit" on the other).** The saved `firstPrompt` a client derives a chat name from
  was truncated to 120 chars — but the Pact auto-skill preamble is longer than that, so the `\n\n` separating
  the boilerplate from the user's real message got cut off, leaving name-derivation nothing to strip. A
  client with the friendly-name overlay showed the real name; one without it showed the raw preamble — hence
  the mismatch. The engine now strips the preamble **before** truncating (`firstPromptText`), so the saved
  first-prompt is the user's actual message on every client, and derived names agree. `summarise` recomputes
  it from the full transcript, so existing conversations are cleaned up too.
  - **Engine change — takes effect on the next `sessiond` restart.**

## [1.4.48] - 2026-08-16

### Fixed
- **A Pact chat can NEVER answer as another conversation again — the engine itself won't cross the streams.**
  "SWP answered as the AQP/Master audit" happened because, with no explicit `resume`, the engine auto-resumed
  the **workspace's latest** session — and since every Pact tab shares one workspace id, "the latest" is a
  sibling (usually Master). This was only papered over by client flags before. Now the engine's auto-resume
  is structural: a **`scoped`** turn (any Pact tab) auto-resumes **only that tab's OWN saved session** (via
  the session's real Claude id, newly exposed by `findSession`), or starts blank if it has none — it will
  **never** borrow the workspace-latest sibling. The Core cockpit (one conversation per repo, keyed by the
  workspace id) still auto-resumes the workspace-latest, unchanged. The client also now marks a turn `fresh`
  only on a tab's genuinely-first message, so a restored/continuing tab resumes ITS own chat instead of
  forcing blank. Regression tests cover scoped-resumes-own, scoped-with-no-session-starts-blank, and the
  unchanged Core path.
  - **Engine change — requires the `sessiond` restart to take effect** (which is what was running stale code).

## [1.4.47] - 2026-08-16

### Fixed
- **The SWP Audit chat (and any tab whose `resume` got corrupted to its own key) works again.** Root cause of
  the persistent "No conversation found with session ID: …": the tab's `resume` had been set to its **own
  workspace key** (a uuid), not a real Claude Code session id. That happens when a session is interrupted
  before Claude stamps its real id — the store falls back to the tab key as the "sessionId", which then leaks
  into `resume`; resuming a key always fails, and a resync kept re-supplying it so it never recovered. Now the
  client **rejects any `resume` that equals the tab key** (on load, on every set-from-server, and on
  Resume/Load-into-box), so such a tab drops the bogus id and starts a fresh session on its next prompt (or
  resumes a genuinely valid id if one exists). The engine adds the same guard as last-line defense
  (`resume === sessionKey` is never handed to the SDK). Pure helper `pactResumeIdOk` + tests.

## [1.4.46] - 2026-08-16

### Fixed
- **Mobile: the token count no longer overlaps the chat tabs.** On a phone the "N tok" readout and the mode
  select shared the tab row and could visually collide with the tabs. The tabs now take the flexible
  remaining width (scrolling horizontally on their own) with the token readout + mode pinned to the right, so
  nothing overlaps. For many conversations, the **💬 Conversations** button in the mobile control bar already
  opens a full-height, scrollable list of every chat (switch / close / ＋ New) — that's the bottom control
  for browsing all chats regardless of how many there are.

## [1.4.45] - 2026-08-16

### Fixed
- **"No conversation found with session ID" no longer dead-ends a chat and loses your prompt.** A Pact tab
  continues its Claude Code session via a `resume` id; if that session is gone (interrupted before it
  finalized — e.g. by one of the daemon restarts), the next prompt hard-errored with Claude Code's "No
  conversation found with session ID: …" and your message was lost. The Pact chat now detects that specific
  error, **drops the stale resume id, and auto-retries the same prompt as a fresh conversation** (a brief
  "↻ Prior session expired — restarting this chat fresh…" note). The agent restarts without Claude Code's
  prior in-memory context, but the shown transcript stays and the prompt is actually answered. Pure detector
  `pactIsResumeLostError` + `lib/pactResumeLost.test.mjs`.

## [1.4.44] - 2026-08-16

### Fixed
- **The agent no longer "asks a question you can't see."** When the agent used the interactive
  `AskUserQuestion` tool (Claude Code's multiple-choice "question card"), that card can't render in the
  embedded web console — there's no clickable card and no way to send a selection back. In bypass it was
  auto-allowed with no answer, so the agent concluded you never replied ("the question card isn't capturing
  your selection") and stalled the decision. `AskUserQuestion` is now disallowed for web-console sessions, so
  the agent asks in **plain text** instead — which renders normally and you answer with an ordinary message.

## [1.4.43] - 2026-08-16

### Fixed
- **The manual Resync button now works from the remote too.** The resync *reply* is itself a gated tunnel
  frame (`_resync` sends it as `event`/`resync`), so for a session only ever prompted on localhost it was
  withheld from the remote — clicking Resync on mobile brought nothing back. A resync is an explicit
  catch-up read the remote requested for a named session (the same category as the already-ungated
  `transcript`/open reply), so it now always crosses the tunnel, independent of presence timing. Live turn
  content (user/assistant/state/permission) still requires a connected remote watcher (1.4.42).

## [1.4.42] - 2026-08-16

### Fixed
- **Prompts/replies typed on localhost now stream to the remote view LIVE — not only after a refresh.**
  Root cause (long-standing, not a recent regression): the bridge tunnel *gates* live turn content
  (`event`/`state`/`permission`), forwarding a session's stream to the remote only once that session was
  driven **over the tunnel** (`remoteTouched`) — a privacy rule so a purely-local chat never crosses the
  wire. But a chat you prompt **on localhost** is never "remote-touched," so its live tokens were withheld
  from the remote, which only caught up via snapshot/resync (hence "appears after I refresh"). The gate now
  ALSO opens when a **remote browser is actually connected and watching** (from the relay's presence
  reports): if you have the remote page open, localhost-originated turns mirror to it live — and vice-versa
  (a remote-driven turn already showed on localhost). With no remote viewer connected, a local-only chat
  still never crosses the wire. Pure, unit-tested gate `tunnelGateOpen`.
  - **Bridge change (runs in the web process)** — a plain web **Reload** picks it up (no engine restart, so
    running agents are undisturbed); the bridge reconnects with the new gate.

## [1.4.41] - 2026-08-16

### Fixed
- **The Ouronet Pact repo is now fully segregated out of the Core cockpit — including its history.** Core's
  repo picker + sidebar already excluded it (it's meant to be worked only from the Pact workspace, with the
  skilled StoicSyntax agent), but its saved conversations still showed up in Core's **history** (and would in
  search). Core now filters the Pact repo out of history and search too, so `OuroborosNetwork/_onchain/Ouronet`
  is reachable only from the Pact workspace. Matches by repo or workspace-id prefix; pure helper `wsIsPactRow`
  + `lib/wsPactRow.test.mjs`.

## [1.4.40] - 2026-08-16

### Added
- **Reload warns before interrupting ongoing chats.** When a Reload will restart the engine (engine code
  changed) AND agents are mid-turn, the Reload button now shows a danger confirm — "N chat(s) still working…
  those will be interrupted and their unfinished reply lost; it's recommended to let them finish first" —
  before proceeding (count re-fetched at click time so it's authoritative). A web-only reload (engine + agents
  survive) gets a plain confirm instead. Mirrors the Deploy busy-agent guard.

## [1.4.39] - 2026-08-16

### Fixed
- **A web-only Reload no longer interrupts running agents / loses a pending prompt.** v1.4.35 made Reload
  restart the session engine (`sessiond`) too so it could pick up engine changes — but that also killed any
  in-flight turn, so a prompt sent right before a Reload (with no reply yet) vanished. That broke the
  deploy-survivable-agents property. Reload now restarts the engine **only when engine code actually
  changed** since the running process started (`deployChangedFiles(runningSha)` → `deployPlan`); a
  web/client-only reload restarts just the web, and the engine + every running agent (and your pending
  prompt) keep going. The Reload banner now says which it'll be — "restarts the web only, agents preserved"
  vs "also restarts the engine, running agents interrupted." (When engine code genuinely changed, loading it
  still requires an engine restart, which unavoidably interrupts an in-flight turn.)

## [1.4.38] - 2026-08-16

### Fixed
- **The REAL "new Pact chat still shows Master's whole chain" fix — the resync path was re-flooding it.**
  1.4.31/1.4.34 stopped the *send* path from seeding a new chat with the merged workspace history, but a
  Pact tab's transcript is also (re)fetched on every **resync** — on stream reconnect (`hello`), self-heal,
  and after a daemon restart drops the tab from "live." That resync path (`_resync`/`_openTranscript` →
  `_liveOrSavedState`) still read the **whole merged workspace** (`readWorkspace`), so a new/idle Pact tab
  kept getting re-flooded with Master + every other conversation. Root cause: the engine can't tell a Pact
  tab (many conversations per workspace) from a Core cockpit pane (one per repo) by the key alone — both can
  carry a uuid key. Fix: the Pact client now sends an explicit **`scoped: true`** on its prompt, resync, and
  open calls, and the engine honors it by seeding/replaying **only that one session**, never the merge. The
  Core cockpit sends no `scoped`, so its one-conversation-per-repo merge is unchanged.
  - **Engine + client change** — needs a `sessiond` restart (which a Reload now does since 1.4.35) plus a
    browser refresh. Existing audit tabs will show clean once resynced.

## [1.4.37] - 2026-08-16

### Fixed
- **A new Pact chat is named by the chat count, not an ever-growing counter.** Opening a new chat used the
  monotonic internal tab id for its name, so with only 2 chats a new one could read "Chat 7" — and each
  open/close bumped it further ("Chat 8", …). Now the default name reflects how many chats there are: with 2
  chats open, a new one is **"Chat 3"**, and closing it then opening another gives "Chat 3" again instead of
  drifting upward. The number is still bumped past any existing "Chat N" so default names never collide.

## [1.4.36] - 2026-08-16

### Fixed
- **The web now reliably reattaches to the `sessiond` engine after a Reload — no more spurious "local-only
  engine" badge.** Making Reload restart both units (1.4.35) exposed a race: the web could boot while
  `sessiond` was still coming back up (its socket briefly gone), and the one-shot auto-detect probe lost that
  race and permanently demoted the dashboard to the **in-process** engine — reviving the exact split-engine
  desync (localhost prompts not showing on remote). `selectWorkspace` now **polls for the daemon for a
  bounded window (~10s, it returns in ~1–2s)** before falling back, so the co-restart no longer strands the
  web in-process. No candidates present (a dev box or a test importing the module) still goes straight to
  in-process. Once attached, the client's existing auto-reconnect handles any later daemon restart.

## [1.4.35] - 2026-08-16

### Fixed
- **Reload now actually restarts the engine too — it picks up ALL on-disk code, not just the web.** The
  session engine runs inside the `sessiond` daemon, which deliberately *survives* a web restart (so routine
  deploys don't interrupt agents). But that meant the **Reload** button — whose entire purpose is "run the
  current on-disk code" — silently left the engine (`lib/workspace.mjs`, `lib/claudeSession.mjs`, …) on
  stale code, so engine-side fixes (e.g. the Pact new-chat fix) never took effect from a Reload. That was a
  real footgun the banner even lied about ("agents are interrupted" when they weren't). Reload now restarts
  **both** `claudstermind-sessiond` and `claudstermind` (daemon first, so it's back by the time the web
  reconnects), and the banner says so. Routine agent-preserving updates remain the **Deploy** path's job
  (still web-only unless a daemon file changed). Needs the sudoers grant to also cover
  `systemctl restart claudstermind-sessiond` (or a broader `/usr/bin/systemctl` grant).

## [1.4.34] - 2026-08-16

### Fixed
- **A new Pact chat now shows a truly empty transcript — the other half of the "new chat picked up Master"
  bug.** 1.4.31 stopped a fresh chat from resuming Master's SDK *context*, but the engine still seeded the
  new pane's *displayed* transcript from the full **merged workspace history** (`readWorkspace`), which — for
  Pact, where every chat shares one workspace id — concatenates *every* conversation (Master + each audit
  tab) into the brand-new tab. Now a `fresh` chat starts with an empty transcript and shows only its own new
  turn; the Core cockpit's one-conversation-per-repo seeding is unchanged, and resuming a specific saved
  chat still reads just that one session (`_openSession`), never the merge.
  - **Engine change — requires a `sessiond` restart to take effect.** `lib/workspace.mjs` runs only inside
    the `sessiond` daemon; a web Reload does not restart it. If a new chat still shows old history, the
    daemon is running pre-fix code — `sudo systemctl restart claudstermind-sessiond`.

## [1.4.33] - 2026-08-16

### Fixed
- **The prime ("Master") chat can no longer be deleted from the history panel.** Closing the Master *tab*
  was already blocked (it shows ★ instead of ×), but the **history panel's trash button was a separate
  delete path with no such guard** — so Master's transcript could be removed by mistake. Now the Master row
  in Pact chat history shows a **★** and its delete button is **disabled and redded out**, and the delete
  handler refuses the prime row even if invoked. (Matching is by the prime tab's own key, not its name or
  shared resume id, so only the real Master row is protected.) The mobile history sheet shows the ★ too.
  Covered by a new sentinel-sliced pure helper `pactRowIsPrime` + `lib/pactPrimeRow.test.mjs`.

## [1.4.32] - 2026-08-16

### Changed
- **Name a Pact chat from its first line — no more renaming later.** A new chat's tab now takes its name
  from the **first non-empty line** of your first message, so you can type a short label like `ATS Audit`
  on line 1 and the actual prompt on the lines below, and the tab is named `ATS Audit` immediately (the
  label is still sent as part of the prompt). Previously the auto-namer collapsed all newlines together and
  used the first ~40 characters, so `ATS Audit` + a prompt became `ATS Audit please audit the…`. A
  single-line prompt still names itself (truncated at 40 chars) exactly as before, and any leaked auto-skill
  preamble is stripped first so the name reflects what you actually wrote.

## [1.4.31] - 2026-08-16

### Fixed
- **A new Pact chat now starts truly empty instead of silently continuing "Master."** Every Pact chat tab
  (Master + each audit tab) shares ONE workspace id (`OuroborosNetwork/_onchain/Ouronet@main`), and the
  engine auto-seeds a fresh conversation's SDK `resume` from *that workspace's most recent session* — a
  behavior that's correct for the Core cockpit (one ongoing conversation per repo) but wrong for Pact's
  many-conversations-per-repo model, where "the latest session" is always Master. So opening a new chat and
  sending the first prompt made the agent resume Master's full context. The Pact client now sends `fresh:
  true` whenever a tab has no saved session of its own, and the engine honors it by skipping the
  workspace-latest auto-resume and starting blank. A tab that reopens its OWN saved conversation (explicit
  `resume`) still continues that; the Core cockpit sends no `fresh`, so its one-conversation-per-repo
  auto-resume is unchanged.

## [1.4.30] - 2026-08-15

### Fixed
- **The session daemon no longer crash-loops mid-turn — this was the real cause of "I sent a prompt but
  never saw it working on the other client."** The journal showed `claudstermind-sessiond` dying with an
  *unhandled* `Error: ProcessTransport is not ready for writing` (the Claude Agent SDK throwing when a
  follow-up prompt is pushed to an agent whose subprocess had just exited) — and because the daemon owns
  **every** live turn for **every** viewer, one such failure took the whole engine down (restart counter hit
  5 under systemd). Each crash silently killed the live event stream for all clients, so a turn started on
  localhost would vanish from your phone until you pull-to-refreshed. The daemon now installs top-level
  `unhandledRejection` / `uncaughtException` guards: a single agent's transport hiccup degrades to a log
  line, the affected session settles to `error`/`ended` on its own, and **every other session and the daemon
  itself stay alive**. (This also clears the deploy panel's intermittent "Process list unavailable" — that
  was the panel probing the engine while the daemon was mid-crash/restart.)
  - **Takes effect once `sessiond` restarts on the new code** (it's a daemon-path change, so Deploy's plan
    flags "restarts the agent engine"; a plain web Reload does not restart the daemon).

## [1.4.29] - 2026-08-15

### Added
- **Engine indicator — spot a split-engine desync at a glance.** `/api/version` now reports which agent
  engine the dashboard is on (`sessiond` = shared with every client, or `in-process` = this process only),
  shown in the version pill's tooltip. When it's `in-process`, a **"⚠ local-only engine"** badge appears
  next to the version — that's the state where a prompt sent here isn't visible to your other clients (e.g.
  your phone) until the turn finishes and saves. It means this dashboard is running older code / didn't
  auto-join the daemon: restart it with the latest code and the badge clears once it's on `sessiond`.

## [1.4.28] - 2026-08-15

### Fixed
- **Localhost and remote now share ONE session engine automatically — no env var.** The root cause of the
  desync (a live turn showing on one client but not the other) was two separate engines: a manually-started
  localhost dashboard ran its own in-process engine while the live/remote side used the `sessiond` daemon,
  so a turn on one wasn't visible on the other. The dashboard now **auto-detects a running `sessiond`** at
  the well-known socket paths (e.g. `/run/claudstermind/sessiond.sock`) and uses it by default, so every
  dashboard on the work machine joins the same engine and all clients see the same live view — the only
  delay is the tunnel. Falls back to in-process when no daemon is present (dev boxes unaffected), an
  explicit `SESSIOND_SOCK` still takes priority, and the probe only runs on a real server launch (never when
  a test imports the module).

## [1.4.27] - 2026-08-15

### Added
- **"Sync now" (↻) gives visible feedback.** Tapping the Pact chat's ↻ now spins the button and flashes a
  transient "↻ Syncing…" toast, so you can tell the press registered — even when the resync is a no-op
  because the server has no newer state (the usual sign that the other client is on a *different* session
  engine; see below). Desktop + mobile.

## [1.4.26] - 2026-08-15

### Changed
- **"⬇ Install" button is now always visible (until installed).** Chrome withholds the `beforeinstallprompt`
  event for a while after you uninstall a PWA (and iOS Safari never fires it), so the earlier button often
  never appeared. It now shows whenever the app isn't already running as the installed app: clicking it
  fires the native install dialog when available, otherwise it shows the exact manual steps (Chrome: ⋮ →
  Install app; iOS: Share → Add to Home Screen). Hides once installed.

## [1.4.25] - 2026-08-15

### Added
- **In-app "⬇ Install" button.** When the browser reports the app is installable (Chrome/Edge on Android
  or desktop), a header Install button appears and opens the native "Add to Home screen" dialog directly —
  no digging through the browser menu. It hides once installed. (The installed app always loads the latest
  build; the service worker fetches the shell network-only, so it can't get stuck on an old version.)

## [1.4.24] - 2026-08-15

### Added
- **"Sync now" (↻) on mobile too.** The Pact chat's reconnect/re-sync button is now in the mobile control
  row (next to Stop/Send), not just the desktop header — so a behind/stuck client can be brought current on
  the phone without reloading the page.

## [1.4.23] - 2026-08-15

### Changed
- **"Sync now" (↻) is now a full reconnect.** The Pact chat's ↻ button reconnects the live stream rather
  than a single-tab resync, so its `hello` re-fetches every conversation's authoritative state, flushes the
  outbox, and — crucially — restores the live event flow. That fixes a behind/stuck client (in either
  direction) and keeps it updating, without reloading the page.

## [1.4.22] - 2026-08-15

### Fixed
- **Pact chat desync between two open clients self-heals.** If one client (e.g. localhost) got stuck on
  "Working…/thinking" while another (e.g. the remote) already showed the finished reply, it stayed stuck
  because the self-heal only ran when an SSE heartbeat arrived — if that client's stream went silent, a
  stuck tab was never re-synced until the 65s reconnect watchdog. The self-heal now also runs on a local
  8s timer (heartbeat-independent), so a stuck tab re-fetches the authoritative state on its own within
  ~30s. Added a **↻ "Sync now"** button to the chat header to force it instantly.

## [1.4.21] - 2026-08-15

### Added
- **Find shows position "5/7".** The Pact editor's Find readout is now the current match index / total (e.g.
  "5/7") instead of a bare count, and it updates as you page with Enter / ▲▼.
- **Selecting text then opening Find prefills the query.** Select a word/expression in the editor and press
  Ctrl/⌘-F (or the 🔍/⇄ button) — the selection is dropped straight into the Find field (and selected, so
  you can retype over it). Find lands on that occurrence and shows its position.

### Changed
- **CC_ / AA_ functions now color like C_ / A_.** The StoicSyntax highlighter's client/admin bands now also
  cover the doubled prefixes CC_ and AA_, so they get the same colors as C_ and A_.

## [1.4.20] - 2026-08-14

### Fixed
- **Agent-created files now appear in the Pact tree.** The tree cached each folder's contents on first
  expand and never re-scanned, so a file the agent created (or removed) never showed up. After a turn, if a
  new/removed file affects a folder you have open (or the root), the tree re-scans itself — reloading the
  root and re-opening the folders you had expanded, so nothing collapses. Added a ↻ refresh button to the
  tree header as a manual fallback. (Collapsed folders already pick up new files on their next expand.)

## [1.4.19] - 2026-08-14

### Fixed
- **Diff scrollbar stripes are now proportional to the change size.** In the agent-diff view a big deletion
  (e.g. −176 lines) showed only a tiny red stripe, because the v1.4.13 CodeMirror diff renders deleted
  lines as widgets (not document lines) and CM's scrollbar annotation is anchored to document lines — so it
  collapsed any deletion to one line. Replaced it with a proportional overview ruler (green added / red
  removed) sized by the number of rows across the whole diff and placed where they occur, so a 176-line
  deletion is a tall red band at the right spot.

## [1.4.18] - 2026-08-14

### Fixed
- **Pact chat scroll now truly locks when you scroll up.** The "follow the tail" stickiness is strict —
  auto-scroll happens ONLY when the transcript is at its exact bottom. The moment you scroll up even a
  little, nothing (new message, tool use, deepwork, resync) can move you; use the "↓ New output" pill to
  return. (Core cockpit unchanged.)
- **The Send button no longer lies "ready" while the agent is mid-round.** A session can keep working after
  the visible turn ends (deepwork / background), and its status event could lag or drop — so the button
  read "Send" but a send got refused (queued orange). Now a refused (busy) send immediately reflects the
  busy state and re-syncs the authoritative status, and the active tab re-checks its true status shortly
  after a turn — so "Working…/Deep Work…" shows when it should, and settles to idle the instant it's done.
- **Send button no longer stuck on "Working…" after deleting a queued message.** Deleting the pending
  (orange) message now leaves the button reflecting the session's real state (via the busy re-sync), not a
  stale optimistic "Working…".

## [1.4.17] - 2026-08-14

### Fixed
- **Queued (pending) messages no longer vanish on a deploy/reload.** A queued (orange) message lived only
  in memory, so reloading after a deploy lost it (and Core lost failed ones the same way). Now on a real
  unload each workspace preserves them: the **Pact chat** folds queued messages into its durable outbox and
  auto-sends them on the way back (text + images), and the **Core cockpit** folds queued text into the
  pane's persisted compose draft so it's waiting in the box after reload. (Pact's failed/red messages
  already survived via the outbox; this closes the queued/orange gap in both.)

## [1.4.16] - 2026-08-14

### Changed
- **Scrollbar stripes cleaned up — only what you asked for.** Removed the git-vs-HEAD change ruler from the
  editable editor (it painted the whole bar gold on an uncommitted file and marked lines green that weren't
  fresh edits — pure noise). Now the scrollbar shows change stripes **only in the agent-edit diff view**:
  green where the agent added code, red where it removed code. The yellow intermittent search stripes still
  work in any view. No more amber "modified vs commit" band anywhere.

## [1.4.15] - 2026-08-14

### Changed
- **Cursor auto-reveal delay is now 15s** (was 2.5s) — an editor box only glides back to its cursor after
  15 seconds of scroll-idle.

### Fixed
- **Every open file always has a cursor position.** Each editor box now guarantees a valid caret from the
  moment a file opens, remembers it as it moves, and restores it (clamped to the current text) after a
  content swap like Keep All — so a box can never be left with no cursor for the auto-reveal to target.

## [1.4.14] - 2026-08-14

### Fixed
- **Pact chat no longer yanks your scroll on a resync.** When you'd scrolled up to read, a mid-session
  resync (stream reconnect, the stale-stream watchdog, or the heartbeat self-heal during a long/quiet turn)
  forced the view back to the bottom. Resync now respects your position: if you were at the bottom it
  follows the tail; if you'd scrolled up it stays put and lights the "↓ New output" pill — nothing below
  (new message, tool use, result) moves you. (Your own sends and a fresh load still land at the bottom.)

### Added
- **Editor boxes smoothly return to the cursor after you idle.** Scroll away in a view box and, after a
  short pause, it smoothly scrolls back to that box's cursor (each box tracks its own). Only fires when the
  cursor is actually off-screen, and a fresh scroll cancels it.

## [1.4.13] - 2026-08-14

### Changed
- **Agent diff view is now a real (read-only) CodeMirror.** The green/red agent-edit view renders the NEW
  file in a CodeMirror instance — added lines highlighted green (with a "+" gutter), deleted lines shown as
  red inline markers — instead of a custom DOM. So it gets everything the editor has: native find/replace
  (Replace stays off — it's read-only), the scrollbar with green/red change bands, correct multi-line
  syntax highlighting (the doc is the real new file, so multi-line strings never mangle). Deleted lines are
  shown as markers, so their text is visible but isn't part of the searchable document (search the new
  content). Replaced v1.4.12's row-based diff search.

## [1.4.12] - 2026-08-14

### Fixed
- **Search now works in the agent green/red diff view.** Find did nothing while a file showed the agent's
  uncommitted edit diff (that view is read-only DOM, not CodeMirror) — exactly when you want to jump to
  what the agent changed. Find now searches the diff's rows: it highlights and counts matching lines and
  navigates between them (Enter / ▲▼), scrolling each into view. Replace stays disabled there (read-only)
  with a "Keep All first" hint; it works as before once you accept the edit.

## [1.4.11] - 2026-08-14

### Added
- **Delete a queued Pact chat message.** A queued (orange, not-yet-sent) message now has a × to remove it
  before it's dispatched — for a mis-sent one. Removing the last queued message clears the queue.

## [1.4.10] - 2026-08-14

### Fixed
- **Pact chat message appearing sent twice.** When you sent a message while the client thought the tab was
  idle but the work machine still had a turn running (a race), the message showed as an optimistic (blue)
  bubble AND then, after the server's `busy` refusal re-queued it, as a queued (orange) bubble — looking
  double-sent. The optimistic bubble is now retracted on the `busy` re-queue, so the message appears once
  (as the queued bubble) and is sent a single time when the running turn finishes. No double execution
  occurred — this was a display duplicate — but it's now correct.

## [1.4.9] - 2026-08-14

### Changed
- **Font size is now a stepper showing the number.** The Pact editor box's two A-/A+ buttons are replaced
  by a single `◀ <px> ▶` control — the number in the middle shows that box's exact font size, so you can
  see how big each box is at a glance. The arrows step it (clicking snaps to whole pixels).

## [1.4.8] - 2026-08-14

### Added
- **Right-click menu on editor tabs (desktop).** Right-clicking a Pact file tab opens a menu: **Clone to**
  and **Move to** (each a submenu of the open boxes plus "＋ New box"), **Text size A+/A−**, and
  **Find / Replace…**. Clone opens the same file in another box; Move relocates the tab (with its editor
  and unsaved edits) — the same engine as tab drag.

## [1.4.7] - 2026-08-14

### Fixed
- **Editor scrollbar was a solid opaque bar that hid the knob.** The change-ruler stripes (green added /
  red removed / amber modified vs git HEAD) are now **semi-transparent** and a thinner band at the right
  edge, so the scroll knob shows through/beside them even when a whole file is changed. Line endings are
  normalized before the diff, so a CRLF-vs-LF mismatch no longer paints every line "modified" (the
  amber-everywhere bug).
- **Wider scrollbar + bigger knob.** The editor's vertical scrollbar is wider with a taller, rounder,
  more-visible thumb.

### Added
- **Search stripes on the scrollbar.** The per-box Find now paints yellow match stripes down the scrollbar
  (matchesonscrollbar), so you can see where matches are at a glance — not just the in-text highlights.

## [1.4.6] - 2026-08-14

### Added
- **Drag file tabs — reorder and move between boxes.** Pact editor tabs are now draggable like Chrome
  tabs: drag within a box to reorder, or drop onto another box's tab row to move the file there. The whole
  tab moves — its editor and any unsaved edits come along — and the destination box becomes active. Guards
  a no-op drop and refuses a cross-box move onto a box that already has that file open (never duplicates).

## [1.4.5] - 2026-08-14

### Changed
- **Pact editor box controls moved off the tab row.** The A-/A+ font, split (⊞), and close (×) buttons no
  longer share the header with the file tabs (where they crushed the names into a wrapped, space-eating
  row). They now sit on a slim control strip at the **bottom** of each box, so the tab row is full-width
  for file names.

### Added
- **Per-box Find & Replace.** Each editor box has its own 🔍 Find and ⇄ Replace (also Ctrl/⌘-F and
  Ctrl/⌘-H) that open a floating panel **tied to that box** — highlight-all with a live match count,
  next/prev, match-case, replace, and replace-all, driving the box's currently-visible file's editor.
  Switch the file shown in that box and the search **re-applies to the new file automatically**.

## [1.4.4] - 2026-08-14

### Fixed
- **Core workspace lost your typed-but-unsent message on a view switch.** Typing in a Core pane's compose,
  navigating away (e.g. to the Pact workspace) and back cleared the text, because the pane layout persisted
  everything *except* the draft. The compose draft is now saved per pane (debounced) and restored on
  re-mount / reload, and cleared once the message is sent.

## [1.4.3] - 2026-08-14

### Fixed
- **"Thought for …" was getting wiped by a resync.** A live reply stamped its duration correctly, but the
  reconnect/rehydrate catch-up (frequent on the live site — it fires ~1.5s after a reload) replaced the
  messages with the persisted transcript, which lacks the duration until the always-on `sessiond` daemon
  is restarted with the new persist code. A resync/rehydrate now carries a live-stamped duration onto the
  refreshed messages (`pactPreserveElapsed`), so the label survives — even before the daemon restart.
  (Surviving a full page reload still needs the daemon restarted once, since that's where the duration is
  written to disk.)

## [1.4.2] - 2026-08-13

### Added
- **"Thought for …" on every Pact reply, persisted.** Each finished response now shows a "💭 Thought for
  1m 23s" header (like ChatGPT/Claude) instead of a small footer badge. It uses the SDK's own turn
  duration (authoritative + identical on every device), which the server now stamps onto the persisted
  assistant turn — so the label **survives reloads** and stays with each reply going forward. (Replies
  from before this deploy have no stored duration and simply won't show the label.)

## [1.4.1] - 2026-08-13

### Fixed
- **Pact chat response timer now shows on every device, not just the one that sent the prompt.** The turn
  clock was started only in the send path, so a client watching the same conversation over the stream (a
  phone while you typed on desktop) — or a desktop after a mid-turn reload — showed a blank timer. It now
  starts the moment any client sees the turn begin (the prompt echo, first token/tool, or a status/resync
  frame) and still clears + stamps the total on the reply.

## [1.4.0] - 2026-08-13

### Changed
- **Ouronet-style "Files" handle in the box view.** The floating "▲ Files (N)" pill is replaced by a slim,
  full-width handle bar (a centered grabber + label, like Ouronet's control slider) that sits in the
  previously-empty strip above the bottom tab bar and expands the full-screen file list. Uses the dead
  space instead of overlaying the editor.

## [1.3.9] - 2026-08-13

### Changed
- **More room for the mobile chat.** The top "☰ Chat" bar is dropped in the chat view (its menu button
  already lives in the control row), and message bubbles now run nearly full width instead of stopping at
  92% — reclaiming both the top strip and the dead space on the right of the transcript.

## [1.3.8] - 2026-08-13

### Added
- **Collapse the mobile compose to one line.** A new toggle in the control row pins the compose textarea
  to a single line, so a long draft stops expanding upward and eating into the transcript — handy for
  reading more of the conversation while a big prompt sits in the box. The choice persists across reloads.

## [1.3.7] - 2026-08-13

### Changed
- **Mobile Pact chat — one compact control row.** The two big floating "Chats"/"History" risers and the
  in-compose 📎/Send buttons (which ate the textarea's width and stacked onto extra lines) are replaced by
  a single row beneath the compose: **menu · 📎 upload · 💬 chats · 🕐 history · ■ stop · ➤ send**. The
  chats button carries a small unread-style count badge, and the compose textarea now spans the full
  width. Frees the vertical + horizontal space the old layout wasted.

## [1.3.6] - 2026-08-13

### Fixed
- **Pact chat "stuck on thinking" (the answer was ready but never showed until refresh).** The Pact chat's
  live SSE stream lacked the staleness watchdog the Core cockpit already has, so a zombie/half-open
  connection (mobile-NAT or relay tunnel dropping an idle socket with no FIN/RST — the browser's `onerror`
  never fires) left it sitting on "thinking…" forever while another device showed the reply. It now stamps
  every message + heartbeat and force-reconnects after 65s of silence (re-firing `hello` → resync), the
  same mechanism the Core cockpit uses. This — not slow processing — is what made a finished reply take
  "5–10 minutes" to appear.

### Added
- **Response timer in the Pact chat.** A live "M:SS" ticks next to "thinking…"/streaming, and the total
  time is stamped on each finished reply ("⏱ 1:12") so you can diagnose exactly how long a turn took.
- **Expandable tool calls in the Pact chat.** Tool steps now expand (like the Core cockpit) to show each
  call's input, so you can see what the agent is actually doing before the reply lands — not just a
  "thinking" dot.

## [1.3.5] - 2026-08-13

### Added
- **Stay-logged-in (sliding session) + a visible session timer.** The login is now a 30-day *sliding*
  cookie that auto-renews while a tab is open (a keep-alive refresh on a timer + whenever you refocus the
  tab, via a new `/auth/refresh` endpoint), so an active session no longer silently dies at the old 8-hour
  mark. The header shows a "🔒 <time-left>" pill (amber under an hour; click to renew now). Only ~30 days
  of *total* inactivity forces a fresh hub login.
- **Never-silent expiry.** If the login ever does lapse, a non-destructive top banner ("Your login
  expired — Re-login; your unsent messages are saved") appears — detected by the `/api/me` poll, without
  waiting for a failed send. No auto-redirect (that used to wipe in-progress text).
- **Pact chat outbox — never lose a prompt.** A prompt that can't be sent (offline, or an expired login)
  is no longer silently dropped: it's retracted from the transcript, kept in a localStorage outbox that
  survives reload/relogin, refilled into the compose box, and shown with a "Retry" — and it auto-retries
  the moment the connection/login is healthy again (on refresh, on stream reconnect).

### Fixed
- **Pact chat send now checks its result.** `wsPost` normalizes `ok` to the HTTP status, so a 401/403/503
  (previously read as "sent") is correctly treated as a failed send by both the Pact chat and the Core
  cockpit compose.

## [1.3.4] - 2026-08-13

### Added
- **Prime conversation (always one chat open).** The Pact chat now always has exactly one *prime*
  conversation that can never be closed — there's no longer any state with zero conversations open. It's
  marked with a ★ (in place of the × close) on both the desktop chat tabs and the mobile conversation
  sheet, and the flag persists across reloads (older saved layouts backfill the first conversation as
  prime).

### Changed
- **Mobile Pact workspace opens on Chat.** On phone, reloading the Pact workspace now presents the agent
  Chat by default (was: the first document box), on the prime conversation, scrolled to its latest message
  (was: scrolled to the top of a long history).
- **Enter is a newline everywhere in the Pact chat.** Pressing Enter in the Pact compose box now inserts a
  newline instead of sending; send with the button or ⌘/Ctrl+Enter — matching the Core cockpit compose so
  the key behaves the same in both chats.

## [1.3.3] - 2026-08-12

### Added
- **Git modified-file coloring in the Pact file tree (VSCode-style).** Files with uncommitted changes vs
  HEAD now get a colored name + a compact letter badge in the tree — amber "M" for modified, green "U" for
  new/untracked — so you can see at a glance what you've changed, like VSCode's Explorer markers. Ancestor
  directories get a subtle "changes below" tint. It reuses the existing `/api/pact/changed` list (no new
  fetch), re-colors live on turn end / save / directory expand without collapsing the tree, and degrades
  to no coloring when git is unavailable. Complementary to (not a replacement for) the scrollbar ruler.

## [1.3.2] - 2026-08-12

### Changed
- **Thicker scrollbar change-ruler.** Doubled the width of the green/red/amber change bands on both the
  CodeMirror editor scrollbar and the agent-diff overview ruler (5px → 10px) so they read at a glance.

## [1.3.1] - 2026-08-12

### Added
- **Change-ruler on the agent-edit diff view.** The read-only diff (green/red line backgrounds) now also
  shows green (added) / red (removed) bands on its scrollbar, so a long agent edit shows change density at
  a glance — matching the CodeMirror editor's scrollbar ruler (the diff view isn't CodeMirror, so it uses
  a plain overlay).

## [1.3.0] - 2026-08-12

### Added
- **A dedicated mobile view for the Pact workspace.** On a phone, the Pact workspace now renders as a fixed
  native-app shell instead of a squeezed desktop page: a left slide-menu selects one full-screen element at a
  time — the file tree, any of up to 8 editor boxes (with a per-box file switcher), or the chat/REPL. Opening
  a tree file offers a donut box-picker to choose (or create) which box it lands in; the chat gets
  conversation and history switchers. It's a re-layout of the same workspace state, not a separate mode — the
  tree, editors, chat and REPL are the real ones, and the desktop view is unchanged. Shipped across stages
  M1–M5 (v1.2.11–v1.2.15): the fixed shell + slide-menu + stage routing, the per-box file up-arrow list, the
  tree→double-donut box picker, the chat conversation + history up-arrows, and a final polish pass (robust
  touch handling, ≥ 40px tap targets, dead desktop chrome hidden, a verified bounded-height layout chain so
  only inner zones scroll).

## [1.2.15] - 2026-08-12

### Fixed
- **Pact workspace — mobile view, stage M5 polish (touch, tap targets, dead chrome).** Audited the whole
  phone re-layout against the Pantheonic mobile law and fixed the real defects. **Touch:** a single robust
  `onTap(node, fn)` now backs every menu item, drawer/backdrop dismiss and every sheet nav row — it kills the
  ghost-tap double-fire (a touch's synthetic click firing a second time, which on a nav row would fall
  THROUGH to whatever the stage swap revealed under the finger) via `touchend` `preventDefault`, AND ignores
  a scroll-then-release inside a scrollable list (dragging the menu/sheet no longer selects the row you lift
  off). **Dead chrome:** the chat pane is reused verbatim from desktop, which carries a ▾ collapse button that
  toggles a class on `.pact-right`; there's no `.pact-right` on the full-screen mobile stage, so the button
  was dead — it's now hidden (`.pactm .pact-collapse`). **Tap targets / risers:** the up-arrow risers grew to
  a ≥ 40px min-height and the chat wrap's bottom band to match, so the file/conversation/history risers clear
  both the app tab bar and the compose row on a 360px phone. **Landscape:** the donut picker is capped at
  `58vh` so the square selector can't outgrow its sheet in landscape. **Breakpoint cross:** rotating across
  the 900px line now also drops the mobile-only `PACT_MOBILE_FILE_TAP` / `PACT_MOBILE_SESSIONS_CB` hooks so a
  discarded stage's closures can't fire into detached DOM. Desktop `viewPact()` is byte-unchanged.

## [1.2.14] - 2026-08-12

### Added
- **Pact workspace — mobile view, stage M4 (chat conversation + history up-arrows).** The phone's full-screen
  CHAT now carries TWO up-arrow risers at the bottom of the stage (💬 Chats and 🕐 History), each opening a
  full-screen sheet — a mobile re-layout of the desktop chat's `＋`/tab list and 🕐 history, reusing the same
  `PACT_CHAT` state and helpers (no fork). The **Conversations** sheet lists the open conversations
  (`PACT_CHAT.tabs`, active highlighted): a `＋ New conversation` row runs `pactChatNewTab()` and enters it;
  tapping a row switches the active conversation (`pactChatSaveDraft` + `PACT_CHAT.activeId` + `pactChatRender`);
  its × closes it via the shared `pactChatCloseTab`. The **History** sheet fetches the saved-session list over
  the workspace stream and renders `PACT_CHAT.sessions` with the same row data as desktop (name, first-prompt
  snippet, msg count, updated-at); tapping a row resumes it into the chat via `pactChatOpenSaved(row, true)`
  (adopt + rehydrate), primarily to continue a past conversation from an empty chat. A new pure, unit-tested
  helper `pactChatMsgLabel(turns)` formats the "N msg(s)" count. Both sheets take the ghost-tap `touchend`
  `preventDefault` fix and degrade gracefully (no conversations → just `＋New`; no history → "No saved
  conversations"). Desktop `viewPact()` and the desktop chat are unchanged.

## [1.2.13] - 2026-08-12

### Added
- **Pact workspace — mobile view, stage M3 (tree → double-donut box picker).** Tapping a FILE in the phone's
  full-screen file tree no longer opens straight into the active box — it now pops a full-screen double-donut
  selector: a ring with an empty center split into 8 wedge segments (one per possible view box, matching
  `pactEdLayout`'s max). A new pure, unit-tested helper `pactDonutSegments(boxCount)` drives the wedge states
  (1-based): `1..boxCount` are `'open'` (tap opens the file into that existing box), `boxCount+1` (if ≤ 8) is
  `'next'` (tap CREATES that box via `pactEdAddGroup`, then opens the file there), and the rest are
  `'disabled'` (rendered but not tappable). The donut is drawn as an SVG — open boxes highlighted, the next
  creatable box accented with a ＋, disabled wedges dimmed, each wedge labelled with its roman numeral; the
  empty center cancels. Tapping an enabled wedge resolves/creates the target box, opens the file into that
  SPECIFIC box (reusing `pactEdOpenInto`), and navigates the stage to the now-populated full-screen box.
  Degrades gracefully (0 boxes → only wedge 1 is `'next'`; counts clamp to the 8 cap). Desktop `viewPact()`
  is untouched.

## [1.2.12] - 2026-08-12

### Added
- **Pact workspace — mobile view, stage M2 (per-box file up-arrow list).** When a VIEW BOX is shown
  full-screen on the phone, a small up-arrow riser now bulges up from the bottom of the stage (it reserves
  no space and sits above the app's bottom chrome). Tapping it opens a full-screen sheet listing every file
  open in THAT box: each row shows the file name (the active one highlighted) and a close ×. Tapping a row
  makes it the box's active file, re-mounts that tab's CodeMirror full-screen and dismisses the sheet;
  tapping × closes the file in the box (reusing the desktop `pactEdCloseTab` so state stays consistent — a
  sensible new active tab is picked, and an emptied box keeps its empty state). The sheet reuses a new
  shared full-screen-sheet + backdrop helper (which M3's donut picker will reuse), with the ghost-tap
  `onTouchEnd preventDefault` guard on the riser and close buttons. Desktop `viewPact()` is untouched.

## [1.2.11] - 2026-08-12

### Added
- **Pact workspace — mobile view, stage M1 (shell + menu + stage routing).** At the app's existing 900px
  mobile breakpoint `viewPact()` now branches to a bespoke phone re-layout (`viewPactMobile`); the desktop
  view is untouched. It renders a fixed app-shell — a top bar with a ☰ hamburger, ONE full-screen stage,
  and a left slide-menu (Twitter/X-style, overlay + backdrop, closes on select/backdrop-tap) — that shows
  exactly one element at a time. The menu lists three categories: **Tree** (File tree), **View boxes** (the
  currently-open editor boxes as roman numerals I…VIII, with the box's active file name as a subtitle), and
  **Chat + REPL**. Selecting a menu item swaps the whole stage: the browsable file tree (a tap opens the
  file into the active box), a box's active file in the CodeMirror editor (refreshed on mount), the active
  chat conversation (messages + compose + send/stop), or the REPL terminal. This is a re-layout of the same
  `PACT_ED`/`PACT_CHAT` state — the tree, editor, chat and terminal logic are reused, not forked. The
  selection is tracked on `PACT_ED._mobileSel` and defaults to the active box (if one has a file) or the
  tree. New pure helpers `pactRoman` + `pactMobileDefaultSel` (unit-tested). The per-box file up-arrow (M2),
  the tree→double-donut box picker (M3) and the chat/history up-arrows (M4) are left as seams — the final
  M5 polish stage ships v1.3.0.

## [1.2.10] - 2026-08-12

### Fixed
- **Pact chat lost a reply completed while the web was down (deploy/reload mid-response).** The Pact
  chat rehydrated its transcript exactly once, on restore, with no catch-up: a turn that FINISHED
  during the web's downtime emitted its live events into a disconnected stream and was never re-fetched
  — the completed answer sat safely on disk but was missing from the chat until a manual Resume. Added
  the same reconnect resync the Core cockpit uses: (1) a `hello` listener on the chat stream resyncs
  every open tab whenever the auto-reconnecting EventSource comes back; (2) a heartbeat self-heal
  resyncs any tab still marked busy but gone quiet too long (dropped end-of-turn); (3) a short delayed
  resync after the initial restore closes the fresh-reload persist-race window `hello` misses because
  it fires before the tabs exist. The `event/resync` reply REPLACES the tab's transcript (authoritative
  whole-list swap — never the fresh-open concat, which would duplicate on a filled tab), guarded on
  length so a still-unpersisted in-flight turn is never clobbered and the live streaming buffer is kept
  while a turn is genuinely running. New pure helper `pactResyncDecision` (unit-tested) makes the
  replace-vs-keep-live decision.

## [1.2.9] - 2026-08-12

### Fixed
- **Change-ruler green/red/amber stripes were invisible (regression from 1.2.8).** The previous
  thumb-visibility fix set `left:0` on the marks, but the annotatescrollbar container is 0-width pinned
  at `right:0`, so that pushed the marks off the right edge. Keep the addon's `right:0` and only narrow
  the width — the +/- change stripes are back on the scrollbar, and the gray thumb stays visible.

## [1.2.8] - 2026-08-12

### Fixed
- **Change-ruler marks no longer hide the scrollbar thumb.** The git change decorations (green=added,
  red=removed, amber=modified vs HEAD) were painted across the full scrollbar width, covering the gray
  scroll thumb. They're now a thin band on the left edge, so the thumb stays visible and draggable.

## [1.2.7] - 2026-08-12

### Fixed
- **Pact editor Ctrl/⌘-F was busted after the CodeMirror migration.** In the read-only agent-diff view it
  fell through to the browser's page search; in the editable view the find dialog opened and instantly
  closed. The global shortcut now stops event propagation (so CodeMirror's own Ctrl-F keymap can't
  re-trigger and toggle the dialog shut) and always suppresses the browser search inside a Pact editor
  box — so Ctrl-F reliably opens the in-app find, and Ctrl-H replace.

## [1.2.6] - 2026-08-12

### Fixed
- **Pact chat preserves your typed line breaks.** The user message bubble collapsed newlines and spacing
  into one blob; it now renders with `pre-wrap`, so paragraphs and line breaks appear exactly as typed
  (applies to queued bubbles too).

## [1.2.5] - 2026-08-12

### Changed
- **The Pact chat's Send button now matches the Core cockpit's Send/Stop button exactly.** It was a
  plain static "Send" with no busy state. Now, while the active tab is working, it turns amber and
  reads "Working…" (red "Deep Work…" when the underlying session is still producing in the
  background), and a blinking "work" ring pulses around it — the same amber/red colors, the same
  `wsWorkPulse` keyframe, and the same reduced-motion fallback the Core pane uses (no new colors, the
  keyframe is reused, not duplicated). A new "■ Stop" button appears beside Send only while the turn
  is running; clicking it posts the same `stop` control the Core cockpit uses (an SDK interrupt) for
  the active tab, halting the reply without ending the conversation. Send stays clickable while busy,
  so a mid-turn message still queues (v1.2.4). On a phone, Send/Stop collapse to glyphs so the text
  box isn't crushed.

## [1.2.4] - 2026-08-12

### Changed
- **The Pact chat now queues a message typed mid-turn instead of refusing it.** Previously, sending a
  message while the agent was still replying was rejected with "⏳ Busy finishing the current reply —
  resend once it lands" and you had to resend by hand. Now it's held locally — shown as a dim pending
  bubble at the tail ("queued — sending once this turn finishes") — and auto-sent the instant the turn
  finishes, exactly like typing ahead in Claude's desktop app and matching the Core cockpit. Queue
  several and they merge into ONE prompt when the turn ends (texts joined by a blank line, images
  concatenated in order and capped at the per-message image limit) rather than firing as separate
  turns. Queued images render from their local dataUrl. If a genuine server `busy` race still slips
  through, the just-sent prompt (with its images) is re-queued rather than dropped. A queued message
  is only ever tied to its own tab's session, so it can never fire into a different chat.

## [1.2.3] - 2026-08-12

### Added
- **Image attach in the Pact chat.** You can now attach up to five images to a Pact prompt — click the
  📎 button, paste an image straight into the compose box, or drag-drop image files onto it, exactly
  like the Core cockpit. Removable thumbnail previews sit above the input; images ride the existing
  prompt as `images: [{ mediaType, base64Data }]` and render in the sent user message (inline dataUrl
  for a just-sent prompt, `/api/workspace/image` for a reloaded persisted turn). The encode/downscale
  and size/count caps reuse the shared module-scope helpers, so both surfaces encode identically.

## [1.2.2] - 2026-08-12

### Added
- **Token + context% indicator in the Pact chat.** The Pact agentic chat now shows the same subtle
  "N tok · P% ctx" readout the Core cockpit has, in the chat header near the mode picker. It refreshes
  after every turn (the tab requests `contextUsage` once a `result` lands) and also picks up per-session
  token totals from any `state` summary. Hidden until a tab actually has usage data.

### Changed
- **Shared usage + image-encode helpers lifted to module scope.** The token/context formatter
  (`wsUsageLabel`) and the image encode/cap helpers (`wsDataUrlToAttachment`, `wsCompressImage`, the
  size/count caps, …) moved out of the Core workspace closure to module scope so the Pact chat reuses
  the exact same logic instead of duplicating it. The Core cockpit calls the lifted helpers unchanged;
  both are covered by new unit tests (`lib/wsUsage.test.mjs`, `lib/wsImage.test.mjs`).

## [1.2.1] - 2026-08-12

### Fixed
- **Collapsed header no longer leaks off the workspace.** The "hide header" toggle is persisted, and it
  was hiding the app header on every page — so after logging out and back in on a non-workspace view,
  the header and its nav buttons were gone. The collapse now only applies on the workspace/Pact cockpit
  views; every other page always shows its header.

## [1.2.0] - 2026-08-12

### Changed
- **The Pact editor is rebuilt on CodeMirror.** Editing `.pact`/`.repl` files now runs on a real editor
  engine instead of a transparent textarea over a highlighted `<pre>`: you get inline code folding while
  editing (fold modules, interfaces, and def* blocks in place — no more separate read-only fold view),
  native line numbers, find/replace (Ctrl/⌘-F and Ctrl/⌘-H with case/regex and scrollbar match markers),
  and git change-markers (green added / red removed / amber modified vs HEAD) painted on the scrollbar.
  The StoicSyntax band colors are unchanged. This final release also removes the leftover styles and code
  from the old textarea editor and the old read-only fold view.

## [1.1.64] - 2026-08-12

### Changed
- **Git change-markers on the editor scrollbar** — added/removed/modified lines vs git HEAD now paint
  as green/red/amber bands on CodeMirror's native scrollbar (the `annotatescrollbar` addon), replacing
  the old custom `.pact-ovr` overview strip. The marks reuse the existing `pactChangeMarks(HEAD, current)`
  diff; a new pure helper `pactChangeAnnRanges` maps them to per-type scrollbar ranges (merging adjacent
  same-type lines into one band). Recomputed on open (once HEAD is fetched), on edit (debounced), and
  after save / Keep-All; the ruler clears when there are no changes or git/HEAD is unavailable.

## [1.1.63] - 2026-08-12

### Changed
- **Find/replace now runs on CodeMirror's search** — Ctrl/⌘-F opens the persistent find dialog,
  Ctrl/⌘-H opens replace, Ctrl/⌘-G / Shift steps matches, with case/regex and scrollbar match
  annotations (matchesonscrollbar), all working reliably in the editable view (fixes the old
  browser-search fallthrough). A capture-phase document handler routes the shortcut to the active box's
  editor even when it isn't focused. Removed the custom `.pact-find-bar` machinery + overlay it replaced;
  the pure find helpers (`pactFindMatches`/`pactReplace*`) and their tests stay.

## [1.1.62] - 2026-08-12

### Changed
- **Inline folding while editing** — modules, interfaces, and def* blocks fold/unfold via the
  CodeMirror fold-gutter arrows (▾/▸) directly in the editable view; no more read-only fold mode. The
  fold range finder reuses the existing `pactFoldRanges` paren logic (new pure helper `pactCmFoldRanges`
  maps a block to a CodeMirror `{from,to}` range, cached per doc value). Removed the old ⊟/✎ toggle and
  the separate read-only fold view (`pactEdRenderFoldBody`/`pactFoldViewFill`); the pure fold helpers and
  their tests stay.

## [1.1.61] - 2026-08-12

### Changed
- **Pact editor now runs on CodeMirror 5 (vendored, no build) — core swap.** The editable .pact/.repl
  surface is a real CodeMirror instance instead of a transparent `<textarea>` over a highlighted `<pre>`.
  A new StoicSyntax CM mode (`pact-cm-mode.js`) reuses the exact `pactClassifyWord` token rules, so the
  band colors are identical to the read-only highlighter. Native line numbers, bracket matching, and an
  active-line highlight come for free; the old hand-rolled line-number gutter, find overlay, and
  caret-reveal are gone. CodeMirror 5 + its addons are vendored under `dashboard/public/vendor/codemirror/`
  (no runtime CDN). Inline folding and the migrated find/change-ruler land in the following patches.

## [1.1.60] - 2026-08-12

### Fixed
- **Revert default-fold: files open editable again, restoring Ctrl-F find and the change-ruler.**
  Opening .pact/.repl files in the read-only fold view (v1.1.59) had no find bar and no overview ruler,
  so Ctrl-F fell through to the browser search and the change decorations disappeared. Files open in the
  editable view again; the fold arrows remain available via the ⊟ toggle.

## [1.1.59] - 2026-08-12

### Changed
- **Pact/.repl files open in the fold (read) view by default** — the collapse arrows for
  modules/interfaces/defs are there the moment you open a file, no toggle needed. Click ✎ to switch that
  file to edit mode (per-tab, remembered while it stays open).

## [1.1.58] - 2026-08-12

### Added
- **Overview ruler in the Pact editor (Cursor/VSCode-style scrollbar change decorations).** A thin strip on
  the right edge of each editable box maps the whole file's height, with colored ticks at the lines that
  changed vs the committed (git HEAD) version — green added, red removed, amber modified — so you see at a
  glance where and how many changes there are. The git HEAD baseline is fetched once when a file opens (and
  re-fetched after a save), diffed against the live text with a new pure `pactChangeMarks` helper, and the
  ruler updates live (debounced ~250ms while typing) and after Keep All. Clicking a tick scrolls that line
  into view. The strip sits just left of the textarea's native scrollbar so it never blocks scrolling, and it
  degrades to empty when git is unavailable (a newly-added / untracked file reads as all-green).

## [1.1.57] - 2026-08-12

### Fixed
- **Editor now always keeps the cursor on-screen when scrolled horizontally.** Pressing Home (or moving
  the caret) while scrolled right didn't fully scroll the view, so the cursor could stay off-screen or
  hidden behind the line-number gutter. The editor now reveals the caret on every caret move — code is
  monospace, so it computes the caret's position and scrolls it clear of the gutter and the right edge.

## [1.1.56] - 2026-08-12

### Changed
- **Moved the "files changed by the agent" list out of the editor area into the file-tree column as a
  "Changed (N)" tab.** It previously rendered as a strip above the editor grid, which pushed the editor
  down and shifted the working box's height on every chat turn. The tree column now has a two-tab header
  — **Files** (the project tree) and **Changed (N)** — and the changed list uses the column's full
  height and scrolls. Default is Files; a fresh turn with changes just updates the count and a subtle
  dot on the Changed tab (never auto-switches). The tree font A-/A+ controls stay in the header. The
  editor grid reclaims the vertical space the strip used to take.

### Fixed
- **Changed-file paths with digits no longer bidi-mangle.** The old rows left-ellipsized the path with
  `direction: rtl`, which reordered paths containing numbers (e.g. `1_SOVEREIGN/…/04_FVT.pact` rendered
  as `SOVEREIGN/…/04_FVT.pact_1` with a stray `_1`). Rows now show the **basename** prominently with the
  **directory** dimmed below it, left-truncated in JS (leading `…/` + the last few segments) as plain
  LTR text — digits render in order. Extracted a pure `pactChangedPathParts` helper with unit tests.

## [1.1.55] - 2026-08-12

### Fixed
- **Agent-edit diff view showed uncolored (mangled) code until Keep All.** The StoicSyntax colors are
  defined as `.pact-code .pk-*`, but the diff container lacked the `pact-code` class, so its highlight
  spans were never styled — the code looked colorless in the diff and only "came back" when Keep All
  switched to the editable view. The diff container now carries `pact-code`, so colors show in the diff
  state, before Keep All.

## [1.1.54] - 2026-08-12

### Removed
- **The "📌 brain" pin on Pact chat replies.** It appended a reply to a LEARNINGS.md the live agents
  never actually load, and it duplicated the agents' own automatic active-learning; it also shifted a
  reply's height on hover. Removed the button, its click handler, the CSS, the `/api/pact/brain/append`
  route, and the now-unused `appendBrainNote` helper + test.

## [1.1.53] - 2026-08-12

### Added
- **"N files changed by the agent" review strip in the Pact IDE.** After each Pact chat turn, a thin
  dismissible bar below the editor toolbar lists EVERY file the agent changed in the repo (not just the
  ones open in a box) — each row shows the repo-relative path (long paths ellipsized), a status chip
  (M/A/D/new), and `+added / −removed` badges, plus a refresh (⟳) and dismiss (×). Clicking a row opens
  that file into the active editor box as a green/red diff (before = committed HEAD, after = on-disk),
  reusing the existing full-context diff view; if the file is already open it reuses that box's tab.
  Keep All accepts it exactly as before (the file is already on disk — no save). The strip stays hidden
  when there are no changes or git is unavailable, and doesn't disturb the existing auto-diff for
  already-open files, the chat, autosave, find, fold, or the deploy panel.

## [1.1.52] - 2026-08-12

### Added
- **Backend for "files changed by the agent" review.** New `lib/pactGit.mjs` reads the Ouronet repo's
  working-tree diff vs its last commit (Claude writes to disk directly, doesn't commit): `gitChangedFiles`
  lists every modified/added/deleted/untracked TEXT file with `+added/−removed` counts, and `gitFileAtHead`
  returns a file's committed ("before") content for the diff. Pure parser `parseGitStatus` is unit-tested.
  All git calls are argv-only (no shell), timed out, repo-confined, and degrade to empty when the dir
  isn't a git repo. Exposed as `GET /api/pact/changed` and `GET /api/pact/file?ref=head`, tunneled to the
  remote website exactly like the existing Pact reads (`pactChanged` / `pactFile` `ref` cases).

## [1.1.51] - 2026-08-12

### Fixed
- **Line numbers stay fixed on horizontal scroll.** The editor gutter and the diff/fold line numbers no
  longer let code slide over/under them — the editable gutter is layered above the code, and the diff &
  fold numbers are sticky to the left with an opaque background, so code scrolls behind them.

### Changed
- **Autosave interval is now 5 minutes** (was 1.5s) after you stop typing. Ctrl/⌘-S and the Save All
  button still save immediately.

## [1.1.50] - 2026-08-12

### Fixed
- **Agent-edit diff view mangled syntax coloring around multi-line strings.** The diff highlighted each
  line in isolation, so a multi-line `@doc "… \\ …"` string (whose continuation lines are inside the
  string) mis-colored — the lines after the opening quote rendered as code instead of string. The diff
  now highlights the reconstructed before/after files with full multi-line context and maps each row to
  its line, so coloring matches the editor exactly, including across multi-line strings.

## [1.1.49] - 2026-08-12

### Changed
- **Pact file tree is ~20% narrower by default** (`.pact-tree` `flex` basis `clamp(180px, 16%, 340px)` →
  `clamp(144px, 13%, 272px)`), so on deploy it comes up giving more room to the editor. The tree font
  +/- controls and everything else are unchanged.

## [1.1.48] - 2026-08-12

### Changed
- **Core workspace controls reclaim wasted vertical height.** The presence/"N terminals" chips now share
  the pane-config row (`.ws-toolbar`) with the Panes picker / New-panes select / apply-to-all instead of
  living on their own line — they flex in-line and only wrap when genuinely tight, giving the panes below
  more height. The collapse-header toggle (⤢) is also added to this row, so the header can be hidden from
  the Core workspace too. The Panes picker, New-panes select, apply-to-all, and presence rendering are
  unchanged.

## [1.1.47] - 2026-08-12

### Added
- **"Collapse header" toggle in the Pact toolbar** (⤢, near Save All) that hides the whole top app
  header (`.ph`) to reclaim vertical working area; clicking it again restores it. Implemented as a
  `body.ph-collapsed` class so one flag hides the header everywhere, and the toggle sits below the
  header so it stays reachable. The collapsed state persists across reloads (localStorage
  `cm.ph-collapsed`) and is re-applied before first paint. The same control is also wired into the Core
  workspace (next entry). The mobile bottom tab bar is unaffected, so navigation survives the collapse.

## [1.1.46] - 2026-08-12

### Added
- **Line-number gutter across every Pact IDE document.** The editable overlay gains a left `.pact-gutter`
  column (monospace, matching the code's font-size/line-height/top padding) that scrolls vertically in
  sync with the textarea via the existing `syncScroll`, and rebuilds only when the line count changes.
  The code layers' left padding shifts right (`--pk-gutter-w`, sized in `ch` so it tracks each box's
  font size) so text never sits under the numbers. The fold/read view shows each row's SOURCE line
  number beside the fold arrows; the agent-diff view numbers its rows sequentially. Numbers are dim
  (`--ink-dim`), non-selectable, and excluded from copy — the gutter lives outside the textarea, and the
  fold/diff numbers are `user-select:none`, so copying code never grabs a line number. New pure helpers
  `pactGutterLineCount` / `pactGutterText` / `pactGutterWidthCh` are unit-tested in `lib/pactGutter.test.mjs`.

## [1.1.45] - 2026-08-12

### Fixed
- **Pact editor find/replace bar was inert past the match count — root cause + a visible highlight.**
  A single Ctrl-F fired BOTH the document capture-phase shortcut and the textarea's own keydown, so the
  bar was mounted TWICE, stacking two identical bars exactly over each other (both `position:absolute`
  top-right). Every click landed on the top bar while its hidden twin stayed put, so × "did nothing" (the
  twin reappeared), and next/prev/toggles/Replace looked dead. `pactEdMountFindBar` now tears down every
  existing `.pact-find-bar` in the wrap before building one (and close removes them all), guaranteeing a
  single live bar and killing orphans left by a body re-render.
- **The current match is now VISIBLY highlighted.** Selecting a match only set the (invisible, unfocused)
  textarea selection, so search "did nothing" on screen. A new transparent highlight overlay layer sits
  between the syntax `<pre>` and the textarea, scroll-synced, rendering translucent `<mark>`s over every
  match with the active one brighter — driven by a pure, unit-tested `pactFindOverlaySegs` tokenizer.
  Replace / All still go through `pactEdMarkDirty` (dirty + autosave) and repaint the overlay.

### Changed
- **StoicSyntax band legend is back inline on the Save All / Keep All row**, not a separate second line.
  The Pact toolbar is one flex row again (the legend flexes and scrolls horizontally if tight); the
  now-unused `.pact-ed-toolbar-row` column wrapper is removed.

## [1.1.44] - 2026-08-12

### Changed
- **Pact fold view: a collapsed block keeps its last line, and selecting it copies the whole block.**
  Collapsing now hides only the middle (`start+1 … end-1`) and keeps the closing-paren line visible
  directly under the opener, with a gutter connector linking the two so they read as one folded block.
  Copy is fold-aware: each row carries a source-line marker and a `copy` handler rebuilds the clipboard
  from the source over the selected inclusive line range — so selecting a collapsed module copies the
  ENTIRE module source (hidden middle lines included), which is the whole point of grabbing a fold. Fold
  view stays read-only; Fold all / Unfold all, nesting, and the line-alignment fix are unchanged.

## [1.1.43] - 2026-08-12

### Fixed
- **Pact editor: Ctrl/⌘-F (and Ctrl/⌘-H) now open the in-app find, not the browser's.** The shortcut was
  bound only on the editor textarea, so with the textarea unfocused the browser's page search took over.
  A document-level capture-phase handler (bound once) now intercepts Ctrl/⌘-F → find and Ctrl/⌘-H →
  replace whenever the active Pact box has a loaded editable overlay, and no-ops for md preview / agent
  diff / fold view so those keep the browser default.

## [1.1.42] - 2026-08-12

### Changed
- **Pact editor: one shared band legend instead of one per box.** The StoicSyntax color key used to be
  repeated inside every editor box (edit overlay, agent-diff, and fold views). It now renders once in the
  shared editor toolbar (beneath Save All / Keep All), so it reads as a single global key for all boxes.

## [1.1.41] - 2026-08-12

### Changed
- **Pact syntax palette — rainbow by contract.** Re-tinted the StoicSyntax bands: write=red, admin=cherry,
  orchestration=orange, capability=golden yellow, ctors=pale yellow, client=green, and a compute→reads
  blue gradient (UC/UCK light blue, UR/URC blue, URD/URDC dark blue), enforce=violet. The reserved words
  now separate the def family (dark teal) from native functions (lighter teal). Band prefixes also accept
  an optional write-count digit, so counted names like `WU7_` color by their band (write) instead of
  going uncolored.

## [1.1.40] - 2026-08-12

### Fixed
- **Pact fold view: fold arrows landed on the wrong lines and modules didn't fully collapse.** The
  fold-range parser skipped a backslash-escaped newline (Pact's `\`-at-end-of-line string continuation,
  e.g. in a multi-line `@doc "…"`), so its line numbers drifted below the highlighted render's — placing
  every fold arrow after a multi-line string on the wrong line and truncating collapse ranges. The parser
  now counts continuation newlines, so arrows sit on the right lines and a module folds in its entirety.

## [1.1.39] - 2026-08-12

### Fixed
- **Test suite hung when run through the live service after the daemon was installed.** With the
  sessiond daemon enabled, `SESSIOND_SOCK` is in the service environment; a test process launched
  through the service inherited it, and importing `dashboard/server.mjs` then dialed the real daemon at
  load and never released, hanging `node --test`. The server test now clears that variable before the
  import so the run is deterministic regardless of ambient environment.

## [1.1.38] - 2026-08-12

### Changed
- **Running-locally: all Claudstermind processes are prioritized.** Claudstermind-named localhost apps
  (e.g. the Claudstermind Dashboard) now show in the CORE group alongside the web service and the
  sessiond daemon, instead of being hidden in the collapsed "others" list. Non-Claudstermind apps still
  collapse.

## [1.1.37] - 2026-08-12

### Changed
- **Deploy admin: symmetric columns + one shared, collapsible terminal.** The Reload (LEFT) and
  Deploy (RIGHT) columns are now kept top-aligned by a CSS subgrid — their paired sections (header,
  action/version card, "what this restarts" banner, progress checker) line up at the same y, so
  Reload's 2-step and Deploy's 4-step checkers start level despite unequal content heights. The two
  per-column terminals are replaced by ONE shared terminal below the split, collapsed by default
  (Explorer-style — a "▸ Terminal" header toggle expands it). When expanded it shows the reload log,
  the deploy log, or — when both run concurrently — a terminator-style two-pane split (reload left,
  deploy right); it collapses back to a single pane as soon as only one stream is still active, and
  shows the most-recent log once both are idle. It never auto-expands on a run; expanding mid/after a
  run shows the current log. The reload-counter fix, auto-reload-after-done, custom modals, busy-agent
  guard, and what-restarts banners are all preserved.

## [1.1.36] - 2026-08-12

### Changed
- **"Running locally" tab: always show the Claudstermind core, collapse the rest.** The tab now
  partitions by CORE vs. other rather than running vs. stopped. The two core processes — the web
  service and the `claudstermind-sessiond` daemon — are ALWAYS visible, even when stopped or not
  installed, so the daemon row shows "unit not installed" by default instead of being hidden. Every
  other process (the aggregator's localhost apps) collapses behind an "N others — show" toggle,
  running or not. Core entries are flagged `core: true` server-side (`webProcess` / `sessiondProcess`);
  the split is the pure, unit-tested `partitionProcesses` helper.

## [1.1.35] - 2026-08-12

### Changed
- **"Running locally" tab collapses what isn't running.** In the new Running-locally tab, running
  processes show by default; everything dormant (stopped / not-installed / unknown) is collapsed behind
  an "N not running — show" button that expands to reveal them. Same graceful degradation as before when
  the process list can't be read. Partition is a pure, unit-tested helper (`partitionProcesses`).

## [1.1.34] - 2026-08-12

### Changed
- **Deploy admin: two tabs + terminator split.** The Deploy & Version section is now split into two
  tabs. "Deploy & Reload" is a two-column, equal-width split — Reload on the LEFT, Deploy on the RIGHT —
  where each column is self-contained: its action card (version + button + "what this restarts" banner),
  then its progress checker, then an always-visible black terminal streaming that action's raw log (the
  old collapsible "Full log" is now the pane). Columns stack on screens ≤900px. "Running locally" holds
  the process list (see the next entry).

## [1.1.33] - 2026-08-12

### Fixed
- **Reload progress no longer counts forever.** A Reload runs `systemctl restart claudstermind`, which
  kills this very web process — so the restart SSE stream died mid-flight and the "Restart the service"
  phase ticked "Running… 53s… 54s…" endlessly, never settling. The panel now watches for the "triggering
  the real restart" log line (or the stream erroring/timing out after start), FREEZES the elapsed timer on
  a "Waiting for the service to come back…" state, and polls `/api/version` with capped backoff until the
  NEW process answers — then marks the phase complete and auto-reloads the whole page after a short beat.
  The same settle-and-reload flow now covers deploy completion (including the silent blue-green swap case).

### Added
- `dashboard/public/deploy-helpers.js` — pure, unit-tested helpers for the deploy panel
  (`partitionProcesses`, `reachedRestartTrigger`, `pollBackoff`).

## [1.1.32] - 2026-08-12

### Fixed
- **Agent-edit diff view: syntax coloring and full-line highlight.** The diff view rendered every line
  as plain text (StoicSyntax coloring was dropped) and tinted only the part of a line that fit the
  viewport. Diff rows are now syntax-highlighted per line, and the green/red background spans the whole
  line width even when the line is longer than the viewport (inline-block view + block rows sized to
  content), matching Cursor/GitHub-style diffs.

## [1.1.31] - 2026-08-12

### Fixed
- **SessiondClient: a stale connection can no longer tear down the live one.** If the daemon accepted
  the socket but never answered `subscribe` (half-open), the attempt timed out and reconnected onto a
  fresh, live link — but the abandoned socket was left open and still armed its `onClose`, so when it
  finally closed it nulled `_conn` and disconnected the now-live connection (silently dropping every
  forwarded prompt until the next reconnect) and leaked the half-open socket. The close handler is now
  identity-guarded (only the currently-live conn's close is a real disconnect) and a failed handshake
  closes + detaches the socket it opened. Found in the T5.2 review; regression test added.

## [1.1.30] - 2026-08-12

### Added
- **Relay-bridge parity with the survivable session daemon.** When `SESSIOND_SOCK` is set the web's
  `WORKSPACE` is a `SessiondClient` talking to the always-up `sessiond` daemon, and `createBridge`
  already receives that same client (`workspace: WORKSPACE`) — so REMOTE (relay-tunnel) agents ride
  the daemon too and survive an ordinary web deploy, not just local browser sessions. No production
  change was needed: the bridge's entire workspace surface (`addSink`/`removeSink`/`handleIn`/
  `transcriptDir`, with `send` supplied as the client's first sink) is implemented by `SessiondClient`.
  Added an end-to-end parity test — a real bridge over a real relay, handed a real `SessiondClient`
  over a real loopback unix socket to a real `sessiond` — proving a REMOTE prompt drives the daemon
  and the daemon's event flows back out the tunnel (and to the local sink).

## [1.1.29] - 2026-08-12

### Added
- **Deploy guard: warn before interrupting busy agents.** When a deploy would restart the agent
  engine (`deployPlan` daemon-affected) AND agents are still working (`anyBusy` over the engine's
  live snapshot > 0), the deploy button now shows a custom danger modal ("N agent(s) still working —
  their unsettled work will be lost — deploy anyway?") and proceeds only on confirm. A web-only
  deploy never warns. The plan + busy count are re-fetched from `/api/admin/processes` at click time
  (authoritative, server-side snapshot) and the deploy button's only path runs through this guard,
  so it cannot be bypassed.

## [1.1.28] - 2026-08-12

### Changed
- **Deploy flow uses custom in-app modals, not `window.confirm`.** The Deploy and Reload
  confirmations in the admin panel now use the themed `showModal` dialog (matching the rest of the
  app) instead of the browser's native `confirm()`. Both deploy triggers funnel through one
  `deployConfirm()` path so the confirmation can't be bypassed (and so the busy-agent guard layers
  cleanly on top of it).

## [1.1.27] - 2026-08-12

### Changed
- **Deploy & Reload: a StoaExplorer-style step-by-step progress view.** Both the deploy and the
  self-restart admin flows now render a live phase list (Package → Ship → Rebuild + blue-green swap →
  Cleanup for deploy; Pre-flight → Restart for reload) with StoaExplorer's marks (○ pending · ◐
  running · ● done · ✕ failed) in Claudstermind's dark theme, plus a per-phase elapsed timer that
  ticks while running and freezes when the run settles. It's driven entirely by the existing SSE log
  streams — phases are recognized from the step markers the server already prints — so no server
  change was needed. The raw log is still there, moved into a collapsible "Full log".

## [1.1.26] - 2026-08-12

### Added
- **Deploy panel: live process list + "what this deploy restarts" banner.** A new gated endpoint
  `GET /api/admin/processes` (ancient on the live site, open locally — same `canExecute` gate as the
  other admin execute routes) reports the processes relevant to a deploy: the web process (always us),
  the `claudstermind-sessiond` daemon, and the aggregator's managed localhost apps — plus the
  `deployPlan` over the files this deploy would ship and a human banner (`deployBannerText`) stating
  exactly what restarts (web-only ⇒ agents keep running, vs also the agent engine ⇒ agents
  interrupted). The deploy admin panel renders both. Everything degrades gracefully: the sessiond unit
  is probed via `systemctl show` (falling back to `pgrep`, then to "not installed" — the live box
  today), and no systemd / no daemon / no aggregator are all normal, non-error outcomes. Pure
  parsing/shaping is unit-tested in `lib/deployProcesses.mjs`; the banner text in `lib/deployPlan.mjs`.

## [1.1.25] - 2026-08-12

### Added
- **Busy-state helper (`lib/deployPlan.mjs`).** `anyBusy(sessionSummaries)` → `{ busy, count }` over
  live session summaries, where "busy/unsettled" = `thinking` / `deepwork` / `awaiting-permission` —
  the exported `BUSY_STATUSES` mirror the web client's `WS_BUSY_STATUSES` / `paneBusy` so the
  deploy guard and the workspace UI agree on what "still working" means. Accepts an array or any
  iterable (e.g. a `Map.values()`), ignores malformed/null entries. Pure + unit-tested.

## [1.1.24] - 2026-08-12

### Added
- **Deploy classification (`lib/deployPlan.mjs`, pure).** `deployPlan(changedFiles)` decides what a
  deploy would restart from the files it ships: web-only (`restarts: ["web"]`, agents keep running in
  the always-up daemon) vs daemon-inclusive (`restarts: ["web","sessiond"]`, running agents are
  interrupted). The daemon-owned paths are an exported constant `DAEMON_PATHS` — `sessiond/` plus the
  session engine + transport modules (`lib/workspace.mjs`, `lib/claudeSession.mjs`,
  `lib/sessionIpc.mjs`, `lib/sessiondClient.mjs`). Paths normalize (`./`, backslashes, leading `/`)
  and match by exact file or dir prefix, so `lib/workspaceStore.mjs` never false-matches
  `lib/workspace.mjs`. Fully unit-tested; nothing wired into the running app yet.

## [1.1.23] - 2026-08-12

### Added
- **Web can use the session daemon, behind a fallback (`dashboard/server.mjs`).** A single selection
  point (`selectWorkspace`) now chooses the engine the web drives: when `SESSIOND_SOCK` is set AND
  the `sessiond` daemon actually answers a probe, `WORKSPACE` becomes a `SessiondClient` (built with
  the SAME `send` sink + paths the in-process manager gets, so the SSE `/api/workspace/stream`
  fan-out, the image route, and the browser endpoints are all unchanged); otherwise it falls back to
  the in-process `new WorkspaceManager(...)` exactly as before. A flag that is set-but-unreachable,
  or a client that throws on construction, logs and falls back — never crashes. **With the flag unset
  (the live app today — `SESSIOND_SOCK` is not set on the service, and the daemon unit is not
  installed) the code path is literally the previous synchronous in-process construction, byte-for-
  byte: `selectWorkspace` is not even called and no daemon client is constructed.** So this wave
  changes nothing about the running app until the daemon is installed and the env var is set.

## [1.1.22] - 2026-08-12

### Added
- **Session daemon client (`lib/sessiondClient.mjs`).** The web process's stand-in for the
  in-process `WorkspaceManager`, talking to the always-up `sessiond` over the lib/sessionIpc unix
  socket. It exposes the EXACT surface `dashboard/server.mjs` and `agent/agent.mjs`'s `createBridge`
  call on the manager: `handleIn(kind, sessionKey, data)` (forwarded to the daemon as a request frame
  typed by kind — prompt/permission/stop/control), the constructor `send(kind, sessionKey, data)`
  sink (every daemon `event` frame is re-emitted through it, so the SSE `/api/workspace/stream`
  fan-out and the bridge tunnel are fed exactly as before), `addSink`/`removeSink`, `transcriptDir`
  (so the image route keeps resolving), and `snapshot()`. It **auto-reconnects** with exponential
  backoff and, on every (re)connect, re-`subscribe`s + pulls a `snapshot` re-emitted as a `state`
  event so browsers catch up on anything streamed during downtime. It never throws into the request
  path — a dropped socket degrades to a dropped frame the reconnect loop heals. Not yet wired into
  the web (Wave 2 T2.2); inert until then.

### Changed
- **`sessiond` now also handles `permission` + `stop` request frames** (→ `_permission` / `_stop`),
  the two remaining WS_IN kinds `WorkspaceManager.handleIn` dispatches. Additive to the existing
  prompt/control/subscribe/snapshot/ping surface, so the web + bridge can drive the daemon through
  the same entry point they drive the in-process manager with — without this, a daemon-owned tool
  turn awaiting a `canUseTool` decision would hang forever, and the Stop button would be inert.

## [1.1.21] - 2026-08-12

### Added
- **Session daemon systemd unit + handoff docs.** `deploy/claudstermind-sessiond.service` is a
  `Type=simple` system-level unit (mirroring the existing `claudstermind.service` conventions:
  `User=ancientbox`, the same `WorkingDirectory`, `/usr/bin/node`, `Restart=on-failure`) that runs
  `node sessiond/sessiond.mjs`. It uses `RuntimeDirectory=claudstermind` so systemd owns
  `/run/claudstermind` for the daemon's unix socket and points it there via
  `Environment=SESSIOND_SOCK=/run/claudstermind/sessiond.sock`. `HANDOFF-SESSIOND.md` documents what
  the daemon is, the `SESSIOND_SOCK` path convention (`$XDG_RUNTIME_DIR` / `/run` fallbacks), and the
  exact one-time `cp` + `daemon-reload` + `enable --now` commands the operator runs. Nothing was
  installed, enabled, or restarted against the live system — installing the unit now is idle until
  the web client is wired in Wave 2 (docs-only + a unit file).

## [1.1.20] - 2026-08-12

### Added
- **Session daemon entrypoint (`sessiond/sessiond.mjs`).** The long-lived process that will own the
  agent session engine (`WorkspaceManager` + `ClaudeSession` + the SDK `query()`) so an ordinary web
  deploy can restart the web process without interrupting running agents. It builds the engine the
  same way `dashboard/server.mjs` does (same root/secrets, the same `map.json`-derived repo list) and
  exposes it over the lib/sessionIpc unix-socket protocol. Request frames: `prompt` → `_prompt`,
  `control` → `_control`, `subscribe` (register for the live event stream), `snapshot` (live session
  summaries), `ping` → `pong`. The engine's `send(kind, sessionKey, data)` is fanned out to every
  subscribed connection as an `event` frame, and a dropped client is pruned from the subscriber set.
  Engine + transport are injectable (`{ workspace, listen }`) so it is unit-tested against a stub
  engine over an in-memory connection — no real Claude subprocess, no real socket. Socket path
  resolves from `SESSIOND_SOCK`, else `$XDG_RUNTIME_DIR`, else `/run`. Not yet wired into the web
  path (new files only).

## [1.1.19] - 2026-08-12

### Added
- **Session IPC framing (`lib/sessionIpc.mjs`).** First foundation piece of the deploy-survivable
  agents work: a newline-delimited JSON frame protocol for the coming session daemon. `encodeFrame`
  serializes one object as compact JSON plus a trailing newline; a streaming `FrameDecoder` feeds on
  raw chunks and emits the complete objects that became available, retaining any partial trailing
  frame so a message split across two reads decodes exactly once and several messages coalesced into
  one read decode as several (both covered by tests). A malformed line is skipped (optionally
  reported) rather than wedging the stream. Thin `createIpcServer`/`connectIpc` helpers wrap
  `node:net` unix domain sockets with a framed `send`/`onFrame`/`onClose` connection surface; the
  framing itself is pure and has no `node:net` dependency. No web/runtime path changed — new files
  only.

## [1.1.18] - 2026-08-11

### Added
- **Code folding in the Pact viewer.** Each pact/repl box gets a ⊟ fold/read toggle (next to A-/A+/split)
  that swaps the editable overlay for a read-only, syntax-highlighted per-line view with a left fold
  gutter. Rows that open a `(module`, `(interface`, or a `def*` form (`defun`/`defcap`/`defpact`/
  `defschema`/`defconst`/`deftable`) show a ▾/▸ arrow; clicking collapses the block to just its opener
  row plus a subtle "⋯)" affordance and re-expands it. Nested folds are independent (a `defun` inside a
  `module` folds on its own), and the view has "Fold all" / "Unfold all" buttons. Fold state is
  remembered per tab while the box stays open. Fold mode is read-only by design; the ✎ toggle returns to
  the textarea overlay with editing/dirty/autosave/find/agent-diff all unchanged (a textarea can't hide
  lines without desyncing the caret, so folding is a separate view). Fold ranges are computed by a
  string- and comment-aware paren matcher (`pactFoldRanges`, unit-tested in `lib/pactFold.test.mjs`) that
  ignores parens inside `"…"` literals and `;` comments and never throws on unbalanced input.

## [1.1.17] - 2026-08-11

### Fixed
- **Agent-edit diff reddened/greened the WHOLE file for a one-line change.** The line diff bailed to a
  coarse whole-file replace whenever `oldLines * newLines` exceeded ~4M — so adding a single comment to
  a ~4000-line Pact file showed the entire old file as removed and the entire new file as added
  (+3992/−3991) instead of one green line. The diff now strips the common prefix/suffix first and runs
  the LCS only on the changed middle, so a localized edit shows exactly the lines that changed (a
  single inserted line is now +1/−0), and it stays fast on large files.

## [1.1.16] - 2026-08-11

### Fixed
- **Your just-sent prompt vanished from a resumed Pact chat (only the answer showed).** On restore a
  chat tab starts empty and fetches its history; if you sent a prompt before that (round-tripped)
  rehydrate landed, the handler replaced the tab with the fetched history — dropping your just-sent
  message, while the streamed reply appeared on top. The rehydrate now recognises when it's answering
  our own open request and prepends the history *baseline* while keeping the live tail (your prompt +
  its streaming reply), with a dedup guard against the reverse race. Your message shows exactly once.

## [1.1.15] - 2026-08-11

### Fixed
- **Pact chat draft lost when leaving and returning to the workspace.** State was persisted on an
  800ms debounce, but leaving the Pact view (e.g. clicking the Core workspace) tore it down with a
  `clearTimeout` that *cancelled* the pending save — so a prompt typed in the last 0.8s was silently
  discarded, and on return the older saved state (no draft) was restored. State is now flushed
  immediately (no debounce) when leaving the Pact view, when a message is sent, and on page unload
  (via a keepalive request), so an in-progress prompt is never lost.

## [1.1.14] - 2026-08-11

### Added
- **Find + find-and-replace in the Pact code editor.** Press Ctrl/⌘-F (or Ctrl-H for replace) with focus
  in an editor box to open a compact find bar docked top-right of that box. Find has next (Enter / ↓) and
  prev (Shift-Enter / ↑), a live match count ("3/12" / "No results"), and Aa (case), ab (whole-word) and
  .* (regex) toggles; a bad regex shows an inert "bad pattern" state instead of throwing. The selected
  match is highlighted via the textarea's own selection and scrolled to the middle. Replace adds a second
  row with Replace (current) and All buttons; both update the tab, mark it dirty, and run the exact same
  autosave/Save-All path a keystroke does, keeping the syntax highlight in sync. Operates on the active
  tab of the active box; switching tabs/boxes retargets or hides the bar. Repo-wide search is out of scope.

## [1.1.13] - 2026-08-11

### Fixed
- **Pane stuck on "Working…" after a finished turn.** If a turn's completion (`result`) event was
  silently dropped (e.g. the SSE subscriber was momentarily evicted), the pane sat on "Working…" with
  an active Stop button forever — the output was there, but only a full page reload cleared it. The
  client now self-heals: on each heartbeat, any pane still marked busy but gone quiet past a threshold
  is resynced against the server's true current state, so a missed end-of-turn recovers on its own.

## [1.1.12] - 2026-08-11

### Fixed
- **Typing lag in the Pact agent chat box.** The compose textarea auto-resize ran synchronously on
  every keystroke, forcing a full layout flush (measuring the chat box + `height:auto`→`scrollHeight`)
  before the typed character could paint — cheap on the light Core page, but laggy on the heavier Pact
  page (editor grid of syntax-highlighted files + a long message list). The resize is now coalesced to
  one `requestAnimationFrame` off the keystroke path, so characters paint immediately.

## [1.1.11] - 2026-08-11

### Fixed
- **Workspace prompts with attached images lost their thumbnails on reload.** The images were always
  saved server-side and stayed attached to the persisted turn, but the server strips the per-turn
  `workspaceId` when serving a reloaded/reopened transcript — and the user-message renderer needs that
  field to build the image URL, so a reloaded image prompt looked like it had no attachments. The
  client now backfills `workspaceId` onto image-bearing turns from the frame-level id on ingest, so
  attachments render again after a refresh (purely a display fix — no image data was ever lost).

## [1.1.10] - 2026-08-11

### Fixed
- **Core workspace live streaming stalled when the Pact workspace had been opened.** Both the Core
  workspace and the Pact chat opened their SSE to `/api/workspace/stream` under the *same* stable
  connection id, and the server keys subscribers by that id — so the Pact stream's close handler could
  evict the Core stream's subscriber entry when switching views, and Core responses only appeared after
  a manual refresh. The Pact chat stream now registers under a distinct `:pact` subscriber id, so the
  two streams never evict each other.

## [1.1.9] - 2026-08-11

### Changed
- **Pact chat compose box auto-grows.** The message textarea now expands with what you type — up to
  80% of the chat box height — then scrolls internally, instead of being pinned to one line. Sizes to
  a restored draft on load and resets after send.

## [1.1.8] - 2026-08-11

### Fixed
- **Pact IDE — resumed/restored chats now show their history and stream live answers.** Two
  frontend gaps in the just-shipped chat resume/history feature (v1.1.6–1.1.7):
  - **Reload left every restored chat empty.** `pactRestoreChat` rebuilt each tab with `msgs:[]`
    and never re-pulled its transcript, so after a page reload a restored chat showed nothing even
    though its full conversation was safe on disk. Restore now rehydrates each keyed tab (the same
    `sessionOpen` → `_pendingOpen` correlation Resume uses); because the tab's key IS its session
    key, this also reconnects the live stream. A tab whose session no longer exists just stays
    empty (its "could not be opened" reply is swallowed — no crash, no scary error bubble).
  - **A racing rehydrate could wipe live answers / spin "thinking… forever".** The `transcript`
    rehydrate handler unconditionally replaced `msgs` and reset status to idle — so a rehydrate that
    round-tripped in *after* a live turn's events could erase the just-streamed answer. It now only
    adopts the saved baseline when it isn't shorter than what the tab already shows, and never yanks
    a mid-turn tab back to idle. A `busy` refusal (a second prompt sent before the current reply
    lands) is now handled too — it flips the tab off the optimistic "thinking…" and notes to resend,
    instead of spinning forever on a prompt the single-writer turn lock never accepted.
- Verified the remote tunnel gate (`agent/agent.mjs`) is NOT at fault: a resumed/adopted `sessionKey`
  opens the gate exactly like a fresh one (its rehydrate transcript and the resumed turn's
  assistant/result all cross the wire), so no security-sensitive tunnel change was needed. Locked in
  by a new `agent/agent.test.mjs` regression test driving the full resume-over-tunnel path.

## [1.1.7] - 2026-08-11

### Added
- **Pact IDE — the recovered "Ouronet Pact audit" chat is surfaced + resumable.** A large earlier Pact
  conversation that a reload appeared to "lose" was always safe on disk; it now appears in the new chat
  history panel with a readable name. `lib/pactIdeState.mjs` pre-seeds a `chatNames` entry
  (`9b41003b-b616-4ac3-9b2b-780f3b229662` → "Ouronet Pact audit"), merged into `chatNames` on every
  read (localhost + remote) without ever clobbering a name the user later sets. Verified against the
  on-disk store: the chat is listed in the Pact history, shows the friendly name, and its **Resume**
  passes the real SDK id `ad269259-019d-4b49-93bd-8742207a8e60` so continuing it restores full agent
  context.

## [1.1.6] - 2026-08-11

### Added
- **Pact IDE — chat history panel, auto-naming + resume.** A 🕐 button in the Pact chat header opens a
  history panel listing every saved Pact chat (name, first-prompt snippet, message count, last-updated).
  Per row: **Resume** (adopts the saved session key so the continuation appends to the same transcript,
  and passes the session's real SDK id as `resume` so the agent continues with FULL prior context),
  **Load into a new box** (a branch — same context, saved to a fresh session), **Rename**, and
  **Delete** (removes the saved transcript). New chats **auto-name from the first user line** (first
  ~40 chars, cleaned, skipping the auto-skill preamble); names are renameable (double-click a tab, or
  the panel's rename) and stored in the shared server-side names map so localhost and the remote site
  agree. Backend: per-session listing (`store.listSessions` now carries `realSessionId`), single-session
  rehydration (`sessionOpen` → a `transcript` frame for one session, not the whole-workspace merge),
  and `sessionDelete` (`store.deleteSession`) — three new whitelisted workspace control actions that
  tunnel through the relay exactly like the existing ones.

## [1.1.5] - 2026-08-11

### Added
- **Pact IDE — persist + restore the workspace layout (IDE-style).** The Pact view now reopens exactly
  where you left it, like Cursor: open files (in the right boxes), the editor box count + resize
  weights + per-box font, which box is active, the chat tabs (name, per-tab compose draft, order,
  active), and the right-zone collapse — all snapshotted (debounced ~800ms) to the shared server-side
  store from P1 and rebuilt on load. Because the store lives on the work machine, **localhost and the
  remote website restore the same layout**. Per-tab chat drafts now survive tab switches (the shared
  compose box folds its text back into the tab it belonged to). Chat tabs are renameable (double-click
  the tab name); the chosen name is kept in a shared `{ sessionKey → name }` map so both surfaces
  agree. Only file *paths* are persisted, never contents (those live on disk / U3 autosave); a missing
  or corrupt store just yields the fresh default view. Chat-history listing + resume land next (P3).

### Added
- **Pact IDE — shared server-side state store (foundation).** A new `lib/pactIdeState.mjs` persists
  the Pact workspace's IDE layout as one opaque JSON blob beside its conversation history
  (`.claude/workspace/OuroborosNetwork~2f~_onchain~2f~Ouronet@main/_ide-state.json`) — object-only,
  size-capped (512 KB), and never throwing on a missing or corrupt file (a fresh default view is
  always recoverable). Wired as `GET`/`PUT /api/pact/ide-state` on the dashboard (GET = canRead;
  PUT mirrors the pact/file SAVE gate: same-origin + local + execute), forwarded through the relay,
  and answered on the work machine by new `pactIdeStateGet`/`pactIdeStatePut` bridge commands —
  the exact tunnel pattern the Pact file read/write already uses. Because the store lives on the
  machine (not browser localStorage), localhost and the remote website share ONE state. Frontend
  persist/restore builds on this next.

## [1.1.3] - 2026-08-11

### Added
- **"Read at your own pace" scroll — workspace transcript + Pact chat.** While an agent streams
  output, the view no longer yanks you back to the bottom when you've scrolled up to read. A shared
  stick-to-bottom controller (`attachStickController`) now wraps both scroll containers
  (`.ws-transcript` and `.pc-scroll`): it follows the tail only while you're already near the bottom
  (reusing the existing 48px near-bottom threshold), and otherwise leaves your reading spot alone.
  A floating **"↓ New output" pill** appears bottom-right and **blinks** when new output arrived
  while you were scrolled up; clicking it — or scrolling back to the bottom by hand — re-pins and
  resumes normal follow-the-tail. Sending a message (either side) still forces to the bottom. This
  replaces the Pact chat's previous unconditional scroll-to-bottom on every render.

## [1.1.2] - 2026-08-11

### Added
- **Pact IDE — collapsible right-zone panes.** A ▾ toggle in each header of the right column
  (chat + REPL) collapses that pane to just its title bar so the other fills the whole area —
  collapse the REPL for a full-height chat, or collapse the chat for a full-height REPL. The two
  are mutually exclusive; collapsing one expands the other.

## [1.1.1] - 2026-08-11

### Added
- **Pact IDE — agent-edit diffs + Keep All (UI point 3).** When the embedded Pact chat agent edits a
  file that is open in the editor, the box switches to a Cursor-style read-only **diff view** — green
  added lines, red removed lines, with a `+N / −M` badge — instead of silently swapping the content.
  A global **Keep All** button (appears only when a diff is pending) accepts the edits (the new text is
  already on disk) and returns every box to the editable overlay. Detection runs at the end of each chat
  turn by re-reading open, non-dirty files (an LCS line diff against the pre-agent content); user-dirty
  tabs are never clobbered. See HANDOFF-PACT-IDE-UI.md for the scoped remainder (whole-repo git-diff
  surfacing of files that aren't open, and inline diffs within the editable overlay).

## [1.1.0] - 2026-08-11

### Added
- **Pact IDE — editable files + Save All + autosave (UI points 2 + 4).** Opened files are now editable:
  each box renders a transparent `<textarea>` over the syntax-highlighted `<pre>` (StoicSyntax coloring
  is kept), with `Tab`→2-spaces and `Ctrl/⌘-S`. Per-tab **dirty tracking** (a dot on changed tabs), a
  global **Save All** toolbar button (disabled when clean, shows the dirty count when not), and
  **debounced autosave** 1.5s after typing stops. Markdown keeps its rendered preview with an ✎/👁 edit
  toggle. Backend: `writeTextFile(root, rel, content)` in `lib/pactFs.mjs` (repo-confined + size guard,
  with a test), `POST /api/pact/file` in the dashboard (same-origin + local-only + canExecute), and it is
  **tunneled through the relay** (`pactWrite` in the bridge, a POST forward in the relay) so remote save
  works on brain.ancientholdings.eu exactly like the tree/file reads.

## [1.0.9] - 2026-08-11

### Changed
- **Pact IDE — split ladder + resizable boxes (UI points 5 + 6).** The editor grid now follows the
  explicit ladder: 1 whole, 2/3/4 across one row, 5 = 3-up + 2-down, 6 = 3 + 3, 7 = 4-up + 3-down,
  8 = 4 + 4 (**max 8 boxes**, up from 6). Boxes are laid out as flex rows with **draggable gutters**
  between boxes and between rows (equal by default, weights persist across tab switches, reset when the
  box count changes) — no more tiny unresizable panes. The chat + REPL zone is now **⅕** of the space
  after the tree (`.pact-editor` flex 4 : `.pact-right` flex 1). Mobile stacks boxes and hides gutters.
  Points 2–4 (editable + Save All, agent diffs) follow in U3–U4 — see HANDOFF-PACT-IDE-UI.md.

## [1.0.8] - 2026-08-11

### Added
- **Pact IDE — U1 editor polish.** Multi-line tabs (wrap instead of horizontal scroll, point 7); a
  responsive file tree that grows with the window (`clamp(180px,16%,340px)`) with **A- / A+ font buttons**
  in its header (point 1); **per-editor-box A- / A+ font buttons** (point 7); and long tree filenames now
  reveal fully on hover (a JS marquee is a later refinement). Points 2–6 (editable + Save All, the split
  ladder, resizable boxes, agent diffs) follow in U2–U4 — see HANDOFF-PACT-IDE-UI.md.

## [1.0.7] - 2026-08-11

### Added
- **Pact IDE — color-coded editor tabs by file type (UI point 8).** Each editor tab now carries a
  type-colored left accent + name tint — `.pact` gold, `.repl` green, `.md` blue, `.json`/`.yaml` amber,
  `.txt` slate — so you know at a glance what's open. First slice of the editor rework.

## [1.0.6] - 2026-08-11

### Added
- **Pact code-awareness (K2): a generated module index + cross-repo pointers.** New
  `OuronetInformational/MODULE-INDEX.md` (auto-generated by `tools/gen-module-index.mjs`) maps every Pact
  module — file, schema/table counts, tables, and public `C_`/`A_`/`X` entrypoints + a one-line purpose —
  so the agent gets instant codebase-shape recall, then scans the one module it needs. Wired into the
  Ouronet `SKILL.md` hub and the Pact chat preamble. A cross-repo pointer was added to OuronetUI's
  `CLAUDE.md` so a UI agent finds the Ouronet Pact authority via the same single entry file.

## [1.0.5] - 2026-08-11

### Changed
- **Pact chats auto-skill from the Ouronet authority; Ouronet off-limits in Core.** The Pact chat's
  first-message preamble is now a **load hook**: it tells the agent to read `OuronetInformational/SKILL.md`
  (the new single entry point in the Ouronet repo) and become fully skilled from the canonical docs, then
  scan the target module before writing. And the **Ouronet Pact repo is now hidden from the Core cockpit's
  repo picker + sidebar** — it's worked only via the Pact tab (with the skilled agent). Knowledge authority
  lives in `OuronetInformational/` (StoicSyntax + `pact5/` language layer); Claudstermind's brain mirrors it.

## [1.0.4] - 2026-08-11

### Fixed
- **Pact tree/file now work on the remote relay ("Tree unavailable" fix).** The Ouronet repo lives on
  the work machine, so the relay had no `/api/pact/*` route and the IDE showed "Tree unavailable" on
  brain.ancientholdings.eu (it worked on localhost). The relay now **forwards `/api/pact/tree` and
  `/api/pact/file` down the tunnel** (one-shot COMMAND/RESULT via the bridge, ancient-only, repo-confined
  by pactFs), and the bridge answers from the local repo. (The `.repl` run streamer stays local-only for
  now — SSE isn't tunneled via COMMAND/RESULT; remote run lands with the bridge streaming protocol later.)

## [1.0.3] - 2026-08-11

### Changed
- **Mirror & Localhost folded into Workspace as tier-2 tabs.** They're no longer top-level sections —
  the Workspace tab now has four sub-views: **Core · Pact · Mirror · Localhost** (as originally
  intended in the Pact IDE handoff). Frees two slots in the mobile bottom bar; the desktop subnav and
  the mobile tier-2 drawer both list all four. The Mirror/Localhost views themselves are unchanged.

## [1.0.2] - 2026-08-11

### Changed
- **Pact coloring + brain reference re-grounded on the Pact 5 SOURCE, not the docs.** Pulled the real
  builtin registry (`kadena-io/pact-5` → `Pact/Core/Builtin.hs`) and lexer (`Syntax/LexUtils.hs`) and
  corrected all three coloring surfaces + `brain/OuronetPact/PACT-REFERENCE.md` to source truth — because
  docs deprecate silently. The headline finding: **formal verification is GONE in Pact 5** — there's no
  Analyze/Property/SBV module; `@model` still lexes but is inert; `defproperty`, `verify`, and schema
  `invariant`s are removed (dropped from coloring — `defproperty` no longer a def-form). Added source-only
  natives the docs omitted (`round-prec`/`ceiling-prec`/`floor-prec`, `str-to-int-base`, `read-with-fields`,
  `select-with-fields`, `sort-object`, `define-read-keyset`, `enforce-pact-version-range`,
  `continue-pact-with-rollback`, `yield-to-chain`, `hash-poseidon`, `env-stackframe`, …); removed names not
  in Pact 5's core registry (`verify`, `create-user-guard`, `try`, `keys-all`/`keys-any`/`keys-2`, several `env-*`).

## [1.0.1] - 2026-08-11

### Added
- **Indexed the full Pact language reference into the pact brain.** Fanned out four researchers over
  `kda-chain.org/docs/pact-5` and the canonical Kadena docs (builtins, syntax & keywords, core concepts,
  REPL, formal verification) and synthesized `brain/OuronetPact/PACT-REFERENCE.md` — a dense, accurate
  Pact 5 reference the agentic chat reads before writing or reviewing Pact.

### Changed
- **Sharpened Pact coloring with the complete builtin catalog (~150 functions).** The full Pact 5
  builtin + special-form set now colors as keywords across all three surfaces: the dashboard highlighter
  (`pact-highlight.js`), the `stoicsyntax-pact` tokenizer, and the TextMate grammar. The grammar now also
  orders StoicSyntax prefix bands ahead of keywords, so qualified/prefixed names color by band correctly.

## [1.0.0] - 2026-08-10

### Added
- **Pact IDE — Phase 2: agentic multi-tab chat + brain write-back. Completes the Pact IDE → 1.0.0.**
  The IDE's right-column chat is now a **live agentic chat scoped to the Ouronet Pact repo**, built by
  **reusing the proven workspace session backend** (no parallel engine): each chat tab is a real Claude
  session created via `POST /api/workspace/prompt` with `repo=OuroborosNetwork/_onchain/Ouronet`, so the
  agent runs in the repo's cwd — it can read, write Pact, and run `.repl` tests, exactly like the Core
  cockpit, just embedded in the IDE. Streamed back over `/api/workspace/stream` and routed by session key.
  - **Multi-tab**, each its own conversation (＋ new, × close), status dots, a **permission-mode selector**
    (defaults to **Bypass** for uninterrupted agentic coding — switchable), and inline **Allow/Deny** for
    tool prompts in stricter modes.
  - **StoicSyntax-primed:** each session's first message is prefixed with a concise StoicSyntax + Pact-5
    orientation so the agent writes in-discipline.
  - **Brain write-back:** a **📌 brain** button on any reply appends it (dated) to `brain/OuronetPact/LEARNINGS.md`
    via `POST /api/pact/brain/append` (local-only + execute-gated) — the pact brain compounds. 1 test.
  - Assistant replies render as Markdown; sessions are real workspace conversations (saved, visible in
    Core's history). The chat works over the relay too (prompts tunnel to the work machine).

### The 1.0.0 milestone — the Pact IDE is complete
Workspace › **Pact** is now a full Pact development environment: file tree · StoicSyntax syntax coloring ·
Markdown rendering · up-to-6-box tabbed editor · live `.repl` terminal runner · agentic multi-tab chat ·
a learning pact brain — built entirely within Claudstermind's no-build frontend, 24 new tests across the
Pact modules.

## [0.21.0] - 2026-08-10

### Added
- **Pact IDE — multi-pane tabbed editor (Phase 1e).** The editor (Zone A) is now a grid of up to **6
  editor boxes**, each with its **own tabs**. Clicking a file in the tree opens it as a tab in the
  **active box**; **⊞ split** adds another box (arranged 1→6 in a responsive grid), **×** closes a box
  or a tab. Per-tab content is fetched once and cached, so switching tabs is instant; each box renders
  its active file by type (StoicSyntax-colored `.pact`/`.repl`, rendered `.md`, or plain), and a
  `.repl` box shows its own **▶ Run**. On a phone the boxes stack to one column.

## [0.20.0] - 2026-08-10

### Added
- **Pact IDE — Markdown rendering (Phase 1d).** `.md` files (the Ouronet repo is doc-heavy) now
  render as formatted HTML instead of raw text — headings, bold/italic, inline + fenced code, lists,
  blockquotes, links, rules. Minimal safe renderer (`md-mini.js` → `window.mdRender`): every source
  line is HTML-escaped before formatting, code fences are never treated as markup, and link URLs are
  whitelisted (`http(s)`/relative/anchor/mailto — `javascript:` dropped). 5 tests.

## [0.19.0] - 2026-08-10

### Added
- **Pact IDE — live `.repl` terminal runner (Phase 1c).** Open a `.repl` file and a **▶ Run** button
  appears in the editor header; clicking it spawns `pact <file>.repl` on the work machine and streams
  **stdout/stderr live** into the right-column terminal (stderr in red, exit code + duration at the
  end) — so you can watch a run error, get fixed, and re-run. Backend is an SSE endpoint
  (`/api/pact/run`), local-only + execute-gated, confined to the repo, `.repl` only, with a 120 s
  runtime cap and process kill on disconnect. Pact binary auto-resolved (`$PACT_BIN` → `~/.local/bin/pact`
  → PATH). Pure spec builder is unit-tested (3 tests). (Streams on the local dashboard; remote-over-relay
  run comes with the bridge protocol later.)

## [0.18.0] - 2026-08-10

### Added
- **Pact IDE — StoicSyntax syntax coloring (Phase 1b).** `.pact` / `.repl` files in the Pact viewer
  are now syntax-highlighted by a custom, StoicSyntax-aware highlighter — the differentiator: **the
  function prefix is the contract, so identifiers are colored by their prefix band.** Unprotected
  reads/compute get cool colors (`UC_`/`UCK_` teal, `UR_`/`URC_`/`URD_`/`URDC_` cyan, `UDC_` yellow,
  `UEV_` amber, `CAP_` gold); protected state-changers get warm/red (`C_` green-client, `XI_`/`XE_`/
  `XB_` orange, `A_` salmon, `W_`/`WI_`/`WU_`/`WW_` red). Prefixes resolve at segment boundaries so
  `IC|UDC_…`, `URC|KDA-PID_CLAD`, and cap-name shapes (`SWP|A_…`, `SWP|C>…`) all color correctly.
  Plus the usual tokens (`;;` section bars, strings, numbers, `:type` annotations, `::` module refs,
  keywords/def-forms, colored bracket kinds). A compact **band legend** above the code teaches the
  color language. Single-pass tokenizer (HTML-escaped, injection-safe), verified on real Ouronet
  modules; 6 tests. No bundler — the highlighter is a standalone classic script.

## [0.17.0] - 2026-08-10

### Added
- **Pact IDE — Workspace › Pact (Phase 1a).** A new **Pact** sub-tab under Workspace (alongside a new
  **Core** sub-tab = today's cockpit), the start of a full Pact development IDE whose folder tree
  points at the Ouronet Pact repo. This first slice ships: the tier-2 nav wiring; a read-only backend
  fs API confined to the Ouronet repo (`/api/pact/tree`, `/api/pact/file` — path-traversal-proof,
  skips `.git`/`node_modules`, refuses binaries + >2 MB files); and the **3-zone IDE shell** — a
  lazy-loading file tree (left), a file viewer (center, ~75%), and a right column (~25%) with
  placeholders for the Phase-2 multi-tab AI chat (top) and live `.repl` terminal runner (bottom).
  File viewing is plain monospace for now. *Next: StoicSyntax syntax coloring, markdown rendering,
  multi-pane tabs, the live terminal runner, then Phase 2 chat + "pact brain".* (Mirror & Localhost
  stay top-level for now — folding them under Workspace is a one-line follow-up once confirmed.)

## [0.16.1] - 2026-08-10

### Fixed
- **Mobile bottom tab bar clipped the Workspace compose box + Send button.** The workspace was meant
  to shrink by the bar's height, but `body`'s `min-height: 100%` (full viewport) overrode the reduced
  height, so the workspace still filled the whole screen and the fixed bar sat on top of the compose
  row. Pinning `min-height: 0` (with a `100vh`→`100dvh` fallback) makes the workspace end exactly
  above the bar, so the text box and Send button are fully visible.

## [0.16.0] - 2026-08-10

### Changed
- **Mobile navigation rehaul (ported from OuronetUI's mobile-first phase 1).** The tier-1 sections
  (Overview / Map / Activity / Pipeline / Brain / Workspace / Mirror / LocalHost) used to sit in a
  horizontally-scrolling row of text buttons that cut off the last item and burned two header rows
  of vertical space. They now live in a **fixed bottom tab bar** of **icon + micro-label** cells —
  all visible at once, thumb-reachable. Sections that have sub-views (Map, Pipeline) open a
  **transient tier-2 drawer** that pops up from the bar; an outside tap or picking a sub-view closes
  it, so it never permanently eats space. The two old top nav rows (`.ph-l2` / `.ph-l3`) are hidden
  on mobile, reclaiming that height for content. The full-height Workspace shrinks by the bar height
  so its compose row stays just above it. Desktop is unchanged (full text nav rows as before).

## [0.15.2] - 2026-08-10

### Changed
- **Mobile compose row redesigned (WhatsApp-style).** The attach / stop / send buttons used to sit in
  one horizontal row with the text box, so when **Stop** and **Send** both appeared the typing area
  was crushed to a sliver. The buttons now stack as a **vertical column of round icon buttons**
  (📎 attach · ■ stop · ➤ send) beside a **full-width text box** that fills the rest of the row — the
  typing area is maximized and no longer collapses when a turn is working. The compose box also
  stretches to a comfortable height when empty instead of being pinned to a fixed pixel value.
  Desktop keeps its existing horizontal button layout.

## [0.15.1] - 2026-08-10

### Fixed
- **Mobile: the Send button disappeared as you typed a longer message.** In the fixed-height phone
  pane, the transcript was pinned at a 220px minimum, so a multi-line compose box grew downward and
  pushed the Send button past the pane's clipped edge and off-screen — you couldn't send. The
  transcript now yields its space (`min-height:0`) so the compose row and Send stay visible, and the
  compose box is capped at ~40% of the viewport height (scrolling the text beyond that) so it can
  never eat the whole pane. Desktop is unaffected (its row cap is well under 40vh).

## [0.15.0] - 2026-08-08

### Fixed
- **Mobile workspace was unusable — the compose box vanished.** In the phone's one-pane-at-a-time
  tab layout, only the active chat box is shown, but the grid still reserved a row for every pane in
  the saved layout (a 1×2 layout kept 2 rows). In the fixed-height workspace those rows split the
  screen evenly, so the single visible pane got only half (or a third) of the height and its input +
  controls overflowed past the pane's clipped edge and disappeared — you literally couldn't type or
  send. The mobile grid now collapses to a single full-height row so the active pane owns the whole
  screen. (Also fixes a latent cross-platform bug: an unmounted Windows drive path was mis-reported
  as "no archives yet" when the dashboard runs on Linux.)

### Added
- **Backup retention / pruning.** A new **keep last N** setting (default **7**) in Ops → backup
  settings, plus a **🧹 Prune old backups** button that keeps the N newest archives and deletes the
  rest — and a per-archive **🗑 Delete** for removing a single one. The archive list already shows how
  many backups exist and their total size; pruning confirms the exact count before deleting and
  reports the space freed. Backups accumulated one full ~2 GB tar per day with no cleanup; this caps
  the local footprint. Retention actions are local-only (same as backup/restore).

## [0.14.0] - 2026-08-04

### Added
- **Stop a response mid-flight** — like Claude Code's ■ stop button. A red "■ Stop" appears in the
  compose row whenever a pane is actively working (thinking / deep work / awaiting permission);
  clicking it **interrupts the current turn but keeps the conversation** so you can immediately send
  a different message — it does NOT end the session the way closing the pane does. Under the hood it
  drives the SDK query's `interrupt()` (a new `ClaudeSession.interrupt()`), settling any pending
  permission first so the turn can unwind, persisting whatever completed, and flipping the pane back
  to idle. Works locally and over the relay (the "stop" action was already allowed across the
  tunnel). The web logs "■ Stopped — send another message anytime." Covered by new tests asserting
  the turn is interrupted while the session stays alive.

## [0.13.3] - 2026-08-04

### Fixed
- **The mobile layout didn't engage on large / low-DPI Android phones** — they report a CSS
  viewport width around 800px even though they're physically phone-sized, and the breakpoint was
  760px, so those devices got the *desktop* workspace (sidebar + pane side by side, header pills
  showing) instead of the tab layout. That's also why typing still zoomed (a small desktop input)
  and the signed-in email overflowed the header. The mobile breakpoint is raised to **900px** (CSS
  media queries + the JS `matchMedia`), and the now-redundant old 720px workspace rule removed.
- **The signed-in email no longer overflows the header on a phone** — the "Signed in as" words and
  the role chip are dropped on mobile and the name/email truncates with an ellipsis.
- **Extra guard against zoom-on-type**: all text fields (compose box, search) are 16px on mobile,
  and the compose box is a touch taller so it reads as a proper input. Verified at 810px: tab
  layout engages, header fits, no overflow on any route.

## [0.13.2] - 2026-08-04

### Fixed
- **"On my phone it looks like a zoomed-out desktop, not an app."** The server was serving the
  right (responsive) files — the phone / installed PWA was showing a **stale cached** shell from
  before the mobile work, so it laid out at desktop width and the browser shrank-to-fit (hence the
  zoom and the cut-off left edge). Root cause + fixes:
  - Shell assets (html/js/css) now go out `cache-control: no-store` instead of the weaker `no-cache`
    — a validator-less `no-cache` was being kept and served stale by mobile browsers. `no-store`
    means the browser can't hold a copy at all; every load is fresh.
  - The service worker is bumped (drops any old cached shell on activate) and now fetches the shell
    with the HTTP cache **bypassed** (`cache: "reload"`), so it can never hand back a stale build
    either. It stays network-first and offline-capable.
  - Added an overflow guard (`html/body { overflow-x: hidden }` + `text-size-adjust: 100%`) so no
    stray wide element can trigger the browser's shrink-to-fit; legit horizontal scrollers (matrix,
    heatmap, tab strips) keep their own scroll boxes.
  - The viewport now locks zoom (`maximum-scale=1, user-scalable=no`) for a native-app feel — you
    don't pinch-zoom an installed app.
  - Verified at a 390px phone viewport: single-column layout, header stays pinned on scroll, no
    horizontal overflow, zoom locked.

### Note — clearing the stale install
- Because the old version was cached ON YOUR PHONE, this deploy needs a one-time nudge to take hold
  there: fully close and reopen the installed app a couple of times, OR uninstall + reinstall it (or
  clear the site's data in the browser). After that, `no-store` keeps it fresh automatically.

## [0.13.1] - 2026-08-04

### Fixed
- **Mobile Phase 3: per-page polish.** Walked every page at a 390px phone viewport and fixed the
  remaining cramped spots: the Org×Role **matrix table** now scrolls horizontally inside its own box
  instead of stretching the whole page pannable (its sticky header pins to the top on mobile); the
  **LocalHost aggregator** strip wraps its title + action buttons onto their own rows instead of
  clipping "Open standalone" off the right edge; and the **Overview/Activity stat cards** show
  two-up on a phone (short numbers, so a long list isn't an endless single-column scroll). Verified:
  no horizontal page overflow on any route (Overview, Map + all sub-views, Activity, Pipeline, Git,
  Brain, Workspace, LocalHost). The commit-heatmap already scrolled in its own box and was left as-is.

## [0.13.0] - 2026-08-04

### Added
- **Mobile Phase 2: the workspace is a tab strip on a phone, not a grid.** Below 760px the pane grid
  gives way to one chat box at a time with a tab strip across the top — a tab per chat box (status
  dot + repo label + ×), a ＋ to add one, and a ☰ that opens the repos/history **sidebar as a
  slide-in drawer** (tap the dimmed backdrop or the conversation you open to dismiss it). Only the
  active chat box renders and it fills the screen, so there's no more long vertical scroll through
  stacked panes. Desktop is unchanged (the grid + layout picker are exactly as before). Verified at
  a 390px viewport: add/switch/close tabs, drawer open/close, and one-pane-visible all work.

## [0.12.0] - 2026-08-04

### Added
- **Mobile / PWA — Phase 1: installable, and genuinely usable on a phone.** Claudstermind is now a
  Progressive Web App: a web manifest + a small service worker mean you can "install to home
  screen" and get a standalone, app-like window (`display: standalone`, brand icons, dark
  theme-color). The service worker is deliberately **network-first** — when online it always serves
  the freshest files and only falls back to cache offline, so it can't reintroduce the stale-version
  problems (and it never touches `/api/*` or the event stream). Alongside it, a coherent responsive
  pass: below 760px the header compacts (informational pills dropped, section/sub nav become
  swipeable strips instead of wrapping tall), padding tightens, tap targets grow to ~44px, the
  compose box uses 16px text to avoid iOS zoom-on-focus, cards reflow to one column, and notch /
  home-indicator safe-area insets are honored. Verified at a 390px phone viewport: no horizontal
  overflow, service worker registers, layout reads cleanly.
  - This is Phase 1 of a staged build. **Phase 2** replaces the workspace grid on mobile with a
    one-pane-at-a-time tab strip + a slide-in sidebar drawer (right now the panes stack vertically,
    which works but isn't ideal on a phone). **Phase 3+** walks each remaining page (Map, Git, Ops,
    Admin…) at phone width for deep polish.

### Note for the live site
- The manifest is served with the correct `application/manifest+json` content type only after the
  server picks up the new MIME entry — the local dashboard needs a restart, and the live relay gets
  it on this deploy. (Until then browsers still parse it, just less strictly.)

## [0.11.0] - 2026-08-04

### Added
- **Hidden background work is now visible** — when the agent spawns work that runs independently of
  the chat turn (a Workflow, a backgrounded Task/Bash), the chat can sit idle ("free") while that
  work keeps going, and until now there was no way to tell. The driving session actually receives
  the SDK's `background_tasks_changed` / `task_started` / `task_notification` system messages on its
  stream even between turns; Claudstermind was dropping them. It now tracks the live set of
  background tasks per session and surfaces it:
  - the **Send button gets a blinking ring** whenever *any* work is happening — an ordinary or
    deep-work turn, **or** background work while the chat is otherwise free (the case you couldn't
    see);
  - a **"⚙ N background" badge** in the pane header when the chat is idle but background work runs,
    with a hover listing what's running (and workflow names / task summaries logged to the activity
    line as they start and finish);
  - the count rides the sessions snapshot, so it shows across clients and survives reconnect.
  Background work is deliberately kept distinct from the chat's own "deep work" status — the chat
  really is free (you can keep talking), it's just that something's still cooking on its own.
  (Best-effort pending a real workflow run to confirm the SDK emits these on the idle stream as the
  type definitions indicate; the parsing + per-session tracking are unit-tested.)

## [0.10.2] - 2026-08-03

### Fixed
- **Typing lag with multiple chat boxes open (fine with one) on a weaker browser.** With several
  panes side by side, resizing the compose box on each keystroke reflowed and RE-PAINTED the whole
  grid — every pane — so the per-keystroke cost scaled with pane count, and a weaker/software-
  rendering browser (e.g. Vivaldi/Chromium on a machine with less headroom) couldn't keep up. Two
  changes: (1) each pane now uses CSS `contain: layout paint`, so a change inside one pane
  (typing, a streaming reply) only repaints THAT pane, not its siblings; (2) the compose box's
  auto-resize runs on a `requestAnimationFrame` instead of synchronously on every keystroke, so the
  keystroke handler no longer forces a layout flush inline. Layout is unchanged (panes still tile,
  scroll, and size the same); the per-keystroke work is now per-pane, not per-grid.

### Changed
- **Hardened multi-image attach against any interleaving.** Attaching several images (pick, paste,
  or drag) now runs through a per-pane serialized queue, so two attaches firing close together can
  never race each other's update to the attachment list — a hard guarantee against "I added several
  images but only the last one stuck", independent of timing.

## [0.10.1] - 2026-08-02

### Added
- **Live-conversation stats in the workspace toolbar** — "N conversations · M working · K clients":
  how many conversations are live on the work machine right now, how many are actively working, and
  how many terminals are connected across everywhere (local + the relay), with a green pulse when
  anything is working. It's the true cross-client picture (every session on the work machine, every
  connected client), not just this browser's panes.
- **Active conversations are marked green in the History list** — mirroring the existing orange
  "removed worktree" mark. A conversation with a session running right now gets a green border and a
  "● live" (or "● working") badge, plus "· N open" when it's open in more than one chat box — so you
  can see at a glance which conversations are active and where.
- Backing this, the work machine now broadcasts a compact sessions snapshot on every status/result
  transition (not only on the occasional full refresh), so these readouts stay fresh across all
  clients even for conversations you don't have open locally.

## [0.10.0] - 2026-08-02

### Added
- **A "✓ Saved" badge on each pane**, shown when the conversation is idle and its latest turn is
  durably on disk — so you know at a glance it's safe to close the pane or continue the same
  conversation on another machine. It's backed by a real signal, not a guess: a turn is flushed to
  the JSONL store the instant it completes, *before* the `result` event is broadcast, so that event
  now carries `persisted: true` and the badge reflects genuine on-disk state. It clears the moment a
  new prompt goes out and stays hidden while Claude is working.

### Changed
- **Closing a pane mid-turn no longer loses the in-flight reply.** Previously closing a working pane
  interrupted Claude's query and the reply-in-progress was lost (your "sometimes the last prompts
  get lost"). Now the work machine lets that turn **finish in the background and saves it**, then
  cleans the session up once it's idle — so you can close the pane, reopen the conversation (on the
  same or a different machine), and find the completed answer waiting. An already-idle pane still
  closes and cleans up immediately (no lingering session/subprocess). The close confirmation is
  reworded to reflect this ("let it finish in the background… reopen anytime").

### Note
- Cross-machine live view was already the case and is unchanged: the work machine fans every event
  to all viewers at once (local + the relay tunnel), so the SAME live conversation open on two
  machines stays in sync on send. This release makes it safe to *hand off* a mid-turn conversation
  between machines, not just view it.

## [0.9.37] - 2026-08-02

### Fixed
- **Typing lag that returned as soon as a SECOND pane was open (fine at 1×1).** The clue that it
  scaled with pane count pointed at cross-pane forced layout, and direct measurement pinned it: the
  live-streaming preview held the ENTIRE in-progress reply in one uncapped `pre-wrap` text node. A
  long agent reply is 50–150KB; laying that node out costs ~7ms for 120KB (measured). With one pane
  it stayed hidden (you don't type into the pane that's mid-stream), but with a second pane, typing
  there reads that pane's textarea height — which forces a whole-document layout flush that
  re-lays-out the giant streaming node on EVERY keystroke (~7ms each, far worse on a weak client).
  The live preview now renders only its last `WS_LIVE_TAIL_CHARS` (6000) characters, coalesced to
  one update + one scroll per animation frame; the complete reply still lands in full the instant
  the turn's real message arrives and replaces the preview. Re-measured with a 122KB reply in a
  second pane: per-keystroke cost dropped from ~7.2ms to ~0.8ms. (Also simplifies the delta path —
  per chunk is now just an O(1) buffer append plus scheduling that per-frame render.)

## [0.9.36] - 2026-08-02

### Changed
- **Replaced 0.9.35's `content-visibility` with real DOM capping — same lag fix, no scroll jank.**
  0.9.35 fixed the typing lag on weak clients but introduced sluggish scrolling: `content-
  visibility:auto` renders off-screen turns on demand as you scroll into them and only estimates
  their height until then, so scrolling up felt like it was "loading" and the scrollbar resisted.
  Now only the most recent `WS_TURN_RENDER_CAP` (20) turns are kept in the DOM — measured on a real
  76-turn conversation, the standing DOM dropped from ~6,200 nodes to ~800 — with a quiet "▲ Show N
  earlier messages" chip at the top to render the rest on demand. Everything in the DOM is real and
  accurately sized, so scrolling is smooth again, and the small DOM keeps painting cheap on a
  software-rendering browser (the lag fix is preserved). `content-visibility` is dropped and the
  per-turn wrapper is back to `display:contents`.

### Fixed
- **A (re)opened conversation now lands at the bottom (latest message)** instead of scrolled up
  near the top — a one-shot scroll-to-bottom on transcript open/reopen. (You could previously
  return to a workspace and find it scrolled way up.)

## [0.9.35] - 2026-08-02

### Fixed
- **The whole workspace laggy (typing, tab-switch black flash) on a weaker/software-rendering
  browser — e.g. a Windows browser without GPU acceleration — while identical code is perfectly
  smooth on a GPU-accelerated (Linux) browser.** That contrast isolates it to client-side
  RENDERING cost, not app logic: a long conversation's transcript is thousands of DOM nodes, and a
  browser painting that whole thing on the CPU (no hardware acceleration) chokes on it, dragging
  everything including keystrokes. The per-turn wrappers now use `content-visibility: auto` (with
  `contain-intrinsic-size: auto 200px` for scroll stability), so the browser skips layout and paint
  for any turn scrolled out of view — it only ever renders the turns actually on screen, regardless
  of how long the conversation is. The DOM is unchanged (history, find-in-page, scrolling all still
  work); the browser just stops being asked to paint what you can't see. Layout is pixel-identical
  (the wrapper is now its own flex column mirroring the transcript's, so user bubbles still
  right-align and spacing is unchanged). This is the app-side lever for weak clients; turning on the
  browser's hardware acceleration where it's off is still worth doing independently.

## [0.9.34] - 2026-08-02

### Fixed
- **The actual typing-lag cause: the live-streaming preview was O(n²) in reply length.** After
  ruling out caching (server confirmed serving the right build, no service worker), system CPU
  contention (load 0.3 on 16 cores), and per-keystroke layout (~1ms), direct measurement found it:
  the `assistant_delta` handler re-set the ENTIRE growing `textContent` on every streamed chunk —
  O(reply length) per chunk, so O(n²) over the whole reply. Measured on a 42KB reply, per-chunk
  cost climbed 0.55ms → 1.88ms and kept rising; a typical 100KB+ agent reply is far worse, which is
  exactly why the lag showed up during long/heavy streaming and never in short-reply or
  static-history tests. It now appends only the new chunk to the live text node (`appendData`,
  O(chunk)) and defers the scrollHeight/scrollTop forced layout to at most once per animation frame
  instead of once per chunk. Re-measured: flat ~0.001ms per chunk regardless of reply length (the
  curve is gone entirely), so a streaming reply no longer starves the main thread and typing stays
  responsive however long the reply gets.

## [0.9.33] - 2026-08-02

### Fixed
- **Typing lag on long conversations, root-caused and actually fixed.** Using the suggested repro
  (open a long history — a real 76-turn conversation), measured directly: one transcript repaint
  rebuilt the ENTIRE conversation's DOM (846 items / ~9,500 nodes) from scratch = **99ms**, and
  that ran on every streamed event during an active turn. 0.9.31/0.9.32 reduced how *often* it
  fired (delta coalescing + rAF batching) but each rebuild was still O(whole history) — so on a
  long conversation even one repaint per frame blew the frame budget 6× and lagged typing. The
  transcript now renders incrementally: it's split into turns, and since finalized turns are
  immutable (the transcript is append-only), their rendered DOM is cached and left untouched — only
  the current, growing turn is re-rendered per paint. Measured on the same real conversation:
  appending now touches only the last turn = **0.9ms** instead of 99ms (~110× less work,
  independent of how long the conversation is). Per-turn wrappers use `display:contents` so the
  flat flex layout (right-aligned user bubbles, row spacing) is completely unchanged; tool-group
  expand state and the live-typing/queued rendering are all preserved; a wholesale transcript
  replacement (resync/reopen) still falls back to a full render.

## [0.9.32] - 2026-08-02

### Fixed
- **Typing lag during an active turn, continued — 0.9.31 only covered part of it.** That fix made
  the streaming-text *chunks* cheap, but a full transcript rebuild (`paintPane`, ~30ms for a long
  conversation — measured) still ran synchronously on *every other* streamed event too: every
  `tool_use`, `tool_result`, `assistant`, `result`. During a tool-heavy agentic turn those arrive
  several times a second, so several ~30ms rebuilds a second still blocked the main thread and
  lagged typing. Repaints from the stream are now coalesced through `requestAnimationFrame`: each
  event just marks the pane dirty (cheap) and returns, and at most one rebuild happens per frame —
  a burst of 6 events dropped from ~77ms of blocking to ~21ms (one rebuild) in direct measurement,
  with the main thread left free between frames for input. User-driven actions (send, model/mode
  changes) still repaint synchronously for instant feedback — only the high-frequency stream path
  is coalesced.

## [0.9.31] - 2026-08-02

### Fixed
- **Typing in the compose box lagged badly while a reply was streaming — reproduced across
  browsers (Chrome and Opera both), ruling out a browser-specific rendering quirk.** Root cause:
  every streamed text chunk (`assistant_delta`, which can arrive many times a second) called the
  same `paintPane()` an ordinary event does — a full rebuild of the ENTIRE transcript's DOM
  (`renderTranscript` + `replaceChildren`), not just the streaming line. For any conversation of
  real length, that's an O(transcript length) DOM rebuild happening several times a second,
  monopolizing the single JS main thread badly enough to visibly delay keystrokes anywhere on the
  page — the same cost in every browser engine, which is exactly why switching browsers didn't
  help. Only the FIRST chunk of a turn still needs the full repaint (nothing rendered yet to
  update); every chunk after that now just updates the live line's own `textContent` directly —
  O(1) instead of O(transcript length) — replicating the same "stay pinned to the bottom" behavior
  paintPane's own full path already had.

## [0.9.30] - 2026-08-01

### Added
- **The compose box grows as you type, up to 10 lines, then scrolls** — instead of staying a fixed
  2-line box, matching Claude Code's own desktop compose box. Computed from the textarea's actual
  computed line-height/padding, not a hardcoded pixel guess. Manual drag-resize is dropped (it
  would just fight the auto-grow on the next keystroke).

### Fixed
- **A prompt sent right as Deep Work "finished" could get its reply muddled with that background
  activity's own leftover output — with no sign anything was wrong.** The busy indicator can
  briefly, genuinely go idle (a real `result`), then a prompt sent in that exact window gets
  accepted as an ordinary new turn — but there's a real chance the backgrounded task that just
  "finished" is still producing its own tail of output, which can arrive interleaved with (or
  instead of) a reply to that new prompt, making the sent prompt look lost. `ClaudeSession` now
  stamps `_lastDeepWorkEndedAt` the moment a deepwork phase actually ends; a prompt accepted within
  10 seconds of that is flagged `deepWorkRisk` (persisted turn + live broadcast alike). The web
  console renders it as the normal blue "sent" bubble but ringed in red with a warning tag — sent
  for real, unlike a queued message, but landed in a window where the reply might still be
  catching up on background work rather than actually addressing it.

## [0.9.29] - 2026-08-01

### Added
- **Model, effort, and fast-mode selectors per pane** — matches Claude Code Desktop's own picker.
  Each pane's controls bar now shows a model dropdown (populated from the SDK's live model
  catalog), a reasoning-effort dropdown (only shown for models that support one, options taken
  from that model's own `supportedEffortLevels`), and a "Fast" toggle (only shown for models that
  support fast mode). Switching any of them applies immediately to a live session and rides every
  future prompt (including a brand new session) either way.
- **A context-window usage readout per pane** — the existing token-count badge now also shows
  "N% ctx" (hover for the exact token/max breakdown), refreshed once each turn actually finishes.
- **A plan usage-limits badge** (5-hour / 7-day utilization, hover for the full per-model/
  reset-time breakdown) in the workspace toolbar — **built on the SDK's own EXPERIMENTAL usage
  API**, so it's hidden entirely rather than shown broken on any build where that API doesn't
  answer (API-key auth, or a future SDK update that changes its shape).

## [0.9.28] - 2026-08-01

### Added
- **Backend plumbing for model/effort/fast-mode switching, context-window usage, and plan usage
  limits — no UI yet, this lands next.** The Claude Agent SDK's `Query` object exposes a live
  control surface this app never used: `setModel()`/`applyFlagSettings({effortLevel, fastMode})`
  to switch mid-session, `supportedModels()` for the selector's catalog (display name, description,
  effort/fast-mode support — matches Claude Code Desktop's own model picker), `getContextUsage()`
  for a per-conversation context-window breakdown, and
  `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` for claude.ai plan rate-limit
  utilization (5-hour/7-day/per-model windows) — **the last one is Anthropic's own experimental
  naming; the method name and response shape may change without notice in a future SDK release.**
  `ClaudeSession` now wraps all of these (never throwing — null/[] when unsupported, so a UI meter
  degrades gracefully rather than breaking a pane), `model`/`effort`/`fastMode` are threaded into
  a NEW session's initial options the same way `mode` already was, and an EXISTING session's prompt
  can now switch model/effort/fastMode mid-conversation too (previously only permission mode could
  change on a live pane — model was new-session-only). Three new "control" actions
  (`setModel`/`setEffort`/`setFastMode`) mirror the existing `setMode`; three read-only ones
  (`models`/`contextUsage`/`usageLimits`) back the eventual UI — `models`/`usageLimits` are
  account-wide (any live session can answer, and the model catalog is cached across sessions since
  it's a property of the CLI build/account, not the specific conversation), `contextUsage` is
  strictly per-conversation (never borrowed from an unrelated session).

## [0.9.27] - 2026-08-01

### Fixed
- **A prompt that raced into the server's busy turn-lock got its text handed back to the input box
  instead of being queued — and silently lost any attached images entirely.** `paneBusy()` is a
  client-side inference; it can read "idle" for a brief window after the server has actually
  already moved on (to "thinking", or especially "deepwork", which has no client-side optimistic
  set the way a fresh `send()` does — only an incoming event, so the race window is real). When
  that happens, the server's `busy` refusal used to just dump the typed text back into the compose
  box and drop any attached images on the floor — "captured, then handed back to you" instead of
  "captured and queued", which is what prompted the report. `_pendingImages` now rides alongside
  `_pendingText`, and a `busy` refusal for this client's own attempt re-queues text + images
  exactly as if `paneBusy()` had correctly seen it coming — released automatically the instant the
  turn actually finishes, same as any other queued message. A genuine `error` refusal (bad path, no
  token, too many images — a rejection, not a "try later") still restores text AND images to the
  compose box for a manual retry, rather than auto-requeuing a prompt that would just fail the same
  way again.

### Changed
- **Removed the "~$X" dollar-cost display throughout the workspace UI.** This is subscription
  usage, not metered billing — the synthesized cost figure was never a real charge, just a
  confusing guess dressed up as one. Every usage readout (pane badge, grid total, turn-complete
  activity log, result line, distill-usage panel) now shows token counts only.

## [0.9.26] - 2026-07-31

### Fixed
- **A message queued while Claude was busy showed no sign an image had been attached at all** —
  only the tag/text rendered, never a thumbnail, even though `drainQueue()` correctly carries the
  images through to the real, eventually-sent prompt (confirmed by tracing the actual current
  code: `send()` → `p._queue.push({text, images})` → `drainQueue()`'s `flatMap` → `dispatchPrompt()`
  → `body.images`, every step already threading it through correctly, and independently exercised
  by the full multi-image test suite added in 0.9.25). This was a pure display gap in the transient
  "queued" preview box, not a data-loss bug — but with no visual confirmation while waiting, there
  was no way to tell the two apart just by looking. The queued box now renders each attached
  image's thumbnail straight from its local (not-yet-uploaded) data URL, the same bytes the actual
  send will carry.
- **A message queued during "Deep Work" (see 0.9.24) was indistinguishable from one queued during
  an ordinary busy turn** — both showed the same orange box. Queued messages now render pink
  specifically when queued while the pane is in `"deepwork"`, matching the Send button/status dot's
  own distinct treatment for that state.

## [0.9.25] - 2026-07-31

### Fixed
- **Attaching a second image silently replaced the first instead of adding to it.** The whole
  attach pipeline — client compose state, the wire payload, the persisted turn record, the live
  broadcast, and what actually rode to the SDK — only ever had room for ONE image
  (`p.attachedImage`, `image: {...}`, `s.prompt(text, image)`). Picking, pasting, or dropping a
  second image just overwrote the first; only the last one you attached ever made it into the
  message. Migrated the whole path to arrays: `p.attachedImages`, `images: [...]`, and
  `s.prompt(text, images)` — matching Claude Code's own 5-image-per-message limit
  (`MAX_IMAGES_PER_PROMPT` server-side, `WS_IMG_MAX_COUNT` client-side). The old singular `image`
  field is still accepted on input (normalized to a one-item array) so nothing that already
  depended on it broke, and existing history rows saved before this change (still `.image`
  singular on disk) keep rendering — nothing is rewritten.

### Added
- **Attach up to 5 images at once.** The compose row's 📎 button now opens a multi-select file
  picker, drag-dropping several files at once attaches all of them, and pasting a multi-image
  clipboard entry attaches every image item, not just the first. Each attached image gets its own
  thumbnail chip with its own remove (×) — no more one fixed preview slot. `_saveImages` validates
  every image's mediaType BEFORE writing any of them to disk, so a bad image later in a batch can't
  leave an earlier valid one's file stranded with no turn record to reference it. A prompt with
  more than 5 images is refused with a clear error, both from the client (before it's even sent)
  and the server (defense in depth for anything arriving over the WS tunnel directly).

## [0.9.24] - 2026-07-31

### Added
- **A "Deep Work" indicator, distinct from the ordinary orange "Working…" state.** The previous
  fix (0.9.23) re-armed the busy signal when a backgrounded task keeps producing content after its
  visible turn's "result" — but it re-armed as plain "thinking", indistinguishable from a normal
  foreground turn. You asked to actually be able to tell the two apart: Claude is still
  genuinely delivering more output, just not in direct response to something you just sent. The
  re-arm is now its own `"deepwork"` status, painted red (Send button + status dot) instead of
  orange, both in `claudeSession.mjs` (the status itself) and the web console (`app.js`/
  `styles.css`). The server-side turn lock (`workspace.mjs`'s single-writer refusal) now also
  recognizes `"deepwork"` as busy — a prompt sent while a session is between "result" and its
  backgrounded work actually settling is refused with the same `busy` event as an ordinary
  mid-turn send, not silently accepted into an already-live query.

## [0.9.23] - 2026-07-31

### Fixed
- **The Send button (and busy indicator) could go "ready" while Claude was still genuinely
  working, misleading you into thinking the last prompt's work was done.** Root cause: a turn
  can end (a `result` message, resetting status to idle) while the SDK keeps the query alive for
  backgrounded work — a Bash command or Task run in the background, or a deferred tool use (the
  SDK's own `terminal_reason: "background_requested"` / `deferred_tool_use` semantics). When that
  backgrounded work later settles, the SAME query stream resumes yielding real content (more
  assistant text, tool calls, a second `result`) with no new prompt ever sent — so the ONLY place
  that used to re-arm `status: "thinking"` (dequeuing a fresh user prompt in `_input()`) never
  fired again, and the busy indicator stayed stuck on idle for the rest of the session even as
  more replies kept streaming in. `ClaudeSession`'s main event loop now re-arms `"thinking"`
  itself whenever it observes real incoming turn activity while idle, not only when a new prompt
  goes out — reproduced directly against the real class with a mock SDK stream that ends a turn
  early then keeps producing content, confirmed failing before the fix and passing after
  (`lib/claudeSession.test.mjs`).

## [0.9.22] - 2026-07-30

### Fixed
- **An attached image vanished from the workspace UI the instant it was sent.** `_prompt` already
  saved the image to disk (content-addressed, deduped) and attached it to the *persisted* JSONL
  turn record — but the *live* broadcast event (`send("event", key, {kind:"user",...})`) that
  actually paints the message in the browser never carried the `image`/`workspaceId` fields, so
  the thumbnail only ever existed in history, never in the live view. Both `_prompt` branches (new
  session and existing session) now include them.
- Added a serving path for those images end-to-end: `resolveImagePath(dir, id, relPath)` in
  `lib/workspaceStore.mjs` (strict regex-validated — the regex's character class is the sole
  containment against arbitrary-file-read from untrusted client input, since it can't produce `..`
  or an absolute path), a local `GET /api/workspace/image` route in `dashboard/server.mjs`, a
  matching `workspaceImage` tunnel command in `agent/agent.mjs` (base64 over one COMMAND/RESULT
  round trip, mirroring the existing `mirror` command's shape) for remote/mirrored sessions, and
  the corresponding relay-side forwarding route in `relay/server.mjs`. The client (`app.js`) now
  renders a clickable thumbnail (opens full-size in a new tab) above the message text whenever a
  turn carries `image`/`workspaceId`.

## [0.9.21] - 2026-07-30

### Added
- **Replies now render lightweight markdown, not just code fences.** `renderAssistantText`
  previously only special-cased ` ```fenced``` ` code blocks — everything else was pushed through
  as a raw, unparsed string, so a real reply's `**bold**`, `### headers`, and `- bullet` lines
  showed up as literal asterisks/hashes/dashes (confirmed directly from a screenshot). Added a
  small inline parser (`**bold**`, `` `code` ``, `[text](url)`) plus line-level heading/bullet
  handling for the prose around code fences — bold recurses one level so `` **`code`** `` nests a
  real `<code>` inside the `<strong>` instead of showing literal backticks.
  Deliberately **not** underscore-based (no `__bold__`/`_italic_`): this is a developer chat where
  prose is full of `snake_case_identifiers` — treating `_` as emphasis would mangle
  `pythia_cronoton_keyset` into "pythia*cronoton*keyset". Asterisk emphasis also refuses
  leading/trailing whitespace inside the markers (CommonMark's own rule) so `2 * 3 * 4` doesn't
  read as italic. Verified directly against the exact reported content, including the
  bold-wrapping-code and stray-asterisk cases above.

## [0.9.20] - 2026-07-30

### Fixed
- **"Login with AncientHub" through the mirror redirected to the hub, which then refused it with
  `{"error":"invalid_request"}`.** Confirmed directly: Mnemosyne's own login route deliberately
  derives its OAuth `redirect_uri` from the request's host (good, portable design) — but the
  mirror was only ever telling it its OWN loopback address, never the browser-facing one, and
  never the `/mirror/<port>` path prefix at all (no standard header carries a path — only the
  origin). So Mnemosyne built a `redirect_uri` missing the mirror's prefix, and the identity
  provider correctly refused a callback URL it had never registered for that client.
- Added `X-Forwarded-Host`/`X-Forwarded-Proto`/`X-Forwarded-Prefix` on every mirrored request
  (`mirrorForwardedHeaders`, both the local and relay/tunnel proxy paths) — the last one via the
  de-facto `X-Forwarded-Prefix` convention several proxies already use for exactly this "app
  mounted under a sub-path" gap. Verified end to end: the login flow now correctly asks the hub
  to return to `.../mirror/<port>/admin/callback` instead of the mirror's own loopback address.
- Still open, and out of scope for Claudstermind alone: the hub itself needs the new mirrored
  callback URL added to Mnemosyne's registered client before login can fully succeed through the
  mirror — a separate, deliberately-paused decision given it touches a shared identity provider
  used by every app in the ecosystem, not just this one.

## [0.9.19] - 2026-07-26

### Fixed
- **v0.9.18's remote mirror WebSocket relay was itself broken behind the live site's actual
  reverse proxy — confirmed directly against production, not guessed.** Read nginx's own error
  log for the exact request (`GET /mirror/3005/socket`): `upstream prematurely closed connection
  while reading response header from upstream` — a bare `socket.destroy()` on any rejected
  upgrade (no session, port not yet known, malformed handshake) sent nginx zero bytes, which it
  correctly reports as ITS OWN 502 Bad Gateway rather than whatever status the relay actually
  meant to send. A direct browser-to-relay connection wouldn't notice the difference; behind the
  reverse proxy that's the ONLY way this is ever really reached, it's indistinguishable from the
  relay crashing outright.
- Every rejection now writes a real, minimal HTTP response (404/400/403/503, matching the actual
  reason) before closing the socket. Reproduced the exact production 502 directly against nginx
  first, then confirmed the fix resolves it the same way (curl, same request, same headers).
- New regression test drives a raw HTTP client (no WebSocket library) against an unauthenticated
  upgrade request and asserts a real status line comes back — the exact shape of request that
  502'd in production. Full suite: 398/399 (1 known unrelated pre-existing failure).

## [0.9.18] - 2026-07-25

### Fixed
- **The mirror's WebSocket relay only ever existed for the LOCAL path — remote (the actual live
  site, brain.ancientholdings.eu) never carried a WebSocket at all, so a phone/browser viewing a
  mirrored site remotely still hit the "HMR never connects → hydration never finishes → login
  button never appears" bug from v0.9.16/v0.9.17, no matter how many times everything got
  updated and restarted.** Confirmed directly against the actual remote report: local mirroring
  was already fixed and proven working; the live-site path was the one still broken, because it
  genuinely had no code for it yet.
- Added the missing piece: the relay now answers a mirrored WebSocket's handshake itself (a raw
  socket, RFC 6455 by hand — not the `ws` library, which is reserved for the agent tunnel) and
  relays raw bytes down that SAME tunnel to the agent, tagged by a connection id so many mirrored
  sockets can share the one tunnel connection; the agent opens its own raw connection to the real
  dev server and relays bytes back the same way — the exact "dumb pipe" design the local relay
  already uses, just split across the middle.
- Found and fixed two more traps building this: (1) `ws`'s own auto-attached upgrade listener for
  the agent tunnel doesn't just ignore a path it doesn't own, it actively 400s and destroys ANY
  mismatched-path socket — silently eating every mirror WebSocket until the tunnel's own listener
  was switched to `noServer: true` with one unified dispatcher; (2) when the tunnel itself drops,
  nothing was tearing down the browser-facing sockets still open from before — each one would sit
  open forever, since the individual "this mirror connection closed" signal that would normally
  clean it up can never arrive once the tunnel that would carry it is already gone.
- Full suite: 397/398 (1 known unrelated pre-existing failure), including a new real end-to-end
  test — a real `ws` client, through a real relay, over a real agent tunnel, to a real `ws` echo
  server standing in for a mirrored dev server — proving messages actually round-trip and that
  the session cookie is filtered the same way the local path's is.
- Still not fully proven: this hasn't been exercised against the actual production reverse proxy
  (Caddy) in front of the live container — it forwards the existing `/agent` WebSocket tunnel
  today, and this new path is structurally identical, but that's an inference, not a live
  confirmation yet.

## [0.9.17] - 2026-07-25

### Fixed
- **The mirror's WebSocket "the-fix-doesn't-actually-help" gap: v0.9.16's fetch/XHR/WebSocket
  URL rewrite fixed HOW a same-origin call finds its way to `/mirror/<port>/…`, but the mirror
  still only ever proxied regular HTTP — a WebSocket upgrade request landed at the right URL and
  then just... 404'd, since nothing on the server side ever relayed it.** Confirmed by direct,
  extensive reproduction against a real Next.js dev server (many isolated variants, narrowing it
  down byte by byte): its HMR upgrade actually completing turns out to gate Client Component
  hydration for at least this app — without it, `fetch("/api/me")` (and anything else a mounted
  component does) never fires at all, not a wrong answer, just silence. Added the other half:
  `dashboard/server.mjs`'s `server.on("upgrade", …)` now actually relays a `/mirror/<port>/…`
  WebSocket upgrade to the real dev server (a raw TCP pipe, handshake written by hand — there's
  no response object on an upgrade, only the socket).
- **A second, narrower trap inside that same fix: forwarding the upgrade's cookie header the same
  way a regular request (correctly) drops it entirely broke the SAME hydration hand-off again.**
  Confirmed directly: the raw socket handshake (101) succeeds either way, but the dev server
  silently never finishes whatever it does next without a cookie present (in reproduction, just
  this project's own sticky mirror cookie — the dev server itself sets none). Fixed by forwarding
  the cookie jar on an upgrade, filtered by name instead of dropped wholesale — the dashboard's
  own session cookie(s) are named explicitly and still never reach a site being merely displayed;
  everything else (the mirror's own cookie included) rides along.
- Also requires the mirrored app's own `next.config` to list the mirror's origin(s) under Next
  16's `allowedDevOrigins` (a separate, per-app config change — not something this fix can supply
  from outside); done for Mnemosyne as a companion change.
- Still open: the relay/tunnel (remote) path doesn't carry a WebSocket at all yet, so this
  specific class of bug can still affect a mirrored Next.js App Router site viewed remotely —
  flagged in code as a known follow-up, not silently claimed fixed.

## [0.9.16] - 2026-07-24

### Fixed
- **The "Login with AncientHub" button was missing on a mirrored site (confirmed against
  Mnemosyne) — root-caused past v0.9.13's routing fix.** That fix protected same-named routes
  (like `/api/me`) as long as the request's Referer still looked like `/mirror/<port>/…`. But the
  moment the mirrored app's OWN client-side router moves the address bar to some other
  root-absolute path (a `<Link>` click, or Next's own RSC navigation) — a "second hop" — that
  proof disappears: the request's Referer no longer shows `/mirror/…`, and the cookie fallback
  can't safely fill the gap either, since it can't tell that apart from the dashboard's OWN
  traffic (a stale mirror cookie rides along on that too). Confirmed directly: `/api/me` fell
  through to Claudstermind's own route, which answered `authenticated:true` with no name/role —
  reading as "already signed in," which is why the login button never appeared.
- Fixed at the source instead of guessing server-side: the mirror now injects a small runtime
  script into every mirrored HTML page (alongside the existing `<base>` tag) that patches
  `fetch`/`XMLHttpRequest.open` to rewrite root-absolute URLs under the `/mirror/<port>/` prefix
  before they ever leave the browser — landing on the explicit mirror route directly, no
  provenance guessing needed. Only the outgoing request target is touched, never
  `history`/`location`, so a framework's own client-side router (which tracks navigation state
  independently of what URL `fetch()` actually hits) can't be confused by it.

## [0.9.15] - 2026-07-24

### Added
- **Role color, at a glance.** Your own messages now sit in a solid blue bubble with white text;
  Claude's replies use its signature accent color instead of the plain neutral ink both used to
  share — the two were visually identical before except for the bubble background.

### Changed
- **Queued ("stasis") messages merge into ONE prompt on release, instead of firing one at a
  time.** Typing (and sending) several messages while Claude is still working queues each as its
  own orange box, same as before — but the moment the current turn finishes, everything queued is
  now joined into a single prompt (one blank line between each) and sent as one turn, not replayed
  as N separate round trips that would've answered each fragment in isolation. The orange queued
  text itself now also reads in orange (previously only the border/background and the "queued" tag
  were orange, not the message text) — and turns white the instant it's released, exactly the
  "held in stasis, then released" feedback that was asked for.

## [0.9.14] - 2026-07-24

### Fixed
- **The Reload button's pre-flight failed with "crashed" — root-caused after it correctly refused
  to touch the live process.** The sandboxed candidate `server.listen()` had no `error` handler,
  so a scratch-port collision (a random draw out of ~20000 ports lands, rarely, on one already in
  use) crashed it uncaught instead of failing gracefully — confirmed directly against the real
  restart log (`"crashed", {code:1, signal:null}`, the exact signature of an unhandled
  `EADDRINUSE`). Two fixes: the candidate's own listener now has a real `error` handler that logs
  clearly and exits instead of crashing with a raw stack trace; and `runSelfRestart` now retries
  once on a freshly-rolled port when the pre-flight reason is `"crashed"` — a genuine code defect
  would crash again just as fast on the retry and still get reported, but a one-in-20000 port
  collision now self-heals instead of forcing a second manual click. A `"timeout"` pre-flight is
  left alone; a hang isn't fixed by trying a different port.

## [0.9.13] - 2026-07-24

### Fixed
- **The mirror wasn't wired up right, in two separate ways — both confirmed by loading a real
  mirrored site (Mnemosyne) end to end:**
  - **No login button showed up.** Any route the mirrored app names the same as one of ours —
    `/api/me`, in Mnemosyne's case — was silently shadowed by our OWN route of that name, since
    ours always matched first regardless of provenance. The mirrored page's client-side
    auth-check JS was calling `/api/me` and getting OUR shape back, not its own, so it never knew
    it was logged in. Fixed by checking mirror provenance (Referer/cookie) BEFORE any
    same-named route, in both the local dashboard and the relay — the two places this routing
    happens.
  - **Clicking the codex button 404'd.** `mirrorFromReferer`/`mirrorFromCookie` deliberately
    excluded navigations (`sec-fetch-mode: navigate`) on the theory that a mistyped dashboard URL
    should 404 on the dashboard, not turn into the mirrored site. In practice this broke the most
    common interaction with a mirrored SPA there is: a framework router (Next.js's `<Link>`)
    navigating the iframe to a root-absolute path it has no idea is mirrored. Every in-app
    navigation 404'd on the dashboard instead of reaching the app. The "mistyped URL" risk turns
    out to already be covered without excluding navigations at all — protected routes are matched
    first regardless, and the cookie fallback only ever runs after every real route and static
    file has already refused the path — so the exclusion is gone.
- **LocalHost's Stop button was a silent no-op for any dev server it didn't start itself**
  (this Claudstermind release doesn't touch that code — it lives in the sibling LocalHost repo —
  but the symptom ("stop doesn't show it's stopped, then start gives no feedback") was reported
  and root-caused as part of this same investigation, so it's noted here too). `lsof -ti tcp:<port>`,
  the only thing the fallback kill used, returned nothing on this host for a socket `ss -ltnp` and
  `fuser` both found immediately — so Stop reported success while the process kept running, and the
  next Start crashed with `EADDRINUSE`. Fixed there by falling back through `fuser`/`ss` when `lsof`
  comes up empty; confirmed by starting Mnemosyne outside the panel and stopping it through the
  panel, port freed within a second.

## [0.9.12] - 2026-07-24

### Added
- **An expand button (⤢) on History** — opens a full-page view of every saved conversation across
  every repository, grouped by organisation then by repository (the same taxonomy the
  Repositories sidebar already uses), with collapsible org groups and the same search. The
  sidebar's cramped scrolling list stays as the quick-glance default; this is for when there are
  too many conversations to navigate in that small a space. Picking a conversation (Open/Resume)
  closes the expanded view automatically.

## [0.9.11] - 2026-07-24

### Added
- **A live activity feed on every pane** — "what's happening right now," separate from the chat
  itself: sending, thinking, streaming the reply, running a tool, waiting for permission, done,
  a connection hiccup and reconnect. A single always-visible line by default; tap it to expand
  the full scrolling, timestamped log. This is what the orange Send button alone couldn't tell
  you — real-time, granular feedback for the entire span between sending a prompt and getting an
  answer, including the boring-but-important parts (a dropped connection, a stale stream forcing
  a reconnect) that used to be invisible.

### Fixed
- **A recreated worktree could silently resurrect stale code** — reattaching to a branch left over
  from before the worktree was removed, however far behind it had fallen (confirmed in production:
  9 commits / a full day stale) with no indication anything was off. Recreating a worktree now
  fast-forwards its branch to the repo's current tip when that's safe (no unique commits would be
  lost), and clearly reports the situation instead — never silently discarding real work — when
  the branch has genuinely diverged.

### Note for the live site
- Both reach the live site only after the relay is redeployed; the work machine works immediately
  (the worktree fix needs the pending restart; the activity feed is pure frontend, no restart
  needed for it specifically).

## [0.9.10] - 2026-07-23

### Changed
- **Corrected the copy button from v0.9.8.** That shipped a copy button on every reply — not
  what was actually asked for. Replies are now parsed for fenced ` ``` ` code blocks; each one
  renders as its own bordered "copy paste window" with a copy button for just that block, while
  the surrounding prose stays plain text with no button at all.

### Added
- **Type ahead while Claude is still working.** A message sent while the pane is busy no longer
  waits or gets silently refused — it's queued locally, shown as its own orange box in the chat
  ("frozen" until the current turn finishes), and sent automatically the instant it's Claude's
  turn again. Several queued messages send one at a time, in order. Mirrors typing ahead in
  Claude's own desktop app.

## [0.9.9] - 2026-07-23

### Fixed
- **The `--resume ... is not a UUID` crash on "main" was still happening after v0.9.7 — because
  it was data corruption, not just code.** A past bug had briefly stamped the workspace id itself
  (`Claudstermind@main`) as the recorded "real session id" before any genuine one ever existed.
  v0.9.7 only handled a workspace with NO real id recorded; it never validated one that WAS
  recorded but corrupted. Worse, the lookup used the FIRST matching id in a file, not the most
  recent — so once a real session finally started and got recorded correctly, the earlier
  corrupted entry kept winning anyway. Confirmed directly against the actual affected file:
  resolves to the genuine session id now, not the corrupted one. Three layers, since this one
  cost enough already: the lookup now finds the most recent id and rejects a self-referential one
  outright; `_prompt` refuses to hand the SDK a resume value equal to the workspace id regardless
  of where it came from; `_persist` refuses to ever write one in the first place.

## [0.9.8] - 2026-07-23

### Fixed
- **A pane's worktree label could disagree with what it was actually showing.** Resuming a
  conversation updated the pane's repo but never its worktree — so a pane resumed onto a
  different worktree than whatever it happened to be showing before kept the OLD worktree's label
  forever, even though the content, session, and repo all correctly switched underneath it.

### Added
- **An always-visible identity readout** on each pane — repo@worktree, plain text, never a
  control — so what a pane is actually showing is never in doubt regardless of scroll position or
  what was just resumed into it.
- **Controls moved down to the compose row**, next to the input rather than pinned in a fixed
  header far away from it — matching Claude's own chat UI, which keeps its controls near where
  you're actually typing.
- **A copy button on every reply**, matching Claude's own copy affordance — always visible (not
  hover-only, so it works on touch), copies the message text with a brief confirmation.

### Note for the live site
- All three reach the live site only after the relay is redeployed; the work machine works
  immediately (no restart needed — these are pure frontend changes).

## [0.9.7] - 2026-07-23

### Fixed
- **Every prompt to a workspace could fail outright** with `Error: --resume requires a valid
  session ID or session title ... is not a UUID`. `listWorkspaces()`'s fallback for "no real Claude
  session id ever recorded" used the session file's own lookup key as a stand-in — but for the
  current per-workspace layout, that key IS the workspace id itself (`repo@worktree`), never a
  real Claude session id, so the SDK rejected it every time. Now falls back to "no known id"
  (starts a fresh session) instead of a value guaranteed to be rejected — the fallback still makes
  sense for old legacy flat-file conversations, where it could be a real key; only the new
  per-workspace layout gets the corrected behavior.
- **The "Reload" button always silently failed.** It ran a bare `systemctl restart claudstermind`
  with no `sudo` and never checked the command's exit code — confirmed in production: that command
  fails immediately ("Access denied — interactive authentication required") every time for a
  non-root process, yet the dashboard confidently logged "✓ restart triggered" and reported
  success regardless. The local process had in fact not restarted even once across this entire
  session despite being clicked repeatedly. Now uses `sudo -n` (fails fast and loud instead of
  hanging on a password prompt that can never arrive) and actually watches for a fast non-zero
  exit, reporting the real failure instead of assuming success — the same "never silence"
  principle as everywhere else this session. Requires the sudoers grant already documented in
  `docs/MIGRATION-LINUX-HANDOFF.md` (or equivalent).

### Note
- This fix needs the local host to actually restart to take effect — but the very thing it fixes
  is the Reload button not restarting anything. A one-time manual restart is needed to bootstrap
  it in; after that, Reload works as designed.

## [0.9.6] - 2026-07-23

### Added
- **Deploy & Version, restructured.** The panel now shows the Local host's actually-running
  version next to its Reload button, and the Live container's actually-running version next to
  its Deploy button, both wrapped in a "Pending" banner showing what either action would produce
  — so it's visually obvious whether the two targets are already caught up or which one needs the
  button next to it pressed.
- **The local host now honestly distinguishes "running" from "pending."** A long-running process
  can have newer code on disk than what it actually loaded at boot — `/api/version`'s new
  `runningVersion` field freezes at process start, separate from `version` (always read fresh off
  disk). The container needs no such distinction (an atomic rebuild-and-swap unit has only one
  version, ever), so this only shows up for the local host.

### Fixed
- **The Deploy log could go silent at the exact moment a deploy succeeded**, when viewed from the
  live site. The blue-green swap stops the OLD container only after the new one is healthy — but
  that's also the instant a successful deploy's confirmation would be written, and the relay's
  deploy-log stream (unlike the local dashboard's own) has no buffered replay, so a browser
  watching through the old container lost the connection with nothing to show for it: looked
  exactly like a hang. Deploy's log stream now has the same timeout-and-poll-until-confirmed
  fallback the Reload button already had, so it always reaches a clear "done" or "check manually"
  instead of silence — the "maximum feedback" principle from the automaton blueprint handoff
  (`04-automaton-blueprint.md` §3), applied to the one gap where it wasn't yet.

## [0.9.5] - 2026-07-23

### Added
- **History rows for a removed worktree are now marked, orange-bordered, as historical.** Resuming
  one no longer just fails — it asks to recreate the worktree (reattaching to its original branch,
  which git keeps even after a worktree is removed) and continues the conversation there once you
  confirm.

## [0.9.4] - 2026-07-23

### Fixed
- **A worktree pane never actually ran in its own worktree.** Selecting a worktree only changed
  which conversation history it was labeled/grouped under — the underlying Claude session always
  ran in the main repo checkout regardless, silently. This went unnoticed because the history
  sidebar still correctly showed two separate conversations (e.g. `Repo` and `Repo@my-worktree`),
  which looked exactly like real isolation even though both were editing the same directory the
  whole time. A worktree pane's session now genuinely runs in its own checkout under
  `.worktrees/`, matching what the UI has always implied.
- As a direct consequence: prompting a pane whose worktree has since been removed (or was never
  created) now fails with a clear "worktree not found" message instead of silently continuing in
  the main checkout. If you have an older conversation tied to a worktree that's gone, reattach
  that pane to "main" (or recreate the worktree) before sending it a new message — the past
  conversation itself is untouched and still viewable from History either way.

### Note for the live site
- Reaches the live site only after the relay is redeployed; the work machine works immediately.

## [0.9.3] - 2026-07-23

### Fixed
- **A just-sent prompt could disappear, replaced by an older reply you hadn't seen yet**,
  specifically after leaving the Workspace tab (for any other section of the dashboard) and
  coming back. Reopening a workspace always re-fetches its conversation from the durably-saved
  file — but that file only gets written when a turn actually finishes, so returning while a turn
  was still running (or had just finished, before the write landed) showed the *previous* completed
  exchange instead, with the new prompt and its reply nowhere to be seen. Reattaching a workspace
  now prefers its **live, in-memory state** when a session is still running, falling back to the
  saved file only once nothing live remains — so whatever's actually happening is always what you
  see, whether you left mid-turn or not. This is the same live-state idea 0.9.2 used for a dropped
  connection, now applied to the "leave the tab and come back" path too, which was the bigger gap.

### Note for the live site
- Reaches the live site only after the relay is redeployed; the work machine works immediately.

## [0.9.2] - 2026-07-23

### Fixed
- **Replies could silently vanish or arrive late/out of order**, especially over a remote/mobile
  connection. Every hop between a real event happening and it reaching a browser (the local SSE
  fan-out, the tunnel to the work machine, the relay's per-browser fan-out) was fire-and-forget
  with no backlog — a client disconnected for even one event's duration lost it for good, with no
  way to catch up short of a full page reload. Two fixes, working together:
  - A reconnecting client now asks the work machine for the CURRENT live state of every pane it
    still has open, straight from the in-memory session (not the persisted file, which only
    updates at turn boundaries) — so whatever happened while disconnected is recovered instead of
    lost.
  - The stream's keep-alive pulse is now a real, observable event instead of an invisible SSE
    comment, and the browser watches for it going quiet — if none arrive for a while (a mobile
    carrier can silently kill an idle connection with no error on either side), the client now
    reconnects proactively instead of waiting on a browser error that, in exactly this situation,
    never comes.

### Added
- **See Claude typing, live** — matching the desktop app instead of one big reply landing all at
  once with nothing visible in between. Assistant replies now stream into the chat as they're
  generated, word by word, with a small blinking cursor while a reply is still in progress.

### Note for the live site
- All of this reaches the live site only after the relay is redeployed; the work machine works
  immediately.

## [0.9.1] - 2026-07-23

### Fixed
- The workspace transcript showed `⚠ undefined` for real backend errors instead of the actual
  message — the renderer read the wrong field name (`text` instead of `message`) for error events
  streamed from the server. Errors now show their real text.

### Added
- **A louder busy signal.** The pane's Send button now turns orange and reads "Working…" while
  Claude is mid-turn, reverting the instant the turn ends — a bigger, harder-to-miss companion to
  the existing small header spinner dot.

### Note for the live site
- Both changes are pure `dashboard/public/` assets — the work machine (and anyone attached to it
  through the relay tunnel) sees them on next refresh, no restart needed. The standalone live
  container has its own baked-in copy of these files from its last image build, so it needs a
  redeploy to pick them up.

## [0.9.0] - 2026-07-23

### Added
- **Continuing conversations.** Starting a chat again on a workspace you've already talked to
  picks up the whole prior conversation as real context, not just a transcript that looks
  continuous while the model actually starts fresh. History shows one thread per repository +
  worktree instead of a new entry piling up every time you start a chat there.
- **A calmer chat view.** Tool activity collapses into one line per turn instead of spelling out
  every call; a status icon on each pane spins while Claude is working and stops the moment it's
  done.
- **Local and the live site, truly shared.** Chatting from the live site on a workspace, with the
  local dashboard open at the same time, now shows the exact same live conversation on both — not
  a copy — because they're the same session underneath. Purely local sessions stay local unless a
  remote party actually touches them.
- **Attach an image.** Paste, drag-drop, or pick a file to send Claude a picture along with your
  message, the same way Claude Desktop works.
- **A safe restart button**, on the local dashboard and the live site alike. It never touches the
  running dashboard directly — it boots a sandboxed copy of the current code on the side first,
  proves it actually starts up healthy, and only then restarts for real. If that check fails,
  nothing happens to the live process and you're told exactly why, not left staring at "Restarting…"
  forever.
- **The dashboard watches its own connection to the live site**, on top of the existing crash-only
  auto-restart — an optional watchdog timer (see the migration handoff doc) can now catch and heal
  the case where the process is alive but has silently lost its link to the tunnel.

### Fixed
- The "Resume" button in workspace history could fail with no error and no way to tell what
  happened; every outcome now ends in a clear result.
- Two panes sharing one live conversation could get stuck permanently read-only after a page
  reload.

### Note for the live site
- The shared-session view, image attach, and the restart button reach the live site only after
  the relay is redeployed; the work machine works immediately.

## [0.8.0] - 2026-07-23

### Added
- **Multi-terminal workspace.** Move between terminals — laptop, phone, the local dashboard, the
  live site — on one shared conversation. The work machine's server now owns every session; each
  terminal is a live view onto it.
  - **Same chat, live, in two places.** Two terminals that open the same repository (and worktree)
    share one conversation: a prompt typed on the laptop appears in the phone's pane, and Claude's
    reply streams to both. Session identity is the repository + worktree, minted by the server —
    it used to be a random id invented in each browser, which is why a second terminal could never
    see the first.
  - **Presence.** A strip shows which terminals are connected and what each is viewing, whether
    they arrived through the live site or straight through the local dashboard.
  - **Turn lock.** While a turn is running, a second prompt to the same conversation is refused
    with a "working…" notice (and your text is kept) rather than interleaving into the agent.
  - **Worktrees.** Start a second, parallel workspace on a repository as its own git worktree
    (under `.worktrees/`, invisible to the repo map and package views). A new worktree is flagged
    "needs install" rather than silently running a minutes-long dependency install.
- Raw conversation history is now stored **per repository per worktree**, appended turn by turn
  (append-only JSONL), so a crash can lose at most the last line instead of a whole conversation.
  A retired workspace keeps its history, capped with a retirement record. Existing history is read
  unchanged — nothing needs migrating.

### Note for the live site
- Presence and the shared-session view reach the live site only after the relay is redeployed;
  the work machine works immediately. (The relay carries the new presence signal but ships no new
  code paths beyond it.)

## [0.7.2] - 2026-07-22

### Fixed
- **The live site's Deploy panel showed the pending version as "unreachable".** The relay
  hardcoded `pending: null` and the client discarded it a second time, so the work machine's
  build was never displayed remotely. The snapshot now carries that machine's version up the
  tunnel, and the panel renders the same "what would ship" locally and live.

### Removed
- The Deploy panel's **Show live log** button. The log opens itself while a deploy runs and
  replays its tail afterwards; there was nothing for the button to reveal at any other time.

## [0.7.1] - 2026-07-22

### Fixed
- **Workspace pane-size picker did nothing when clicked.** Hovering a cell re-rendered the
  whole picker, which destroyed the very button the cursor was over — so `mousedown` and
  `mouseup` landed on different nodes and the browser never fired a `click` at all. The hover
  preview updated, which made it look responsive while the layout never changed. The cells are
  now built once and only re-styled; hover toggles classes instead of replacing nodes.

## [0.7.0] - 2026-07-22

### Added
- **LocalHost embedded as a tab.** The aggregator now lives *inside* Claudstermind instead of
  being a second thing to run. The dashboard supervises the process (spawning it on boot,
  **adopting** it when it's already listening, stopping only what it started) and frames it.
  LocalHost stays its **own repository** at `<root>/LocalHost` and remains fully usable
  standalone — nothing is vendored, so edits there show up here on a refresh with no sync step.
  - **Local**: the tab frames the aggregator's real origin (`http://localhost:<port>`) — the
    panel *as-is*, its own HTML/CSS/JS, off the same files on disk.
  - **Live**: the remote browser can't reach the work machine's port, so the same data is drawn
    from JSON relayed through the tunnel (new `lhStatus` / `lhAction` bridge commands). Its HTML
    is deliberately *not* proxied: the aggregator fetches root-absolute `/api/*`, which would
    resolve against the dashboard rather than itself.
- `CLAUDSTERMIND_LOCALHOST_DIR` to point at the repo when it isn't beside Claudstermind.

### Fixed
- **Mirror now works for real SPAs.** A mirrored site is served at `/mirror/<port>/` but was
  written assuming it owns the origin, so its root-absolute `/assets/app.js` and
  `fetch("/api/…")` landed on the *dashboard*. `<base href>` cannot fix this — it only
  rewrites *relative* URLs. Requests are now routed by **provenance**: an otherwise-unclaimed
  path whose `Referer` is a mirrored page goes to that mirror, with a `Path=/` cookie covering
  the nested cases Referer can't reach (a stylesheet's `@import`, a module's static import).
  Dashboard routes still win, navigations are excluded (a mistyped URL 404s on the dashboard
  rather than silently becoming the mirrored site), and only ports the registry lists are
  reachable, so a stale cookie can't aim the proxy at an arbitrary local service.
- Mirror accepts **any method**, forwarding the request body — form posts and JSON APIs work
  (it was GET-only).
- Mirror no longer forwards `content-encoding`/`content-length` from an already-decoded body
  (the browser was being handed a gzip header over plain bytes), and redirects are re-rooted
  into `/mirror/<port>/` instead of bouncing the frame to the dashboard's own path.
- Mirror no longer forwards the dashboard's session `Cookie`/`Authorization` to the mirrored
  dev server, nor lets that server's `Set-Cookie` / framing headers reach the dashboard origin.

### Changed
- The mirror proxy is one shared module (`lib/mirror.mjs`) used by both transports — the local
  dashboard's direct fetch and the relay's tunneled path — so a site behaves identically
  whichever surface you view it from. (HMR/live-reload still won't work: that needs a
  WebSocket, which the proxy doesn't carry.)
- LocalHost resolution is now one portable helper (`lib/localhost.mjs`): relative to the
  workspace root, no drive letters, tolerant of `localhost/` vs `LocalHost/` on case-sensitive
  filesystems, spawning via `process.execPath` with no shell so it behaves identically under
  Windows, a login shell, and a systemd unit. `/api/mirror/list` and the bridge's `mirrorList`
  both read through it instead of hand-rolling the path.
- The dashboard now stops the aggregator it spawned on SIGINT/SIGTERM — an orphan holding the
  port would be silently "adopted" on the next boot, so an edit to `LocalHost/server.mjs` would
  appear not to take effect.

## [0.6.0] - 2026-07-22

### Changed
- **Zero-downtime deploys (blue-green).** The deployer now builds the image, starts the new
  container on the inactive port (8088↔8089), health-checks it, then flips the nginx `cm_relay`
  upstream (gated by `nginx -t`, verified, auto-reverting on any failure) before retiring the old
  container. nginx is only touched once the new container is healthy, so a deploy never drops a
  request and a bad build can't take the live site down. (One-time box setup: an nginx upstream
  include; documented in `relay/DEPLOY.md`.)

## [0.5.0] - 2026-07-22

### Added
- **LocalHost mirror** — a new **Mirror** section: view a dev server running on the work machine
  in your remote browser, proxied through the tunnel (`/mirror/<port>/`), with a `<base>` injected
  so relative asset paths resolve. Server list from `LocalHost/registry.json`. Ancient-only.
  (Best-effort: absolute-path SPA assets + live-reload WebSockets may not fully work.)

## [0.4.0] - 2026-07-22

### Added
- **Learning loop** — distil raw per-repo conversations into a brain knowledge base
  (`brain/<repo>/_distilled.md`). Two modes: **heuristic** (deterministic, free) and **Claude**
  (opt-in via a toggle, a one-shot summary into Facts/Decisions/Gotchas/Skills). Claude usage is
  tracked (runs / tokens / cost) and shown in a Learning panel on the Brain page. Raw transcripts
  are never pruned — this only adds a distilled layer.

## [0.3.0] - 2026-07-22

### Added
- **Searchable history** — a search box in the Workspace History does full-text search across a
  repo's saved conversations (bridge `search` control), with match counts + snippets; each result
  reopens/resumes.
- **Remote deploy** — the Deploy button now works from the **live site**: the trigger forwards down
  the tunnel, the work machine runs the pipeline, and the log streams back to the panel.

## [0.2.4] - 2026-07-22

### Changed
- Removed the manual "Cut a release" form from Admin → Deploy & Version. Per the Pantheonic §10
  discipline, the version bump + CHANGELOG entry are written by the agent when a change is built
  (as with Mnemosyne/Pythia); the panel now only ships the built version to the live site.

## [0.2.3] - 2026-07-21

### Fixed
- Overview lays out all organisation cardboards side by side (one equal column per org; repo rows ellipsize instead of forcing the cards wider). Reflows to as-many-as-fit below 1180px.

## [0.2.2] - 2026-07-21

### Fixed
- Workspace fills the full viewport width again (a flex-column regression had shrunk it to content width); the repo sidebar fills the height and scrolls internally.
- Brain cardboards show each repository's collected raw-conversation data (bytes / conversations / turns), sourced from the snapshot so it works on the live site too.

### Added
- Repository org cardboards in the Workspace sidebar are collapsible (open/close per organisation).

### Changed
- The redundant Workspace action button is hidden while already on the Workspace.

## [0.2.1] - 2026-07-21

### Fixed
- Workspace is now a single-screen fixed page (no page scroll); the sidebar + panes fill the viewport and scroll internally.
- stoa-js (stoa-chain-libs + ouronet-libs) appears in the Brain cardboards again (the paren-path filter was too broad).

### Changed
- Narrower Workspace repo sidebar (text-after-name removed); the Repositories | Tree toggle stays pinned atop the scrolling menu.
- The page fills the viewport height (footer sinks to the bottom).

## [0.2.0] - 2026-07-22

### Added
- **Pantheonic architecture** conformance: the standardized 3-level header (medallion + version
  chip + shared identity block; Tier-1 sections; Tier-2 sub-nav), canonical colour tokens, and a
  sidebar + content-pane **Admin** surface behind the AdminGate.
- **Versioning**: `GET /api/version` (version · git SHA · build time), the header version chip, this
  changelog, a release gate test, and `docs/RELEASING.md`.
- **Admin → Deploy & Version**: Live vs Pending version, semver release controls, and a one-click
  **Deploy** button that ships the build to the live box with a streamed log.
- **Per-repo raw-data** readout in the Workspace sidebar (bytes · conversations · turns).
- Remote Claude **Workspace** on the local dashboard too (direct, no relay tunnel).

### Changed
- Workspace sidebar: org-grouped Repositories (Brain-style), a Windows-style collapsible Tree
  (default view), a wider pane. Repository membership now via a git-ignored `.iz.md` marker.
- App-shell assets served `no-cache` so deploys are visible without a hard refresh.

## [0.1.0] - 2026-07-20

### Added
- Initial dashboard: master map, activity, packages, cascade, git-state, brain, tokens, ops, and the
  online relay tunnel with the first single-pane remote Workspace.

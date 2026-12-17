# Upgrade path: from the `session.usage.updated` loop to a step-boundary hook

Status: planned, not started. This doc is the executable record of the refactor that
replaces mg3-smartcompact's event-subscription loop with the step-boundary hook discussed
upstream in [anomalyco/opencode#56744](https://github.com/anomalyco/opencode/issues/56744).
It is written so a cold session with no other context can execute the refactor without
rediscovery. Written 2026-12-17 against mg3-smartcompact v0.3.1 (`319522b`) and
anomalyco/opencode `dev` @ `95ef9e3a91` (v2.6.0).

## Why

Today the plugin learns about context growth by subscribing to the ephemeral
`session.usage.updated` event (`src/index.js:396-485`) and fetching measured context via
`ctx.session.context()` per event. Upstream discussion (#56744) proposes a step-boundary
hook so plugins get a deterministic "before the next model step" trigger instead. v2.6.0
already shipped `experimental.step` (PR #70824, merged 2026-12-14) at exactly that
placement; what is missing upstream is the decision/timing guarantee (see Open questions).
When those land, the loop body becomes a hook callback and everything else stays.

## Trigger conditions — when to execute the refactor

Execute when ALL of these hold. Check them at execution time from the upstream changelog
and plugin API surface — do not trust this doc's version claims; re-verify.

1. **(a) A step-boundary hook fires once per logical step** after model resolution and
   before inbox promotion. *Already true of `experimental.step` in v2.6.0+*: it fires
   before each model step and again right after an in-step compaction
   (`recordStep()` → `hooks.trigger("session", "experimental.step", …)` before
   `inbox.promote()` in `packages/core/src/session/runner/llm.ts`).
2. **(b) The payload carries `model` and a fresh/continuing distinction** (or the design
   is settled enough that the plugin can key off what does exist). *Open upstream.*
3. **(c) Compaction timing is deterministic**: either the runner guarantees an
   in-callback `ctx.session.compact({delivery: "steer"})` takes the boundary before the
   step's request is built, or it offers a decision channel (e.g. an optional
   `result?: { compact: boolean }` checked before the promote). *Open upstream — track
   #56744.*

The trigger is version-independent: re-check the changelog at execution time.

**Interim note:** even without (b)/(c), a v2.6.0+ `experimental.step` hook *can* carry our
nudge as a hidden message (`messages` are appended to history before the step). But
compaction timing would be best-effort, so the refactor waits for (c) or an accepted
upstream answer to the timing question. Do not refactor on (a) alone.

## What maps / what stays

### Stays untouched (verified against the v0.3.1 tree; line anchors below are `src/index.js`)

- `makeBoundaryTracker` — the whole boundary/cooldown/compaction-drop-reset/re-surface/
  insist state machine, `src/index.js:191-281`. Exported and pure (loop-agnostic); the
  refactor moves nothing inside it.
- `reminderText` — both registers (gentle reminder / insist escalation) and the ledger
  line, `src/index.js:145-178`.
- `ledgerPath` — `<ledgerDir>/<sessionID>.md`, `src/index.js:125-128`.
- Marker-file cross-instance dedup (atomic `wx` markers per session+boundary, with the
  `.resurface` variant), `src/index.js:447-466`.
- The `compact` tool registration (`ctx.tool.transform` → `ctx.session.compact`),
  `src/index.js:338-392`.
- All options and defaults (`DEFAULTS`, `src/index.js:39-76`; `resolveOptions`,
  `src/index.js:100-116`). No config-shape change in this refactor.

### Replaced

- The `session.usage.updated` subscription loop, `src/index.js:396-485`: the
  `for await (const event of ctx.event.subscribe(...))` body becomes a
  `ctx.session.hook("experimental.step", …)` (or the successor hook, whatever the final
  upstream name is) callback. The measured-context fetch stays —
  `ctx.session.context()` per fire, scanning newest-first for `tokens.input`
  (`src/index.js:407-421`) — until a usage figure lands in the hook payload. Note the
  current loop filters on the event's `sessionID` (`src/index.js:402-403`); the hook
  payload's `sessionID` replaces that filter, and the subscription's `types`/`signal`
  plumbing disappears with the loop.

### New (hook semantics to handle)

- The existing hook fires on the `first` step of a turn **and again right after an
  in-step compaction** (`recordStep(sessionID, false)` after `compactedSinceStep`). Our
  tracker must consume both fires:
  - The compaction-drop reset already handles the second fire (the post-compaction
    measurement shows a sharp drop → `compacted: true` → marker tree cleared, state
    re-armed).
  - **Verify re-surface dedup against the double-fire**: a hook fire immediately after a
    compaction must not produce a spurious defer-re-surface. The `resurfaced` set keys on
    `sessionID:boundary`; after a drop-reset the boundary map is cleared, so a re-surface
    should not be possible — but prove it in a test (see Acceptance checks), do not
    assume it.

## Refactor sketch (~15 lines of pseudocode)

The tracker is already exported and pure, so the loop body is the only moved code:

```js
// setup(): replace the event subscription with one hook registration
const reg = await ctx.session.hook("experimental.step", async ({ sessionID }) => {
  const measured = await readMeasured(sessionID)      // ctx.session.context() scan, unchanged
  if (!(measured > 0)) return
  const verdict = tracker.decide({ sessionID, measured })
  if (verdict.compacted) clearMarkerTree(sessionID)    // unchanged
  if (verdict.action !== "inject") return
  if (!claimMarker(sessionID, verdict)) return         // wx marker dedup, unchanged
  await ctx.session.synthetic({ sessionID, text: reminderText(...) })  // unchanged
})
```

- Keep the `usage.updated` path behind an internal flag for one release as a fallback
  while the hook is experimental (e.g. `experimentalTrigger: "hook" | "usage" | "both"`,
  defaulting to `"usage"` until the hook proves out in a live session).
- The AbortController/cleanup (`src/index.js:395`, `487-490`) becomes the hook
  `Registration.dispose()`.

## Acceptance checks for the refactor

1. All 29 existing tests pass **unchanged** (the tracker is loop-agnostic; the setup
   tests that drive the fake event context are the only ones that move).
2. New fake-ctx test: hook callback → one nudge per boundary, cooldown respected,
   re-surface once, compaction-drop reset — same assertions the usage-event fake-ctx
   test makes (`test/setup.test.js`), driven through `ctx.session.hook` instead.
3. Marker dedup test unchanged (the marker code path does not move).
4. Live session on the new hook: the trace shows the same nudge cadence as the
   `usage.updated` trace for the same context growth; **no double-nudges across the
   post-compaction hook fire** (the double-fire case above, proven live).
5. `npm test` green on the published Node target.

## Watch items (upstream, no action now)

- **#72088 (plugin option inheritance):** when merged with `experimental.plugin_options`
  + `inheritOptions`, projects can override one of our options (e.g. `insistTokens`)
  while inheriting the rest — no change to our config shape or defaults; enables
  per-project tuning in the operator setup. Pure upside, nothing to do until merged.
- **#72038 (refuse colliding tool names):** our `compact` tool: no collision today
  (verified: no built-in `compact` tool in the core registry; compaction is inbox API
  only). When it merges, any future built-in `compact` tool meeting ours would turn the
  silent last-wins into a loud `RegistrationError` naming both — and identical-name
  overrides keep the documented behavior. Action: re-check tool names at each opencode
  bump; no code change now.
- **#72003 (preserve plugin context across compaction):** fixes `context`-hook-only
  plugins losing edits on compaction/generation. We register no `context` hook (our
  edits are injected synthetic messages + a tool), so no behavior change for us; it
  validates the ledger's rationale (durable file > in-context edits). No action.

## Open questions (resolve at execution time)

1. **Promise-adapter hook timing** — the answer upstream gives to the #56744 timing
   question (does an in-callback steered `compact()` deterministically own the boundary,
   or is a decision channel required?). This decides trigger condition (c).
2. **Payload fields** — whether `model` / `continuing` / a measured-usage figure land in
   the hook payload; a usage figure removes the per-fire `context()` fetch.
3. **Post-compaction double-fire semantics** — confirm the upstream behavior matches the
   docstring ("again right after a compaction inside a step") and that our reset path is
   the intended consumer pattern, per the New section above.

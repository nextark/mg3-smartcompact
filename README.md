# mg3-smartcompact

**Proactive compaction for [OpenCode](https://opencode.ai/) 2 that never loses
important context: every compaction is preceded by a good-time decision and a
durable checkpoint ledger.**

I built this for my own sessions: long coding conversations, a model that kept
forgetting what it had decided after compaction, and no interest in losing that
ground again. It works well for me. I am not a coder and I don't know how to use
git — so I built this, kept it working, and open-sourced it. If you have more
plugin experience than I do, I invite you to check it out, poke holes in it, and
make it better for everyone.

![A real session's good-time decision: clean seam, concrete reason, checkpoint written to the durable ledger before compaction.](docs/images/good-time-gate.png)

Periodic compaction-boundary nudges for OpenCode 2. OpenCode's native compaction fires at the hard buffer ceiling (`compaction.auto`
+ `compaction.buffer`). That is the limit, not a good moment. Between ceilings a
long session accumulates, and the model has no standing reason to evaluate
whether now is a good checkpoint to compact.

**This plugin supplies that periodic evaluation.** Every time a session's
measured context crosses a configurable token boundary, it injects a synthetic
reminder that asks the model to decide **in one turn whether NOW is a good
time** — and states the ruling outright: *compaction is never about size.* A
good time needs a **seam** (the current turn is closed — no half-edited state,
no tool result the next step still needs) and a **reason** (a task/milestone
finished, a decision settled, or a new phase starting). "Context is large /
feels big / has grown" is not a reason. The reminder names the session's
durable reasoning ledger so the checkpoint is written before the cut. The model
decides. Native compaction stays the safety net.

Related upstream requests this complements (not duplicates):
[#69557 self-managed compaction](https://github.com/anomalyco/opencode/issues/69557),
[#56744 step-boundary hook](https://github.com/anomalyco/opencode/issues/56744),
[#47810 plugin context-window transitions](https://github.com/anomalyco/opencode/issues/47810).
The upgrade path from today's usage-event loop to an upstream step-boundary hook is
documented in [docs/UPGRADE-PATH.md](docs/UPGRADE-PATH.md).

## What it does

- Subscribes to `session.usage.updated` (fires on every model step); the nudge loop is
  usage-event-based today, and the upgrade path to a step-boundary hook is documented
  in [docs/UPGRADE-PATH.md](docs/UPGRADE-PATH.md).
- Reads the session's measured context from the newest assistant message's
  `tokens.input` via `ctx.session.context()`.
- On each new boundary crossing (default: every 128K tokens), injects one
  synthetic reminder via `ctx.session.synthetic()`. When `ledgerDir` is set, the
  reminder names the session's ledger file (`<ledgerDir>/<sessionID>.md`) so the
  model writes its checkpoint there before compacting.
- **Escalation above `insistTokens` (default 256K):** below it the reminder is
  the good-time check (seam + reason; size is never a reason). At or above it,
  compaction is the **default** — the model may still defer, but only by stating
  the reason the large context is genuinely needed and the next point at which it
  will re-decide. A silent "not now" is not a decision.
- **Deferral re-surface:** if a boundary was nudged and measured context keeps
  climbing (default: ≥ 48K tokens) without a compaction-sized drop, the nudge is
  re-surfaced once per boundary per phase — with its own register that names the
  unresolved deferral and the growth, and demands a stated decision (compact
  now, or state why the context must stay and when to re-decide). A deferral
  that was never resolved does not evaporate; a compaction ends the phase and
  refills the budget.
- **Anti-drumbeat:** at most one nudge per session per cooldown window
  (default 30 min). A boundary crossed during the cooldown is not swallowed: it
  is delivered at the next measurement once the cooldown elapses. A
  compaction or server restart ends the cycle and re-arms the next phase.
- **Re-arms after compaction:** a sharp drop in measured context (≥ 50K tokens)
  resets the session's state, so the next growth phase is nudged again.
- **Cross-instance dedup:** atomic marker files per (session, boundary) make
  exactly one of several server instances inject.
- **Optional `compact` tool** (`registerCompactTool: true`): registers a tool
  the model can call to queue a compaction at a good checkpoint, routed to
  `ctx.session.compact()` (plugin API since OpenCode 2.0.22). In Code Mode the
  tool is addressed as **`tools.compact(...)`** — the reminder text names that
  exact path (a model told only to "call the compact tool" has been observed
  inventing `compact.compact`). Without the option, the model can still use
  `/compact` or the built-in `compact` tool if your build exposes one.
- **Optional gate enforcement** (`enforceGate: true`): the `compact` tool stops
  trusting the model's self-report. Before queueing, it re-derives the
  predicates from observable state — **seam** (no dangling tool result in the
  last turn, read from `ctx.session.context()`), **ledger** (the session ledger
  changed since the last compact and carries a non-empty next-action; a
  ceremonial re-write cannot pass twice), and **need** (a concrete reason; a
  size-only reason is rejected) — and returns a *specific* rejection naming what
  is missing ("dangling tool result in the last turn", "ledger unchanged since
  last compact"). The model fixes what is named and retries. The decision stops
  being an opinion the same model family holds; it becomes file/message facts
  checked by the plugin. Default false (guidance only) until proven in your
  deployment.
  Two properties matter operationally:
  - **Fails open.** If the gate machinery itself throws (context read failure,
    ledger read failure, a bug), the compaction is queued anyway with a loud
    note in the tool result and a `GATE MECHANISM FAILED` line in the trace. A
    broken enforcement layer can never stall a fleet of sessions into the hard
    limit. A *normal* gate rejection is still returned as-is — only a machinery
    error opens the fail-safe.
  - **No self-deadlock.** A compact call is made mid-turn, so at check time the
    last assistant message already contains the call's own in-flight part (the
    `compact` tool part, or in Code Mode an `execute` part whose script calls
    `tools.compact(...)`). The seam check excludes exactly that part; any other
    in-flight tool is genuine dangling work and still blocks.

## What it does NOT do

- It does **not** auto-compact. The model decides; `compaction.auto` /
  `buffer` / `keep.tokens` remain the safety net.
- It does not replace native compaction in any way.
- It does not persist state across server restarts (the measured context is the
  durable figure; a restart re-arms at the next boundary the session CROSSES —
  a session already past a boundary stays silent until it crosses the next
  one).

## Install

Add to `plugins` in `~/.config/opencode/opencode.json` (or a project's
`opencode.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "mg3-smartcompact",
      "options": {
        "stepTokens": 128000,
        "cooldownMs": 1800000,
        "registerCompactTool": true,
        "ledgerDir": "/tmp/opencode/reasoning-ledges",
        "insistTokens": 256000,
        "deferReNudgeTokens": 48000
      }
    }
  ]
}
```

Or from git without npm:

```sh
opencode plugin add github:nextark/mg3-smartcompact
```

Or as a local directory: clone the repo and point `plugins` at it
(`"/absolute/path/to/mg3-smartcompact"`).

## Options

| Option | Default | Meaning |
|---|---|---|
| `stepTokens` | `128000` | Tokens of measured context per boundary. |
| `cooldownMs` | `1800000` (30 min) | One nudge per session per window. |
| `compactionDrop` | `50000` | A measured-context drop of this size means a compaction ran; reset and re-arm. |
| `markerDir` | `/tmp/opencode/mg3-smartcompact` | Cross-instance dedup markers. Wiped at setup (per server lifetime). |
| `ledgerDir` | `/tmp/opencode/reasoning-ledges` | Directory for the model's durable reasoning-ledger files. The reminder names `<ledgerDir>/<sessionID>.md` so the model saves its checkpoint there BEFORE compacting. |
| `ledgerAutoClear` | `false` | Delete the ledger directory at setup. Off by default — a ledger is deliberately durable across server lifetimes. |
| `registerCompactTool` | `false` | Register the `compact` tool. |
| `enforceGate` | `false` | Enforce the good-time gate in the `compact` tool: seam, ledger and need are re-derived from observable state; specific rejections on failure; fails open if the gate machinery itself throws. |
| `insistTokens` | `256000` | Measured-context level at which the reminder escalates: compaction becomes the default and a deferral must be stated + scheduled. `0` disables escalation. |
| `deferReNudgeTokens` | `48000` | After a nudge, if context climbs this much without a compaction drop, re-surface the nudge once per boundary per phase. `0` disables re-surfacing. |
| `traceFile` | `""` (off) | Append-only trace log for diagnostics. |

Bad or missing values fall back to defaults; the plugin never fails the server
load over an option. `cooldownMs: 0` is accepted and means "no cooldown"
(every boundary crossing nudges). Keep `ledgerDir` OUTSIDE `markerDir`: setup
wipes the whole marker tree recursively, which would take a nested ledger
directory with it.

## The full checkpoint suite

Compaction only stays cheap if the model has somewhere durable to put what it
must not lose. This plugin is the nudge half of a three-part suite; the other
two are OpenCode's own built-ins, left untouched:

- **Boundary nudge (this plugin).** At each token boundary the reminder asks
  the model to decide in one turn whether now is a good time — seam + concrete
  reason, size never a reason — and, when `ledgerDir` is set, to write its
  checkpoint to its reasoning ledger first.
- **`todowrite` + the built-in sidebar todo section.** OpenCode renders the
  `todowrite` tool's state in the sidebar (`opencode.sidebar.todo`). It is off
  by default; enable it with `"experimental": { "todo": true }` in
  `opencode.json`. The todo list is the plan the model works from and the
  anchor a compaction summary must not eat.
- **The durable ledger.** The model's own file under `ledgerDir`, named by the
  reminder. Compaction replaces older conversation with a summary, so anything
  the model must keep has to be on disk BEFORE it compacts.

A TUI "Subagents" tracker (per-session child-session list) is a separate,
optional companion; it is a TUI slot plugin and is deliberately NOT part of this
zero-dependency server plugin. Use the upstream
[`opencode-subagents-sidebar`](https://github.com/germoran1-debug/opencode-subagents-sidebar)
(`opencode plugin add opencode-subagents-sidebar`, then list it in `cli.json`
plugins — it is terminal-only). It lists a session's direct child sessions with
running/done status, opens one on click, and offers a `/subagents` picker;
nothing renders for sessions with no children.

## Development

```sh
npm test        # node --test, no dependencies
```

The boundary state machine is exported (`makeBoundaryTracker`,
`resolveOptions`, `reminderText`) and unit-tested without a server; the gate is
exported (`gate`, `checkSeam`, `checkNeed`, `normalizeMessage`,
`isSelfToolPart`) with its fixtures pinned to captured wire shapes; the setup
loop is tested end-to-end against a fake plugin context. Release history:
[CHANGELOG.md](CHANGELOG.md).

## Contributing

**I built this for myself, not as a product — I am not a coder and I don't know
how to use git.** I wrote it because my own sessions kept losing ground at
compaction boundaries, it works well now, and I think others can benefit. If you
have more experience with OpenCode plugins or context management, I genuinely
invite you: check it out, tell me what's wrong, and help make it better.

The practical bits:

- **Good place to start:** `src/index.js` (the whole plugin — one file, zero
  dependencies), `test/` (the unit tests, run with `npm test`), and
  [CHANGELOG.md](CHANGELOG.md) (the incident history, including the 0.4.1 gate
  bug — a good example of the failure class this plugin is careful about).
- **Ground rules:** public issues and pull requests are welcome. Behavior changes
  come with a test that fails on the old behavior. The plugin never fails a server
  load over an option, and gate enforcement fails open — keep those properties.
- **Where the help is most wanted:** the upgrade path to an upstream step-boundary
  hook ([docs/UPGRADE-PATH.md](docs/UPGRADE-PATH.md)), more wire-shape fixtures,
  and gate predicates that re-derive from observable state.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
# Contributing to mg3-smartcompact

**Start here: I built this for myself, not as a product.** I am not a coder and
I don't know how to use git. I wrote this plugin because my own OpenCode
sessions kept losing ground at compaction boundaries — the model would forget
what it had decided — and it works well now. I open-sourced it because I think
others can benefit. If you have more experience with OpenCode plugins or
context management, I genuinely invite you: check it out, tell me what's wrong,
and help make it better.

## Getting oriented (5 minutes)

1. `README.md` — what it solves: proactive compaction at token boundaries, a
   good-time decision (seam + reason), and a durable checkpoint ledger.
2. `src/index.js` — the whole plugin. One file, zero dependencies.
3. `CHANGELOG.md` — the incident history, including the 0.4.1 gate bug (the
   gate checked a message shape it had never seen; every compact was rejected).
   It is the best example of the failure class this plugin is careful about.
4. `docs/UPGRADE-PATH.md` — where this is headed: an upstream step-boundary
   hook instead of the usage-event loop.

## Building and testing

```sh
npm test        # node --test, no dependencies
```

The boundary state machine is exported (`makeBoundaryTracker`,
`resolveOptions`, `reminderText`) and unit-tested without a server; the gate is
exported (`gate`, `checkSeam`, `checkNeed`, `normalizeMessage`,
`isSelfToolPart`) with fixtures pinned to captured wire shapes; the setup loop
is tested end-to-end against a fake plugin context.

## Ground rules

- **Behavior changes ship with a test that fails on the old behavior.**
- **Never fail a server load over an option.** Bad or missing option values
  fall back to defaults; the plugin must never take a server down.
- **Gate enforcement fails open.** If the gate machinery itself throws, the
  compaction is queued anyway with a loud note. A broken enforcement layer must
  never stall sessions into the hard limit. Keep that property.
- **No self-referential tests.** Fixtures are pinned to captured wire shapes,
  not to assumptions about what the wire looks like (that was the 0.4.1 bug).
- **Docs move with behavior.** A behavior change updates the README and
  CHANGELOG in the same commit.

## Where help is most wanted

- The upgrade path to an upstream step-boundary hook
  ([docs/UPGRADE-PATH.md](docs/UPGRADE-PATH.md)).
- More wire-shape fixtures from live captures (the 0.4.1 lesson: shapes drift).
- Gate predicates that re-derive from observable state — the more of the
  model's self-report the plugin can replace with facts, the better.
- Cross-instance and multi-server deployments: dedup markers, cooldowns,
  re-arm behavior under load.

## Filing an issue

Tell me what you expected, what happened, and the session/config that shows it.
If a nudge or a gate rejection surprised you, the trace file
(`traceFile` option) usually explains why — include it.
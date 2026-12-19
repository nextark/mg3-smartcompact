# Changelog

All notable changes to this plugin. Newest first.

## Unreleased

- README intro: the good-time gate captured live from a real session (clean
  seam, concrete reason, checkpoint on disk before the compaction is queued).
  Docs-only; no behavior change, no version bump.

## 0.4.2 — 2026-12-18

- Strip the one-shot live diagnostic shipped in 0.4.1 (its purpose — capturing
  the real in-flight `execute` part shape — is served). Behavior unchanged.
  57/57 tests.

## 0.4.1 — 2026-12-18 — incident fix: the 0.4.0 gate rejected every compact

0.4.0 shipped with a bug that stopped all model-initiated compactions: the gate
checked the session's message shape by field names it had never actually seen
(`role`/`parts`, from its own unit-test fixture), while the live OpenCode 2.5.0
`ctx.session.context()` returns flat items (`type`/`content`). Every compact
request was rejected with "SEAM: no assistant message" — 78 rejections across 12
sessions — while boundary reminders kept working (they read `tokens`, which is
flat). Sessions grew toward the hard limit.

- `normalizeMessage` accepts all three observed shapes: 2.5.0 flat
  (`type`/`content`), the older nested `{info, parts}`, and the flat test shape.
  Test fixtures are now the captured wire shape from a live diagnostic dump, not
  an assumption — the failure class was a test validating its own fixture.
- Self-part exclusion: a compact call is made mid-turn, so at check time the
  last assistant message already contains its own in-flight part (the `compact`
  tool part, or in Code Mode an `execute` part whose script calls
  `tools.compact(...)`). `isSelfToolPart` excludes exactly that part; any other
  in-flight tool still blocks. Without this the main documented path would
  never pass its own gate.
- Fail-open: if the gate machinery itself throws, the compaction is queued
  anyway with a loud tool-result note and a `GATE MECHANISM FAILED` trace line.
  Normal gate rejections are unchanged. A broken enforcement layer can never
  again stall a fleet into the hard limit.
- Live-verified end-to-end: a real `tools.compact(...)` call through Code Mode
  passed the enforced gate and queued; the captured in-flight part confirmed
  the self-part matcher's target shape.
- 57/57 tests (10 new regression tests, including the exact incident input and
  the self-part exclusion cases).

## 0.4.0 — 2026-12-18 — good-time gate

Operator ruling: compaction is never about size — it is "is this a good time".
A good time needs a **seam** (the turn is closed; no dangling tool result the
next step still needs) and a **reason** (task/milestone finished, decision
settled, new phase starting).

- The boundary reminder's register was rewritten around seam + reason; size is
  never a reason.
- New `compact-gate.mjs` module (`gate`, `checkSeam`, `checkNeed`,
  `normalizeMessage`) with 14 unit tests, validated on a 92-case replay battery
  (winner: 0.929 on the stated-reason relabel).
- New `enforceGate` option: the `compact` tool re-derives seam/ledger/need from
  observable state and returns specific rejections; ledger snapshots per session
  so a ceremonial re-write cannot pass twice.
- 47/47 tests.

## 0.3.x — 2026-12-17 — review fixes, re-surface register, exact callable path

- The compact instruction names the exact callable path (`tools.compact(...)`
  in Code Mode) — models told only to "call the compact tool" were observed
  inventing `compact.compact`.
- Escalation above `insistTokens`; re-surface of unresolved deferrals with a
  register that names them.
- Review fixes: drop-reset refills the re-surface budget; `0` disables honored;
  cooldown no longer swallows a boundary.

## 0.2.x — 2026-12-17 — ledger, boundaries

- The boundary reminder names the durable reasoning ledger file so the
  checkpoint is written before the cut.
- Boundary raised 64K → 128K (fired too often).
- Generalized into this published plugin from the in-tree nudge.

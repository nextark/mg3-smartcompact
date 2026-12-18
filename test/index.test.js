import test from "node:test"
import assert from "node:assert/strict"

import plugin, { resolveOptions, reminderText, ledgerPath, makeBoundaryTracker } from "../src/index.js"

const OPTS = resolveOptions({})

test("plugin shape", () => {
  assert.equal(plugin.id, "mg3.smartcompact")
  assert.equal(typeof plugin.setup, "function")
})

test("resolveOptions: defaults", () => {
  const o = resolveOptions(undefined)
  assert.equal(o.stepTokens, 128000)
  assert.equal(o.cooldownMs, 30 * 60 * 1000)
  assert.equal(o.compactionDrop, 50000)
  assert.equal(o.registerCompactTool, false)
  assert.equal(o.markerDir, "/tmp/opencode/mg3-smartcompact")
  assert.equal(o.ledgerDir, "/tmp/opencode/reasoning-ledges")
  assert.equal(o.ledgerAutoClear, false)
  assert.equal(o.insistTokens, 256000)
  assert.equal(o.deferReNudgeTokens, 48000)
  assert.equal(o.traceFile, "")
})

test("resolveOptions: overrides and garbage rejection", () => {
  const o = resolveOptions({
    stepTokens: 64000,
    cooldownMs: 60000,
    compactionDrop: 10000,
    registerCompactTool: true,
    traceFile: "/tmp/x.log",
    markerDir: "/tmp/m",
    ledgerDir: "/tmp/ledgers",
    ledgerAutoClear: true,
  })
  assert.equal(o.stepTokens, 64000)
  assert.equal(o.cooldownMs, 60000)
  assert.equal(o.compactionDrop, 10000)
  assert.equal(o.registerCompactTool, true)
  assert.equal(o.traceFile, "/tmp/x.log")
  assert.equal(o.markerDir, "/tmp/m")
  assert.equal(o.ledgerDir, "/tmp/ledgers")
  assert.equal(o.ledgerAutoClear, true)

  const bad = resolveOptions({ stepTokens: -5, cooldownMs: "x", registerCompactTool: "yes" })
  assert.equal(bad.stepTokens, 128000)
  assert.equal(bad.cooldownMs, 30 * 60 * 1000)
  assert.equal(bad.registerCompactTool, false)
  // Garbage ledgerDir / ledgerAutoClear fall back to defaults.
  assert.equal(bad.ledgerDir, "/tmp/opencode/reasoning-ledges")
  assert.equal(bad.ledgerAutoClear, false)

  // 0 is a legitimate "no cooldown" value, not junk.
  assert.equal(resolveOptions({ cooldownMs: 0 }).cooldownMs, 0)
  assert.equal(resolveOptions({ cooldownMs: -1 }).cooldownMs, 30 * 60 * 1000)

  // 0 is also the documented "disable" value for the two escalation options —
  // rejecting it would silently re-enable the feature the operator turned off
  // (text/behavior out of sync: the README promises "0 disables").
  assert.equal(resolveOptions({ insistTokens: 0 }).insistTokens, 0)
  assert.equal(resolveOptions({ deferReNudgeTokens: 0 }).deferReNudgeTokens, 0)
  assert.equal(resolveOptions({ insistTokens: -1 }).insistTokens, 256000)
  assert.equal(resolveOptions({ deferReNudgeTokens: -1 }).deferReNudgeTokens, 48000)
})

test("ledgerPath: names the session ledger, tolerant of trailing slashes", () => {
  assert.equal(ledgerPath({ ledgerDir: "/tmp/ledgers" }, "ses_abc"), "/tmp/ledgers/ses_abc.md")
  assert.equal(ledgerPath({ ledgerDir: "/tmp/ledgers/" }, "ses_abc"), "/tmp/ledgers/ses_abc.md")
  assert.equal(ledgerPath({ ledgerDir: "" }, "ses_abc"), "")
  assert.equal(ledgerPath({ ledgerDir: "/tmp/ledgers" }, ""), "")
  assert.equal(ledgerPath({}, "ses_abc"), "")
})

test("reminderText: names the ledger when configured, generic wording otherwise", () => {
  const withLedger = reminderText(128113, 128, "/tmp/ledgers/ses_abc.md")
  assert.match(withLedger, /128113 tokens/)
  assert.match(withLedger, /128K boundary/)
  // 0.4.0 good-time framing: seam + reason, size is never a reason.
  assert.match(withLedger, /good\s+time/i)
  assert.match(withLedger, /Size is NEVER a reason/)
  assert.match(withLedger, /mg3-smartcompact/)
  assert.match(withLedger, /reasoning ledger \(\/tmp\/ledgers\/ses_abc\.md\)/)

  const generic = reminderText(128113, 128)
  assert.match(generic, /Save any checkpoint state your workflow needs/)
  assert.doesNotMatch(generic, /reasoning ledger/)

  // The ledger variant must NOT carry the generic save wording.
  assert.doesNotMatch(withLedger, /Save any checkpoint state/)
})

test("reminderText: escalates above the insist line — compaction is the DEFAULT", () => {
  const escalated = reminderText(300000, 256, "/tmp/ledgers/ses_abc.md", 256000)
  assert.match(escalated, /compaction is the DEFAULT/)
  assert.match(escalated, /GENUINELY helps/)
  assert.match(escalated, /not a decision/) // a silent "not now" is not a decision
  assert.match(escalated, /reasoning ledger/)

  // Below the insist line, the good-time check is used (not the escalated default).
  const gentle = reminderText(200000, 128, "", 256000)
  assert.match(gentle, /good\s+time/i)
  assert.doesNotMatch(gentle, /compaction is the DEFAULT/)

  // insistTokens=0 disables escalation entirely.
  const disabled = reminderText(300000, 256, "", 0)
  assert.match(disabled, /good\s+time/i)
  assert.doesNotMatch(disabled, /compaction is the DEFAULT/)
})

test("reminderText: names the EXACT callable path, not a guessable one", () => {
  // Failure mode (observed 2026-12-17): a model told only to "call the compact
  // tool" invented `compact.compact` in Code Mode and errored. Every register
  // must name the real path — tools.compact(...) — so no guess is needed.
  const gentle = reminderText(128113, 128, "/tmp/ledgers/ses_abc.md", 256000)
  assert.match(gentle, /tools\.compact\(\.\.\.\)/)
  assert.match(gentle, /\/compact/)

  const escalated = reminderText(300000, 256, "", 256000)
  assert.match(escalated, /tools\.compact\(\.\.\.\)/)
  assert.match(escalated, /\/compact/)

  // Neither register may fall back to the bare "compact tool" phrasing.
  assert.doesNotMatch(gentle, /the compact tool/)
  assert.doesNotMatch(escalated, /the compact tool/)
})

test("reminderText: the escalated wording demands a stated reason + revisit point", () => {
  const t = reminderText(300000, 256, "", 256000)
  assert.match(t, /name the reason/)
  assert.match(t, /re-decide/)
  assert.match(t, /do not let it evaporate/)
})

test("reminderText: the re-surface register names the unresolved deferral, not a fresh reminder", () => {
  // Failure mode (observed 2026-12-17): a re-surface carrying the generic wording
  // reads as a new standing order, and the model compacts on the next opportunity
  // instead of re-deciding. The re-surface register must say the nudge was already
  // given and declined, and that context grew past it.
  const t = reminderText(180000, 128, "/tmp/ledgers/ses_abc.md", 256000, {
    boundary: 128000,
    nudgeMeasured: 129794,
    growth: 50206,
  })
  assert.match(t, /RE-SURFACE/)
  assert.match(t, /already nudged at the 128K boundary/)
  assert.match(t, /did not compact/)
  assert.match(t, /grown by 50K tokens to 180000/)
  assert.match(t, /re-decision, not a new reminder/)
  assert.match(t, /not a decision/)
  // It must name the exact callable path (the 0.3.1 rule applies to every register).
  assert.match(t, /tools\.compact\(\.\.\.\)/)
  assert.match(t, /\/compact/)
  assert.match(t, /reasoning ledger \(\/tmp\/ledgers\/ses_abc\.md\)/)
  // It must NOT be the generic reminder wording.
  assert.doesNotMatch(t, /not an order/)
  assert.doesNotMatch(t, /crossed the 128K boundary/)
})

test("reminderText: the re-surface register works without a ledger too", () => {
  const t = reminderText(180000, 128, "", 256000, { boundary: 128000, nudgeMeasured: 129794, growth: 50206 })
  assert.match(t, /RE-SURFACE/)
  assert.match(t, /Save any checkpoint state your workflow needs/)
  assert.doesNotMatch(t, /reasoning ledger/)
})

test("reminderText: resurface=null keeps the existing registers unchanged", () => {
  // Backward compatibility: the 4-arg call (no resurface) must produce the same
  // gentle/escalated text as before.
  const gentle = reminderText(128113, 128, "", 256000)
  assert.match(gentle, /good\s+time/i)
  assert.doesNotMatch(gentle, /RE-SURFACE/)
  const escalated = reminderText(300000, 256, "", 256000)
  assert.match(escalated, /compaction is the DEFAULT/)
  assert.doesNotMatch(escalated, /RE-SURFACE/)
})

test("tracker: fires once per boundary", () => {
  const tr = makeBoundaryTracker(OPTS)
  const a = tr.decide({ sessionID: "s1", measured: 1000 })
  assert.equal(a.action, "skip") // below the first boundary
  const b = tr.decide({ sessionID: "s1", measured: 128113 })
  assert.equal(b.action, "inject")
  assert.equal(b.boundary, 128000)
  const c = tr.decide({ sessionID: "s1", measured: 130000 })
  assert.equal(c.action, "skip") // same boundary, no re-fire
})

test("tracker: cooldown suppresses a boundary but does NOT consume it", () => {
  let now = 1_000_000
  const tr = makeBoundaryTracker({ ...OPTS, cooldownMs: 60_000 }, () => now)
  assert.equal(tr.decide({ sessionID: "s", measured: 128113 }).action, "inject")
  now += 10_000 // still inside cooldown
  const skip = tr.decide({ sessionID: "s", measured: 256500 })
  assert.equal(skip.action, "skip")
  assert.equal(skip.reason, "cooldown")
  assert.equal(skip.boundary, 256000) // the suppressed boundary is reported ...
  // ... but NOT consumed: `reminded` must stay at 128000 so the 256K boundary can
  // still be delivered once the cooldown elapses. (Advancing the counter here would
  // swallow the boundary forever — a session could sit past the insist line with no
  // insist nudge, observed failure shape 2026-12-17.)
  now += 60_000 // cooldown elapsed
  const delivered = tr.decide({ sessionID: "s", measured: 257000 })
  assert.equal(delivered.action, "inject") // the suppressed 256K boundary fires now
  assert.equal(delivered.boundary, 256000)
  // And the boundary after it behaves normally: 384500 is in the 384K band, a
  // NEW boundary, but cooldown applies again (the 256K delivery just reset
  // lastNudge, so this is within the 60s cooldown).
  const next = tr.decide({ sessionID: "s", measured: 384500 })
  assert.equal(next.action, "skip")
  assert.equal(next.reason, "cooldown")
})

test("tracker: compaction drop resets state so the next phase fires again", () => {
  const tr = makeBoundaryTracker(OPTS)
  assert.equal(tr.decide({ sessionID: "s", measured: 260000 }).action, "inject") // 256K boundary
  const after = tr.decide({ sessionID: "s", measured: 40000 }) // compaction happened
  assert.equal(after.action, "skip") // 40K is below any boundary
  const regrow = tr.decide({ sessionID: "s", measured: 128500 })
  assert.equal(regrow.action, "inject") // re-armed: the 128K boundary fires again
})

test("tracker: small drops do not reset; only compaction-sized drops do", () => {
  const tr = makeBoundaryTracker(OPTS)
  tr.decide({ sessionID: "s", measured: 128113 }) // reminded at 128K
  const small = tr.decide({ sessionID: "s", measured: 126000 }) // -2.1K: not a compaction
  assert.equal(small.action, "skip")
  assert.equal(small.reason, "boundary already handled")
})

test("tracker: per-session isolation", () => {
  const tr = makeBoundaryTracker(OPTS)
  assert.equal(tr.decide({ sessionID: "a", measured: 128113 }).action, "inject")
  assert.equal(tr.decide({ sessionID: "b", measured: 128113 }).action, "inject")
})

test("tracker: a compaction drop is reported via the compacted flag", () => {
  const tr = makeBoundaryTracker(OPTS)
  assert.equal(tr.decide({ sessionID: "s", measured: 260000 }).compacted, false)
  // A sharp drop reports compacted=true (even when the verdict is skip).
  assert.equal(tr.decide({ sessionID: "s", measured: 40000 }).compacted, true)
  // No drop on the next reading.
  assert.equal(tr.decide({ sessionID: "s", measured: 41000 }).compacted, false)
})

test("tracker: garbage measurements are ignored", () => {
  const tr = makeBoundaryTracker(OPTS)
  assert.equal(tr.decide({ sessionID: "", measured: 128113 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: 0 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: -1 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: NaN }).action, "skip")
})

test("tracker: a deferral that keeps growing is re-surfaced once", () => {
  const tr = makeBoundaryTracker({ ...OPTS, cooldownMs: 0, deferReNudgeTokens: 48000 })
  // Nudge at the 128K boundary.
  assert.equal(tr.decide({ sessionID: "s", measured: 128113 }).action, "inject")
  // Same boundary, small growth: no re-surface yet (below the 48K threshold).
  assert.equal(tr.decide({ sessionID: "s", measured: 140000 }).action, "skip")
  // Growth past 48K without a compaction drop: re-surface ONCE.
  const rs = tr.decide({ sessionID: "s", measured: 180000 })
  assert.equal(rs.action, "inject")
  assert.equal(rs.reason, "defer-re-surface")
  assert.equal(rs.resurface, true)
  // The re-surface verdict carries the growth context the re-surface register needs.
  assert.equal(rs.nudgeMeasured, 128113)
  assert.equal(rs.growth, 180000 - 128113)
  // Re-surfacing again for the same boundary does not repeat.
  assert.equal(tr.decide({ sessionID: "s", measured: 240000 }).action, "skip")
})

test("tracker: a compaction drop refills the re-surface budget (fresh phase)", () => {
  const tr = makeBoundaryTracker({ ...OPTS, cooldownMs: 0, deferReNudgeTokens: 48000 })
  // Nudge at the 128K boundary, then a deferral that keeps growing: re-surface
  // ONCE.
  assert.equal(tr.decide({ sessionID: "s", measured: 128113 }).action, "inject")
  const rs = tr.decide({ sessionID: "s", measured: 180000 })
  assert.equal(rs.action, "inject")
  assert.equal(rs.reason, "defer-re-surface")
  // A compaction-sized drop resets everything, INCLUDING the re-surface
  // budget: the compaction resolves the outstanding deferral, so the fresh
  // phase must be able to re-surface the same boundary number again.
  // (If the budget leaked across the drop, the fresh-phase re-surface below
  // would be suppressed as "boundary already handled" — the same oversight
  // shape as F2: state the docs/tests claim is cleared is not.)
  tr.decide({ sessionID: "s", measured: 40000 })
  // Fresh growth phase: the boundary fires again ...
  assert.equal(tr.decide({ sessionID: "s", measured: 128500 }).action, "inject")
  // ... and the refilled budget re-surfaces it again when the deferral grows.
  const rs2 = tr.decide({ sessionID: "s", measured: 180000 })
  assert.equal(rs2.action, "inject")
  assert.equal(rs2.reason, "defer-re-surface")
  // And the refilled budget is still once-per-boundary within the fresh phase.
  assert.equal(tr.decide({ sessionID: "s", measured: 200000 }).action, "skip")
})

test("tracker: deferReNudgeTokens=0 disables re-surfacing", () => {
  const tr = makeBoundaryTracker({ ...OPTS, cooldownMs: 0, deferReNudgeTokens: 0 })
  assert.equal(tr.decide({ sessionID: "s", measured: 128113 }).action, "inject")
  // Growth WITHIN the same 128K boundary (up to the next one at 256K): with
  // re-surfacing disabled, nothing fires until a new boundary is crossed.
  assert.equal(tr.decide({ sessionID: "s", measured: 200000 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: 250000 }).action, "skip")
  // Crossing into the 256K boundary fires normally.
  assert.equal(tr.decide({ sessionID: "s", measured: 260000 }).action, "inject")
})
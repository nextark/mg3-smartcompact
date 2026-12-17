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
  assert.match(withLedger, /not an order/)
  assert.match(withLedger, /mg3-smartcompact/)
  assert.match(withLedger, /reasoning ledger \(\/tmp\/ledgers\/ses_abc\.md\)/)

  const generic = reminderText(128113, 128)
  assert.match(generic, /save any checkpoint state your workflow needs/)
  assert.doesNotMatch(generic, /reasoning ledger/)

  // The ledger variant must NOT carry the generic save wording.
  assert.doesNotMatch(withLedger, /save any checkpoint state/)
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

test("tracker: cooldown suppresses rapid boundaries but advances the counter", () => {
  let now = 1_000_000
  const tr = makeBoundaryTracker({ ...OPTS, cooldownMs: 60_000 }, () => now)
  assert.equal(tr.decide({ sessionID: "s", measured: 128113 }).action, "inject")
  now += 10_000 // still inside cooldown
  const skip = tr.decide({ sessionID: "s", measured: 256500 })
  assert.equal(skip.action, "skip")
  assert.equal(skip.reason, "cooldown")
  assert.equal(skip.boundary, 256000) // counter advanced past the suppressed boundary
  now += 60_000 // cooldown elapsed
  const next = tr.decide({ sessionID: "s", measured: 384500 })
  assert.equal(next.action, "inject") // next boundary after cooldown fires
  assert.equal(next.boundary, 384000)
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

test("tracker: garbage measurements are ignored", () => {
  const tr = makeBoundaryTracker(OPTS)
  assert.equal(tr.decide({ sessionID: "", measured: 128113 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: 0 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: -1 }).action, "skip")
  assert.equal(tr.decide({ sessionID: "s", measured: NaN }).action, "skip")
})
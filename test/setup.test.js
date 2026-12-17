import test from "node:test"
import assert from "node:assert/strict"

import plugin from "../src/index.js"

/**
 * End-to-end setup() test against a fake plugin context: the event loop, the
 * context read, the marker dedup and the synthetic injection are exercised
 * together, with the marker tree in a temp directory.
 *
 * The fake event stream is a push queue: events are pushed after setup
 * subscribes, and the iterator wakes on push or abort.
 */

function fakeCtx(options = {}) {
  const state = {
    queue: [],
    waiters: [],
    contexts: new Map(),
    synthetics: [],
    compacts: [],
    tools: [],
    aborted: false,
  }
  const controller = { signal: null }

  const push = (event) => {
    state.queue.push(event)
    const w = state.waiters.shift()
    if (w) w({ done: false, value: event })
  }

  const ctx = {
    options,
    event: {
      subscribe({ types, signal }) {
        assert.ok(types.includes("session.usage.updated"))
        controller.signal = signal
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (state.queue.length > 0) {
                  return Promise.resolve({ done: false, value: state.queue.shift() })
                }
                if (state.aborted) return Promise.resolve({ done: true })
                return new Promise((resolve) => {
                  state.waiters.push(resolve)
                  signal?.addEventListener(
                    "abort",
                    () => {
                      state.aborted = true
                      resolve({ done: true })
                    },
                    { once: true },
                  )
                })
              },
            }
          },
        }
      },
    },
    session: {
      context: async ({ sessionID }) => state.contexts.get(sessionID) ?? [],
      synthetic: async ({ sessionID, text }) => {
        state.synthetics.push({ sessionID, text })
        return { id: `msg_synth_${state.synthetics.length}` }
      },
      compact: async (input) => {
        state.compacts.push(input)
        return { id: `msg_compact_${state.compacts.length}` }
      },
    },
    tool: {
      transform: async (cb) => {
        const editor = {
          add: (tool) => state.tools.push(tool),
          update: () => {},
          remove: () => {},
          list: () => [],
          get: () => undefined,
          namespace: () => {},
        }
        cb(editor)
        return { dispose: async () => {} }
      },
    },
  }
  return { ctx, state, push }
}

async function tick(ms = 40) {
  await new Promise((r) => setTimeout(r, ms))
}

async function withTempDir(t, fn) {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "mg3-sc-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return fn(dir, join)
}

test("setup: injects one reminder per boundary, markers on disk", async (t) => {
  await withTempDir(t, async (markerDir, join) => {
    const { ctx, state, push } = fakeCtx({ markerDir, stepTokens: 128000, cooldownMs: 0 })
    state.contexts.set("ses_a", [{ tokens: { input: 128113 } }])
    state.contexts.set("ses_b", [{ tokens: { input: 260000 } }])

    const cleanup = await plugin.setup(ctx)
    await tick()
    push({ data: { sessionID: "ses_a" } })
    push({ data: { sessionID: "ses_b" } })
    await tick()

    assert.equal(state.synthetics.length, 2)
    assert.match(state.synthetics[0].text, /128113 tokens/)
    assert.match(state.synthetics[0].text, /128K boundary/)
    assert.match(state.synthetics[1].text, /260000 tokens/)
    assert.match(state.synthetics[1].text, /256K boundary/)

    const { readdirSync } = await import("node:fs")
    assert.ok(readdirSync(join(markerDir, "ses_a")).some((f) => f === "128000.marker"))
    assert.ok(readdirSync(join(markerDir, "ses_b")).some((f) => f === "256000.marker"))

    await cleanup()
    await tick()
    assert.ok(state.aborted)
  })
})

test("setup: stale markers from a previous lifetime are wiped, then injection proceeds", async (t) => {
  await withTempDir(t, async (markerDir, join) => {
    const { mkdirSync, writeFileSync } = await import("node:fs")
    // A previous server lifetime claimed this boundary.
    mkdirSync(join(markerDir, "ses_x"), { recursive: true })
    writeFileSync(join(markerDir, "ses_x", "128000.marker"), "123")

    const { ctx, state, push } = fakeCtx({ markerDir, stepTokens: 128000, cooldownMs: 0 })
    state.contexts.set("ses_x", [{ tokens: { input: 128113 } }])

    await plugin.setup(ctx) // setup wipes the stale tree
    push({ data: { sessionID: "ses_x" } })
    await tick()

    assert.equal(state.synthetics.length, 1)
    assert.match(state.synthetics[0].text, /128K boundary/)
  })
})

test("setup: a claimed marker within this lifetime suppresses injection", async (t) => {
  await withTempDir(t, async (markerDir, join) => {
    const { mkdirSync, writeFileSync } = await import("node:fs")
    const { ctx, state, push } = fakeCtx({ markerDir, stepTokens: 128000, cooldownMs: 0 })
    state.contexts.set("ses_y", [{ tokens: { input: 128113 } }])

    await plugin.setup(ctx)
    // "Another instance" claims the boundary between setup and the event.
    mkdirSync(join(markerDir, "ses_y"), { recursive: true })
    writeFileSync(join(markerDir, "ses_y", "128000.marker"), "123")
    push({ data: { sessionID: "ses_y" } })
    await tick()

    assert.equal(state.synthetics.length, 0)
  })
})

test("setup: compaction drop re-arms the session", async (t) => {
  await withTempDir(t, async (markerDir) => {
    const { ctx, state, push } = fakeCtx({
      markerDir,
      stepTokens: 128000,
      cooldownMs: 0,
      compactionDrop: 50000,
    })
    let measured = 260000
    ctx.session.context = async () => [{ tokens: { input: measured } }]

    await plugin.setup(ctx)
    push({ data: { sessionID: "ses_c" } }) // 260K -> inject at 256K
    await tick()
    measured = 40000 // a compaction ran
    push({ data: { sessionID: "ses_c" } }) // reset, below any boundary
    await tick()
    measured = 128500 // fresh growth phase
    push({ data: { sessionID: "ses_c" } }) // 128K boundary fires again
    await tick()

    assert.equal(state.synthetics.length, 2)
    assert.match(state.synthetics[0].text, /256K boundary/)
    assert.match(state.synthetics[1].text, /128K boundary/)
  })
})

test("setup: a boundary crossed during cooldown is delivered after the cooldown (E2E)", async (t) => {
  // F2 end-to-end (observed failure shape 2026-12-17): a boundary crossed while the
  // session is inside its cooldown was consumed (`reminded` advanced) without a nudge,
  // and was NEVER delivered afterwards — a session could sit past the insist line with
  // no insist nudge at all. Through the REAL plugin loop: the suppressed boundary must
  // still inject once the cooldown elapses.
  await withTempDir(t, async (markerDir) => {
    const { ctx, state, push } = fakeCtx({
      markerDir,
      stepTokens: 128000,
      cooldownMs: 300, // 300ms: long enough to suppress, short enough to test
      insistTokens: 256000,
    })
    let measured = 129000
    ctx.session.context = async () => [{ tokens: { input: measured } }]

    await plugin.setup(ctx)
    push({ data: { sessionID: "ses_cd" } }) // nudge at 128K (starts the cooldown)
    await tick()
    assert.equal(state.synthetics.length, 1)

    measured = 257000 // cross the 256K boundary INSIDE the cooldown
    push({ data: { sessionID: "ses_cd" } })
    await tick()
    assert.equal(state.synthetics.length, 1, "boundary inside cooldown must not inject")

    await new Promise((r) => setTimeout(r, 350)) // cooldown elapses
    push({ data: { sessionID: "ses_cd" } }) // still in the 256K band
    await tick()
    assert.equal(state.synthetics.length, 2, "the suppressed boundary must be delivered after cooldown")
    assert.match(state.synthetics[1].text, /256K boundary/)
    assert.match(state.synthetics[1].text, /compaction is the DEFAULT/, "delivered register must be the insist register")
    // And the marker for it exists (dedup still works for a late-delivered boundary).
    const { readdirSync } = await import("node:fs")
    assert.ok(readdirSync(markerDir + "/ses_cd").includes("256000.marker"))
  })
})

test("setup: registerCompactTool adds the compact tool routing to session.compact", async (t) => {
  await withTempDir(t, async (markerDir) => {
    const { ctx, state } = fakeCtx({ markerDir, registerCompactTool: true })
    await plugin.setup(ctx)

    assert.equal(state.tools.length, 1)
    const tool = state.tools[0]
    assert.equal(tool.name, "compact")
    assert.match(tool.description, /GOOD CHECKPOINT/)

    const result = await tool.execute({ delivery: "queue" }, { sessionID: "ses_t" })
    assert.equal(state.compacts.length, 1)
    assert.equal(state.compacts[0].sessionID, "ses_t")
    assert.equal(state.compacts[0].delivery, "queue")
    assert.match(result.content, /compaction queued/)

    const noSession = await tool.execute({}, {})
    assert.match(noSession.content, /no session ID/)
  })
})

test("setup: no tool registered by default", async (t) => {
  await withTempDir(t, async (markerDir) => {
    const { ctx, state } = fakeCtx({ markerDir })
    await plugin.setup(ctx)
    assert.equal(state.tools.length, 0)
  })
})

test("setup: reminder names the configured ledger path for the session", async (t) => {
  await withTempDir(t, async (markerDir, join) => {
    const ledgerDir = join(markerDir, "ledgers")
    const { ctx, state, push } = fakeCtx({
      markerDir,
      stepTokens: 128000,
      cooldownMs: 0,
      ledgerDir,
    })
    state.contexts.set("ses_ledger", [{ tokens: { input: 128113 } }])

    await plugin.setup(ctx)
    push({ data: { sessionID: "ses_ledger" } })
    await tick()

    assert.equal(state.synthetics.length, 1)
    const expected = `${ledgerDir}/ses_ledger.md`
    assert.match(state.synthetics[0].text, new RegExp(`reasoning ledger \\(${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`))
  })
})

test("setup: a deferral that keeps growing is re-surfaced once (end-to-end)", async (t) => {
  await withTempDir(t, async (markerDir, join) => {
    const { ctx, state, push } = fakeCtx({
      markerDir,
      stepTokens: 128000,
      cooldownMs: 0,
      deferReNudgeTokens: 48000,
    })
    let measured = 128113
    ctx.session.context = async () => [{ tokens: { input: measured } }]

    await plugin.setup(ctx)
    push({ data: { sessionID: "ses_defer" } }) // nudge at 128K
    await tick()
    assert.equal(state.synthetics.length, 1)

    // The model defers and keeps growing, but never crosses a new boundary.
    measured = 140000
    push({ data: { sessionID: "ses_defer" } })
    await tick()
    assert.equal(state.synthetics.length, 1, "small growth must not re-surface")

    measured = 180000 // +52K past the nudge point, same boundary
    push({ data: { sessionID: "ses_defer" } })
    await tick()
    assert.equal(state.synthetics.length, 2, "growth past the threshold re-surfaces")
    // The re-surface text is the RE-SURFACE register: it names the unresolved
    // deferral and the growth, not a fresh generic reminder (observed failure
    // mode 2026-12-17: generic wording read as a new standing order).
    assert.match(state.synthetics[1].text, /RE-SURFACE/)
    assert.match(state.synthetics[1].text, /already nudged at the 128K boundary/)
    assert.match(state.synthetics[1].text, /grown by 52K tokens to 180000/)
    assert.doesNotMatch(state.synthetics[1].text, /not an order/)

    // The re-surface marker exists and is distinct from the boundary marker.
    const { readdirSync } = await import("node:fs")
    const files = readdirSync(join(markerDir, "ses_defer"))
    assert.ok(files.includes("128000.marker"), "boundary marker present")
    assert.ok(files.includes("128000.resurface"), "re-surface marker present")

    // Growing further does NOT re-surface again for the same boundary.
    measured = 240000
    push({ data: { sessionID: "ses_defer" } })
    await tick()
    assert.equal(state.synthetics.length, 2, "re-surface happens at most once per boundary")
  })
})

test("setup: a compaction-sized drop ends the re-surface cycle (fresh phase)", async (t) => {
  await withTempDir(t, async (markerDir) => {
    const { ctx, state, push } = fakeCtx({
      markerDir,
      stepTokens: 128000,
      cooldownMs: 0,
      deferReNudgeTokens: 48000,
    })
    let measured = 128113
    ctx.session.context = async () => [{ tokens: { input: measured } }]

    await plugin.setup(ctx)
    push({ data: { sessionID: "ses_c2" } }) // nudge at 128K
    await tick()
    measured = 40000 // compaction ran
    push({ data: { sessionID: "ses_c2" } })
    await tick()
    assert.equal(state.synthetics.length, 1, "a compaction drop does not re-surface")
    measured = 128500 // fresh growth phase
    push({ data: { sessionID: "ses_c2" } })
    await tick()
    assert.equal(state.synthetics.length, 2, "the fresh phase nudges again")
  })
})

test("setup: above the insist line the reminder escalates (end-to-end)", async (t) => {
  await withTempDir(t, async (markerDir) => {
    const { ctx, state, push } = fakeCtx({
      markerDir,
      stepTokens: 128000,
      cooldownMs: 0,
      insistTokens: 256000,
    })
    ctx.session.context = async () => [{ tokens: { input: 300000 } }]

    await plugin.setup(ctx)
    push({ data: { sessionID: "ses_big" } }) // 300K -> 256K boundary, above insist
    await tick()

    assert.equal(state.synthetics.length, 1)
    assert.match(state.synthetics[0].text, /compaction is the DEFAULT/)
    assert.match(state.synthetics[0].text, /not a decision/)
  })
})

test("setup: ledgerAutoClear wipes a previous ledger tree at setup", async (t) => {
  await withTempDir(t, async (root, join) => {
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs")
    // The ledger dir must be a SIBLING of the marker dir, not a child: setup
    // wipes the whole markerDir (recursive), which would take a nested ledger
    // tree with it. In production these are separate paths.
    const markerDir = join(root, "markers")
    const ledgerDir = join(root, "ledgers")

    const seed = () => {
      mkdirSync(ledgerDir, { recursive: true })
      writeFileSync(join(ledgerDir, "ses_old.md"), "stale checkpoint from a previous lifetime")
    }

    // autoClear=false (default): the ledger survives setup.
    seed()
    const kept = fakeCtx({ markerDir, ledgerDir })
    await plugin.setup(kept.ctx)
    assert.ok(existsSync(join(ledgerDir, "ses_old.md")), "ledger must survive by default")

    // autoClear=true: setup wipes it.
    seed()
    const wiped = fakeCtx({ markerDir, ledgerDir, ledgerAutoClear: true })
    await plugin.setup(wiped.ctx)
    assert.ok(!existsSync(join(ledgerDir, "ses_old.md")), "ledgerAutoClear must wipe the tree")
  })
})
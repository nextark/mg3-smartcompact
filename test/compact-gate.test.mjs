import { test } from "node:test"
import assert from "node:assert"
import { checkSeam, checkLedger, checkNeed, gate, normalizeMessage } from "../src/compact-gate.mjs"

const asst = (parts) => ({ role: "assistant", parts })
const user = (text) => ({ role: "user", parts: [{ type: "text", text }] })
const doneTool = (id) => ({ type: "tool", callId: id, state: { status: "completed" } })
const pendingTool = (id) => ({ type: "tool", callId: id, state: { status: "pending" } })
const textPart = (t) => ({ type: "text", text: t })

// REAL runtime shape, CAPTURED empirically 2026-12-18 from the live server's
// ctx.session.context() return value (a one-time diagnostic dump; see
// /tmp/opencode/gate-shape-dump2.json at capture time):
//   message: { id, type: "assistant"|"user"|"compaction"|"idle", time, agent,
//              model, content: [...], tokens: {input, output, ...}, ... }
//   tool part: { type: "tool", id: "call_...", name, executed,
//                state: { status: "pending"|"running"|"completed"|"error",
//                         input, content, metadata } }
// Note: `type`, not `role`; `content`, not `parts`. The 0.4.0 gate assumed
// {role, parts} and its unit test fed that fabrication in — so the LIVE gate
// rejected every compact with "SEAM: no assistant message" (78 rejections /
// 12 sessions). These fixtures are the captured wire shape, not an assumption.
const realAsst = (content) => ({ id: "msg_1", type: "assistant", time: { created: 1 }, content })
const realUser = (text) => ({ id: "msg_0", type: "user", time: { created: 0 }, text })
const realDoneTool = (id, name = "shell") => ({
  type: "tool", id, name, executed: true, state: { status: "completed", input: {}, content: [], metadata: {} },
})
const realPendingTool = (id, name = "shell", status = "running") => ({
  type: "tool", id, name, executed: false, state: { status, input: {}, content: [], metadata: {} },
})
// Older builds / the HTTP client SDK shape (client.session.messages):
// { info: { role, ... }, parts: [...] } — normalizeMessage accepts it too.
const sdkAsst = (parts) => ({ info: { id: "m1", role: "assistant", tokens: { input: 1000 } }, parts })

test("SEAM: dangling tool result blocks", () => {
  const r = checkSeam([user("go"), asst([pendingTool("c1")])])
  assert.equal(r.seam, false)
  assert.match(r.reason, /dangling tool/)
})

test("SEAM: all tools completed opens the seam", () => {
  const r = checkSeam([asst([doneTool("c1"), textPart("done")])])
  assert.equal(r.seam, true)
})

test("LEDGER: empty ledger blocks", () => {
  const r = checkLedger("", null)
  assert.equal(r.ledger, false)
  assert.match(r.reason, /empty/)
})

test("LEDGER: ceremonial write with no next-action blocks", () => {
  const r = checkLedger("compacting now", null)
  assert.equal(r.ledger, false)
  assert.match(r.reason, /next-action/)
})

test("LEDGER: real checkpoint with next-action passes", () => {
  const r = checkLedger("## checkpoint\nfixed F2\nnext: run the battery", "OLD")
  assert.equal(r.ledger, true)
})

test("LEDGER: unchanged since last compact blocks (touch does not pass)", () => {
  const content = "## checkpoint\nnext: run battery"
  const r = checkLedger(content, content)
  assert.equal(r.ledger, false)
  assert.match(r.reason, /unchanged/)
})

test("NEED: size-only reason is rejected", () => {
  const r = checkNeed("context is very large")
  assert.equal(r.need, false)
  assert.match(r.reason, /size is never a reason/)
})

test("NEED: 'feels big' is rejected", () => {
  assert.equal(checkNeed("it feels big").need, false)
})

test("NEED: concrete need passes", () => {
  const r = checkNeed("the audit task is complete and the decision is settled")
  assert.equal(r.need, true)
  assert.equal(r.concrete, true)
})

test("NEED: empty reason blocks", () => {
  assert.equal(checkNeed("").need, false)
})

test("gate: open seam -> NO_COMPACT with SEAM rejection", () => {
  const r = gate({ messages: [asst([pendingTool("c1")])], ledgerContent: "x next: y", lastSnapshot: null, need: "task done" })
  assert.equal(r.decision, "NO_COMPACT")
  assert.ok(r.rejections.some((x) => x.startsWith("SEAM:")))
})

test("gate: size-only need -> NO_COMPACT even with good seam+ledger", () => {
  const r = gate({ messages: [asst([doneTool("c1")])], ledgerContent: "x next: y", lastSnapshot: null, need: "context is large" })
  assert.equal(r.decision, "NO_COMPACT")
  assert.ok(r.rejections.some((x) => x.startsWith("NEED:")))
})

test("gate: seam + ledger + concrete need -> COMPACT", () => {
  const r = gate({ messages: [asst([doneTool("c1")])], ledgerContent: "checkpoint done next: run battery", lastSnapshot: "OLD", need: "the audit task is complete" })
  assert.equal(r.decision, "COMPACT")
  assert.equal(r.rejections.length, 0)
})

test("gate: stale ledger is a write-first instruction, not a hard block when seam+need hold", () => {
  // ledger unchanged since last compact -> LEDGER rejection present, but decision is
  // COMPACT only if seam+need hold; the rejection tells the model to write first.
  const content = "old content next: y"
  const r = gate({ messages: [asst([doneTool("c1")])], ledgerContent: content, lastSnapshot: content, need: "task complete" })
  assert.ok(r.rejections.some((x) => x.startsWith("LEDGER:")))
})

// --- REAL runtime shape regression (2026-12-18 "compactions stopped firing") ---

test("REAL captured shape: assistant is seen (the incident bug)", () => {
  // Before the fix, checkSeam read m.role — undefined on the real shape — and
  // returned "no assistant message" for EVERY session. This is the exact
  // rejection that stalled all model-initiated compactions.
  const r = checkSeam([realUser("go"), realAsst([realDoneTool("call_1")])])
  assert.equal(r.seam, true)
  assert.doesNotMatch(r.reason, /no assistant message/)
})

test("REAL captured shape: completed tool in content opens the seam", () => {
  const r = checkSeam([realAsst([realDoneTool("call_1"), { type: "text", text: "done" }])])
  assert.equal(r.seam, true)
})

test("REAL captured shape: running tool in content is a dangling result", () => {
  const r = checkSeam([realAsst([realPendingTool("call_7", "shell", "running")])])
  assert.equal(r.seam, false)
  assert.match(r.reason, /dangling tool/)
  // and the rejection names the tool by its real part name
  assert.match(r.reason, /shell/)
})

test("REAL captured shape: compaction/idle user-turn items don't confuse the last-assistant search", () => {
  // A session tail that includes the compaction record and an idle marker must
  // still find the genuine last assistant message.
  const msgs = [
    { id: "c0", type: "compaction", summary: "..." },
    realAsst([realDoneTool("call_1")]),
    { id: "i0", type: "idle" },
    { id: "u1", type: "user", text: "next" },
    realAsst([realPendingTool("call_9", "read")]),
  ]
  const r = checkSeam(msgs)
  assert.equal(r.seam, false)
  assert.match(r.reason, /read/)
})

test("REAL captured shape: full gate passes on a real-shape session", () => {
  const r = gate({
    messages: [realUser("go"), realAsst([realDoneTool("call_1")])],
    ledgerContent: "## checkpoint\nnext: ship 0.4.1",
    lastSnapshot: null,
    need: "the gate fix is done and tested",
  })
  assert.equal(r.decision, "COMPACT")
  assert.equal(r.rejections.length, 0)
})

test("normalizeMessage: 2.5.0 flat, nested-SDK, and flat-test shapes all normalize", () => {
  const flat25 = normalizeMessage(realAsst([realDoneTool("call_1")]))
  const nested = normalizeMessage(sdkAsst([{ type: "tool", callID: "c1", state: { status: "completed" } }]))
  const flatTest = normalizeMessage(asst([doneTool("c1")]))
  assert.equal(flat25.role, "assistant")
  assert.equal(nested.role, "assistant")
  assert.equal(flatTest.role, "assistant")
  assert.equal(flat25.parts.length, 1)
  assert.equal(nested.parts.length, 1)
  assert.equal(flatTest.parts.length, 1)
  // unknown/odd items degrade to null, not a throw
  assert.equal(normalizeMessage(null), null)
  assert.equal(normalizeMessage("garbage"), null)
})

// --- self-part exclusion (a compact call must not deadlock on its own part) ---

const SELF = { tool: "compact", codeMode: "execute", marker: /tools\.compact\s*\(/ }

test("SEAM: the in-flight compact tool part does not block its own gate check", () => {
  // At check time the last assistant message already contains this very
  // compaction request (in flight). Without the exclusion the gate could
  // never pass its own invocation.
  const inFlight = { type: "tool", id: "call_c", name: "compact", executed: false, state: { status: "running" } }
  const r = checkSeam([realAsst([realDoneTool("call_1"), inFlight])], SELF)
  assert.equal(r.seam, true)
  // but WITHOUT the exclusion it correctly blocks
  const r2 = checkSeam([realAsst([realDoneTool("call_1"), inFlight])])
  assert.equal(r2.seam, false)
})

test("SEAM: a Code Mode execute part carrying tools.compact( is the self part", () => {
  const exec = {
    type: "tool", id: "call_e", name: "execute", executed: false,
    state: { status: "running", input: { code: "return await tools.compact({ delivery: \"queue\" })" } },
  }
  assert.equal(checkSeam([realAsst([exec])], SELF).seam, true)
  assert.equal(checkSeam([realAsst([exec])]).seam, false)
})

test("SEAM: a genuine dangling tool next to the self part still blocks", () => {
  const inFlight = { type: "tool", id: "call_c", name: "compact", state: { status: "running" } }
  const r = checkSeam([realAsst([inFlight, realPendingTool("call_2", "shell")])], SELF)
  assert.equal(r.seam, false)
  assert.match(r.reason, /shell/)
})

test("SEAM: a Code Mode execute part NOT calling compact is still dangling work", () => {
  const exec = {
    type: "tool", id: "call_f", name: "execute", executed: false,
    state: { status: "running", input: { code: "fetch('https://example.com')" } },
  }
  const r = checkSeam([realAsst([exec])], SELF)
  assert.equal(r.seam, false)
  assert.match(r.reason, /execute/)
})

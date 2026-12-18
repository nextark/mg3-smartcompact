import { test } from "node:test"
import assert from "node:assert"
import { checkSeam, checkLedger, checkNeed, gate } from "../src/compact-gate.mjs"

const asst = (parts) => ({ role: "assistant", parts })
const user = (text) => ({ role: "user", parts: [{ type: "text", text }] })
const doneTool = (id) => ({ type: "tool", callId: id, state: { status: "completed" } })
const pendingTool = (id) => ({ type: "tool", callId: id, state: { status: "pending" } })
const textPart = (t) => ({ type: "text", text: t })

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

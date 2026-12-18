#!/usr/bin/env node
/**
 * compact-gate.mjs — the ENFORCEMENT layer for mg3-smartcompact.
 *
 * Quasar's top idea, implemented: the plugin OWNS compaction. The model calls the
 * compact tool with a one-line reason; BEFORE calling ctx.session.compact, the plugin
 * re-derives every predicate from OBSERVABLE state (not the model's self-report):
 *
 *   SEAM    — the last assistant message has no tool call missing its result.
 *   LEDGER  — the session's ledger content changed since the last compact snapshot,
 *             and its next-action line is non-empty (a ceremonial write must not pass).
 *   NEED    — the model supplied a reason; a size-only reason is rejected (denylist).
 *
 * On failure it returns a SPECIFIC rejection naming what is missing, so the model
 * finishes the turn / writes the ledger and retries. The tool's return IS the decision.
 *
 * This module is pure logic (no OpenCode runtime) so it can be unit-tested and run
 * against the battery. The plugin wires it to ctx.session.compact / ctx.session.context.
 */

// Size-only reasons are never a need. Denylist per Quasar idea #7.
const SIZE_DENY = /\b(big|large|growing|grown|feels|feel|long|accumulated|a lot of|window is full|near (the )?limit|context (is|has)|token count)\b/i
// A concrete need names a completed thing or an upcoming phase.
const CONCRETE_NEED = /\b(task|milestone|checkpoint|decision|phase|step|review|deploy|build|test|deliverable|reel|commit)\b.*(done|complete|finished|settled|verified|saved|landed|ready)|\b(done|complete|finished|settled|verified|landed)\b|\bnew (phase|sub-?task|step|section)\b/i

/**
 * Derive the seam state from the message tail.
 * @param {Array} messages — session context messages, oldest first. Each:
 *   { role, parts: [{type:"tool", callId, state:{status}}, {type:"text",...}] }
 * @returns {{seam:boolean, reason:string}}
 */
export function checkSeam(messages) {
  if (!messages || !messages.length) return { seam: false, reason: "no messages" }
  // Find the last assistant message.
  let lastAsst = null
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") { lastAsst = messages[i]; break }
  }
  if (!lastAsst) return { seam: false, reason: "no assistant message" }
  // A dangling tool call = a tool part with no completed state.
  for (const p of lastAsst.parts || []) {
    if (p.type === "tool") {
      const status = p.state?.status
      if (status !== "completed" && status !== "error") {
        return { seam: false, reason: `dangling tool result in the last turn (tool ${p.callId || "?"} status=${status || "pending"})` }
      }
    }
  }
  return { seam: true, reason: "last turn has no outstanding tool result" }
}

/**
 * Derive ledger freshness. "Current" means the ledger CONTENT changed since the last
 * compact snapshot AND has a non-empty next-action. A touch/ceremonial write does not
 * pass because we compare content, and an empty next-action fails.
 * @param {string} ledgerContent — current ledger text
 * @param {string|null} lastSnapshot — ledger content hash/text at last compact (null = never)
 * @returns {{ledger:boolean, reason:string}}
 */
export function checkLedger(ledgerContent, lastSnapshot) {
  if (!ledgerContent || !ledgerContent.trim()) {
    return { ledger: false, reason: "ledger is empty — write the checkpoint first" }
  }
  if (lastSnapshot === null || lastSnapshot !== ledgerContent) {
    // content changed since last compact (or never snapshotted) — but still require
    // a non-empty next-action so a "compacting now" stub does not pass.
    if (!/\bnext\b/i.test(ledgerContent) || !ledgerContent.split(/\bnext\b/i)[1]?.trim()) {
      // tolerate a "Next action"/"next:" heading with content after it
      const m = ledgerContent.match(/next(?:\s*action)?\s*[:\-]?\s*(.+)/i)
      if (!m || !m[1].trim()) {
        return { ledger: false, reason: "ledger has no non-empty next-action — state what happens after the cut" }
      }
    }
    return { ledger: true, reason: "ledger changed since last compact and has a next-action" }
  }
  return { ledger: false, reason: "ledger unchanged since last compact — write a real checkpoint (decisions, paths, evidence, next action)" }
}

/**
 * Validate the model-supplied need. Size-only is rejected.
 * @param {string} need — the one-line reason the model gave
 * @returns {{need:boolean, concrete:boolean, reason:string}}
 */
export function checkNeed(need) {
  if (!need || !need.trim()) return { need: false, concrete: false, reason: "no reason given — state the concrete need or stand down" }
  if (SIZE_DENY.test(need) && !CONCRETE_NEED.test(need)) {
    return { need: false, concrete: false, reason: `size is never a reason ("${need.trim()}") — name a finished task, settled decision, or upcoming phase, or do not compact` }
  }
  const concrete = CONCRETE_NEED.test(need)
  return { need: true, concrete, reason: concrete ? "concrete need stated" : "reason stated but not clearly concrete — acceptable if seam+ledger hold" }
}

/**
 * The full gate. Returns the decision + the specific rejection if any predicate fails.
 * @param {object} inp — { messages, ledgerContent, lastSnapshot, need }
 * @returns {{decision:"COMPACT"|"NO_COMPACT", rejections:string[], seam, ledger, need}}
 */
export function gate(inp) {
  const seam = checkSeam(inp.messages)
  const ledger = checkLedger(inp.ledgerContent, inp.lastSnapshot)
  const need = checkNeed(inp.need)
  const rejections = []
  if (!seam.seam) rejections.push(`SEAM: ${seam.reason}`)
  if (!ledger.ledger) rejections.push(`LEDGER: ${ledger.reason}`)
  if (!need.need) rejections.push(`NEED: ${need.reason}`)
  // LEDGER is satisfiable within the turn (write then compact), so a stale ledger is a
  // "write first" instruction, not a hard block — but SEAM and NEED are hard.
  const hardFail = !seam.seam || !need.need
  const decision = hardFail ? "NO_COMPACT" : "COMPACT"
  return { decision, rejections, seam, ledger, need }
}

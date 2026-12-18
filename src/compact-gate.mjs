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

/**
 * Normalize one message from `ctx.session.context()` to the gate's internal
 * shape { role, parts: [...] }.
 *
 * REAL runtime shape (OpenCode 2.5.0, plugin ctx) — captured empirically
 * 2026-12-18 from the live server's `ctx.session.context()` return value:
 * items are FLAT and use `type` (not `role`) — "assistant" | "user" |
 * "compaction" | "idle" — with assistant content under `content` (not
 * `parts`): [{type:"reasoning"|text, ...}, {type:"tool", id:"call_...",
 * name, state:{status:"pending"|"running"|"completed"|"error", input,
 * content, metadata}}]. The 0.4.0 gate assumed `{role, parts}` and its unit
 * test fed that fabrication back in — so the live gate never saw an
 * assistant message and rejected EVERY compact with "SEAM: no assistant
 * message" (78 rejections across 12 sessions; compactions stalled and
 * sessions ran into the hard limit). All three shapes are accepted:
 * 2.5.0 flat, the older nested {info, parts}, and the flat test shape.
 */
export function normalizeMessage(m) {
  if (!m || typeof m !== "object") return null
  const info = m.info && typeof m.info === "object" ? m.info : m
  const role = m.type ?? info.role ?? m.role ?? null
  const parts = Array.isArray(m.content)
    ? m.content
    : Array.isArray(m.parts)
      ? m.parts
      : Array.isArray(info.parts)
        ? info.parts
        : []
  return { role, parts }
}

// Size-only reasons are never a need. Denylist per Quasar idea #7.
const SIZE_DENY = /\b(big|large|growing|grown|feels|feel|long|accumulated|a lot of|window is full|near (the )?limit|context (is|has)|token count)\b/i
// A concrete need names a completed thing or an upcoming phase.
const CONCRETE_NEED = /\b(task|milestone|checkpoint|decision|phase|step|review|deploy|build|test|deliverable|reel|commit)\b.*(done|complete|finished|settled|verified|saved|landed|ready)|\b(done|complete|finished|settled|verified|landed)\b|\bnew (phase|sub-?task|step|section)\b/i

/**
 * The in-flight part that is THIS gate check's own compaction request. A
 * compact call is made from within a turn, so at check time the last assistant
 * message already contains the request's own part (in flight): a direct
 * `compact` tool part, or — in Code Mode, where the reminder tells the model
 * to call `tools.compact(...)` — an `execute` part whose script invokes the
 * compact tool. That part must not count as dangling work, or the gate could
 * never pass its own invocation. Every OTHER in-flight part is genuine
 * unfinished work and blocks.
 * @param {object} p — a normalized content part
 * @param {{tool:string, codeMode:string, marker:RegExp}} selfPart
 * @returns {boolean}
 */
export function isSelfToolPart(p, selfPart) {
  if (!p || !selfPart) return false
  const name = p.name ?? p.tool ?? p.toolName ?? null
  if (!name) return false
  if (name === selfPart.tool) return true
  if (name === selfPart.codeMode) {
    let input = ""
    try {
      input = typeof p.state?.input === "string" ? p.state.input : JSON.stringify(p.state?.input ?? "")
    } catch {
      input = ""
    }
    return selfPart.marker.test(input)
  }
  return false
}

/**
 * Derive the seam state from the message tail.
 * @param {Array} messages — session context messages, oldest first (any of the
 *   three accepted shapes; see normalizeMessage).
 * @param {{tool:string, codeMode:string, marker:RegExp}|null} [selfPart] — the
 *   in-flight compaction request to exclude from the dangling scan (see
 *   isSelfToolPart).
 * @returns {{seam:boolean, reason:string}}
 */
export function checkSeam(messages, selfPart = null) {
  if (!messages || !messages.length) return { seam: false, reason: "no messages" }
  // Find the last assistant message.
  let lastAsst = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const norm = normalizeMessage(messages[i])
    if (norm && norm.role === "assistant") { lastAsst = norm; break }
  }
  if (!lastAsst) return { seam: false, reason: "no assistant message" }
  // A dangling tool call = a tool part with no completed state — except the
  // in-flight compaction request itself.
  for (const p of lastAsst.parts) {
    if (p.type === "tool") {
      const status = p.state?.status
      if (status === "completed" || status === "error") continue
      if (isSelfToolPart(p, selfPart)) continue
      const who = p.name || p.tool || p.callID || p.callId || p.id || "?"
      return { seam: false, reason: `dangling tool result in the last turn (tool ${who} status=${status || "pending"})` }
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
 * @param {object} inp — { messages, ledgerContent, lastSnapshot, need, selfPart? }
 * @returns {{decision:"COMPACT"|"NO_COMPACT", rejections:string[], seam, ledger, need}}
 */
export function gate(inp) {
  const seam = checkSeam(inp.messages, inp.selfPart ?? null)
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

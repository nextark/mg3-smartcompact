/**
 * mg3-smartcompact — periodic compaction-boundary nudges for OpenCode.
 *
 * WHY THIS EXISTS
 *   OpenCode's native compaction is threshold-driven: it fires when the context
 *   nears the buffer ceiling (compaction.auto + compaction.buffer). That is the
 *   hard limit, not a good moment. Between ceilings a long session accumulates,
 *   and the model has no standing reason to evaluate whether now is a good
 *   checkpoint to compact. This plugin supplies that periodic evaluation: every
 *   time a session's measured context crosses a configurable token boundary, a
 *   synthetic message is injected reminding the model to compact at a good
 *   checkpoint — and, optionally, a `compact` tool is registered so the model
 *   has a direct lever.
 *
 * WHAT THIS DOES NOT DO
 *   - It does NOT auto-compact. The model decides (and native compaction stays
 *     the safety net at the hard ceiling).
 *   - It does NOT replace native compaction. compaction.auto / buffer /
 *     keep.tokens are untouched.
 *   - It does NOT persist state across server restarts. The boundary counters
 *     are in-memory; a restart re-arms at the next boundary the session
 *     CROSSES (a session already past a boundary stays silent until it
 *     crosses the next one). Measured context (the durable figure) is read
 *     from the session itself, so no state is needed to be correct after a
 *     restart.
 *
 * ANTI-DRUMBEAT
 *   A busy session can cross several boundaries in quick succession. Each
 *   session gets at most one nudge per cooldown window; a boundary crossed
 *   DURING cooldown is not consumed — it is delivered once the cooldown
 *   elapses (the next measurement at or above it nudges), so no boundary is
 *   ever swallowed. A sharp drop in measured context (a compaction ran)
 *   resets the session's state so the next growth phase is nudged again.
 *
 * MULTI-INSTANCE
 *   When several OpenCode server instances share a session (or the plugin is
 *   loaded more than once), an atomic marker file per (session, boundary) makes
 *   exactly one instance inject. Marker directories are per-instance and are
 *   wiped at setup, so a restart re-arms cleanly.
 */

import { gate as runGate } from "./compact-gate.mjs"

const DEFAULTS = {
  // Tokens of measured context per boundary crossing. 128K balances "remind
  // often enough" against "don't drumbeat a busy session".
  stepTokens: 128000,
  // One nudge per session per window, however many boundaries it crosses.
  cooldownMs: 30 * 60 * 1000,
  // A drop of this many measured tokens means a compaction ran; reset state.
  compactionDrop: 50000,
  // Directory for the cross-instance dedup markers. Wiped at setup.
  markerDir: "/tmp/opencode/mg3-smartcompact",
  // Directory for the model's durable reasoning-ledger files. The reminder
  // names this so the model saves its checkpoint there BEFORE compacting, so a
  // compaction summary cannot eat material that has not been written down.
  // Wiped at setup ONLY if ledgerAutoClear is true (default false: a ledger is
  // deliberately durable across server lifetimes).
  ledgerDir: "/tmp/opencode/reasoning-ledges",
  // When true, delete the ledger directory at setup. The whole point of a
  // ledger is that it survives compaction and restarts, so this defaults to
  // false; set it only if you want each server lifetime to start with an empty
  // ledger directory.
  ledgerAutoClear: false,
  // When true, register a `compact` tool the model can call to queue a
  // compaction at a good checkpoint (needs the plugin API's
  // ctx.session.compact, OpenCode >= 2.0.22).
  registerCompactTool: false,
  // Measured-context level at which the reminder escalates from "evaluate
  // whether now is a good checkpoint" to "compact unless you have a stated
  // reason". Above this the DEFAULT is to compact; keeping a large context
  // requires an explicit justification, not a silent deferral. 0 disables the
  // escalation (always the gentle wording). Default 256K.
  insistTokens: 256000,
  // After a boundary nudge, if measured context keeps climbing by at least this
  // many tokens WITHOUT a compaction-sized drop, the nudge is re-surfaced once
  // (a deferral that was never resolved). 0 disables re-surfacing. Default 48K.
  deferReNudgeTokens: 48000,
  // When true, the `compact` tool ENFORCES the good-time gate before queueing:
  // it re-derives SEAM (no dangling tool result in the last turn), LEDGER (the
  // session ledger changed since the last compact and has a next-action) and
  // NEED (a concrete reason; size-only reasons are rejected) from observable
  // state, and returns a specific rejection naming what is missing instead of
  // silently compacting. This is the checkable layer: the decision stops being
  // the model's self-report. Default false (guidance only) until proven.
  enforceGate: false,
  // Optional trace file for diagnostics; empty disables tracing.
  traceFile: "",
}

const TOOL_NAME = "compact"

const TOOL_DESCRIPTION =
  "Invoke as `tools.compact(...)` (in Code Mode) or the `/compact` slash command — " +
  "never guess a qualified name like `compact.compact`; the tool is addressed under " +
  "the `tools` namespace. " +
  "Request a session compaction at a GOOD CHECKPOINT. Call this when the current " +
  "task or milestone is COMPLETE and the session has accumulated a lot of context — " +
  "NOT in the middle of a task, and NOT merely because context feels large. Good " +
  "checkpoints: a task just finished and its result is committed/saved; a milestone " +
  "or decision is settled; you are about to start a substantially new sub-task; the " +
  "conversation has grown long enough that a summary would help. Compaction replaces " +
  "older conversation with a summary and keeps recent context, so call it when the " +
  "older material is genuinely 'done' and the recent material is what matters next. " +
  "Do NOT call it mid-task, mid-edit, or while a tool result you still need is " +
  "unprocessed. This is additive to automatic compaction (which still fires at the " +
  "buffer limit as a safety net). Returns whether the compaction was queued."

/**
 * Resolve plugin options over the defaults. Unknown keys are ignored; a bad
 * value falls back to the default rather than failing the load.
 */
export function resolveOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {}
  // allowZero: 0 is a LEGITIMATE value for the two "0 disables" options
  // (insistTokens, deferReNudgeTokens) — rejecting it would silently
  // re-enable the feature the operator tried to turn off.
  const num = (v, d, allowZero = false) =>
    typeof v === "number" && Number.isFinite(v) && (allowZero ? v >= 0 : v > 0) ? v : d
  return {
    stepTokens: num(o.stepTokens, DEFAULTS.stepTokens),
    // 0 is a legitimate value (no cooldown); only negatives and junk fall back.
    cooldownMs: typeof o.cooldownMs === "number" && Number.isFinite(o.cooldownMs) && o.cooldownMs >= 0 ? o.cooldownMs : DEFAULTS.cooldownMs,
    compactionDrop: num(o.compactionDrop, DEFAULTS.compactionDrop),
    markerDir: typeof o.markerDir === "string" && o.markerDir ? o.markerDir : DEFAULTS.markerDir,
    ledgerDir: typeof o.ledgerDir === "string" && o.ledgerDir ? o.ledgerDir : DEFAULTS.ledgerDir,
    ledgerAutoClear: o.ledgerAutoClear === true,
    registerCompactTool: o.registerCompactTool === true,
    insistTokens: num(o.insistTokens, DEFAULTS.insistTokens, true),
    deferReNudgeTokens: num(o.deferReNudgeTokens, DEFAULTS.deferReNudgeTokens, true),
    enforceGate: o.enforceGate === true,
    traceFile: typeof o.traceFile === "string" ? o.traceFile : DEFAULTS.traceFile,
  }
}

/**
 * The model's durable ledger file for a session. Compaction replaces older
 * conversation with a summary, so anything the model must keep has to live on
 * disk BEFORE it compacts. The reminder names this path so the model writes its
 * checkpoint there first. Returns "" when no ledgerDir is configured (the
 * reminder then falls back to generic "save any checkpoint state" wording).
 */
export function ledgerPath(options, sessionID) {
  if (!options?.ledgerDir || !sessionID) return ""
  return `${options.ledgerDir.replace(/\/+$/, "")}/${sessionID}.md`
}

/**
 * The reminder text injected at a boundary. Two registers:
 *
 *  - BELOW insistTokens: a reminder. The model evaluates whether now is a good
 *    checkpoint; a mid-task deferral is fine.
 *  - AT OR ABOVE insistTokens: compaction is the DEFAULT. The model may still
 *    defer, but only by (a) stating the reason the large context is genuinely
 *    needed and (b) naming the next point at which it will re-decide. A silent
 *    "not now" is not a decision — it is the failure mode this suite exists to
 *    prevent (nudges observed being declined and then forgotten).
 *  - RE-SURFACE (a deferred nudge whose boundary keeps growing): the nudge was
 *    already given and declined, and measured context has climbed past it. This
 *    is NOT a fresh reminder — it says so explicitly and demands a stated
 *    decision (compact now, or state why the context must stay and when to
 *    re-decide). Failure mode it prevents (observed 2026-12-17): a re-surface
 *    carrying the generic wording reads as a new standing order, and the model
 *    compacts on the next opportunity instead of re-deciding.
 *
 * When a ledger path is configured, the reminder names it — compaction replaces
 * older conversation with a summary, so the model must write its checkpoint to
 * the durable ledger BEFORE compacting or the summary can eat it.
 */
export function reminderText(measured, boundaryK, ledgerFile = "", insistTokens = 0, resurface = null) {
  const saveLine = ledgerFile
    ? `Save your checkpoint to your reasoning ledger (${ledgerFile}) — append the ` +
      `decision, changed paths, test evidence and next action — `
    : "Save any checkpoint state your workflow needs — "

  // Re-surface register: an explicit, dated re-decision demand. `resurface` is
  // the verdict's growth context: { boundary, nudgeMeasured, growth }.
  if (resurface) {
    const rb = Math.round(resurface.boundary / 1000)
    const grew = Math.round(resurface.growth / 1000)
    return (
      `[mg3-smartcompact] RE-SURFACE — you were already nudged at the ${rb}K boundary ` +
      `(measured ${resurface.nudgeMeasured} tokens) and did not compact; measured context ` +
      `has since grown by ${grew}K tokens to ${measured} without a compaction. That deferral ` +
      `was never resolved, so this is a re-decision, not a new reminder: either compact now ` +
      `(${saveLine}and invoke \`tools.compact(...)\` (Code Mode) or \`/compact\`), or state ` +
      `the reason this context must stay and name the next point at which you will re-decide ` +
      `(a milestone, a finished task). A silent "not now" is not a decision. This re-surface ` +
      `fires once per boundary; defer again and the next boundary — or the insist line above it — ` +
      `will press the point, so do not let this one evaporate either.`
    )
  }

  const escalate = insistTokens > 0 && measured >= insistTokens

  if (escalate) {
    return (
      `[mg3-smartcompact] Context is at ${measured} tokens (past the ${boundaryK}K ` +
      `boundary and above the ${Math.round(insistTokens / 1000)}K insist line). At this ` +
      `size, compaction is the DEFAULT: you should be heading to a checkpoint, not away ` +
      `from it. If you are mid-turn, finish the current step, then ${saveLine}and invoke ` +
      `\`tools.compact(...)\` (Code Mode) or \`/compact\`. Only keep the large context if it ` +
      `GENUINELY helps ` +
      `the work in hand — and if you defer, that is a DECISION you state and schedule: ` +
      `name the reason this context must stay, and the next point at which you will ` +
      `re-decide (a milestone, a finished task). A silent "not now" is not a decision. ` +
      `If this nudge lands mid-task, do not let it evaporate: close the task, then ` +
      `re-decide here.`
    )
  }

  return (
    `[mg3-smartcompact] Compaction check — measured context is at ${measured} tokens ` +
    `(crossed the ${boundaryK}K boundary). Decide in ONE turn whether NOW is a good ` +
    `time. Size is NEVER a reason. A good time needs a SEAM (the current turn is ` +
    `closed — no half-edited state, no tool result the next step still needs) and a ` +
    `REASON (a task/milestone finished, a decision settled, or a new phase starting). ` +
    `"Context is large / feels big / has grown" is not a reason. ` +
    `${saveLine}` +
    `If the seam and reason hold, invoke \`tools.compact(...)\` (Code Mode) or ` +
    `\`/compact\`. If the turn is open, finish it and compact at the next seam. If ` +
    `size is the only reason, do not compact.`
  )
}

/**
 * The boundary state machine, extracted from the event loop so it can be
 * tested without a server.
 *
 * decide(event) -> { action, ... } where action is one of:
 *   "skip"          — nothing to do (no measurement, in flight, cooldown,
 *                     boundary already claimed)
 *   "inject"        — inject reminderText for this boundary (caller claims the
 *                     marker first; if the claim fails, the caller skips)
 * The state is mutated in place; `reset` implements the compaction-drop reset.
 */
export function makeBoundaryTracker(options, now) {
  const clock = now ?? (() => Date.now())
  const reminded = new Map() // sessionID -> highest boundary reminded at
  const lastNudge = new Map() // sessionID -> timestamp of last injection
  const lastMeasured = new Map() // sessionID -> last measured tokens
  const nudgeMeasured = new Map() // sessionID -> measured at the last nudge
  const resurfaced = new Set() // "sessionID:boundary" already re-surfaced once

  return {
    /**
     * @param {{sessionID: string, measured: number}} event
     * @returns {{action: "skip"|"inject", boundary?: number, measured?: number, reason?: string, resurface?: boolean}}
     */
    decide(event) {
      const { sessionID, measured } = event
      if (!sessionID || !Number.isFinite(measured) || measured <= 0) {
        return { action: "skip", reason: "no measurement" }
      }

      // Compaction detection: a sharp drop means the session compacted and is
      // starting a fresh growth phase. Reset so the next boundaries fire again.
      // The caller also clears the session's marker tree on this signal, so the
      // fresh phase can re-claim boundaries (a re-surface or prior nudge must
      // not block the legitimate re-nudge after a compaction).
      const prev = lastMeasured.get(sessionID) ?? 0
      let compacted = false
      if (prev > 0 && prev - measured >= options.compactionDrop) {
        reminded.delete(sessionID)
        lastNudge.delete(sessionID)
        nudgeMeasured.delete(sessionID)
        // A compaction resolves every outstanding deferral: the re-surface
        // budget is refilled so the fresh phase can re-surface the same
        // boundary number again. (reset() clears the same entries; the drop
        // reset must do it too, or the budget leaks across the compaction
        // and the fresh phase re-surfaces at most zero times.)
        for (const key of resurfaced) {
          if (key.startsWith(`${sessionID}:`)) resurfaced.delete(key)
        }
        compacted = true
      }
      lastMeasured.set(sessionID, measured)

      const boundary = Math.floor(measured / options.stepTokens) * options.stepTokens
      const last = reminded.get(sessionID) ?? 0

      // Deferral re-surface: a boundary was nudged, the model did not compact
      // (no compaction-sized drop reset the state), and measured context has
      // climbed at least deferReNudgeTokens past the nudge point. That is a
      // deferral that was never resolved — re-surface it ONCE so a silent
      // "not now" does not evaporate. The re-surface is not a new boundary; it
      // does not advance `reminded` and is not cooldown-gated (the growth is
      // the signal).
      if (
        last > 0 &&
        boundary <= last &&
        options.deferReNudgeTokens > 0 &&
        nudgeMeasured.has(sessionID)
      ) {
        const growth = measured - nudgeMeasured.get(sessionID)
        const key = `${sessionID}:${last}`
        if (growth >= options.deferReNudgeTokens && !resurfaced.has(key)) {
          resurfaced.add(key)
          // Not cooldown-gated and does NOT touch lastNudge: the growth is the
          // signal, and the once-per-boundary `resurfaced` set is the rate
          // limit. Coupling it to the boundary cooldown would over-suppress the
          // next legitimate boundary nudge.
          return {
            action: "inject",
            boundary: last,
            measured,
            reason: "defer-re-surface",
            resurface: true,
            // Growth context for the re-surface register: where the nudge was,
            // how far it grew, and the deferral it leaves unresolved.
            nudgeMeasured: nudgeMeasured.get(sessionID),
            growth,
          }
        }
      }

      if (boundary <= last) return { action: "skip", reason: "boundary already handled", compacted }

      // Anti-drumbeat: at most one nudge per cooldown window. A boundary crossed
      // DURING cooldown is NOT consumed: `reminded` is left untouched, so once the
      // cooldown elapses the next measurement at or above that boundary still
      // nudges. (Advancing `reminded` here would swallow the boundary forever —
      // observed failure shape: a session sits past the insist line having received
      // no insist nudge, because the boundary it crossed fell inside the cooldown.)
      const t = clock()
      const prevNudge = lastNudge.get(sessionID) ?? 0
      if (t - prevNudge < options.cooldownMs) {
        return { action: "skip", boundary, measured, reason: "cooldown", compacted }
      }

      reminded.set(sessionID, boundary)
      lastNudge.set(sessionID, t)
      nudgeMeasured.set(sessionID, measured)
      return { action: "inject", boundary, measured, compacted }
    },
    /**
     * Reset one session's state, including its re-surface budget. Exported for
     * tests and embedding; the standard loop never needs it (the setup-time
     * marker wipe happens before the tracker exists, and the in-session
     * drop-reset does this clearing inline).
     */
    reset(sessionID) {
      reminded.delete(sessionID)
      lastNudge.delete(sessionID)
      lastMeasured.delete(sessionID)
      nudgeMeasured.delete(sessionID)
      for (const key of resurfaced) {
        if (key.startsWith(`${sessionID}:`)) resurfaced.delete(key)
      }
    },
  }
}

/**
 * The plugin. A plain default export (no @opencode/plugin dependency): the
 * context surface used here — event.subscribe, session.context,
 * session.synthetic, session.compact, tool.transform — is the same in the
 * promise-style context every recent OpenCode server passes to plugins.
 */
export default {
  id: "mg3.smartcompact",

  // One marker tree per plugin id, scoped per session. Instances that share a
  // markerDir claim each boundary exactly once (atomic `wx` markers); the tree
  // is wiped at setup so a restart re-arms cleanly.
  setup: async (ctx) => {
    const options = resolveOptions(ctx?.options)
    const { appendFileSync } = await import("node:fs")
    const trace = (msg) => {
      if (!options.traceFile) return
      try {
        appendFileSync(options.traceFile, `${new Date().toISOString()} ${msg}\n`)
      } catch {}
    }
    trace(
      `setup (stepTokens=${options.stepTokens}, cooldownMs=${options.cooldownMs}, ` +
        `tool=${options.registerCompactTool}, ledgerDir=${options.ledgerDir || "(none)"}, ` +
        `ledgerAutoClear=${options.ledgerAutoClear}, insistTokens=${options.insistTokens}, ` +
        `deferReNudgeTokens=${options.deferReNudgeTokens})`
    )

    // Wipe marker trees left by a PREVIOUS server lifetime. Markers are only
    // meaningful within one server lifetime; the in-memory maps reset on
    // restart, so stale markers would otherwise suppress every boundary.
    try {
      const { rmSync, existsSync } = await import("node:fs")
      if (existsSync(options.markerDir)) rmSync(options.markerDir, { recursive: true, force: true })
      trace("cleared stale marker tree from previous server lifetime")
    } catch (e) {
      trace(`marker-tree clear failed: ${e.message}`)
    }

    // The ledger is deliberately durable across server lifetimes (that is its
    // point: compaction summaries must not eat material the model has written
    // down). It is only cleared when ledgerAutoClear is explicitly set.
    if (options.ledgerAutoClear) {
      try {
        const { rmSync, existsSync } = await import("node:fs")
        if (existsSync(options.ledgerDir)) rmSync(options.ledgerDir, { recursive: true, force: true })
        trace(`cleared ledger tree (ledgerAutoClear) at ${options.ledgerDir}`)
      } catch (e) {
        trace(`ledger-tree clear failed: ${e.message}`)
      }
    }

    const tracker = makeBoundaryTracker(options)
    // Ledger content snapshots per session, for enforceGate: a compact requires
    // the ledger to have CHANGED since the last one (a ceremonial re-write must
    // not pass twice). In-memory; a restart simply requires one fresh write.
    const gateSnapshots = new Map()
    // One-time diagnostic flag (2026-12-18 incident); removed after capture.
    let rawTailDumped = false

    // --- Optional: the `compact` tool -------------------------------------
    if (options.registerCompactTool) {
      try {
        await ctx.tool.transform((editor) => {
          editor.add({
            name: TOOL_NAME,
            description: TOOL_DESCRIPTION,
            input: {
              type: "object",
              properties: {
                delivery: {
                  type: "string",
                  enum: ["steer", "queue"],
                  description:
                    "steer (default): compact at the next safe step boundary, ahead of " +
                    "queued messages. queue: wait until the current work finishes.",
                },
                reason: {
                  type: "string",
                  description:
                    "The CONCRETE reason this is a good time: a task/milestone finished, " +
                    "a decision settled, or a new phase starting. Size is never a reason " +
                    "— 'context is large' will be rejected. Required when enforceGate is on.",
                },
              },
              required: [],
              additionalProperties: false,
            },
            options: { codemode: true },
            execute: async (input, context) => {
              const sessionID = context?.sessionID
              if (!sessionID) {
                return {
                  content:
                    "compact: no session ID in the tool context — compaction not queued. " +
                    "This should not happen; report it.",
                }
              }
              const delivery = input?.delivery === "queue" ? "queue" : "steer"

              // --- Enforcement: re-derive the predicates from observable state ---
              // The decision stops being the model's self-report. SEAM (no dangling
              // tool result in the last turn), LEDGER (ledger changed since the last
              // compact + non-empty next-action), NEED (concrete reason; size-only is
              // rejected). On failure, return a SPECIFIC rejection naming what is
              // missing so the model finishes the turn / writes the ledger and retries.
              // gateFailOpen is set when the gate MACHINERY threw (not a normal
              // rejection); the queueing below still runs — a broken gate must
              // never stall compactions fleet-wide (the 0.4.0 incident).
              let gateFailOpen = false
              if (options.enforceGate) {
                try {
                  const messages = await ctx.session.context({ sessionID })
                  const ledgerFile = options.ledgerDir
                    ? `${options.ledgerDir}/${sessionID}.md`
                    : ""
                  let ledgerContent = ""
                  if (ledgerFile) {
                    try {
                      const { readFileSync, existsSync } = await import("node:fs")
                      if (existsSync(ledgerFile)) ledgerContent = readFileSync(ledgerFile, "utf8")
                    } catch { /* unreadable ledger -> treated as empty */ }
                  }
                  // ONE-TIME DIAGNOSTIC (2026-12-18): capture the raw shape of the
                  // LAST assistant message at gate-check time, so the self-part
                  // matcher is verified against the real in-flight part, not an
                  // assumption. Removed after capture.
                  if (!rawTailDumped && Array.isArray(messages) && messages.length) {
                    rawTailDumped = true
                    try {
                      const { writeFileSync } = await import("node:fs")
                      const last = messages[messages.length - 1]
                      const j = JSON.stringify(last)
                      writeFileSync("/tmp/opencode/gate-tail-dump.json",
                        j.length > 6000 ? j.slice(0, 6000) + "…" : j)
                      trace(`RAW-TAIL-DUMP for ${sessionID} (last item type=${last?.type ?? last?.info?.role ?? "?"})`)
                    } catch (e) {
                      trace(`raw tail dump failed: ${e.message}`)
                    }
                  }
                  const verdict = runGate({
                    messages,
                    ledgerContent,
                    lastSnapshot: gateSnapshots.get(sessionID) ?? null,
                    need: input?.reason ?? "",
                    // The in-flight compaction request itself: this very tool
                    // call (or the Code Mode `execute` part carrying the
                    // tools.compact(...) script) is already in the last
                    // assistant message at check time. Without this exclusion
                    // the gate could never pass its own invocation — the seam
                    // would always read its own in-flight part as dangling.
                    selfPart: {
                      tool: TOOL_NAME,
                      codeMode: "execute",
                      marker: /tools\.compact\s*\(/,
                    },
                  })
                  if (verdict.decision !== "COMPACT") {
                    trace(`${sessionID}: compact gated: ${verdict.rejections.join("; ")}`)
                    return {
                      content:
                        `compact: NOT queued — the good-time gate rejected it:\n` +
                        verdict.rejections.map((r) => `  - ${r}`).join("\n") +
                        `\nFix what is named (finish the open turn, write the ledger ` +
                        `checkpoint with a next-action, state a concrete need), then call ` +
                        `compact again. Size is never a reason.`,
                    }
                  }
                  // Passed: snapshot the ledger so the NEXT compact requires a real
                  // change (a ceremonial re-write must not pass twice).
                  if (ledgerContent) gateSnapshots.set(sessionID, ledgerContent)
                } catch (e) {
                  // Gate machinery failed: fail OPEN. The 0.4.0 incident showed
                  // what an over-blocking gate does to a fleet of sessions —
                  // nothing compacts and everything runs into the hard limit.
                  // A NORMAL gate rejection above is still returned as-is; only
                  // an error in the check itself opens the fail-safe.
                  gateFailOpen = true
                  trace(`${sessionID}: GATE MECHANISM FAILED — fail-open, queueing anyway: ${e.message}`)
                }
              }

              try {
                const admitted = await ctx.session.compact({ sessionID, delivery })
                const id = admitted?.id ?? admitted?.data?.id ?? "(queued)"
                const failOpenNote = gateFailOpen
                  ? " NOTE: the good-time gate check itself failed (plugin machinery — " +
                    "report it); compaction was queued anyway so a broken gate can " +
                    "never stall a fleet of sessions. "
                  : ""
                return {
                  content:
                    `compact: compaction queued for this session (id=${id}, delivery=${delivery}). ` +
                    failOpenNote +
                    "It runs at the next safe step boundary. Continue your work; the summary " +
                    "will replace older context and keep recent context.",
                }
              } catch (err) {
                return {
                  content:
                    `compact: failed to queue compaction: ${err?.message ?? String(err)}. ` +
                    "Automatic compaction remains the safety net.",
                }
              }
            },
          })
        })
        trace("compact tool registered")
      } catch (e) {
        trace(`compact tool registration failed (continuing with reminders only): ${e.message}`)
      }
    }

    // --- The boundary nudge loop ------------------------------------------
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.usage.updated"],
          signal: controller.signal,
        })) {
          const sessionID = event.data?.sessionID
          if (!sessionID) continue

          // Read the measured context figure from the most recent assistant
          // message's tokens.input (the same figure the usage endpoint reports).
          let measured = 0
          try {
            const messages = await ctx.session.context({ sessionID })
            for (let i = messages.length - 1; i >= 0; i--) {
              const m = messages[i]
              if (m.tokens?.input > 0) {
                measured = m.tokens.input
                break
              }
            }
          } catch (e) {
            trace(`context read failed ${sessionID}: ${e.message}`)
            continue
          }
          if (measured <= 0) continue

          const verdict = tracker.decide({ sessionID, measured })

          // A compaction ran (sharp drop): clear this session's marker tree so
          // the fresh growth phase can re-claim boundaries. Without this, a
          // marker from before the compaction (or a re-surface) would block the
          // legitimate re-nudge at the same boundary number.
          if (verdict.compacted) {
            try {
              const { rmSync, existsSync } = await import("node:fs")
              const sessionMarkerDir = `${options.markerDir}/${sessionID}`
              if (existsSync(sessionMarkerDir)) rmSync(sessionMarkerDir, { recursive: true, force: true })
              trace(`${sessionID}: compaction detected, cleared marker tree for the fresh phase`)
            } catch (e) {
              trace(`${sessionID}: marker-tree clear failed: ${e.message}`)
            }
          }

          if (verdict.action === "skip") {
            if (verdict.reason === "cooldown") {
              trace(`${sessionID}: boundary ${verdict.boundary} within cooldown, skipped`)
            }
            continue
          }

          // Cross-instance dedup: an atomic marker file per (session, boundary)
          // makes the FIRST instance to claim it inject; the others get EEXIST
          // and skip. A defer-re-surface gets its OWN marker (`.resurface`) so a
          // shared session is re-surfaced exactly once, not once per instance.
          const { mkdirSync, writeFileSync } = await import("node:fs")
          const markerDir = `${options.markerDir}/${sessionID}`
          const markerName = verdict.resurface ? `${verdict.boundary}.resurface` : `${verdict.boundary}.marker`
          try {
            mkdirSync(markerDir, { recursive: true })
            writeFileSync(`${markerDir}/${markerName}`, String(Date.now()), { flag: "wx" })
          } catch (e) {
            if (e.code === "EEXIST") {
              trace(
                `${sessionID}: ${verdict.resurface ? "re-surface" : "boundary"} ${verdict.boundary} ` +
                  `already claimed by another instance, skipped`
              )
              continue
            }
            trace(`${sessionID}: marker failed (${e.code}), injecting anyway`)
          }

          const boundaryK = Math.round(verdict.boundary / 1000)
          const ledgerFile = ledgerPath(options, sessionID)
          // Re-surface verdicts carry the growth context; the reminderText
          // re-surface register needs it to name the unresolved deferral.
          const resurface = verdict.resurface
            ? { boundary: verdict.boundary, nudgeMeasured: verdict.nudgeMeasured, growth: verdict.growth }
            : null
          const text = reminderText(verdict.measured, boundaryK, ledgerFile, options.insistTokens, resurface)
          try {
            await ctx.session.synthetic({ sessionID, text })
            trace(
              verdict.resurface
                ? `${sessionID}: RE-SURFACED unresolved nudge at ${verdict.boundary} (${verdict.measured} tokens, grew past it)`
                : `${sessionID}: reminded at ${verdict.boundary} (${verdict.measured} tokens)`
            )
          } catch (e) {
            trace(`${sessionID}: synthetic failed: ${e.message}`)
          }
        }
      } catch (e) {
        trace(`event loop ended: ${e.message}`)
      }
    })()

    return () => {
      trace("cleanup")
      controller.abort()
    }
  },
}
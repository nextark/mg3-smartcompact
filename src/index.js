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
 *     crosses. Measured context (the durable figure) is read from the session
 *     itself, so no state is needed to be correct after a restart.
 *
 * ANTI-DRUMBEAT
 *   A busy session can cross several boundaries in quick succession. Each
 *   session gets at most one nudge per cooldown window; the boundary counter
 *   still advances, so a session that stays busy past the cooldown is nudged
 *   again at the next boundary. A sharp drop in measured context (a compaction
 *   ran) resets the session's state so the next growth phase is nudged again.
 *
 * MULTI-INSTANCE
 *   When several OpenCode server instances share a session (or the plugin is
 *   loaded more than once), an atomic marker file per (session, boundary) makes
 *   exactly one instance inject. Marker directories are per-instance and are
 *   wiped at setup, so a restart re-arms cleanly.
 */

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
  // Optional trace file for diagnostics; empty disables tracing.
  traceFile: "",
}

const TOOL_NAME = "compact"

const TOOL_DESCRIPTION =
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
  const num = (v, d) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d)
  return {
    stepTokens: num(o.stepTokens, DEFAULTS.stepTokens),
    // 0 is a legitimate value (no cooldown); only negatives and junk fall back.
    cooldownMs: typeof o.cooldownMs === "number" && Number.isFinite(o.cooldownMs) && o.cooldownMs >= 0 ? o.cooldownMs : DEFAULTS.cooldownMs,
    compactionDrop: num(o.compactionDrop, DEFAULTS.compactionDrop),
    markerDir: typeof o.markerDir === "string" && o.markerDir ? o.markerDir : DEFAULTS.markerDir,
    ledgerDir: typeof o.ledgerDir === "string" && o.ledgerDir ? o.ledgerDir : DEFAULTS.ledgerDir,
    ledgerAutoClear: o.ledgerAutoClear === true,
    registerCompactTool: o.registerCompactTool === true,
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
 * The reminder text injected at a boundary. Deliberately a reminder, not a
 * directive: the model evaluates whether now is a good checkpoint. When a
 * ledger path is configured, the reminder names it — compaction replaces older
 * conversation with a summary, so the model must write its checkpoint to the
 * durable ledger BEFORE compacting or the summary can eat it.
 */
export function reminderText(measured, boundaryK, ledgerFile = "") {
  const saveLine = ledgerFile
    ? `save your checkpoint to your reasoning ledger (${ledgerFile}) — append the ` +
      `decision, changed paths, test evidence and next action — `
    : "save any checkpoint state your workflow needs, "
  return (
    `[mg3-smartcompact] Reminder — measured context is at ${measured} tokens ` +
    `(crossed the ${boundaryK}K boundary). If you have not compacted recently, ` +
    `evaluate whether NOW is a good checkpoint: finish what you are doing if you ` +
    `are mid-turn, ${saveLine}then call the ` +
    `compact tool (or /compact) once that work is closed out. If you are mid-task ` +
    `and compaction would lose needed context, keep working — this is a reminder, ` +
    `not an order. Avoid filling the full context window unless it genuinely helps.`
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

  return {
    /**
     * @param {{sessionID: string, measured: number}} event
     * @returns {{action: "skip"|"inject", boundary?: number, measured?: number, reason?: string}}
     */
    decide(event) {
      const { sessionID, measured } = event
      if (!sessionID || !Number.isFinite(measured) || measured <= 0) {
        return { action: "skip", reason: "no measurement" }
      }

      // Compaction detection: a sharp drop means the session compacted and is
      // starting a fresh growth phase. Reset so the next boundaries fire again.
      const prev = lastMeasured.get(sessionID) ?? 0
      if (prev > 0 && prev - measured >= options.compactionDrop) {
        reminded.delete(sessionID)
        lastNudge.delete(sessionID)
      }
      lastMeasured.set(sessionID, measured)

      const boundary = Math.floor(measured / options.stepTokens) * options.stepTokens
      const last = reminded.get(sessionID) ?? 0
      if (boundary <= last) return { action: "skip", reason: "boundary already handled" }

      // Anti-drumbeat: at most one nudge per cooldown window. The boundary
      // counter advances regardless, so the next boundary after the cooldown
      // still fires.
      const t = clock()
      const prevNudge = lastNudge.get(sessionID) ?? 0
      if (t - prevNudge < options.cooldownMs) {
        reminded.set(sessionID, boundary)
        return { action: "skip", boundary, measured, reason: "cooldown" }
      }

      reminded.set(sessionID, boundary)
      lastNudge.set(sessionID, t)
      return { action: "inject", boundary, measured }
    },
    /** Reset one session's state (used when a marker tree is wiped). */
    reset(sessionID) {
      reminded.delete(sessionID)
      lastNudge.delete(sessionID)
      lastMeasured.delete(sessionID)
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
        `ledgerAutoClear=${options.ledgerAutoClear})`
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
              try {
                const admitted = await ctx.session.compact({ sessionID, delivery })
                const id = admitted?.id ?? admitted?.data?.id ?? "(queued)"
                return {
                  content:
                    `compact: compaction queued for this session (id=${id}, delivery=${delivery}). ` +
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
          if (verdict.action === "skip") {
            if (verdict.reason === "cooldown") {
              trace(`${sessionID}: boundary ${verdict.boundary} within cooldown, skipped`)
            }
            continue
          }

          // Cross-instance dedup: an atomic marker file per (session, boundary)
          // makes the FIRST instance to claim it inject; the others get EEXIST
          // and skip.
          const { mkdirSync, writeFileSync } = await import("node:fs")
          const markerDir = `${options.markerDir}/${sessionID}`
          try {
            mkdirSync(markerDir, { recursive: true })
            writeFileSync(`${markerDir}/${verdict.boundary}.marker`, String(Date.now()), { flag: "wx" })
          } catch (e) {
            if (e.code === "EEXIST") {
              trace(`${sessionID}: boundary ${verdict.boundary} already claimed by another instance, skipped`)
              continue
            }
            trace(`${sessionID}: marker failed (${e.code}), injecting anyway`)
          }

          const boundaryK = Math.round(verdict.boundary / 1000)
          const ledgerFile = ledgerPath(options, sessionID)
          try {
            await ctx.session.synthetic({ sessionID, text: reminderText(verdict.measured, boundaryK, ledgerFile) })
            trace(`${sessionID}: reminded at ${verdict.boundary} (${verdict.measured} tokens)`)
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
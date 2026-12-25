import { appendFileSync } from "node:fs"
import { randomUUID } from "node:crypto"

// Independent live advisor hook for OpenCode V2.
//
// Watches the agent loop via `session.hook("context")` (before every model call)
// and asks a separate model for a concrete, actionable concern. When the advisor
// finds one, it injects a short warning into the outgoing system parts so the
// main agent can course-correct before acting. Never edits files or blocks a
// call: any error fails open.
//
// Visible notices: the same hook posts a `session.synthetic` notice into the
// chat (resume: false, so it never wakes or steers the agent) once per session
// to confirm the advisor is active, and whenever it raises a concern.
//
// Env overrides:
//   OPENCHAMBER_ADVISOR_DISABLED=1        turn the advisor off
//   OPENCHAMBER_ADVISOR_VISIBLE=0         keep system injection, hide chat notices
//   OPENCHAMBER_ADVISOR_MODEL=prov/id     independent model (default magpie/group/high)
//   OPENCHAMBER_ADVISOR_MIN_INTERVAL_MS   cooldown between checks (default 4000)
//   OPENCHAMBER_ADVISOR_TIMEOUT_MS        max wait for the advisor (default 45000)
//   OPENCHAMBER_ADVISOR_MAX_CALLS         per-session call cap (default 200)
//   OPENCHAMBER_ADVISOR_VISIBLE_MAX       visible notices per session (default 8)

function audit(line: string) {
  try {
    appendFileSync(process.env.OPENCHAMBER_ADVISOR_LOG || "/tmp/opencode/advisor.log", `${new Date().toISOString()} ${line}\n`)
  } catch {
    // audit logging is best-effort
  }
}

const REVIEWER_AGENTS = new Set([
  "advisor",
  "paladin",
  "validator",
  "hunter",
  "proctor",
  "oracle",
  "explorer",
  "designer",
  "fixer",
])

function advisorModel() {
  const raw = (process.env.OPENCHAMBER_ADVISOR_MODEL || "magpie/group/high").trim()
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) return { providerID: "magpie", id: "group/high" }
  return { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) }
}

function numberEnv(name: string, fallback: number): number {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function textOfPart(part: any): string {
  if (!part || typeof part !== "object") return ""
  if (part.type === "text" && typeof part.text === "string") return part.text
  if (typeof part.text === "string") return part.text
  if (typeof part.tool === "string") return `[tool:${part.tool}]`
  if (typeof part.name === "string" && /^tool/i.test(String(part.type || ""))) return `[tool:${part.name}]`
  if (part.content && typeof part.content.text === "string") return part.content.text
  return ""
}

function transcriptFrom(messages: any[]): string {
  const picked = messages.slice(-8)
  const lines: string[] = []
  let total = 0
  for (const message of picked) {
    const role = String(message?.role ?? message?.info?.role ?? "message")
    if (role === "system") continue
    const content = message?.content ?? message?.parts
    let body = ""
    if (Array.isArray(content)) {
      body = content.map(textOfPart).filter(Boolean).join(" ").replace(/\s+/g, " ").trim()
    } else if (typeof content === "string") {
      body = content.replace(/\s+/g, " ").trim()
    }
    if (!body) continue
    const line = `${role}: ${body}`
    total += line.length
    if (total > 5500) break
    lines.push(line)
  }
  return lines.join("\n")
}

const ADVISOR_INSTRUCTIONS = `You are an independent advisor watching another coding agent's live trajectory. You have no shared history with that agent; judge only the concrete evidence below.

Raise a concern ONLY if there is a specific, actionable risk the agent should correct BEFORE its next step:
- about to violate an explicit user constraint or ignore a stated requirement
- about to cause data loss, break an invariant, or introduce a security risk across a trust boundary
- repeating a failed approach, or continuing after clear evidence of a broken check
- masking a real failure with a fallback, weakening checks, or claiming completion without proof

Do NOT flag style, minor nits, speculation, or work that is unfinished but on track. If there is no concrete concern, reply exactly: OK

Otherwise reply with at most 3 short lines, each starting with "CONCERN:" followed by the specific risk and the concrete correction needed. Stay brief and grounded in the transcript.

Transcript (most recent last):
`

function parseConcern(text: string): string | null {
  const clean = String(text || "").trim()
  if (!clean || /^OK\b/i.test(clean)) return null
  return clean.replace(/^CONCERN:\s*/i, "")
}

const AdvisorPlugin = {
  id: "advisor",

  async setup(ctx: any) {
    if (process.env.OPENCHAMBER_ADVISOR_DISABLED === "1") return

    const model = advisorModel()
    const modelLabel = `${model.providerID}/${model.id}`
    const minInterval = numberEnv("OPENCHAMBER_ADVISOR_MIN_INTERVAL_MS", 4000)
    const timeoutMs = numberEnv("OPENCHAMBER_ADVISOR_TIMEOUT_MS", 45000)
    const maxCalls = numberEnv("OPENCHAMBER_ADVISOR_MAX_CALLS", 200)
    const visible = process.env.OPENCHAMBER_ADVISOR_VISIBLE !== "0"
    const visibleMax = numberEnv("OPENCHAMBER_ADVISOR_VISIBLE_MAX", 8)
    const lastRun = new Map<string, number>()
    const callCount = new Map<string, number>()
    const noticeCount = new Map<string, number>()
    const announced = new Set<string>()
    const seenConcerns = new Map<string, Set<string>>()

    const notice = async (sessionID: string, description: string, text: string, state: string) => {
      if (!visible || typeof ctx?.session?.synthetic !== "function") return
      if ((noticeCount.get(sessionID) ?? 0) >= visibleMax) return
      const key = `${sessionID}\0${text}`
      const seen = seenConcerns.get(sessionID) ?? new Set<string>()
      if (seen.has(key)) return
      seen.add(key)
      seenConcerns.set(sessionID, seen)
      noticeCount.set(sessionID, (noticeCount.get(sessionID) ?? 0) + 1)

      const send = ctx.session.synthetic({
        sessionID,
        id: `msg_advisor_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        description,
        text,
        metadata: { source: "advisor", state },
        resume: false,
      })
      let timer: any
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("notice timeout")), 5000)
      })
      try {
        await Promise.race([Promise.resolve(send), timeout])
        audit(`notice ${state} session=${sessionID}`)
      } finally {
        clearTimeout(timer)
      }
    }

    await ctx?.session?.hook?.("context", async (event: any) => {
      try {
        const sessionID = String(event?.sessionID || "")
        const agent = String(event?.agent || "")
        if (!sessionID || REVIEWER_AGENTS.has(agent)) return
        if (!Array.isArray(event?.messages) || event.messages.length < 2) return

        const now = Date.now()
        if (now - (lastRun.get(sessionID) ?? 0) < minInterval) return
        if ((callCount.get(sessionID) ?? 0) >= maxCalls) return

        const transcript = transcriptFrom(event.messages)
        if (transcript.length < 80) return

        lastRun.set(sessionID, now)
        callCount.set(sessionID, (callCount.get(sessionID) ?? 0) + 1)

        if (!announced.has(sessionID)) {
          announced.add(sessionID)
          void notice(
            sessionID,
            "Advisor active",
            `Independent advisor is watching this session (${modelLabel}). Concrete risks will be surfaced here before the agent acts.`,
            "active",
          ).catch((error: any) => {
            audit(`notice failed session=${sessionID} reason=${error?.message || String(error)}`)
          })
        }

        const generate = ctx.experimental?.generate?.text
          ? ctx.experimental.generate.text({ model, prompt: ADVISOR_INSTRUCTIONS + transcript })
          : ctx.generate?.text?.({ model, prompt: ADVISOR_INSTRUCTIONS + transcript })
        if (!generate) return
        generate.catch?.(() => {})

        let timer: any
        const timeout = new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("advisor timeout")), timeoutMs)
        })
        let result: any
        try {
          result = await Promise.race([generate, timeout])
        } finally {
          clearTimeout(timer)
        }

        const concern = parseConcern(result?.text)
        if (concern && Array.isArray(event.system)) {
          event.system.push({
            type: "text",
            text: `[Independent advisor — weigh against the evidence and correct course if valid:\n${concern}\n]`,
          })
          audit(`concern injected session=${sessionID} agent=${agent} model=${modelLabel}`)
          console.log(`[advisor] concern injected agent=${agent} model=${modelLabel}`)
          void notice(sessionID, "Advisor concern", concern, "concern").catch((error: any) => {
            audit(`notice failed session=${sessionID} reason=${error?.message || String(error)}`)
          })
        } else {
          audit(`clear session=${sessionID} agent=${agent} model=${modelLabel}`)
          console.log(`[advisor] clear agent=${agent} model=${modelLabel}`)
        }
      } catch (error: any) {
        audit(`skipped session=${event?.sessionID || "?"} reason=${error?.message || String(error)}`)
        console.warn(`[advisor] skipped: ${error?.message || String(error)}`)
      }
    })

    audit(`watchdog active model=${modelLabel} visible=${visible}`)
    audit(`setup hooks=${typeof ctx?.session?.hook} synthetic=${typeof ctx?.session?.synthetic} generate=${typeof ctx?.experimental?.generate?.text} legacy=${typeof ctx?.generate?.text} model=${modelLabel}`)
    console.log(`[advisor] watchdog active model=${modelLabel} visible=${visible}`)
  },
}

export default AdvisorPlugin
export { AdvisorPlugin }

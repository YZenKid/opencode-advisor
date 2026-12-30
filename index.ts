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
//   OPENCHAMBER_ADVISOR_TIMEOUT_MS        max wait for the advisor (default 12000)
//   OPENCHAMBER_ADVISOR_MAX_CALLS         per-session call cap (default 200)
//   OPENCHAMBER_ADVISOR_VISIBLE_MAX       visible notices per session (default 8)
//   OPENCHAMBER_ADVISOR_STATE_TTL_MS      idle TTL for per-session state (default 3600000)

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
  "explore",
  "general",
  "orchestrator",
  "code-reviewer",
  "typescript-reviewer",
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

const TOOL_OUTPUT_MAX_CHARS = 600
const TRANSCRIPT_MAX_CHARS = 9000
const MESSAGE_MAX_CHARS = 4500
const USER_MESSAGE_MAX_CHARS = 2000
const RECENT_MESSAGE_WINDOW = 8
const ADVISOR_ACTIVE_PREFIX = "Independent advisor is watching this session"
const ADVISOR_CONCERN_PREFIX = "Independent advisor concern:"
const SESSION_STATE_TTL_MS = numberEnv("OPENCHAMBER_ADVISOR_STATE_TTL_MS", 3_600_000)
const MAX_TRACKED_SESSIONS = 500

function scrubSecrets(text: string): string {
  return String(text ?? "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Digest|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1: [REDACTED]")
    .replace(/\b(Bearer|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]")
    .replace(/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)\s*[:=]\s*["']?([^\s"',;&]{6,})/gi, "$1=[REDACTED]")
    .replace(/\b([A-Za-z0-9_-]*(?:api[-_]?key|secret[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret)[A-Za-z0-9_-]*)\s*[:=]\s*["']?([^\s"',;&]{6,})/gi, "$1=[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED_TOKEN]")
}

function clip(text: string, max: number): string {
  const clean = scrubSecrets(text).trim()
  if (clean.length <= max) return clean
  if (max <= 1) return clean.slice(0, Math.max(0, max))
  const marker = "…"
  const budget = max - marker.length
  const head = Math.ceil(budget / 2)
  const tail = budget - head
  return `${clean.slice(0, head)}${marker}${tail > 0 ? clean.slice(-tail) : ""}`
}

function contentText(content: any): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((item: any) => {
        if (typeof item === "string") return item
        if (item && typeof item === "object") {
          if (typeof item.text === "string") return item.text
          if (typeof item.content === "string") return item.content
          if (item.content && typeof item.content.text === "string") return item.content.text
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text
  return ""
}

function summarizeInput(input: any): string {
  if (input == null) return ""
  if (typeof input === "string") return clip(input, 400)
  if (typeof input !== "object") return clip(String(input), 400)
  const preferred = ["command", "cmd", "filePath", "file_path", "path", "pattern", "query", "url", "name", "description", "prompt"]
  const bits: string[] = []
  for (const key of preferred) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) {
      bits.push(`${key}=${clip(value, key === "prompt" || key === "description" ? 120 : 400)}`)
    }
  }
  if (bits.length) return clip(bits.join(" "), 600)
  try {
    return clip(JSON.stringify(input), 400)
  } catch {
    return ""
  }
}

const TOOL_PART_TYPES = new Set([
  "tool",
  "tool-call",
  "tool_call",
  "tool-use",
  "tool_use",
  "tool-result",
  "tool_result",
  "tool-invocation",
  "tool_invocation",
])

function toolResultText(result: any): { output: string; error: string } {
  if (result == null) return { output: "", error: "" }
  if (typeof result === "string") return { output: result, error: "" }
  if (typeof result !== "object") return { output: String(result), error: "" }
  if (result.isError === true || result.is_error === true) {
    const message = contentText(result.content) || contentText(result) || "tool error"
    return { output: message, error: message }
  }
  const type = String(result.type || "")
  const value = result.value
  if (type === "text") {
    return { output: typeof value === "string" ? value : contentText(value), error: "" }
  }
  if (type === "content") {
    return { output: contentText(value), error: "" }
  }
  if (type === "json") {
    try {
      return { output: JSON.stringify(value), error: "" }
    } catch {
      return { output: String(value), error: "" }
    }
  }
  if (type === "error") {
    const err = value?.error ?? value
    const message =
      typeof err === "string"
        ? err
        : err && typeof err === "object"
          ? String(err.message ?? err.type ?? JSON.stringify(err))
          : ""
    return { output: contentText(value?.content), error: message || "tool error" }
  }
  const fallback = contentText(result.content) || contentText(value) || contentText(result)
  return { output: fallback, error: "" }
}

function textOfPart(part: any): string {
  if (!part || typeof part !== "object") return ""
  const type = String(part.type || "")
  if (type === "reasoning" || type === "thinking" || /^reasoning/i.test(type)) return ""
  const isTool = TOOL_PART_TYPES.has(type) || typeof part.tool === "string"
  if (isTool) {
    const name = String(part.name ?? part.tool ?? part.toolName ?? part.tool_name ?? "tool")
    const state = part.state && typeof part.state === "object" ? part.state : part
    const input = state.input ?? part.input ?? part.args ?? part.arguments
    const resultObj = part.result !== undefined ? part.result : state.result
    const parsedResult = toolResultText(resultObj)
    const status = String(state.status ?? part.status ?? "").toLowerCase()
    const output =
      typeof state.output === "string"
        ? state.output
        : typeof part.output === "string"
          ? part.output
          : parsedResult.output || contentText(state.content ?? part.content)
    const errorRaw = state.error ?? part.error
    const errorFromState =
      typeof errorRaw === "string"
        ? errorRaw
        : errorRaw && typeof errorRaw === "object"
          ? String(errorRaw.message ?? errorRaw.type ?? JSON.stringify(errorRaw))
          : ""
    const errorMessage = errorFromState || parsedResult.error
    const running = part.running === true || state.running === true
    const resultIsError = resultObj && typeof resultObj === "object" && resultObj.type === "error"
    const failed = part.isFailure === true || part.is_failure === true || Boolean(resultIsError)
    const pieces = [`[tool:${name}]`]
    const summarized = summarizeInput(input)
    if (summarized) pieces.push(`input=${summarized}`)
    if (status === "running" || (running && !output)) pieces.push("status=running")
    if (status === "error" || failed || errorMessage) {
      pieces.push("status=error")
      if (errorMessage) pieces.push(`error=${clip(errorMessage, 500)}`)
    }
    if (output && output.trim()) pieces.push(`output=${clip(output, TOOL_OUTPUT_MAX_CHARS)}`)
    return pieces.join(" ")
  }
  if (type === "text" && typeof part.text === "string") return part.text
  if (typeof part.text === "string") return part.text
  if (part.content && typeof part.content.text === "string") return part.content.text
  return ""
}

function isAdvisorOwnMessage(message: any): boolean {
  if (message?.metadata?.source === "advisor") return true
  const content = message?.content
  const texts = Array.isArray(content)
    ? content.map((item: any) => (typeof item?.text === "string" ? item.text : "")).filter(Boolean)
    : typeof content === "string"
      ? [content]
      : []
  return texts.some(
    (text: string) => text.startsWith(ADVISOR_ACTIVE_PREFIX) || text.startsWith(ADVISOR_CONCERN_PREFIX),
  )
}

function transcriptFrom(messages: any[]): string {
  const entries: { role: string; body: string }[] = []
  for (const message of messages) {
    const role = String(message?.role ?? message?.info?.role ?? "message")
    if (role === "system" || isAdvisorOwnMessage(message)) continue
    const content = message?.content ?? message?.parts
    let body = ""
    if (Array.isArray(content)) {
      body = content.map(textOfPart).filter(Boolean).join("\n").trim()
    } else if (typeof content === "string") {
      body = content.trim()
    }
    if (!body) continue
    entries.push({ role, body: clip(body, MESSAGE_MAX_CHARS) })
  }

  let lastUserIndex = -1
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].role === "user") lastUserIndex = i
  }

  const recentStart = Math.max(0, entries.length - RECENT_MESSAGE_WINDOW)
  const recent = entries.slice(recentStart)
  const lastUserInRecent = lastUserIndex >= recentStart
  const pinned: string[] = []
  let budget = TRANSCRIPT_MAX_CHARS
  if (lastUserIndex >= 0 && !lastUserInRecent) {
    const line = `user: ${clip(entries[lastUserIndex].body, USER_MESSAGE_MAX_CHARS)}`
    pinned.push(line)
    budget -= line.length + 1
  }
  let recentUserLine = ""
  if (lastUserInRecent) {
    recentUserLine = `user: ${clip(entries[lastUserIndex].body, USER_MESSAGE_MAX_CHARS)}`
    budget -= recentUserLine.length + 1
  }

  const kept: string[] = []
  let total = 0
  let userPushed = lastUserInRecent ? false : true
  for (let i = recent.length - 1; i >= 0; i--) {
    if (recentStart + i === lastUserIndex) {
      kept.push(recentUserLine)
      userPushed = true
      continue
    }
    const remaining = budget - total
    if (remaining <= 0) {
      if (!userPushed) {
        kept.push(recentUserLine)
        userPushed = true
      }
      break
    }
    const line = `${recent[i].role}: ${recent[i].body}`
    const clipped = line.length > remaining ? clip(line, remaining) : line
    kept.push(clipped)
    total += clipped.length + 1
  }
  kept.reverse()
  const joined = [...pinned, ...kept].join("\n")
  return joined.length > TRANSCRIPT_MAX_CHARS ? clip(joined, TRANSCRIPT_MAX_CHARS) : joined
}

const ADVISOR_INSTRUCTIONS = `You are an independent advisor watching another coding agent's live trajectory. You have no shared history with that agent; judge only the concrete evidence below.

Tool calls appear as [tool:name] with input=... and output=... (output and errors are included, truncated when long). Judge claims against that visible evidence; do not claim a tool result is missing when output is shown, and do not invent evidence when output is truncated.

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
  if (!clean) return null
  const concerns = clean
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*CONCERN\s*:\s*(.*)$/i)?.[1]?.trim())
    .filter(Boolean)
  if (concerns.length) return concerns.join("\n")
  if (/^ok(?:ay)?[\s.!,]*$/i.test(clean)) return null
  if (
    /^(?:ok(?:ay)?[,.!]?\s+)?no\s+(?:concrete\s+)?concerns?\b/i.test(clean) &&
    !/\b(?:but|however|except|although|yet)\b/i.test(clean)
  ) {
    return null
  }
  return clean
}

const AdvisorPlugin = {
  id: "advisor",

  async setup(ctx: any) {
    if (process.env.OPENCHAMBER_ADVISOR_DISABLED === "1") return

    const model = advisorModel()
    const modelLabel = `${model.providerID}/${model.id}`
    const minInterval = numberEnv("OPENCHAMBER_ADVISOR_MIN_INTERVAL_MS", 4000)
    const timeoutMs = numberEnv("OPENCHAMBER_ADVISOR_TIMEOUT_MS", 12000)
    const maxCalls = numberEnv("OPENCHAMBER_ADVISOR_MAX_CALLS", 200)
    const visible = process.env.OPENCHAMBER_ADVISOR_VISIBLE !== "0"
    const visibleMax = numberEnv("OPENCHAMBER_ADVISOR_VISIBLE_MAX", 8)
    const lastRun = new Map<string, number>()
    const callCount = new Map<string, number>()
    const noticeCount = new Map<string, number>()
    const announced = new Set<string>()
    const seenConcerns = new Map<string, Set<string>>()
    const lastSeen = new Map<string, number>()
    const pending = new Map<string, Promise<any>>()

    const pruneSessions = (now: number, activeSessionID?: string) => {
      for (const [id, seenAt] of lastSeen) {
        if (id === activeSessionID || now - seenAt < SESSION_STATE_TTL_MS) continue
        lastRun.delete(id)
        callCount.delete(id)
        noticeCount.delete(id)
        announced.delete(id)
        seenConcerns.delete(id)
        lastSeen.delete(id)
      }
      if (lastSeen.size <= MAX_TRACKED_SESSIONS) return
      const oldest = [...lastSeen.entries()]
        .filter(([id]) => id !== activeSessionID)
        .sort((left, right) => left[1] - right[1])
      for (let i = 0; i < oldest.length && lastSeen.size > MAX_TRACKED_SESSIONS; i++) {
        const id = oldest[i][0]
        lastRun.delete(id)
        callCount.delete(id)
        noticeCount.delete(id)
        announced.delete(id)
        seenConcerns.delete(id)
        lastSeen.delete(id)
      }
    }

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
        const agent = String(event?.agent || "").toLowerCase()
        if (!sessionID || REVIEWER_AGENTS.has(agent)) return
        if (!Array.isArray(event?.messages) || event.messages.length < 2) return
        if (!Array.isArray(event?.system)) return

        const now = Date.now()
        pruneSessions(now)
        lastSeen.set(sessionID, now)
        pruneSessions(now, sessionID)
        if (pending.has(sessionID)) {
          audit(`skipped session=${sessionID} agent=${agent} reason=in-flight`)
          return
        }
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

        const generate =
          typeof ctx.experimental?.generate?.text === "function"
            ? ctx.experimental.generate.text({ model, prompt: ADVISOR_INSTRUCTIONS + transcript })
            : typeof ctx.generate?.text === "function"
              ? ctx.generate.text({ model, prompt: ADVISOR_INSTRUCTIONS + transcript })
              : null
        if (!generate) {
          audit(`skipped session=${sessionID} agent=${agent} reason=no generate api`)
          return
        }
        const tracked = Promise.resolve(generate)
        pending.set(sessionID, tracked)
        void tracked.then(
          () => {
            if (pending.get(sessionID) === tracked) pending.delete(sessionID)
          },
          () => {
            if (pending.get(sessionID) === tracked) pending.delete(sessionID)
          },
        )

        let timer: any
        const timeout = new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("advisor timeout")), timeoutMs)
        })
        let result: any
        try {
          result = await Promise.race([tracked, timeout])
        } finally {
          clearTimeout(timer)
        }

        const parsed = parseConcern(result?.text)
        const concern = parsed ? clip(parsed, 2000) : ""
        if (concern) {
          event.system.push({
            type: "text",
            text: `[Independent advisor — weigh against the evidence and correct course if valid:\n${concern}\n]`,
          })
          audit(`concern injected session=${sessionID} agent=${agent} model=${modelLabel}`)
          console.log(`[advisor] concern injected agent=${agent} model=${modelLabel}`)
          void notice(sessionID, "Advisor concern", `${ADVISOR_CONCERN_PREFIX} ${concern}`, "concern").catch((error: any) => {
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
export { AdvisorPlugin, clip, isAdvisorOwnMessage, parseConcern, textOfPart, transcriptFrom }

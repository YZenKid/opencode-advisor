# opencode-advisor

Independent live advisor hook for OpenCode V2. It watches every model call via
`session.hook("context")`, asks a separate model for a concrete, actionable
risk, injects valid concerns into `event.system`, and posts visible
`session.synthetic` notices (`Advisor active` / `Advisor concern`) without
waking the agent (`resume: false`).

For Codex CLI and Claude Code ports, see
[independent-advisor](https://github.com/YZenKid/independent-advisor).

## Install

```sh
opencode plugin add YZenKid/opencode-advisor
```

Select the advisor model with OpenCode's provider/model notation:

```sh
export OPENCHAMBER_ADVISOR_MODEL=provider/model
```

Configure the chosen provider through OpenCode as usual. The advisor uses
`ctx.experimental.generate.text`, so it does not require a separate API key.

## Transcript visibility

The advisor transcript includes tool calls and tool results:

- `[tool:name] input=... output=...`
- error output and `status=error`
- running tool calls without a result

Tool inputs and outputs are clipped while preserving both the beginning and
the end, so errors at the tail of a long output remain visible. Reasoning,
thinking, system messages, and the advisor's own notices are excluded. The
transcript is bounded to 9,000 characters, preserving the latest user
constraint and the most recent messages.

Secret redaction is best effort. The endpoint/model used for the advisory check
receives transcript content, so use a provider you trust.

## Environment overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENCHAMBER_ADVISOR_DISABLED=1` | off | Disable the advisor |
| `OPENCHAMBER_ADVISOR_VISIBLE=0` | visible | Keep system injection, hide chat notices |
| `OPENCHAMBER_ADVISOR_MODEL=provider/model` | `magpie/group/high` | Advisor model |
| `OPENCHAMBER_ADVISOR_MIN_INTERVAL_MS` | `4000` | Cooldown between checks |
| `OPENCHAMBER_ADVISOR_TIMEOUT_MS` | `12000` | Maximum wait before the hook returns |
| `OPENCHAMBER_ADVISOR_MAX_CALLS` | `200` | Per-session model call cap |
| `OPENCHAMBER_ADVISOR_VISIBLE_MAX` | `8` | Visible notices per session |
| `OPENCHAMBER_ADVISOR_STATE_TTL_MS` | `3600000` | Idle TTL for per-session state |
| `OPENCHAMBER_ADVISOR_LOG` | `/tmp/opencode/advisor.log` | Best-effort audit log |

State is bounded to 500 sessions. Idle sessions are pruned as events arrive.
`OPENCHAMBER_ADVISOR_TIMEOUT_MS` stops waiting for a slow model call; because
the OpenCode generate API does not expose cancellation, the underlying promise
may still settle later. Overlapping checks for the same session are skipped
until that pending promise settles, preventing unbounded in-flight calls.

## Behavior

- Any error fails open: the hook never blocks or edits files.
- A concern is injected only when the model returns a concrete `CONCERN:` line
  or a non-clear response. Clear responses include `OK` and
  "no concrete concerns" without a contradictory `but`/`however`.
- Reviewer agents and subagent names in the exclusion list are skipped.
- Advisor notices are filtered from the next transcript even if metadata is
  stripped during message conversion.

## Tests

```sh
bun test/advisor.test.ts
bun build index.ts --target=bun --outfile=/tmp/opencode-advisor.js
```

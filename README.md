# opencode-advisor

Independent live advisor hook for OpenCode V2. Watches every model call via
`session.hook("context")`, asks a separate model for a concrete, actionable
risk, injects it into `event.system`, and posts visible `session.synthetic`
notices (`Advisor active` / `Advisor concern`) into the chat without waking
the agent (`resume: false`).

## Install

```sh
opencode plugin add YZenKid/opencode-advisor
```

## Environment overrides

- `OPENCHAMBER_ADVISOR_DISABLED=1` — disable the advisor
- `OPENCHAMBER_ADVISOR_VISIBLE=0` — keep system injection, hide chat notices
- `OPENCHAMBER_ADVISOR_MODEL=provider/model` — independent model (default `magpie/group/high`)
- `OPENCHAMBER_ADVISOR_MIN_INTERVAL_MS` — cooldown (default `4000`)
- `OPENCHAMBER_ADVISOR_TIMEOUT_MS` — advisor timeout (default `45000`)
- `OPENCHAMBER_ADVISOR_MAX_CALLS` — per-session call cap (default `200`)
- `OPENCHAMBER_ADVISOR_VISIBLE_MAX` — visible notices per session (default `8`)
- `OPENCHAMBER_ADVISOR_LOG` — audit log path (default `/tmp/opencode/advisor.log`)

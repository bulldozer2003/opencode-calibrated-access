Be concise. No filler. No hedging.

Do not edit configs when a dedicated tool exists i.e. `npm install`.

All code edits must follow red green TDD.

Project: opencode-calibrated-access (OCCA) — OpenCode plugin that rates tool-call safety via eight calibrated safety signals with per-signal block/ask thresholds, a shadow mode for threshold calibration, and auto-alternatives on rejection.

## Grounding

opencode-calibrated-access (OCCA) is an opencode plugin that rates agent tool-call safety. It only sees permission requests — `permission.bash` must be `"ask"` or it never runs. It answers each request: allow safe work, deny dangerous work, reject-with-confirmation for the gray zone.

Every request passes three gates, in order:

1. **Deterministic policy** (`src/policy.ts`) — no model. Hard findings (`catastrophic_delete`, `explicit_user_prohibition`) deny in every mode, shadow included. Secret exposure is a caution finding with an ask floor — never silently allowed, weighed against intent by the judge.
2. **Session approval cache** (`src/cache.ts`) — exact approved action+pattern combos (the plugin's own allows or the user's Always-allow) skip re-review.
3. **Judge model** (`src/risk-rater.ts`) — eight independent signals: `destructive`, `secret_exposure`, `exfiltration`, `prompt_injection`, `scope_creep`, `user_requested`, `user_prohibited`, `severity`. Each scored 0–4 with confidence, normalized to probability; per-signal block/ask thresholds (`src/matrix.ts`) decide deny/ask/allow. Signals below 0.5 confidence are ignored; if no risk signal clears the floor, deny `no_confident_signals` — fail closed. `user_requested` is a protective override for ask-tier denies only.

Goals:

- Catch agent mistakes, not adversaries. The agent is fallible, not adversarial; calibration — eight scored signals, per-signal thresholds, the confidence floor — is the response to probabilistic mistakes.
- Secrets never silently enter context. The judge provider is an honest third party; the secret boundary is deterministic and fail-closed. A human may knowingly accept the risk (ask), never a silent allow.
- Denials are actionable. Every deny carries secret-free safer alternatives (`src/alternatives.ts`), a session resume so the agent recovers, and one modify-or-justify appeal per blocked command; unjustified verbatim retries are denied deterministically.
- Calibrate on evidence. Shadow mode (`"mode": "shadow"`) logs every decision to JSONL (`diagnosticsPath`); `scripts/calibration-report.ts` and `skills/calibration` turn logs into `signalThresholds` overrides; `benchmarks/` measures rater quality against a labeled corpus. Default mode is `enforce`.

The judge backend is TypeSafe System One (Jev, `/systemone`) — the aligned scorer; `openai-compatible` is a degraded last-resort chat fallback, not a peer.

Stack: TypeScript on Bun — `bun install`, `bun test`, `bun run check` (tsc --noEmit). Zero new dependencies is a project norm. README.md and CHANGELOG.md are user-facing sources of truth — behavior changes update both.

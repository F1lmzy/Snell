# Workshop Playbooks

Workshop-scale multi-agent workflows modeled on Mitchell Hashimoto's software factory, sized for a single engineer to maintain full situational awareness.

## Operating Rules
- **WIP Cap:** Run at most **2–3 active `workshop-task` worktrees** at once.
- **Diff Cap:** Keep each atomic task under **~400 lines** so human review takes less than 5 minutes.
- **Deterministic Gates:** Always verify with `scripts/verify.sh` (0 LLM tokens): TypeScript typecheck, preset validation, Rust clippy, Rust workspace tests, and Playwright e2e.
- **Cross-Family Review:** OpenCode Go writes, ChatGPT Pro plans, Gemini Pro explores and adversarially reviews.
- **Base Branch:** Worktrees branch from local `main` (this repository currently has no git remote).

## Playbooks
1. `workshop-plan.yaml` — Maps the codebase (Gemini Pro) and breaks a feature into 3–8 atomic tasks (ChatGPT Pro) behind a human approval gate.
2. `workshop-task.yaml` — Daily driver for a single atomic task: Explore → Implement (OpenCode Go) → Verify Script → Human Gate → Adversarial Review (Gemini Pro, max 2 rework loops) → Final Verify.
3. `bug-repro.yaml` — Investigates bug reports from first principles (Gemini Pro), writes a failing repro test first, pauses for triage, then fixes and adversarially reviews.

## Verification Commands (`scripts/verify.sh`)
- `npm run typecheck`
- `npm run validate:presets`
- `cargo clippy --workspace --all-targets`
- `cargo test --workspace`
- `npx playwright test` against a dedicated Vite port (`BASE_URL`)

## Recommended Matching Paseo Agent Profiles (for ad-hoc chat & `/paseo-*` skills)
- `repo-explorer`: Gemini Pro (Read-only / High) — `antigravity/gemini-4-neon` — Codebase mapping and Context Briefs.
- `adversarial-reviewer`: Gemini Pro (Read-only / High) — `antigravity/gemini-4-neon` — Post-approval hostile code review.
- `architect`: ChatGPT Pro / Codex (Read-only / High) — `codex/gpt-5.5` (verify model ID once the Codex provider is enabled) — Feature planning and critical-path core edits.
- `craftsman`: OpenCode Go Flash model (Default) — `opencode/deepseek-v4.1-flash-free` (fallbacks: `mimo-v2.6-flash-free`, `nemotron-3.5-lightning-free`) — Isolated worktree implementation.

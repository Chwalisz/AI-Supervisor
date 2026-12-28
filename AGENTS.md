# AGENTS.md

This repository contains AI-Supervisor: a human-oversight skill for AI agents, plus the local bridge and the relay it talks to.

- The skill lives in `skills/ai-supervisor/` (open Agent Skills format). `.agents/skills/ai-supervisor` and `.claude/skills/ai-supervisor` are symlinks to it, so Codex, Antigravity, Copilot, Cursor and Claude Code all find it from the repository root.
- Do not add network access, environment reads, subprocesses or keys to the skill scripts. `bridge/test/skill.test.mjs` enforces the rules and CI runs the SkillSpector gate.
- Run `npm test` before finishing a change. Run `npm run package` after editing the skill; it validates the skill and rebuilds `dist/`.
- The wire protocol identifier `supervisor-link/v1` is part of every signature. Never rename it.

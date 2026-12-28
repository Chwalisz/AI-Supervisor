# Contributing

1. Node.js 22.21 or newer. No runtime dependencies are allowed in `skills/` and `bridge/`.
2. `npm test` runs layout checks, relay tests and bridge tests.
3. Skill scripts must pass `skillspector scan skills/ai-supervisor --no-llm --fail-on-findings --fail-on-incomplete --min-coverage 100` (`pip install skillspector`). Avoid template literals with interpolation, functions named `run`, `check` or `exec`, URLs, network modules, `process.env` and subprocesses in the skill.
4. Keep `SKILL.md` under 500 lines, `name` equal to the folder name, `description` at most 1024 characters. `npm run validate` checks this.
5. Documentation is bilingual: change `README.md` and `README.pl.md` together.
6. By contributing you agree your work is licensed under Apache 2.0. Add an entry to CHANGELOG.md for user-visible changes.
7. The Android reviewer app is developed in a separate private repository. Protocol changes must update `relay/vectors/protocol-v1.json`.

# Changelog

All notable changes to AI-Supervisor. Format: [Keep a Changelog](https://keepachangelog.com), versioning: [Semantic Versioning](https://semver.org). The skill, the bridge and the relay share one version.

## [0.1.0] - 2026-12-28

First public pre-release.

### Added
- Skill `ai-supervisor` (Agent Skills format): chain, next, progress, report, await, verify and status scripts working on local files only.
- Bridge: device key, hash-chained ledger, signature checks, transport ladder (WebSocket, long-poll, short-poll, proxy variants), `doctor` self-test, Claude Code hooks (strict gate, stop reminder), Linux installer with separate accounts.
- Relay: Cloudflare Worker with Durable Object, signed HTTP requests, pairing, delegated read-only keys, content-free push pings.
- Protocol `supervisor-link/v1` with test vectors.
- Repository layout for Claude Code (plugin and marketplace), Codex, Antigravity, Copilot, Cursor; upload ZIPs for ChatGPT and Perplexity (`npm run package`).
- English and Polish README, CI with tests and the SkillSpector gate.

### Security
- NVIDIA SkillSpector 2.14.0 static scan of the skill: 0/100, LOW, SAFE, coverage 100%.

### Licence
- Apache License 2.0.

### Not yet verified
- Real phone, Firebase delivery, real systemd start, real Claude Code policy handling, installs in Antigravity, ChatGPT and Perplexity, production Cloudflare deployment.

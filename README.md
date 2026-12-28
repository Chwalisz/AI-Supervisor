# AI-Supervisor

**Human oversight for AI agents.** An agent skill that reports finished work to a human reviewer on their phone and waits for a signed decision: **accept**, **reject** or **modify**. It works when the AI machine sits behind a firewall that allows only outbound HTTPS (443).

[Polski: README.pl.md](README.pl.md)

![SkillSpector risk score of the AI-Supervisor skill: 0 out of 100, LOW, SAFE](docs/skillspector-score.svg)

**Security check:** the skill was scanned with [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) 2.14.0 (static scan, full coverage) and received **0/100, severity LOW, recommendation SAFE**, the best possible result. CI repeats the scan on every change and fails the build if the result gets worse. This is evidence, not a guarantee: the LLM stage of SkillSpector has not been run, and the skill is only one part of the system (see [Security design](#security-design)).

> **Status: pre-release (0.1).** Protocol, relay, bridge and skill are implemented and tested in simulated networks. The Android reviewer app lives in a separate private repository. Real-world checks (real phone, real Claude Code policy, production relay) are listed under [Not yet verified](#not-yet-verified).

## Why

Agents finish tasks faster than people can watch them. AI-Supervisor turns "the agent says it is done" into a reviewed hand-over: the agent reports a summary, test results and artifact hashes, a person decides on a phone, and the agent only continues when the decision arrives with a valid signature.

## How it works

```
agent + skill ──files──> bridge ──outbound 443──> relay ──push──> reviewer app
 (no network,          (keys, ledger,         (Cloudflare Worker,   (phone: accept /
  no keys)              signature checks)      holds no keys)        reject / modify)
```

- **Skill** (`skills/ai-supervisor/`): small Node scripts that only read and write local files. No network, no keys, no environment access, no subprocesses. This is what an agent loads.
- **Bridge** (`bridge/`): a separate process, run by a person, that holds the device key, signs and sends reports, verifies reviewer signatures and keeps a hash-chained ledger. It includes `doctor`, a self-test that finds out which transport works in your network, and an installer with Claude Code hooks (a strict gate and a stop reminder).
- **Relay** (`relay/`): a Cloudflare Worker with a Durable Object that passes messages between bridge and reviewer. It holds no signing key and can be hosted on the free tier.
- **Reviewer app**: Android (private repository). A web and an Apple client are planned after the MVP.

### Task types

- **Sequential**: an ordered chain. The next task starts only after the previous one is accepted. *Accept* adds it to the accepted list, can attach release info and allow a deploy, and releases the next task. *Reject* halts the chain. *Modify* reruns the task with a new context item from the reviewer.
- **Parallel**: independent tasks reported in any order; one decision never blocks another.

## Install

Pick the harness you use. The skill folder follows the open [Agent Skills](https://agentskills.io) format.

| Harness | How |
|---|---|
| **Claude Code** (CLI, VS Code) | `/plugin marketplace add Chwalisz/AI-Supervisor` then `/plugin install ai-supervisor@ai-supervisor`. Or copy `skills/ai-supervisor` to `~/.claude/skills/` (personal) or `.claude/skills/` (project). |
| **OpenAI Codex** | Open the repo: Codex reads `.agents/skills/`. User-wide: copy to `~/.agents/skills/`. |
| **Google Antigravity** | Open the repo: workspace skills are read from `.agents/skills/`. Global: `~/.gemini/config/skills/`. |
| **GitHub Copilot, Cursor, Gemini CLI** | Read `.agents/skills/` or `.claude/skills/` in the repo (Gemini CLI also `.gemini/skills/`). |
| **ChatGPT** | Build `dist/ai-supervisor-chatgpt.zip` (`npm run package`, or download from Releases) and upload it under Plugins, Skills, Create, Upload (paid plans). |
| **Perplexity** | Upload `dist/ai-supervisor-perplexity.zip` (SKILL.md at the archive root) under Plugins, Add custom, Skill. |

ChatGPT and Perplexity run the skill in their own cloud sandbox, which cannot reach a bridge on your machine. Use them only if you can run a bridge reachable from that sandbox; the primary targets are agents that run on a machine where you can install the bridge (Claude Code, Codex, Antigravity, Copilot, Cursor, local agents).

### Bridge

```
cd bridge
node bin/supervisor-bridge.mjs init       # keys and config
node bin/supervisor-bridge.mjs doctor     # picks a working transport, writes an IT request if the network blocks it
node bin/supervisor-bridge.mjs pair       # prints a pairing link and a code for the reviewer app
node bin/supervisor-bridge.mjs run
```

On Linux with systemd, `bridge/deploy/install.sh` installs the bridge under its own account (`supervisor`), puts the agent in a separate group and can write a managed Claude Code policy. Run it with `--help` first.

## Security design

- Reviewer decisions are ECDSA P-256 signatures over canonical JSON; the skill verifies them before it shows a decision, and replayed, expired or out-of-order messages are rejected.
- Only summaries and hashes go to the relay; logs and artifacts stay on the agent machine. The relay can read those summaries (end-to-end encryption is planned after the MVP), but it holds no key that can sign a decision, and the push service receives content-free pings only.
- Pairing uses a 6-digit code typed by a human (short authentication string).
- The skill is scanned with [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) (`--no-llm`, full coverage; CI gate). Current result: 0/100, LOW, SAFE (see the scale above).
- Claude Code hooks are a guard rail, not a hard boundary. Isolation relies on the bridge running as another account (level L1).
- `doctor` never tries to bypass proxies or TLS inspection; if the network blocks all transports it produces a request for your IT team.

Details: [SECURITY.md](SECURITY.md).

## Repository layout

```
.claude-plugin/        Claude Code plugin and marketplace manifests
skills/ai-supervisor/  the skill (canonical): SKILL.md, scripts/, agents/openai.yaml
.agents/skills/        symlink for Codex, Antigravity, Copilot, Cursor
.claude/skills/        symlink for Claude Code project use
bridge/                bridge, hooks, installer, tests
relay/                 Cloudflare Worker relay, protocol vectors, tests
scripts/               skill validation and ZIP packaging
test/                  repository layout tests
AGENTS.md  GEMINI.md   instructions for agents working on this repo
```

Internal identifiers keep the protocol name `supervisor-link/v1` (part of every signature), the contract directory `.supervisor` and the install prefix `/opt/supervisor-link`. Symlinks need `git config core.symlinks true` on Windows.

## Development

```
npm test            # layout, relay and bridge tests
npm run package     # validate the skill and build dist/*.zip
skillspector scan skills/ai-supervisor --no-llm --fail-on-findings --fail-on-incomplete --min-coverage 100
```

## Not yet verified

Behaviour on a real phone (Keystore, biometrics, notifications), Firebase delivery, a real systemd service start, real Claude Code handling of managed policy and hooks, installation of the skill in Antigravity, ChatGPT and Perplexity (layouts follow their documentation, not tested here), `claude plugin validate`, a production Cloudflare deployment and real corporate networks.

## Licence

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).

## Versioning and release notes

Semantic Versioning. The version lives in `package.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and `metadata.version` in `SKILL.md`; a test keeps them equal and equal to the newest entry of [CHANGELOG.md](CHANGELOG.md). Releasing: bump all four with `npm run bump -- X.Y.Z`, write the changelog entry, tag `vX.Y.Z`. The release workflow publishes the two upload ZIPs with the changelog entry as release notes.

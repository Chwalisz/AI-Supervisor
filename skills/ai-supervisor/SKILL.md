---
name: ai-supervisor
description: Reports finished tasks to a human reviewer through a local supervisor bridge, waits for the signed reviewer decision (accept, reject or modify) and tells which task of a supervised task chain may start next. Use when the user asks to report a finished task to the supervisor, to wait for the reviewer decision, or to run work as a supervised task chain.
license: Apache-2.0
compatibility: Needs Node.js 22 or newer and a local AI-Supervisor bridge process that holds the keys and the network connection. The skill itself reads and writes only local files.
metadata:
  version: "0.1.0"
  project: AI-Supervisor
  protocol: supervisor-link/v1
---

# AI-Supervisor

This skill connects the current work to a human reviewer. It only reads and writes local files in a contract directory (default `.supervisor`). A separate bridge process, installed by a person, signs and transports the messages. The skill itself has no network access and no signing keys.

## Workflow

1. If the work is an ordered list of tasks, declare it once: `node scripts/chain.mjs chain.json`. The file has `chain_id` and `tasks` (a list of `task_id` and `title`). Only the first task may start.
2. Ask which task may start: `node scripts/next.mjs --chain CHAIN_ID`. Exit code 0 means ready, 6 means waiting for a decision, 7 means the chain is halted or aborted, 8 means the chain is complete. A ready task can carry `context` items written by the reviewer in an earlier attempt.
3. Optionally mark the start: `node scripts/progress.mjs --task TASK_ID --state RUNNING`.
4. Do the work and run the tests.
5. Report the result: `node scripts/report.mjs review.json` (or `-` to read stdin). The JSON holds `task_id`, `title`, `mode` (`SEQUENTIAL` or `PARALLEL`), `chain_id` and `position` (sequential only), `run_id` (new for every attempt), `attempt`, `summary`, `tests` (`passed`, `failed`, `skipped`, `duration_s`), `artifacts` (`name`, `sha256`, `size`), `context_hash`, `agent` (`name`, `version`, `kind`) and optional `resource_key`, `risk`.
6. Wait for the decision: `node scripts/await.mjs --task TASK_ID --run RUN_ID --timeout 900`. The script prints the decision only after verifying the reviewer signature.

## Acting on the decision

- `ACCEPT`: the task is done. For a chain, call `next.mjs` again. Deploy only when the decision says `deploy` is `stage` or `prod`, and only through the project's own release process.
- `REJECT`: stop work on that task. If the task belongs to a chain, the chain is halted until the reviewer decides.
- `MODIFY`: start a new attempt with a new `run_id` and `attempt` increased by one. Use the reviewer `comment` and `context_item` as guidance together with your own judgment.
- Parallel tasks do not wait for each other. Report each one when it is finished and read each decision separately.

## Exit codes

0 success, 2 invalid input or rejected by the bridge, 3 timeout, 4 verification failed, 5 decision expired, 6 blocked, 7 halted, 8 chain complete, 10 degraded connection, 20 bridge not reachable.

## Checking the connection

`node scripts/status.mjs` shows the bridge heartbeat and the transport in use. Exit code 20 means the bridge is not running; ask the user to start it.

## Notes

- Messages the bridge could not verify are never delivered as decisions. A failed verification means the file must not be used.
- A report stays queued in the outbox when the bridge is offline and is sent when it returns.

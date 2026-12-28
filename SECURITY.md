# Contributing

AI-Supervisor is **open source, closed contribution**. The code is published under the Apache License 2.0 so you can read, audit, use, fork and modify it. The maintainers do not accept pull requests, and unsolicited pull requests will be closed without review.

## Why

This is a security tool. Every line in the skill, the bridge and the relay is part of the trust boundary, and each change needs a full review against the threat model, the protocol vectors and the SkillSpector gate. A small team can keep that bar only by writing the code itself. This is not a judgement of your work.

## What you can do

- **Report a bug or request a feature:** open an issue with the version, your environment and steps to reproduce. We read every issue but cannot promise a response time or a fix.
- **Report a vulnerability:** do not open an issue. Use GitHub "Report a vulnerability" (see [SECURITY.md](SECURITY.md)).
- **Fork it:** Apache 2.0 allows you to maintain your own fork, including for commercial use. Keep the licence and the NOTICE file.

## Test keys are public

`relay/vectors/test-keys.json` contains published test-only keys for protocol vectors. They are not secrets. Never use or trust them.

## For maintainers

Before a release run `npm test`, `npm run package` and the SkillSpector gate from the README, and add an entry to `CHANGELOG.md`.

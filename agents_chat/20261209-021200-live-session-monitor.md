# Live session monitor

## Summary

Add a read-only local event source for a future TalkPet client. The user requested
a listening implementation and a pull request, with character design considered
separately.

## Code Highlights

- `bin/live-monitor.mjs`: native notifications when available, periodic
  reconciliation, incremental byte offsets, partial-line handling, and sanitized
  Codex/Claude lifecycle observations.
- `bin/talk-replay.mjs`: opt-in watch subcommand, without a network listener.
- `src/cli/live-monitor.test.ts`: synthetic filesystem and classification tests.
- `docs/live-monitor.md` and `tasks.md`: contract, limitations and follow-ups.

## Self-Tests

- Attempted `git ls-remote https://github.com/yfge/TalkReplay.git HEAD` in the
  execution environment: failed because github.com could not be resolved.
- No local pnpm installation or repository checkout was available; the local
  Husky hook, lint, formatting, Vitest, and build have not been executed.
- Expected CI validation: pnpm lint, pnpm test:ci, pnpm build.
- A draft PR is required pending CI; do not merge without verification.

## Risks and Follow-ups

Native filesystem behavior and modern real-world desktop events are unverified.
The watcher does not reconstruct initial state, expose approval status, or
guarantee detection of same-inode rewrites between scans. Keep the existing
historical ingestion untouched. No character assets or UI are included.

# Local Agent Activity Monitor

An opt-in local event stream for future desktop clients. This does not start the
web server or expose a network endpoint.

```bash
node bin/talk-replay.mjs watch
# After packaging this version:
npx talk-replay watch
```

Set `CODEX_ROOT` / `CLAUDE_ROOT` (or the corresponding `NEXT_PUBLIC_*`
variables) to override the default home-directory roots. Web settings are not
read by this standalone command.

Each stdout line contains only `provider`, an opaque path-derived
`sessionKey`, `kind`, and `observedAt` (local observation time in UTC).
Errors go to stderr. No message text, prompts, command arguments, tool output,
or credentials are included. A desktop process may subscribe by spawning the
command and reading stdout. Stop with Ctrl+C or SIGTERM.

Existing files are initially positioned at EOF; new files are read from the
beginning. Recursive native notifications wake a debounced scan where supported;
a two-second reconciliation scan handles missing notifications and new folders.
The monitor reads only appended bytes and handles partial lines, file replacement,
observed truncation, malformed records and oversized lines (1 MiB limit).
It does not follow directory symlinks.

The events are observations, not a complete agent state machine. A completion
is emitted only when an explicit matching record is seen; lack of activity is
not proof of idleness. A consumer should keep unknown states and handle
`reset` / `removed`. Duplicate semantic observations are possible when a
provider logs the same action in more than one event format. State and byte
offsets are in memory only. Same-inode rewrites that regrow past the old offset
between scans cannot reliably be detected. A directory scan still enumerates
historical files; large history performance has not been benchmarked.

The original transcript parsers and UI are unchanged. This sidecar deliberately
reads lifecycle envelopes before historical normalization, which currently
drops some event types. A future shared event model should reuse the existing
schema mappings and join the live session key with replay IDs.

First scope: Codex and Claude JSONL, read-only. Cursor/Gemini/DSH, desktop
approval hooks, durable checkpoints, and pet animations are out of scope.

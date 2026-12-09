import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** @typedef {"codex" | "claude"} Provider */
/** @typedef {"turn-started" | "turn-completed" | "turn-aborted" | "tool-started" | "tool-finished" | "activity" | "error" | "reset" | "removed"} EventKind */
/** @typedef {{provider: Provider, sessionKey: string, kind: EventKind, observedAt: string}} LiveEvent */
/** @typedef {{dev: number, ino: number, offset: number, pending: Buffer, discard: boolean}} Cursor */
/** @typedef {{provider: Provider, file: string, cursor: Cursor}} TrackedFile */

const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Lifecycle observations, not authoritative runtime state. Never emit message
 * bodies, command arguments, tool output or authentication data.
 * @param {Provider} provider
 * @param {unknown} entry
 * @returns {EventKind | null}
 */
export function classifyLogEntry(provider, entry) {
  if (!isRecord(entry)) return null;

  if (provider === "codex") {
    const payload = isRecord(entry.payload) ? entry.payload : {};
    if (entry.type === "event_msg") {
      switch (payload.type) {
        case "task_started":
        case "turn_started":
          return "turn-started";
        case "task_complete":
        case "turn_completed":
          return "turn-completed";
        case "turn_aborted":
          return "turn-aborted";
        case "error":
          return "error";
        case "agent_reasoning":
        case "agent_message":
          return "activity";
        default:
          return null;
      }
    }
    if (entry.type === "response_item") {
      switch (payload.type) {
        case "function_call":
        case "custom_tool_call":
          return "tool-started";
        case "function_call_output":
        case "custom_tool_call_output":
          return "tool-finished";
        case "reasoning":
        case "message":
          return "activity";
        default:
          return null;
      }
    }
    if (entry.type === "item.started" || entry.type === "item.completed") {
      const item = isRecord(entry.item) ? entry.item : {};
      if (
        ["command_execution", "file_change", "mcp_tool_call", "web_search"].some(
          (type) => type === item.type,
        )
      ) {
        return entry.type === "item.started" ? "tool-started" : "tool-finished";
      }
      return "activity";
    }
    if (entry.type === "turn.started") return "turn-started";
    if (entry.type === "turn.completed") return "turn-completed";
    if (entry.type === "turn.failed" || entry.type === "error") return "error";
    return null;
  }

  if (entry.isApiErrorMessage === true) return "error";
  const message = isRecord(entry.message) ? entry.message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  if (entry.type === "user") {
    if (content.some((part) => isRecord(part) && part.type === "tool_result")) {
      return "tool-finished";
    }
    // A synthetic or sidechain message need not start a user turn.
    return "activity";
  }
  if (entry.type === "assistant") {
    if (content.some((part) => isRecord(part) && part.type === "tool_use")) {
      return "tool-started";
    }
    if (message.stop_reason === "end_turn") return "turn-completed";
    return "activity";
  }
  return null;
}

/** @param {string} root @returns {Promise<string[]>} */
async function collectFiles(root) {
  /** @type {string[]} */
  const files = [];
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop();
    if (!dir) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(file);
    }
  }
  return files;
}

/** @param {unknown} error */
function missing(error) {
  return isRecord(error) && error.code === "ENOENT";
}

/** @param {string} file @param {Provider} provider */
function sessionKey(file, provider) {
  return createHash("sha256").update(provider).update("\0").update(file).digest("hex");
}

/**
 * Consume complete newline-delimited records. Pending bytes preserve UTF-8
 * boundaries; oversized records are discarded through the next newline.
 * @param {Cursor} cursor
 * @param {Buffer} chunk
 * @param {(entry: unknown) => void} onEntry
 */
function consume(cursor, chunk, onEntry) {
  let start = 0;
  while (start < chunk.length) {
    const newline = chunk.indexOf(10, start);
    const end = newline === -1 ? chunk.length : newline;
    const part = chunk.subarray(start, end);
    if (!cursor.discard) {
      if (cursor.pending.length + part.length > MAX_LINE_BYTES) {
        cursor.pending = Buffer.alloc(0);
        cursor.discard = true;
      } else {
        cursor.pending = Buffer.concat([cursor.pending, part]);
      }
    }
    if (newline !== -1) {
      const line = cursor.discard ? "" : cursor.pending.toString("utf8").trim();
      cursor.pending = Buffer.alloc(0);
      cursor.discard = false;
      if (line) {
        /** @type {unknown} */
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          // Malformed complete lines do not poison subsequent records.
          start = end + 1;
          continue;
        }
        onEntry(entry);
      }
    }
    start = end + 1;
  }
}

/**
 * @param {{
 *   roots: Partial<Record<Provider, string>>,
 *   onEvent: (event: LiveEvent) => void,
 *   onError?: (provider: Provider, reason: string) => void,
 *   intervalMs?: number
 * }} options
 */
export function createLiveMonitor({
  roots,
  onEvent,
  onError = () => {},
  intervalMs = 2000,
}) {
  /** @type {Map<string, TrackedFile>} */
  const tracked = new Map();
  /** @type {Provider[]} */
  const providers = ["codex", "claude"];
  /** @type {import("node:fs").FSWatcher[]} */
  const watchers = [];
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let interval;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let debounce;
  /** @type {Promise<void> | undefined} */
  let inFlight;
  let initialized = false;
  let closed = false;

  /** @param {Provider} provider @param {string} file @param {EventKind} kind */
  function emit(provider, file, kind) {
    if (!closed) {
      onEvent({
        provider,
        sessionKey: sessionKey(file, provider),
        kind,
        observedAt: new Date().toISOString(),
      });
    }
  }

  /** @param {Provider} provider @param {string} file @param {boolean} baseline */
  async function readDelta(provider, file, baseline) {
    const key = provider + "\0" + file;
    const handle = await open(file, "r");
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return;
      const previous = tracked.get(key);
      let cursor = previous?.cursor;
      const replaced =
        cursor &&
        (cursor.dev !== stats.dev ||
          cursor.ino !== stats.ino ||
          cursor.offset > stats.size);

      if (!cursor || replaced) {
        cursor = {
          dev: stats.dev,
          ino: stats.ino,
          offset: !previous && baseline ? stats.size : 0,
          pending: Buffer.alloc(0),
          discard: false,
        };
        if (!previous && baseline && stats.size > 0) {
          const last = Buffer.alloc(1);
          const { bytesRead } = await handle.read(last, 0, 1, stats.size - 1);
          cursor.discard = bytesRead === 1 && last[0] !== 10;
        }
        tracked.set(key, { provider, file, cursor });
        if (replaced) emit(provider, file, "reset");
      }

      const chunk = Buffer.alloc(CHUNK_BYTES);
      // Read only the size observed at open time; later appends are picked up
      // by the next scan. No overlapping reads from concurrent watch events.
      while (cursor.offset < stats.size && !closed) {
        const { bytesRead } = await handle.read(
          chunk,
          0,
          Math.min(chunk.length, stats.size - cursor.offset),
          cursor.offset,
        );
        if (!bytesRead) break;
        cursor.offset += bytesRead;
        consume(cursor, chunk.subarray(0, bytesRead), (entry) => {
          const kind = classifyLogEntry(provider, entry);
          if (kind) emit(provider, file, kind);
        });
      }
    } finally {
      await handle.close();
    }
  }

  async function scanAll() {
    for (const provider of providers) {
      const root = roots[provider];
      if (!root || closed) continue;
      /** @type {string[]} */
      let files;
      try {
        files = await collectFiles(path.resolve(root));
      } catch (error) {
        if (!missing(error)) onError(provider, "directory-scan-failed");
        // A failed traversal is not evidence that tracked files were deleted.
        continue;
      }
      const seen = new Set(files);
      for (const file of files) {
        if (closed) return;
        try {
          await readDelta(provider, file, !initialized);
        } catch (error) {
          if (!missing(error)) onError(provider, "file-read-failed");
        }
      }
      for (const [key, record] of tracked) {
        if (record.provider === provider && !seen.has(record.file)) {
          tracked.delete(key);
          emit(provider, record.file, "removed");
        }
      }
    }
    initialized = true;
  }

  function scan() {
    if (closed) return Promise.resolve();
    if (!inFlight) {
      inFlight = scanAll().finally(() => {
        inFlight = undefined;
      });
    }
    return inFlight;
  }

  function schedule() {
    if (closed) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void scan();
    }, 100);
  }

  function start() {
    if (closed || interval) return;
    for (const provider of providers) {
      const root = roots[provider];
      if (!root) continue;
      try {
        // Recursive watch is unavailable on some Node 18 platforms. The
        // periodic scan remains the source of truth for missed notifications.
        const watcher = watch(path.resolve(root), { recursive: true }, schedule);
        watcher.on("error", () => watcher.close());
        watchers.push(watcher);
      } catch {
        // Polling works even when the root is created after startup.
      }
    }
    interval = setInterval(() => {
      void scan();
    }, intervalMs);
    void scan();
  }

  function stop() {
    closed = true;
    if (interval) clearInterval(interval);
    if (debounce) clearTimeout(debounce);
    for (const watcher of watchers) watcher.close();
  }

  return { scan, start, stop };
}

/** @param {string} root */
function expandRoot(root) {
  return root.startsWith("~/") || root.startsWith("~\\")
    ? path.join(homedir(), root.slice(2))
    : root;
}

/** @param {{env?: NodeJS.ProcessEnv, log?: (line: string) => void}} options */
export function runLiveWatch({ env = process.env, log = console.log } = {}) {
  const monitor = createLiveMonitor({
    roots: {
      codex: expandRoot(
        env.NEXT_PUBLIC_CODEX_ROOT ?? env.CODEX_ROOT ?? path.join(homedir(), ".codex", "sessions"),
      ),
      claude: expandRoot(
        env.NEXT_PUBLIC_CLAUDE_ROOT ?? env.CLAUDE_ROOT ?? path.join(homedir(), ".claude", "projects"),
      ),
    },
    onEvent: (event) => log(JSON.stringify(event)),
    onError: (provider, reason) => console.error(provider + ": " + reason),
  });
  function stop() {
    monitor.stop();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  monitor.start();
}

// @vitest-environment node
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { classifyLogEntry, createLiveMonitor } from "../../bin/live-monitor.mjs";

const roots: string[] = [];
async function tempRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "talk-replay-live-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const record = (type: string) =>
  JSON.stringify({ type: "event_msg", payload: { type } }) + "\n";

describe("live lifecycle classification", () => {
  it("recognizes explicit Codex lifecycle events", () => {
    expect(classifyLogEntry("codex", { type: "event_msg", payload: { type: "task_started" } })).toBe("turn-started");
    expect(classifyLogEntry("codex", { type: "event_msg", payload: { type: "task_complete" } })).toBe("turn-completed");
    expect(classifyLogEntry("codex", { type: "event_msg", payload: { type: "unrecognized" } })).toBeNull();
  });

  it("distinguishes Claude tool activity from end-of-turn evidence", () => {
    expect(classifyLogEntry("claude", { type: "assistant", message: { content: [{ type: "tool_use" }] } })).toBe("tool-started");
    expect(classifyLogEntry("claude", { type: "user", message: { content: [{ type: "tool_result" }] } })).toBe("tool-finished");
    expect(classifyLogEntry("claude", { type: "assistant", message: { stop_reason: "end_turn" } })).toBe("turn-completed");
    expect(classifyLogEntry("claude", { type: "assistant", message: { stop_reason: null } })).toBe("activity");
  });
});

describe("live monitor", () => {
  it("tails complete new records without replaying history or duplicating events", async () => {
    const root = await tempRoot();
    const file = path.join(root, "old.jsonl");
    await writeFile(file, record("task_complete"));
    const events: Array<{ kind: string; sessionKey: string }> = [];
    const monitor = createLiveMonitor({ roots: { codex: root }, onEvent: (event) => events.push(event) });
    try {
      await monitor.scan();
      expect(events).toEqual([]);
      const line = record("task_started");
      await appendFile(file, line.slice(0, 10));
      await monitor.scan();
      expect(events).toEqual([]);
      await appendFile(file, line.slice(10));
      await Promise.all([monitor.scan(), monitor.scan()]);
      expect(events.map((event) => event.kind)).toEqual(["turn-started"]);
      await monitor.scan();
      expect(events).toHaveLength(1);
      const nested = path.join(root, "new");
      await mkdir(nested);
      await writeFile(path.join(nested, "new.jsonl"), record("task_complete"));
      await monitor.scan();
      expect(events.map((event) => event.kind)).toEqual(["turn-started", "turn-completed"]);
      expect(events[0].sessionKey).not.toBe(events[1].sessionKey);
      expect(JSON.stringify(events)).not.toContain(root);
    } finally {
      monitor.stop();
    }
  });

  it("handles truncation, malformed lines and removed files", async () => {
    const root = await tempRoot();
    const file = path.join(root, "session.jsonl");
    await writeFile(file, record("task_complete").repeat(20));
    const kinds: string[] = [];
    const monitor = createLiveMonitor({ roots: { codex: root }, onEvent: (event) => kinds.push(event.kind) });
    try {
      await monitor.scan();
      await writeFile(file, "bad json\n" + record("task_started"));
      await monitor.scan();
      expect(kinds).toEqual(["reset", "turn-started"]);
      await rm(file);
      await monitor.scan();
      expect(kinds).toEqual(["reset", "turn-started", "removed"]);
    } finally {
      monitor.stop();
    }
  });

  it("skips a partial historical line while preserving later records", async () => {
    const root = await tempRoot();
    const file = path.join(root, "session.jsonl");
    const old = record("task_complete");
    await writeFile(file, old.slice(0, 12));
    const kinds: string[] = [];
    const monitor = createLiveMonitor({ roots: { codex: root }, onEvent: (event) => kinds.push(event.kind) });
    try {
      await monitor.scan();
      await appendFile(file, old.slice(12) + record("task_started"));
      await monitor.scan();
      expect(kinds).toEqual(["turn-started"]);
    } finally {
      monitor.stop();
    }
  });
});

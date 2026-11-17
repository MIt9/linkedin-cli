import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openDb } from "../src/db";
import { join } from "node:path";
import { cli, fakeExt, startSvc, type Svc } from "./helpers";
import { VERSION } from "../src/config";

describe("Sub-step execution timers and benchmarks", () => {
  let svc: Svc;
  let ext: Awaited<ReturnType<typeof fakeExt>>;

  beforeAll(async () => {
    svc = await startSvc();
    ext = await fakeExt(svc, {
      handler: (tool, args) => {
        if (tool === "post") {
          return {
            ok: true,
            postedAt: new Date().toISOString(),
            timings: { upload_ms: 15, typing_ms: 120, submit_ms: 45 },
          };
        }
        if (tool === "schedule") {
          return {
            ok: true,
            scheduledFor: args.at,
            verified: true,
            timings: { upload_ms: 0, typing_ms: 80, datepicker_ms: 95, verify_ms: 110 },
          };
        }
        if (tool === "listScheduled") {
          const items: any = [{ when: "Tomorrow at 10:00 AM", text: "Hello" }];
          items.timings = { open_scheduled_ms: 30, scroll_ms: 40, extract_ms: 10 };
          return items;
        }
        return { ok: true };
      },
    });
  });

  afterAll(async () => {
    ext.close();
    await svc.stop();
  });

  test("action result includes timings in JSON output", async () => {
    const r = await svc.run("post", "publish", "--text", "Test post with timings", "--confirm");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({
      ok: true,
      timings: { upload_ms: 15, typing_ms: 120, submit_ms: 45 },
    });
  });

  test("actions table persists timings JSON in sqlite database", async () => {
    const db = openDb(join(svc.dir, "state.db"));
    const row = db.query("SELECT tool, timings, result FROM actions WHERE tool='post' ORDER BY id DESC LIMIT 1").get() as any;
    expect(row).toBeDefined();
    expect(row.tool).toBe("post");
    expect(row.timings).toBeDefined();
    const parsedTimings = JSON.parse(row.timings);
    expect(parsedTimings).toEqual({ upload_ms: 15, typing_ms: 120, submit_ms: 45 });
    db.close();
  });

  test("--verbose flag displays benchmarks breakdown in text output", async () => {
    const r = await cli(["post", "publish", "--text", "Test verbose timings", "--confirm", "--verbose"], {
      ...svc.env,
      LINKEDIN_CLI_FORMAT: "text",
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Benchmarks / Timings:");
    expect(r.out).toContain("upload: 15ms");
    expect(r.out).toContain("typing: 120ms");
    expect(r.out).toContain("submit: 45ms");
    expect(r.out).toContain("total: 180ms");
  });

  test("schedule returns expected timings breakdown", async () => {
    const at = new Date(Date.now() + 86400e3).toISOString();
    const r = await svc.run("post", "schedule", "--text", "Scheduled text", "--at", at, "--confirm");
    expect(r.code).toBe(0);
    expect(r.json.timings).toMatchObject({
      upload_ms: 0,
      typing_ms: 80,
      datepicker_ms: 95,
      verify_ms: 110,
    });
  });
});

describe("Progress reporting and live updates", () => {
  let svc: Svc;
  let extWs: WebSocket;

  beforeAll(async () => {
    svc = await startSvc();
    await new Promise<void>((resolve, reject) => {
      extWs = new WebSocket(`ws://127.0.0.1:${svc.port}/ext`, { headers: { Origin: "chrome-extension://fake" } } as any);
      extWs.onopen = () => {
        extWs.send(JSON.stringify({ type: "hello", version: VERSION, extensionId: "fake-id" }));
        resolve();
      };
      extWs.onerror = reject;
      extWs.onmessage = async (e) => {
        const msg = JSON.parse(String(e.data));
        if (msg.type === "ping") return extWs.send('{"type":"pong"}');
        if (msg.tool === "post") {
          // Send progressive updates
          extWs.send(JSON.stringify({ type: "progress", id: msg.id, step: "upload", percent: 25, message: "Uploading media..." }));
          await new Promise((r) => setTimeout(r, 20));
          extWs.send(JSON.stringify({ type: "progress", id: msg.id, step: "typing", percent: 50, message: "Typing post text..." }));
          await new Promise((r) => setTimeout(r, 20));
          extWs.send(JSON.stringify({ type: "progress", id: msg.id, step: "submit", percent: 90, message: "Submitting post..." }));
          await new Promise((r) => setTimeout(r, 20));
          extWs.send(JSON.stringify({
            id: msg.id,
            result: { ok: true, postedAt: new Date().toISOString(), timings: { upload_ms: 10, typing_ms: 20 } },
          }));
        }
      };
    });
    // Wait until connected
    for (let i = 0; i < 50; i++) {
      const s = await svc.status();
      if (s.connected) break;
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  afterAll(async () => {
    extWs.close();
    await svc.stop();
  });

  test("stream progress receives ndjson updates over /rpc", async () => {
    const token = await Bun.file(join(svc.dir, "token")).text();
    const res = await fetch(`http://127.0.0.1:${svc.port}/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.trim()}`,
        "x-stream-progress": "1",
      },
      body: JSON.stringify({
        method: "call",
        params: { tool: "post", args: { text: "Progress test" }, confirm: true },
      }),
    });

    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const receivedLines: any[] = [];
    let buf = "";

    while (true) {
      const { done, value } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: !done });
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const p of parts) {
        if (p.trim()) receivedLines.push(JSON.parse(p));
      }
      if (done) break;
    }

    const progressMessages = receivedLines.filter((l) => l.type === "progress");
    expect(progressMessages.length).toBeGreaterThanOrEqual(2);
    expect(progressMessages[0]).toMatchObject({ step: "upload", percent: 25, message: "Uploading media..." });
    expect(progressMessages[1]).toMatchObject({ step: "typing", percent: 50, message: "Typing post text..." });

    const final = receivedLines.find((l) => l.ok === true);
    expect(final).toBeDefined();
    expect(final.result.ok).toBe(true);
  });
});

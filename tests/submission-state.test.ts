import { expect, test } from "bun:test";
import { fakeExt, halt, sleep, startSvc } from "./helpers";

test("ambiguous submission is recorded as unverified, while a pre-submit error fails", async () => {
  const svc = await startSvc();
  let message = "UNVERIFIED: Message not confirmed as sent (tab 42 left as is for inspection)";
  const ext = await fakeExt(svc, { handler: () => { throw new Error(message); } });
  try {
    const args = ["message", "send", "--name", "Test", "--text", "Hello", "--confirm"];
    const uncertain = await svc.run(...args);
    expect(uncertain.errJson.error.code).toBe("UNVERIFIED");
    expect((await svc.run("queue", "get", String(uncertain.errJson.error.jobId))).json.state).toBe("unverified");
    message = "Chat box already has a draft; not overwriting it (tab 42 left as is for inspection)";
    const failed = await svc.run(...args);
    expect(failed.errJson.error.code).toBe("EXTENSION_ERROR");
    expect((await svc.run("queue", "get", String(failed.errJson.error.jobId))).json.state).toBe("failed");
    message = "Like state did not change; timed out (tab 42 left as is for inspection)";
    const timeout = await svc.run(...args);
    expect(timeout.errJson.error.code).toBe("UNVERIFIED");
  } finally {
    ext.close();
    await svc.stop();
  }
});

test("a checkpoint after submission halts the service without retrying a queued action", async () => {
  const svc = await startSvc();
  const ext = await fakeExt(svc, { handler: () => { throw Object.assign(halt('checkpoint'), { ambiguous: true }); } });
  try {
    const job = await svc.run("queue", "enqueue", "sendMessage", "--args", '{"name":"Test","text":"Hello"}', "--confirm");
    expect(job.code).toBe(0);
    let state;
    for (let i = 0; i < 100; i++) {
      state = (await svc.run("queue", "get", String(job.json.jobId))).json;
      if (state.state === "unverified") break;
      await sleep(20);
    }
    expect(state.state).toBe("unverified");
    expect((await svc.status()).halted.reason).toBe('checkpoint');
    await svc.run("service", "resume");
    await sleep(100);
    expect(ext.calls).toHaveLength(1);
    expect((await svc.run("queue", "get", String(job.json.jobId))).json.state).toBe("unverified");
  } finally {
    ext.close();
    await svc.stop();
  }
});

import { expect, test } from "bun:test";
import { fakeExt, sleep, startSvc } from "./helpers";

test("account mode reaches direct and queued actions and can be overridden", async () => {
  const svc = await startSvc();
  const ext = await fakeExt(svc);
  try {
    expect((await svc.run("config", "set", "account_mode", "premium")).json.account_mode.value).toBe("premium");
    expect((await svc.run("people", "search", "--keywords", "test")).code).toBe(0);
    expect(ext.calls.at(-1)?.args.__accountMode).toBe("premium");
    expect((await svc.run("people", "search", "--keywords", "test", "--account-mode", "standard")).code).toBe(0);
    expect(ext.calls.at(-1)?.args.__accountMode).toBeUndefined();
    expect((await svc.run("people", "search", "--keywords", "test", "--account-mode", "invalid")).code).toBe(2);
    const queued = await svc.run("queue", "enqueue", "searchPeople", "--args", '{"keywords":"queued"}');
    expect(queued.code).toBe(0);
    for (let i = 0; i < 100 && !ext.calls.some((c) => c.args.keywords === "queued"); i++) await sleep(20);
    expect(ext.calls.find((c) => c.args.keywords === "queued")?.args.__accountMode).toBe("premium");
    const preview = await svc.run("post", "publish", "--text", "test", "--account-mode", "standard");
    expect(preview.json.preview).toBe(true);
    expect(preview.json.args.__accountMode).toBeUndefined();
    expect((await svc.run("config", "set", "account_mode", "invalid")).code).toBe(2);
    expect((await svc.run("config", "unset", "account_mode")).json.account_mode.value).toBe("standard");
  } finally {
    ext.close();
    await svc.stop();
  }
});

test("queued actions keep the mode selected when they were enqueued", async () => {
  const svc = await startSvc();
  let ext: Awaited<ReturnType<typeof fakeExt>> | undefined;
  try {
    await svc.run("config", "set", "account_mode", "premium");
    expect((await svc.run("queue", "enqueue", "searchPeople", "--args", '{"keywords":"premium queued"}')).code).toBe(0);
    await svc.run("config", "set", "account_mode", "standard");
    expect((await svc.run("queue", "enqueue", "searchPeople", "--args", '{"keywords":"standard queued"}')).code).toBe(0);
    ext = await fakeExt(svc);
    for (let i = 0; i < 100 && ext.calls.length < 2; i++) await sleep(20);
    expect(ext.calls.find((c) => c.args.keywords === "premium queued")?.args.__accountMode).toBe("premium");
    expect(ext.calls.find((c) => c.args.keywords === "standard queued")?.args.__accountMode).toBeUndefined();
  } finally {
    ext?.close();
    await svc.stop();
  }
});

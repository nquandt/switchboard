import { expect, test } from "bun:test";
import { Handoff, type Lock, type Replica } from "../src/handoff/index.ts";
import { join } from "node:path";
import { publicUrlFrom, waitUntilReady } from "../src/startup.ts";

class Db {
  closed = false;
  close() {
    this.closed = true;
  }
}

/** A new deploy: no copy in the blob store, and the lease comes when the test grants it (`grant`). */
function newDeploy() {
  let held = false;
  const lease = Promise.withResolvers<void>();
  const lock: Lock = {
    acquire: async () => {
      await lease.promise;
      held = true;
      return true;
    },
    renew: async () => {},
    release: async () => {
      held = false;
    },
    nextEpoch: async () => 1,
    request: async () => {},
    requests: async () => "",
  };
  const replica: Replica<Db> = {
    exists: async () => false,
    openReader: async () => new Db(),
    restore: async () => {},
    replicate: () => ({ stop: async () => {}, kill: () => {}, exited: new Promise(() => {}) }),
  };
  const handoff = new Handoff<Db>({ lock, replica, path: ":memory:", openWriter: () => new Db(), retryMs: 10, log: () => {} });
  return { handoff, held: () => held, grant: () => lease.resolve() };
}

test("a new deploy has no database right after start: the cause of the crash of v0.1.1", async () => {
  const { handoff, grant } = newDeploy();
  await handoff.start();
  expect(handoff.ready).toBe(false);
  expect(() => handoff.read()).toThrow("the database is not ready");
  // The close waits for the lease loop, which waits for the lease.
  grant();
  await handoff.close();
});

test("the start waits for the lease, then the writer reads and writes", async () => {
  const { handoff, held, grant } = newDeploy();
  await handoff.start();
  expect(handoff.ready).toBe(false);
  grant();
  // The clock stands still: the wait ends only when the database is ready.
  await waitUntilReady(handoff, { pollMs: 5, log: () => {}, now: () => 0 });
  expect(handoff.role).toBe("writer");
  expect(held()).toBe(true);
  expect(handoff.read()).toBeInstanceOf(Db);
  expect(await handoff.write()).toBeInstanceOf(Db);
  await handoff.close();
});

test("the wait ends with a clear error when the database never comes", async () => {
  const never = { ready: false, role: "starting" };
  // The clock moves 10 ms on each read, so the 30 ms run out after a few polls.
  let clock = 0;
  await expect(waitUntilReady(never, { timeoutMs: 30, pollMs: 5, log: () => {}, now: () => (clock += 10) })).rejects.toThrow("not ready after");
  await expect(waitUntilReady({ ready: false, role: "stopped" }, { log: () => {} })).rejects.toThrow("stopped");
});

test("the public address is required outside the development mode, and is an https origin", () => {
  expect(() => publicUrlFrom({}, false)).toThrow("set SWITCHBOARD_PUBLIC_URL");
  expect(() => publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: " " }, false)).toThrow("set SWITCHBOARD_PUBLIC_URL");
  expect(publicUrlFrom({}, true)).toBeNull();
  expect(publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: "https://Switchboard.example.com/" }, false)).toBe("https://switchboard.example.com");
  expect(() => publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: "http://switchboard.example.com" }, false)).toThrow("https://");
  expect(publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: "http://localhost:8080" }, true)).toBe("http://localhost:8080");
  expect(() => publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: "switchboard.example.com" }, false)).toThrow("not a URL");
  expect(() => publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: "https://switchboard.example.com/app" }, false)).toThrow("origin only");
  expect(() => publicUrlFrom({ SWITCHBOARD_PUBLIC_URL: "https://switchboard.example.com/?x=1" }, false)).toThrow("origin only");
});

test("the service refuses to start without SWITCHBOARD_PUBLIC_URL outside the development mode", () => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("SWITCHBOARD_")) env[key] = value;
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "main.ts")], {
    env: { ...env, SWITCHBOARD_TENANT_ID: "tenant", SWITCHBOARD_AUDIENCE: "api://switchboard", SWITCHBOARD_DB: ":memory:" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("switchboard does not start: set SWITCHBOARD_PUBLIC_URL");
});

import { expect, test } from "bun:test";
import { startPlatformStatus, statusChecks } from "../src/platform.ts";

const quiet = () => {};

test("the status endpoint is off without its settings, and does not throw", async () => {
  const status = startPlatformStatus({ version: "0.10.2", upstreams: () => 2, env: {}, log: quiet });
  await status.ready;
  expect(status.state).toBe("off");
  await status.close();
});

test("off, not a crash, when @number0/iroh cannot load", async () => {
  const status = startPlatformStatus({
    version: "0.10.2",
    upstreams: () => 2,
    env: { PLATFORM_STATUS_KEY: "ab".repeat(32), PLATFORM_DASHBOARD_IDS: "cd".repeat(32) },
    log: quiet,
    loadIroh: () => Promise.reject(new Error("no native module")),
  });
  await status.ready;
  expect(status.state).toBe("off");
  expect(status.reason).toContain("no native module");
});

test("the checks use only what switchboard knows", () => {
  expect(statusChecks({ upstreams: () => 3 })).toEqual([
    { name: "database", state: "ok", detail: "local file" },
    { name: "config", state: "ok", detail: "3 upstream(s)" },
  ]);
  expect(statusChecks({ upstreams: () => 0, handoff: () => ({ ready: false, role: "starting" }) })).toEqual([
    { name: "database", state: "warn", detail: "not ready (starting)" },
    { name: "config", state: "warn", detail: "0 upstream(s)" },
  ]);
  expect(statusChecks({ upstreams: () => 1, handoff: () => ({ ready: true, role: "writer" }) })[0]).toEqual({ name: "database", state: "ok", detail: "writer" });
  expect(statusChecks({ upstreams: () => 1, store: "sqliteless" })[0]).toEqual({ name: "database", state: "ok", detail: "sqliteless" });
});

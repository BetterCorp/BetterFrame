import assert from "node:assert/strict";
import test from "node:test";
import type { Observable } from "@bsb/base";
import type { AdminConfig } from "../src/plugins/service-admin-http/index.js";
import { AdminRuntime } from "../src/shared/admin/runtime.js";

test("maintenance and AbleSign continue when legacy Node-RED hosting is disabled", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const runtime = new AdminRuntime({
    sandboxMode: false,
    noderedEnabled: false,
  } as AdminConfig);
  const calls = { kiosk: 0, purge: 0, ablesign: 0 };
  Object.defineProperties(runtime, {
    runLogPurge: {
      value: async () => {
        calls.kiosk++;
      },
    },
    runPurge: {
      value: async () => {
        calls.purge++;
      },
    },
    syncAllAbleSignAccounts: {
      value: async () => {
        calls.ablesign++;
      },
    },
  });
  t.after(() => runtime.dispose());
  await runtime.run({ log: { warn() {} } } as unknown as Observable);
  assert.equal(calls.ablesign, 1);
  t.mock.timers.tick(5 * 60 * 1000);
  await Promise.resolve();
  assert.equal(calls.kiosk, 1);
  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await Promise.resolve();
  assert.equal(calls.purge, 1);
});

test("sandbox skips maintenance and disposed or repeated run cannot create new intervals", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const sandboxMode of [true, false]) {
    const runtime = new AdminRuntime({
      sandboxMode,
      noderedEnabled: false,
    } as AdminConfig);
    let calls = 0;
    Object.defineProperties(runtime, {
      runLogPurge: {
        value: async () => {
          calls++;
        },
      },
      runPurge: {
        value: async () => {
          calls++;
        },
      },
      syncAllAbleSignAccounts: {
        value: async () => {
          calls++;
        },
      },
    });
    await runtime.run({ log: { warn() {} } } as unknown as Observable);
    await runtime.run({ log: { warn() {} } } as unknown as Observable);
    assert.equal(calls, sandboxMode ? 0 : 1, "AbleSign launches at most once");
    await runtime.dispose();
    const before = calls;
    await runtime.run({ log: { warn() {} } } as unknown as Observable);
    t.mock.timers.tick(6 * 60 * 60 * 1000);
    await Promise.resolve();
    assert.equal(
      calls,
      before,
      "disposal clears intervals and prevents restart",
    );
  }
});

test("shutdown waits for in-flight background work before closing the database", async () => {
  const runtime = new AdminRuntime({
    sandboxMode: false,
    noderedEnabled: false,
  } as AdminConfig);
  let begin!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  Object.defineProperties(runtime, {
    syncAllAbleSignAccounts: {
      value: async () => {
        begin();
        await gate;
        order.push("job");
      },
    },
    dbClose: {
      value: async () => {
        order.push("close");
      },
      writable: true,
    },
  });
  await runtime.run({ log: { warn() {} } } as unknown as Observable);
  await started;
  const closing = runtime.dispose();
  await Promise.resolve();
  assert.deepEqual(order, []);
  release();
  await closing;
  await runtime.dispose();
  assert.deepEqual(order, ["job", "close"]);
});

test("AbleSign account lookup failures are caught and do not become unhandled rejections", async () => {
  const runtime = new AdminRuntime({
    sandboxMode: false,
    noderedEnabled: false,
  } as AdminConfig);
  let queried!: () => void;
  const query = new Promise<void>((resolve) => {
    queried = resolve;
  });
  let warnings = 0;
  Object.defineProperty(runtime, "_deps", {
    value: {
      repo: {
        listAbleSignAccounts: async () => {
          queried();
          throw Error("fixture lookup failure");
        },
      },
    },
  });
  await runtime.run({
    log: {
      warn() {
        warnings++;
      },
    },
  } as unknown as Observable);
  await query;
  await runtime.dispose();
  assert.equal(warnings, 1);
});

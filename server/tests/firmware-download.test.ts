import { H3 } from "h3";
import { registerPairingRoutes, registerKioskRoutes } from "../src/plugins/service-api-http/index.js";
import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kioskFirmwareResponse } from "../src/plugins/service-api-http/firmware-download.js";
import { initFirmware } from "../src/shared/firmware.js";

test("kiosk and recovery downloads stream signed bytes with stored metadata", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "bf-download-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const firmware = initFirmware({ dataDir }, { info() {}, warn() {} });
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 7, 42);
  const signed = firmware.signBlob(bytes);
  const artifact_path = await firmware.storeBlob(bytes, signed.sha256);
  const release = { ...signed, artifact_path, size_bytes: bytes.length, version: "1.2.3" };

  for (const route of ["public", "kiosk"] as const) {
    const response = await kioskFirmwareResponse(release, route);
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.equal(response.headers.get("x-bf-version"), route === "public" ? null : release.version);
    assert.equal(response.headers.get("x-bf-sha256"), signed.sha256);
    assert.equal(response.headers.get("x-bf-signature"), signed.signature);
    const received = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(received, bytes);
    assert.ok(firmware.verifyBlob(received, signed.signature));
  }

  const reader = (await kioskFirmwareResponse(release, "public")).body!.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length < bytes.length);
  await reader.cancel();

  // Same-size corruption must never acquire a new digest or valid signature.
  await writeFile(artifact_path, Buffer.alloc(bytes.length));
  const corrupt = await kioskFirmwareResponse(release, "kiosk");
  assert.equal(corrupt.headers.get("x-bf-sha256"), signed.sha256);
  assert.equal(firmware.verifyBlob(Buffer.from(await corrupt.arrayBuffer()), signed.signature), false);

  await truncate(artifact_path, 1);
  await assert.rejects(kioskFirmwareResponse(release, "public"), /size mismatch/);
  await rm(artifact_path);
  await assert.rejects(kioskFirmwareResponse(release, "kiosk"), { code: "ENOENT" });
});

test("HTTP download routes retain kiosk access, withdrawal checks and public throttling", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "bf-http-download-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const firmware = initFirmware({ dataDir }, { info() {}, warn() {} });
  const bytes = Buffer.from("signed update");
  const signed = firmware.signBlob(bytes);
  const artifact_path = await firmware.storeBlob(bytes, signed.sha256);
  const repo = {
    adapter: { dialect: () => "postgres", withSearchPath: (_: string, fn: () => unknown) => fn() },
    getFirmwareRelease: async (id: string) => ({
      ...signed, artifact_path, size_bytes: bytes.length, version: "1.2.3",
      yanked_at: id === "withdrawn" ? "2026-01-01" : null,
    }),
  };
  const app = new H3();
  let authenticated = false;
  app.use((event) => {
    if (authenticated) event.context.verifiedKiosk = { id: "test", schema_name: "public" };
  });
  const unused = {} as never;
  registerPairingRoutes(app, repo as never, unused, unused, 60, firmware, unused, "");
  registerKioskRoutes(app, repo as never, unused, unused, unused, firmware, unused, unused, "");
  const kiosk = "/api/kiosk/firmware/download/";
  const recovery = "/api/firmware/public/download/";
  assert.equal((await app.request(kiosk + "active")).status, 401);
  for (const path of [recovery, kiosk]) {
    authenticated = path === kiosk;
    assert.equal((await app.request(path + "withdrawn")).status, 404);
    const response = await app.request(path + "active");
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  authenticated = false;
  for (let i = 0; i < 3; i++) assert.equal((await app.request(recovery + "withdrawn")).status, 404);
  assert.equal((await app.request(recovery + "active")).status, 429);
});

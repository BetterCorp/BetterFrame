import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { H3 } from "h3";
import { registerAdminRoutes } from "../src/plugins/service-admin-http/routes-admin.js";
import { encryptCameraCredential } from "../src/shared/admin/camera-credentials.js";
import { PgAdapter } from "../src/shared/db/pg-adapter.js";
import { initDb, createTenantSchema } from "../src/shared/db/init.js";
import { TENANT_MIGRATIONS } from "../src/shared/db/migrations-pg.js";
import { tenantSchemaName } from "../src/shared/db/tenant-schema.js";

const url = process.env["BF_TEST_PG_URL"];
const log = { info() {}, warn() {} };
async function database(
  run: (
    opened: Awaited<ReturnType<typeof initDb>>,
    reopen: () => ReturnType<typeof initDb>,
  ) => Promise<void>,
) {
  const admin = new PgAdapter(url!);
  const name = `bf_bp_review_${randomBytes(6).toString("hex")}`;
  const dbUrl = new URL(url!);
  dbUrl.pathname = `/${name}`;
  await admin.exec(`CREATE DATABASE "${name}"`);
  const config = {
    url: dbUrl.toString(),
    host: "",
    port: 5432,
    user: "",
    password: "",
    database: name,
    poolMax: 4,
  };
  const handles: Awaited<ReturnType<typeof initDb>>[] = [];
  const open = async () => {
    const handle = await initDb(config, log);
    const close = handle.close;
    let closed = false;
    handle.close = async () => {
      if (!closed) {
        closed = true;
        await close();
      }
    };
    handles.push(handle);
    return handle;
  };
  try {
    await run(await open(), open);
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
    try {
      await admin.exec(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.close();
    }
  }
}

test(
  "legacy discovery preserves BP ciphertext and encrypts replacement credentials",
  { skip: !url },
  async () =>
    database(async ({ repo }) => {
      const codec = {
        encryptString: (value: string) => `encrypted:${value}`,
        decryptString: (value: string) => value.slice(10),
      };
      repo.setCameraCredentialCodec(codec);
      const secret = encryptCameraCredential(codec, "initial-password");
      const device = await repo.createCameraDevice({
        name: "BP device",
        host: "camera.test",
        port: 80,
        password: secret,
      });
      const camera = await repo.createCamera({
        name: "Device channel",
        type: "onvif",
        device_id: device.id,
        onvif_password: secret,
        rtsp_url: "rtsp://viewer:initial-password@camera.test/stream",
      });
      const app = new H3();
      registerAdminRoutes(app, { repo } as never);
      const discover = (password: string) =>
        app.request("http://bf.test/admin/cameras/discover/add", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            host: device.host,
            port: "80",
            username: "viewer",
            password,
          }).toString(),
        });
      assert.equal((await discover("")).status, 302);
      assert.equal(
        (await repo.adapter.get<{ password: string }>(
          "SELECT password FROM camera_devices WHERE id = ?",
          [device.id],
        ))!.password,
        secret,
        "blank discovery input preserves the exact stored ciphertext",
      );
      const readDevice = await repo.getCameraDeviceByEndpoint(device.host, 80);
      assert.equal(readDevice!.password, "initial-password");
      await repo.updateCameraDevice(device.id, { password: readDevice!.password });
      assert.equal(
        (await repo.adapter.get<{ password: string }>(
          "SELECT password FROM camera_devices WHERE id = ?",
          [device.id],
        ))!.password,
        secret,
        "a decrypted read-model round trip cannot downgrade at-rest protection",
      );
      assert.equal((await discover("replacement-password")).status, 302);
      assert.equal(
        (await repo.adapter.get<{ password: string }>(
          "SELECT password FROM camera_devices WHERE id = ?",
          [device.id],
        ))!.password,
        encryptCameraCredential(codec, "replacement-password"),
      );
      assert.equal(
        (await repo.adapter.get<{ onvif_password: string }>(
          "SELECT onvif_password FROM cameras WHERE id = ?",
          [camera.id],
        ))!.onvif_password,
        encryptCameraCredential(codec, "replacement-password"),
      );
      assert.equal((await repo.getCameraById(camera.id))!.onvif_password, "replacement-password");
      await repo.updateCamera(camera.id, {
        rtsp_url: (await repo.getCameraById(camera.id))!.rtsp_url,
        onvif_password: "camera-replacement",
      });
      const stored = await repo.adapter.get<{ rtsp_url: string; onvif_password: string }>(
        "SELECT rtsp_url,onvif_password FROM cameras WHERE id = ?",
        [camera.id],
      );
      assert.match(stored!.rtsp_url, /^bf-camera:encrypted:rtsp:/);
      assert.equal(stored!.onvif_password, encryptCameraCredential(codec, "camera-replacement"));
      await repo.updateCameraDevice(device.id, { password: null });
      assert.equal(
        (await repo.getCameraDeviceById(device.id))!.password,
        null,
        "explicit clearing still works",
      );
    }),
);

// Historical upgrades use frozen pre-migration DDL in bp-automation-postgres.test.ts.

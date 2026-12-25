import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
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

test("existing outbox installs migrate stream-only cell capture without replaying rows", { skip: !url }, () =>
  database(async ({ repo }, reopen) => {
    const { bindExistingBpTenant } = await import("../src/shared/admin/bp-tenants.js");
    const { AUTOMATION_TABLES, readActivities } = await import("../src/shared/bp-automation.js");
    const tenant = await repo.createTenant({ name: "Streams", slug: "stream-fixture" });
    await createTenantSchema(repo.adapter, tenant.slug, log);
    await bindExistingBpTenant(repo, "stream-test", randomUUID(), tenant.id);
    const db = repo.adapter;
    await db.withSearchPath(tenant.schema_name, async () => {
      // Freeze the original v1 trigger arguments and remove only the new step receipt.
      await db.exec(`DROP TRIGGER layout_cells_bp_activity ON layout_cells;
        CREATE TRIGGER layout_cells_bp_activity AFTER INSERT OR UPDATE OR DELETE ON layout_cells
        FOR EACH ROW EXECUTE FUNCTION capture_bp_activity('${AUTOMATION_TABLES.layout_cells!.join(",")}');`);
      await db.run("DELETE FROM public.bp_schema_migrations WHERE schema_name=? AND migration_id='automation-cell-stream.v1'", [tenant.schema_name]);
      const layout = await repo.createLayout({ name: "Stream layout" });
      const cell = await repo.createLayoutCell({ layout_id: layout.id, row: 0, col: 0 });
      const before = (await readActivities(db, tenant.schema_name)).length;
      await repo.updateLayoutCell(cell.id, { stream_selector: "main" });
      assert.equal((await readActivities(db, tenant.schema_name)).length, before, "fixture reproduces v1's omitted stream-only event");
      await reopen();
      assert.equal((await readActivities(db, tenant.schema_name)).length, before, "migration doesn't replay old rows");
      await repo.updateLayoutCell(cell.id, { stream_selector: "sub" });
      const events = await readActivities(db, tenant.schema_name);
      assert.equal(events.length, before + 1);
      assert.equal(events[0]!.topic, "layout_cells.update");
      assert.equal(events[0]!.resourceId, cell.id);
      await repo.updateLayoutCell(cell.id, { stream_selector: "sub" });
      assert.equal((await readActivities(db, tenant.schema_name)).length, events.length, "no event for an unchanged selector");
      await assert.rejects(db.transaction(async () => {
        await repo.updateLayoutCell(cell.id, { stream_selector: "main" });
        throw Error("fixture rollback");
      }), /fixture rollback/);
      assert.equal((await readActivities(db, tenant.schema_name)).length, events.length);
      await reopen();
      assert.equal((await repo.getLayoutCellById(cell.id))!.stream_selector, "sub");
      assert.equal((await readActivities(db, tenant.schema_name)).length, events.length);
      assert.equal(Number((await db.get<{ count: number }>("SELECT count(*) FROM public.bp_schema_migrations WHERE schema_name=? AND migration_id='automation-cell-stream.v1'", [tenant.schema_name]))!.count), 1);
    });
  }),
);

test("existing outbox installs migrate timeout-only layout capture transactionally", { skip: !url }, () =>
  database(async ({ repo }, reopen) => {
    const { bindExistingBpTenant } = await import("../src/shared/admin/bp-tenants.js");
    const { AUTOMATION_TABLES, readActivities } = await import("../src/shared/bp-automation.js");
    const tenant = await repo.createTenant({ name: "Timeouts", slug: "timeout-fixture" });
    await createTenantSchema(repo.adapter, tenant.slug, log);
    await bindExistingBpTenant(repo, "timeout-test", randomUUID(), tenant.id);
    const db = repo.adapter;
    await db.withSearchPath(tenant.schema_name, async () => {
      await db.exec(`DROP TRIGGER layouts_bp_activity ON layouts;
        CREATE TRIGGER layouts_bp_activity AFTER INSERT OR UPDATE OR DELETE ON layouts
        FOR EACH ROW EXECUTE FUNCTION capture_bp_activity('${AUTOMATION_TABLES.layouts!.join(",")}');`);
      await db.run("DELETE FROM public.bp_schema_migrations WHERE schema_name=? AND migration_id='automation-layout-timeouts.v1'", [tenant.schema_name]);
      const layout = await repo.createLayout({ name: "Timeout layout" });
      const before = (await readActivities(db, tenant.schema_name)).length;
      await repo.updateLayout(layout.id, { idle_timeout_seconds: 30 });
      await repo.updateLayout(layout.id, { cooling_timeout_seconds: 15 });
      assert.equal((await readActivities(db, tenant.schema_name)).length, before);
      await reopen();
      assert.equal((await readActivities(db, tenant.schema_name)).length, before);
      for (const patch of [{ idle_timeout_seconds: 0 }, { cooling_timeout_seconds: 20 }, { idle_timeout_seconds: null }]) {
        const count = (await readActivities(db, tenant.schema_name)).length;
        await repo.updateLayout(layout.id, patch);
        const events = await readActivities(db, tenant.schema_name);
        assert.equal(events.length, count + 1);
        assert.equal(events[0]!.topic, "layouts.update");
        assert.equal(events[0]!.resourceId, layout.id);
        await repo.updateLayout(layout.id, patch);
        assert.equal((await readActivities(db, tenant.schema_name)).length, events.length);
      }
      const count = (await readActivities(db, tenant.schema_name)).length;
      await assert.rejects(db.transaction(async () => {
        await repo.updateLayout(layout.id, { cooling_timeout_seconds: 99 });
        throw Error("fixture rollback");
      }), /fixture rollback/);
      assert.equal((await readActivities(db, tenant.schema_name)).length, count);
      await reopen();
      assert.equal((await repo.getLayoutById(layout.id))!.idle_timeout_seconds, null);
      assert.equal((await repo.getLayoutById(layout.id))!.cooling_timeout_seconds, 20);
      assert.equal((await readActivities(db, tenant.schema_name)).length, count);
    });
  }),
);

test("existing outbox installs capture all other editable BP metadata after migration", { skip: !url }, () =>
  database(async ({ repo }, reopen) => {
    const { bindExistingBpTenant } = await import("../src/shared/admin/bp-tenants.js");
    const { AUTOMATION_TABLES, readActivities } = await import("../src/shared/bp-automation.js");
    const tenant = await repo.createTenant({ name: "Metadata", slug: "metadata-fixture" });
    await createTenantSchema(repo.adapter, tenant.slug, log);
    await bindExistingBpTenant(repo, "metadata-test", randomUUID(), tenant.id);
    const db = repo.adapter;
    await db.withSearchPath(tenant.schema_name, async () => {
      for (const table of ["labels", "kiosks", "entities"])
        await db.exec(`DROP TRIGGER ${table}_bp_activity ON "${table}";
          CREATE TRIGGER ${table}_bp_activity AFTER INSERT OR UPDATE OR DELETE ON "${table}"
          FOR EACH ROW EXECUTE FUNCTION capture_bp_activity('${AUTOMATION_TABLES[table]!.join(",")}');`);
      await db.run("DELETE FROM public.bp_schema_migrations WHERE schema_name=? AND migration_id='automation-editable-metadata.v1'", [tenant.schema_name]);
      const label = await repo.createLabel({ name: "Metadata label" });
      const kiosk = await repo.createKiosk({ name: "Metadata kiosk", key_hash: "fixture", key_prefix: "fixture" });
      const entity = await repo.createEntity({ name: "Metadata entity", type: "html", html_content: "fixture" });
      const before = (await readActivities(db, tenant.schema_name)).length;
      await repo.updateLabel(label.id, { color: "#123456" });
      await repo.updateKiosk(kiosk.id, { description: "before" });
      await repo.updateEntity(entity.id, { description: "before" });
      assert.equal((await readActivities(db, tenant.schema_name)).length, before);
      await reopen();
      assert.equal((await readActivities(db, tenant.schema_name)).length, before);
      for (const [table, id, patch, update] of [
        ["labels", label.id, { color: "#abcdef" }, () => repo.updateLabel(label.id, { color: "#abcdef" })],
        ["labels", label.id, { description: "after" }, () => repo.updateLabel(label.id, { description: "after" })],
        ["kiosks", kiosk.id, { description: "after" }, () => repo.updateKiosk(kiosk.id, { description: "after" })],
        ["entities", entity.id, { description: "after" }, () => repo.updateEntity(entity.id, { description: "after" })],
      ] as const) {
        const count = (await readActivities(db, tenant.schema_name)).length;
        await update();
        const events = await readActivities(db, tenant.schema_name);
        assert.equal(events.length, count + 1);
        assert.equal(events[0]!.topic, `${table}.update`);
        assert.equal(events[0]!.resourceId, id);
        assert.deepEqual(events[0]!.details, {}, `metadata values stay out of payload: ${Object.keys(patch)}`);
        await update();
        assert.equal((await readActivities(db, tenant.schema_name)).length, events.length);
      }
      await reopen();
    });
  }),
);

test("relationship upgrades capture parent refreshes, reparenting, cascades and tenant guards", { skip: !url }, () =>
  database(async ({ repo }, reopen) => {
    const { bindExistingBpTenant } = await import("../src/shared/admin/bp-tenants.js");
    const { AUTOMATION_RELATIONSHIPS, readActivities } = await import("../src/shared/bp-automation.js");
    const tenant = await repo.createTenant({ name: "Relationships", slug: "relationship-fixture" });
    await createTenantSchema(repo.adapter, tenant.slug, log);
    await bindExistingBpTenant(repo, "relationship-test", randomUUID(), tenant.id);
    const db = repo.adapter;
    await db.withSearchPath(tenant.schema_name, async () => {
      for (const table of Object.keys(AUTOMATION_RELATIONSHIPS))
        await db.exec(`DROP TRIGGER ${table}_bp_relation_activity ON "${table}"`);
      await db.exec("DROP FUNCTION capture_bp_relationship_activity()");
      await db.run("DELETE FROM public.bp_schema_migrations WHERE schema_name=? AND migration_id='automation-relationships.v1'", [tenant.schema_name]);
      const kioskA = await repo.createKiosk({ name: "Join kiosk A", key_hash: "fixture-a", key_prefix: "fixture-a" });
      const kioskB = await repo.createKiosk({ name: "Join kiosk B", key_hash: "fixture-b", key_prefix: "fixture-b" });
      const displayA = await repo.createDisplayForKiosk(kioskA.id, { name: "Join screen A", skipTenantDefaults: true });
      const displayB = await repo.createDisplayForKiosk(kioskB.id, { name: "Join screen B", skipTenantDefaults: true });
      const layoutA = await repo.createLayout({ name: "Join layout A" });
      const layoutB = await repo.createLayout({ name: "Join layout B" });
      const cameraA = await repo.createCamera({ name: "Join camera A", type: "rtsp", rtsp_url: "rtsp://synthetic/a" });
      const cameraB = await repo.createCamera({ name: "Join camera B", type: "rtsp", rtsp_url: "rtsp://synthetic/b" });
      const deviceA = await repo.createCameraDevice({ name: "Join device A", host: "device-a.test", port: 80 });
      const deviceB = await repo.createCameraDevice({ name: "Join device B", host: "device-b.test", port: 80 });
      const label = await repo.createLabel({ name: "Join label" });
      const cases = [
        { table: "display_layouts", parent: "displays", key: "display_id", other: "layout_id", a: displayA.id, b: displayB.id, related: layoutA.id },
        { table: "camera_labels", parent: "cameras", key: "camera_id", other: "label_id", a: cameraA.id, b: cameraB.id, related: label.id },
        { table: "device_labels", parent: "camera_devices", key: "device_id", other: "label_id", a: deviceA.id, b: deviceB.id, related: label.id },
        { table: "kiosk_labels", parent: "kiosks", key: "kiosk_id", other: "label_id", a: kioskA.id, b: kioskB.id, related: label.id },
        { table: "layout_labels", parent: "layouts", key: "layout_id", other: "label_id", a: layoutA.id, b: layoutB.id, related: label.id },
      ];
      const insert = (c: typeof cases[number], parent = c.a) => db.run(
        `INSERT INTO ${c.table}(${c.key},${c.other}${c.table === "kiosk_labels" ? ",role" : ""}) VALUES(?,?${c.table === "kiosk_labels" ? ",'consume'" : ""}) ON CONFLICT DO NOTHING`,
        [parent, c.related],
      );
      const remove = (c: typeof cases[number], parent = c.a) => db.run(`DELETE FROM ${c.table} WHERE ${c.key}=? AND ${c.other}=?`, [parent, c.related]);
      const events = () => readActivities(db, tenant.schema_name);
      const before = (await events()).length;
      for (const c of cases) await insert(c);
      assert.equal((await events()).length, before, "old schema has no relationship signal");
      await reopen();
      assert.equal((await events()).length, before, "no relationship replay during migration");
      for (const c of cases) {
        let count = (await events()).length;
        await remove(c);
        assert.equal((await events()).length, count + 1);
        let activity = (await events())[0]!;
        assert.equal(activity.topic, `${c.parent}.update`);
        assert.equal(activity.resourceId, c.a);
        assert.deepEqual(activity.details, {});
        count++;
        await remove(c); assert.equal((await events()).length, count);
        await insert(c); count++;
        assert.equal((await events()).length, count);
        await insert(c); assert.equal((await events()).length, count, "duplicate attach is silent");
        await db.run(`UPDATE ${c.table} SET ${c.key}=? WHERE ${c.key}=? AND ${c.other}=?`, [c.b, c.a, c.related]);
        const changed = (await events()).slice(0, 2);
        assert.equal((await events()).length, count + 2);
        assert.deepEqual(changed.map(event => event.resourceId).sort(), [c.a, c.b].sort());
        assert.ok(changed.every(event => event.topic === `${c.parent}.update` && event.operation === "update" && Object.keys(event.details).length === 0));
        count += 2;
        await db.run(`UPDATE ${c.table} SET ${c.key}=${c.key} WHERE ${c.key}=?`, [c.b]);
        assert.equal((await events()).length, count);
        await assert.rejects(db.transaction(async () => { await remove(c, c.b); throw Error("fixture rollback"); }), /fixture rollback/);
        assert.equal((await events()).length, count);
      }
      let count = (await events()).length;
      await db.run("UPDATE kiosk_labels SET role='operate' WHERE kiosk_id=?", [kioskB.id]);
      assert.equal((await events()).length, count + 1, "role-only changes refresh kiosk config");
      count = (await events()).length;
      await db.run("DELETE FROM displays WHERE id=?", [displayB.id]);
      assert.ok((await events()).slice(0, (await events()).length - count).every(event => !(event.resourceType === "displays" && event.operation === "update")), "cascade skips deleted parent");
      await repo.attachLayoutToDisplay(displayA.id, layoutB.id);
      count = (await events()).length;
      await db.run("DELETE FROM layouts WHERE id=?", [layoutB.id]);
      const cascade = (await events()).slice(0, (await events()).length - count);
      assert.equal(cascade.filter(event => event.resourceType === "displays" && event.resourceId === displayA.id && event.operation === "update").length, 1);
      assert.ok(!cascade.some(event => event.resourceType === "layouts" && event.operation === "update"), "deleted layout is not refreshed by its label cascade");
      count = (await events()).length;
      await db.run("DELETE FROM labels WHERE id=?", [label.id]);
      const labelCascade = (await events()).slice(0, (await events()).length - count);
      for (const [table, id] of [["cameras", cameraB.id], ["camera_devices", deviceB.id], ["kiosks", kioskB.id]])
        assert.ok(labelCascade.some(event => event.resourceType === table && event.resourceId === id && event.operation === "update"));
      const peer = await repo.createTenant({ name: "Other relationship tenant", slug: "relationship-peer" });
      await createTenantSchema(db, peer.slug, log);
      await bindExistingBpTenant(repo, "relationship-test", randomUUID(), peer.id);
      await db.run("UPDATE public.tenants SET is_active=false WHERE id=?", [tenant.id]);
      count = (await events()).length;
      await repo.attachLayoutToDisplay(displayA.id, layoutA.id);
      assert.equal((await events()).length, count, "inactive tenant is silent");
      await db.run("UPDATE public.tenants SET is_active=true WHERE id=?", [tenant.id]);
      await db.run("DELETE FROM public.bp_tenant_bindings WHERE frame_tenant_id=?", [tenant.id]);
      await repo.detachLayoutFromDisplay(displayA.id, layoutA.id);
      assert.equal((await events()).length, count, "unbound tenant is silent");
      await reopen();
      assert.equal((await events()).length, count);
    });
  }),
);

import assert from "node:assert/strict";
import test from "node:test";
import { H3 } from "h3";
import { registerAdminRoutes } from "../src/plugins/service-admin-http/routes-admin.js";
import { registerViewerDeviceAuth } from "../src/shared/display-session.js";
import { generateBundle } from "../src/shared/bundle.js";
import { fixture } from "./smart-url.test.js";
import { findReportedDisplayMatch, registerKioskRoutes } from "../src/plugins/service-api-http/index.js";

test("hardware identity preserves disabled settings when monitor positions change",()=>{
  const displays=[{id:"disabled",name:"Office",native_name:"DP-1",index:0,is_enabled:false},
    {id:"enabled",name:"TV",native_name:"DP-2",index:1,is_enabled:true}];
  assert.equal(findReportedDisplayMatch(displays,new Set(),"DP-2",0)?.id,"enabled");
  assert.equal(findReportedDisplayMatch(displays,new Set(),"New-connector",0),undefined);
});

test("bundle hardware identity survives editable titles and changes version on topology changes",async()=>{
  const f=fixture();
  const display={id:"display",index:1,name:"My display title",native_name:"DP-2",is_enabled:true,default_layout_id:"layout"};
  const repo={...f.repo,listDisplaysForKiosk:async()=>[display]};
  const make=()=>generateBundle(repo as never,f.secrets as never,"kiosk","cluster");
  const first=(await make())!;
  assert.equal(first.displays[0]!.name,"My display title");assert.equal(first.displays[0]!.native_name,"DP-2");
  assert.equal(first.displays[0]!.physical_index,1);
  display.native_name="DP-3";
  assert.notEqual((await make())!.version,first.version);
});

test("inventory updates availability and keeps layout controls tied to the enabled setting", async () => {
  const { repo: base, secrets } = fixture();
  const kiosk = { id: "kiosk", name: "Kiosk", enabled: true, capabilities: ["linux"] };
  const attached = {
    id: "attached", name: "Wall", native_name: "HDMI-A-1", index: 0,
    width_px: 1920, height_px: 1080, is_enabled: false, is_available: null as boolean | null,
    actual_power_state: "unknown", actual_power_state_at: null as string | null, kiosk_id: kiosk.id,
  };
  const spare = { ...attached, id: "spare", name: "Spare", native_name: "DP-2", index: 1, is_enabled: true };
  const displays = new Map([[attached.id, attached], [spare.id, spare]]);
  const repo = {
    ...base,
    getKioskById: async (id: string) => id === kiosk.id ? kiosk : null,
    getDisplayById: async (id: string) => displays.get(id),
    listDisplaysForKiosk: async () => [...displays.values()],
    listLayoutsForDisplay: async (id: string) => id === attached.id ? [{ id: "layout", name: "Wall layout" }] : [],
    touchKiosk: async () => {},
    getSetupExtra: async () => null,
    updateDisplay: async (id: string, patch: object) => Object.assign(displays.get(id)!, patch),
    deleteDisplayIfUnused: async (id: string) => id === spare.id && displays.delete(id),
  };
  const auth = { verifyKioskKey: async () => ({ id: kiosk.id, schema_name: "public", tenant_slug: "default" }) };
  const app = new H3();
  registerViewerDeviceAuth(app, repo as never, auth as never, secrets as never);
  registerKioskRoutes(app, repo as never, auth as never, secrets as never,
    {} as never, {} as never, {} as never, { publishTelemetry() {} } as never, "");
  registerAdminRoutes(app, { repo } as never);
  const fragment = async () => {
    const response = await app.request("https://bf.test/admin/kiosks/kiosk/displays/fragment");
    assert.equal(response.status, 200);
    return response.text();
  };
  const report = async (names?: string[]) => {
    const response = await app.request("https://bf.test/api/kiosk/heartbeat", {
      method: "POST",
      headers: { authorization: "Bearer device-key", "content-type": "application/json" },
      body: JSON.stringify({ displays: names?.map((name) => ({ name, width_px: 1920, height_px: 1080, power_state: "standby" })) }),
    });
    assert.equal(response.status, 200);
  };

  await report();
  assert.equal(attached.is_available, null);
  assert.ok(displays.has(spare.id), "an omitted snapshot cannot delete inventory");
  await report([attached.native_name, spare.native_name]);
  assert.equal(attached.is_available, true, "standby and disabled monitors can still be connected");
  assert.match(await fragment(), /Connected/);
  assert.match(await fragment(), /Disabled/);
  assert.doesNotMatch(await fragment(), /\/admin\/displays\/attached\/layout/);

  await report([]);
  assert.equal(attached.is_available, false);
  assert.equal(attached.actual_power_state, "unknown");
  assert.ok(!displays.has(spare.id), "unused missing displays are removed");
  assert.match(await fragment(), /Disconnected/);

  // A kiosk-wide wake can update stored power after the unplug was reported.
  attached.actual_power_state = "awake";
  attached.actual_power_state_at = new Date().toISOString();
  await report([]);
  assert.equal(attached.actual_power_state, "unknown");
  assert.equal(attached.actual_power_state_at, null);

  await report([attached.native_name]);
  assert.equal(displays.get(attached.id), attached);
  assert.equal(attached.is_available, true);
  assert.equal(attached.is_enabled, false);
  assert.doesNotMatch(await fragment(), /\/admin\/displays\/attached\/layout/);
  attached.is_enabled = true;
  assert.match(await fragment(), /\/admin\/displays\/attached\/layout/);
});

const pgUrl=process.env["BF_TEST_PG_URL"];
test("native display identity is persisted across renames and sparse monitor positions in PostgreSQL",{skip:!pgUrl},async()=>{
  const {PgAdapter}=await import("../src/shared/db/pg-adapter.js");
  const {initDb,createTenantSchema}=await import("../src/shared/db/init.js");
  const {randomBytes}=await import("node:crypto");
  const admin=new PgAdapter(pgUrl!);const name=`bf_display_${randomBytes(8).toString("hex")}`;
  await admin.exec(`CREATE DATABASE "${name}"`);
  const url=new URL(pgUrl!);url.pathname=`/${name}`;
  const log={info(){},warn(){}};
  let db:Awaited<ReturnType<typeof initDb>>|undefined;
  try {
    db=await initDb({url:url.toString(),host:"",port:5432,user:"",password:"",database:name,poolMax:4},log);
    const {repo}=db;
    const kiosk=await repo.createKiosk({name:"Desktop",key_hash:"fixture",key_prefix:"fixture"});
    const first=await repo.createDisplayForKiosk(kiosk.id,{name:"First",index:0});
    const second=await repo.createDisplayForKiosk(kiosk.id,{name:"Second",index:1});
    await repo.updateDisplay(first.id,{name:"Office",native_name:"DP-1",is_enabled:false});
    await repo.updateDisplay(second.id,{name:"TV",native_name:"DP-2",index:0});
    const displays=await repo.listDisplaysForKiosk(kiosk.id);
    assert.equal(displays.find(display=>display.id===first.id)!.native_name,"DP-1");
    assert.equal(displays.find(display=>display.id===first.id)!.is_enabled,false);
    assert.equal(findReportedDisplayMatch(displays,new Set(),"DP-2",0)!.id,second.id);
    const tenant=await repo.createTenant({name:"Another tenant",slug:"another-tenant"});
    await createTenantSchema(repo.adapter,tenant.slug,log);
    await repo.adapter.withSearchPath(tenant.schema_name,async()=>{
      const other=await repo.createKiosk({name:"Other",key_hash:"fixture",key_prefix:"fixture"});
      const display=await repo.createDisplayForKiosk(other.id,{name:"Other"});
      assert.equal(display.native_name,null);
      await repo.updateDisplay(display.id,{native_name:"HDMI-A-1"});
      assert.equal((await repo.getDisplayById(display.id))!.native_name,"HDMI-A-1");
    });
  } finally {await db?.close();await admin.exec(`DROP DATABASE "${name}" WITH (FORCE)`);await admin.close();}
});

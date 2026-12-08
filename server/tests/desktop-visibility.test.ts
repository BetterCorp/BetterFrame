import assert from "node:assert/strict";
import test from "node:test";
import * as av from "anyvali";
import { kioskBundle } from "../src/schemas/wire/bundle.js";
import { H3 } from "h3";
import { fixture } from "./smart-url.test.js";
import { generateBundle } from "../src/shared/bundle.js";
import { registerViewerDeviceAuth } from "../src/shared/display-session.js";
import { registerAdminRoutes } from "../src/plugins/service-admin-http/routes-admin.js";
import { getCoordinator, setCoordinator } from "../src/shared/coordinator-registry.js";
import { registerKioskRoutes } from "../src/plugins/service-api-http/index.js";

test("desktop disable removes assignments, preserves enrollment and updates, and re-enable restores content", async () => {
  const f = fixture();
  const kiosk = {id:"kiosk",name:"Desktop",enabled:true,capabilities:["windows"],managed_image:false,os_update_compatibility:"betterframe-x86_64"};
  const displays = [
    {id:"first",name:"Desktop: DISPLAY1",index:0,is_enabled:true,default_layout_id:"layout",width_px:1280,height_px:720},
    {id:"second",name:"Desktop: DISPLAY2",index:1,is_enabled:true,default_layout_id:"layout",width_px:1280,height_px:720},
  ];
  const repo = {...f.repo, adapter:{...f.repo.adapter,dialect:()=>"sqlite"}, getKioskById:async()=>kiosk, listDisplaysForKiosk:async()=>displays,
    listActiveTrustedCas:async()=>[{pem:"fixture-public-ca",fingerprint_sha256:"a".repeat(64)}],
    listActiveOsUpdateRolloutsForKiosk:async()=>[],getLatestOsUpdateRelease:async()=>null,
    touchKiosk:async()=>{},getSetupExtra:async()=>null,deleteDisplayIfUnused:async()=>false,
    updateDisplay:async(id:string,patch:object)=>Object.assign(displays.find(d=>d.id===id)!,patch),
  };
  const make=()=>generateBundle(repo as never,f.secrets as never,"kiosk","cluster");
  assert.equal((await make())!.displays.length,2);
  displays[0]!.is_enabled=false;
  const one=(await make())!;
  assert.deepEqual(one.displays.map(d=>[d.id,d.physical_index]),[["second",1]],"filtering cannot move DISPLAY2 onto DISPLAY1");
  displays[1]!.is_enabled=false;
  const none=(await make())!;
  assert.deepEqual(none.trusted_cas,[{pem:"fixture-public-ca",fingerprint_sha256:"a".repeat(64)}],"background connectivity retains assigned trust");
  assert.deepEqual(none.displays,[]); assert.equal(none.display,null); assert.deepEqual(none.layouts,[]);
  assert.equal((await make())!.version,none.version);
  const app=new H3();
  const auth={verifyKioskKey:async(key:string)=>key==="device-key"?{id:"kiosk",schema_name:"public",tenant_slug:"default"}:null};
  registerViewerDeviceAuth(app,repo as never,auth as never,f.secrets as never);
  registerKioskRoutes(app,repo as never,auth as never,f.secrets as never,{} as never,{} as never,{} as never,{publishTelemetry:()=>{}} as never,"");
  const headers={authorization:"Bearer device-key","content-type":"application/json"};
  const heartbeat=()=>app.request("https://bf.test/api/kiosk/heartbeat",{method:"POST",headers,body:JSON.stringify({displays:[
    {index:0,name:"DISPLAY1",width_px:1920,height_px:1080,power_state:"awake"},
    {index:1,name:"DISPLAY2",width_px:1280,height_px:720,power_state:"awake"},
  ]})});
  assert.equal((await heartbeat()).status,200);
  assert.ok(displays.every(d=>!d.is_enabled),"heartbeats must preserve disabled displays even after geometry changes");
  displays[1]!.is_enabled=true;
  kiosk.enabled=false;
  const disabled=await app.request("https://bf.test/api/kiosk/bundle",{headers});
  assert.equal(disabled.status,200);assert.deepEqual((await disabled.json() as {displays:unknown[]}).displays,[]);
  const policy=await heartbeat();assert.equal(policy.status,200);
  assert.ok("update_schedule" in await policy.json() as object,"background updates retain their schedule");
  const osCheck=await app.request("https://bf.test/api/kiosk/os/check?compatibility=betterframe-x86_64",{headers});
  assert.equal(osCheck.status,200);assert.deepEqual(await osCheck.json(),{up_to_date:true});
  app.get("/api/kiosk/private-content",()=>({secret:true}));
  assert.equal((await app.request("https://bf.test/api/kiosk/private-content",{headers})).status,401);
  assert.equal((await app.request("https://bf.test/api/kiosk/bundle",{headers:{cookie:"betterframe_kiosk_key=device-key"}})).status,401);
  kiosk.enabled=true;
  assert.deepEqual((await make())!.displays.map(d=>d.id),["second"]);
});


test("kiosk enable changes notify the enrolled client from both admin routes", async t => {
  const f=fixture();
  const kiosk={id:"kiosk",name:"Desktop",enabled:true,managed_image:false};
  const original=getCoordinator();t.after(()=>setCoordinator(original));
  const reloads:string[]=[];
  setCoordinator({...original,notifyKioskBundleChanged:id=>{reloads.push(id);}});
  const app=new H3();app.use(event=>{event.context.user={username:"admin"} as never;});
  registerAdminRoutes(app,{repo:{...f.repo,getKioskById:async()=>kiosk,updateKiosk:async(_id:string,patch:object)=>Object.assign(kiosk,patch)}} as never);
  const disabled=await app.request("https://bf.test/api/admin/kiosks/kiosk/enabled",{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({value:false})});
  assert.equal(disabled.status,200);assert.equal(kiosk.enabled,false);assert.deepEqual(reloads,["kiosk"]);
  const enabled=await app.request("https://bf.test/admin/kiosks/kiosk",{
    method:"POST",body:new URLSearchParams({name:"Desktop",enabled:"1"})});
  assert.equal(enabled.status,302);assert.equal(kiosk.enabled,true);assert.deepEqual(reloads,["kiosk","kiosk"]);
});


test("wire bundle contract accepts physical display identity and disabled desktop assignments", async () => {
  const f = fixture();
  const kiosk = {id:"kiosk",name:"Desktop",enabled:true,capabilities:[],operator_console_enabled:false,
    operator_console_host:null,operator_console_port:8080,simple_vms_storage_path:null};
  const display = {id:"display",name:"Desktop: Living room",native_name:"HDMI-A-1",index:1,is_enabled:true,
    width_px:1920,height_px:1080,idle_timeout_seconds:0,sleep_timeout_seconds:0,default_layout_id:"layout"};
  const repo = {...f.repo,getKioskById:async()=>kiosk,listDisplaysForKiosk:async()=>[display],
    layoutsForDisplayId:async()=>[{id:"layout",name:"Layout",grid_cols:2,grid_rows:1,priority:"normal",
      cooling_timeout_seconds:null,idle_timeout_seconds:null,preload_camera_ids:[],resets_idle_timer:false,
      input_options_json:{gesture:"default"}}],
    layoutCells:async()=>f.cells.map(cell=>({...cell,stream_selector:null,cooling_timeout_seconds:null,fit:"contain"})),
  };
  const make = async () => JSON.parse(JSON.stringify(await generateBundle(repo as never,f.secrets as never,"kiosk","cluster")));
  const exported = av.importSchema(kioskBundle.export("portable"));
  const valid = (bundle:unknown) => {
    for (const schema of [kioskBundle,exported]) {
      const result = av.safeParse(schema,bundle);
      assert.ok(result.success,result.success ? "" : JSON.stringify(result.issues));
    }
  };
  const enabled = await make();
  valid(enabled);
  assert.equal(enabled.displays[0].native_name,"HDMI-A-1");
  assert.equal(enabled.displays[0].physical_index,1);
  const legacy = structuredClone(enabled);
  delete legacy.displays[0].native_name;
  delete legacy.displays[0].physical_index;
  valid(legacy);
  enabled.displays[0].physical_index=-1;
  assert.equal(av.safeParse(kioskBundle,enabled).success,false);
  kiosk.enabled=false;
  const disabled = await make();
  valid(disabled);
  assert.equal(disabled.display,null);
  assert.equal(disabled.operator_console.port,0);
  kiosk.enabled=true;
  display.is_enabled=false;
  valid(await make());
});

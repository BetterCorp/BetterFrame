import test from "node:test";
import assert from "node:assert/strict";
import { H3 } from "h3";
import { fetchChannels, parseChannels, publicAddress, type Channel } from "../src/shared/iptv.js";
import { registerIptvRoutes } from "../src/plugins/service-admin-http/routes-iptv.js";
import { generateBundle } from "../src/shared/bundle.js";
import { fixture } from "./smart-url.test.js";

const base = new URL("https://example.test/tv/list.m3u");
const playlist = '\uFEFF#EXTM3U\r\n#EXTINF:-1 group-title="A, B",News, West\n# comment\nlive.m3u8?private=1\nlive.m3u8?private=1\n#EXTINF:-1,Other\nrtsp://example.test/live\nfile:///tmp/x';

test("M3U resolves relatives, groups and names, excluding segments and duplicates", () => {
  const channels = parseChannels(playlist, base);
  assert.equal(channels.length, 2);
  assert.equal(channels[0]!.url, "https://example.test/tv/live.m3u8?private=1");
  assert.equal(channels[0]!.name, "News, West");
  assert.equal(channels[0]!.group, "A, B");
  assert.throws(() => parseChannels("#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nchunk.ts", base));
  assert.throws(() => parseChannels("<html>error</html>", base));
});

test("playlist fetch excludes private and special addresses", async () => {
  for (const ip of ["127.0.0.1","169.254.169.254","10.0.0.1","100.64.0.1","::1","fc00::1","::ffff:192.168.1.1"]) {
    assert.equal(publicAddress(ip), false);
  }
  assert.equal(publicAddress("1.1.1.1"), true);
  await assert.rejects(fetchChannels("http://2130706433/"), /Private address/);
  await assert.rejects(fetchChannels("http://[::1]/"), /Private address/);
  await assert.rejects(fetchChannels("file:///etc/hosts"), /Invalid source/);
});

test("catalogue browsing keeps links private and only adds selected channels", async () => {
  const app = new H3();
  app.use(event => { event.context.user = {username:"admin"} as never; });
  let catalogue = "";
  const added: Channel[] = [];
  const channels = parseChannels(playlist, base);
  const repo = {
    iptvSources: async () => [{id:"s",name:"NOC"}],
    saveIptvSource: async (_:string, text:string) => { catalogue = text; return "s"; },
    iptvSource: async () => ({catalogue_encrypted:catalogue}),
    iptvKeys: async () => new Set(),
    addIptvChannel: async (c:Channel) => added.push(c),
  };
  const secrets = {encryptString:(s:string)=>s, decryptString:(s:string)=>s};
  registerIptvRoutes(app, {repo,secrets} as never, () => {}, async () => channels);
  const url = "https://test.invalid/admin/iptv";
  const post = (path:string, body:Record<string,string>) => app.request(url+path,{method:"POST",body:new URLSearchParams(body)});
  assert.equal((await post("",{name:"NOC",url:base.href})).status,303);
  const page = await (await app.request(url+"?source=s&q=News")).text();
  assert.match(page,/News, West/);
  assert.doesNotMatch(page,/private=1|Other/);
  assert.equal((await post("/add",{source:"s",key:"unknown"})).status,404);
  assert.equal(added.length,0);
  assert.equal((await post("/add",{source:"s",key:channels[1]!.key})).status,303);
  assert.deepEqual(added,[channels[1]]);
});

test("one channel feeds independent muted and audible blocks, respecting entity denial for web", async () => {
  const f = fixture();
  const make = async () => (await generateBundle(f.repo as never,f.secrets as never,"kiosk","cluster"))!;
  Object.assign(f.cells[1]!.options,{audio:true});
  const blocks = async () => (await make()).displays[0]!.layouts[0]!.cells.map(c=>c.audio_enabled);
  assert.deepEqual(await blocks(),[false,true]);
  Object.assign(f.entity,{web_permissions_json:{audio:false}});
  assert.deepEqual(await blocks(),[false,false]);
  Object.assign(f.entity,{type:"iptv",iptv_url_encrypted:"sealed",smart_url_json:null});
  Object.assign(f.secrets,{decryptString:()=>"https://example.test/live.m3u8"});
  assert.deepEqual(await blocks(),[false,true]);
  const bundle = await make();
  assert.equal(bundle.cameras.length,1);
  assert.equal(bundle.cameras[0]!.streams[0]!.rtsp_uri,"https://example.test/live.m3u8");
  assert.equal(bundle.displays[0]!.layouts[0]!.cells[0]!.camera_id,bundle.cameras[0]!.id);
});

test("block editor explicitly sets and clears sound without changing other options", async () => {
  const { registerAdminRoutes } = await import("../src/plugins/service-admin-http/routes-admin.js");
  const calls: unknown[] = [];
  const app = new H3();
  const repo = {
    getLayoutCellById: async () => ({layout_id:"l",id:"c"}),
    assignCellEntity: async () => {},
    updateLayoutCell: async () => {},
    updateLayoutCellOption: async (...args: unknown[]) => calls.push(args),
  };
  registerAdminRoutes(app,{repo} as never);
  for (const data of ["audio_present=1&audio=1","audio_present=1","fit=cover"]) {
    const response = await app.request("https://test.invalid/admin/layouts/l/cells/c",
      {method:"POST",body:new URLSearchParams(data)});
    assert.equal(response.status,302);
  }
  assert.deepEqual(calls,[["c","audio",true],["c","audio",false]]);
});

test("PostgreSQL persists selected channels independently of playlist lifecycle", {skip:!process.env["BF_TEST_PG_URL"]}, async () => {
  const { PgAdapter } = await import("../src/shared/db/pg-adapter.js");
  const { initDb } = await import("../src/shared/db/init.js");
  const url = new URL(process.env["BF_TEST_PG_URL"]!);
  const admin = new PgAdapter(url.href);
  const name = "bf_iptv_" + crypto.randomUUID().replaceAll("-","");
  await admin.exec(`CREATE DATABASE "${name}"`);
  url.pathname = "/" + name;
  try {
    const db = await initDb({url:url.href,host:"",port:5432,user:"",password:"",database:name,poolMax:3},{info(){},warn(){}});
    try {
      const {repo} = db;
      const source = await repo.saveIptvSource("Test","sealed");
      const channel = parseChannels(playlist,base)[0]!;
      await repo.addIptvChannel(channel,"encrypted");
      await repo.addIptvChannel(channel,"encrypted");
      await repo.deleteIptvSource(source);
      const entities = (await repo.listEntities()).filter(e => e.type === "iptv");
      assert.equal(entities.length,1);
      const entity = entities[0]!;
      assert.equal(entity.iptv_url_encrypted,"encrypted");
      const layout = await repo.createLayout({name:"NOC"});
      const cell = await repo.createLayoutCell({layout_id:layout.id,row:0,col:0,entity_id:entity.id});
      await repo.updateLayoutCellOption(cell.id,"audio",true);
      assert.equal((await repo.getLayoutCellById(cell.id))!.options["audio"],true);
    } finally { await db.close(); }
  } finally {
    try { await admin.exec(`DROP DATABASE "${name}" WITH (FORCE)`); }
    finally { await admin.close(); }
  }
});

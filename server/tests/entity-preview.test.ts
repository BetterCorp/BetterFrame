import test from "node:test";
import assert from "node:assert/strict";
import { EntitiesPage, EntityEditPage } from "../src/web-templates/admin-pages.js";
import { IptvPage } from "../src/web-templates/iptv.js";
import type { Entity } from "../src/shared/types.js";

test("entity list omits content and the editor preserves custom HTML", () => {
  const html = '<iframe width="1800" title="A &amp; B" src="https://example.test/' + "x".repeat(90) + '"></iframe>';
  const entity = {id:"one", name:"A & B", type:"html", html_content:html} as Entity;
  const list = String(EntitiesPage({user:"admin", entities:[entity, {...entity,id:"two",name:"Second"}]}));
  assert.doesNotMatch(list, /<iframe/i);
  assert.doesNotMatch(list, /iframe|1800|<th>Detail<\/th>/i);
  assert.match(list, /<th>Name<\/th><th[^>]*>Type<\/th>/);
  assert.match(list, /A &amp; B/);
  assert.match(list, /entities\/two/);
  const edit = String(EntityEditPage({user:"admin", entity, cameras:[]}));
  assert.match(edit, /&lt;iframe .*A &amp;amp; B.*&lt;\/iframe&gt;<\/textarea>/);
  assert.match(edit, /value="A &amp; B"/);
});

test("playlist and channel labels render as text in both lists", () => {
  const name = "<b>News</b>";
  const list = String(IptvPage({user:"admin", sources:[{id:"s",name}], source:"s",
    channels:[{key:"k", name, group:"<i>Region</i>", url:"https://example.test/news"}],
    query:"", page:1, matches:1, count:1, added:new Set()}));
  const entities = String(EntitiesPage({user:"admin", entities:[
    {id:"a", name, type:"iptv", description:"<i>Region</i>"} as Entity
  ]}));
  assert.match(list, /&lt;i&gt;Region&lt;\/i&gt;/);
  assert.doesNotMatch(entities, /Region/);
  for (const html of [list, entities]) {
    assert.match(html, /&lt;b&gt;News&lt;\/b&gt;/);
  }
});

test("full-screen markup, stream details and web URLs stay out of All Entities", () => {
  const page = String(EntitiesPage({user:"admin", entities:[
    {id:"one",name:"Camera panel",type:"html",html_content:'<div style="position:fixed;inset:0;background:black">Full screen</div>'},
    {id:"two",name:"Station",type:"iptv",description:"Station group"},
    {id:"three",name:"Monitor",type:"web",web_url:"https://example.test/monitor"},
  ] as Entity[]}));
  assert.doesNotMatch(page, /Full screen|Station group|example\.test|inset:0;background:black/);
  assert.match(page, /entities\/three/);
  assert.match(String(EntitiesPage({user:"admin", entities:[]})), /colspan="2"[^>]*>No entities yet/);
});

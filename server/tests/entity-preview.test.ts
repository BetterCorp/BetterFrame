import test from "node:test";
import assert from "node:assert/strict";
import { EntitiesPage, EntityEditPage } from "../src/web-templates/admin-pages.js";
import { IptvPage } from "../src/web-templates/iptv.js";
import type { Entity } from "../src/shared/types.js";

test("custom HTML stays text in entity previews and editing, even when clipped mid-tag", () => {
  const html = '<iframe width="1800" title="A &amp; B" src="https://example.test/' + "x".repeat(90) + '"></iframe>';
  const entity = {id:"one", name:"A & B", type:"html", html_content:html} as Entity;
  const list = String(EntitiesPage({user:"admin", entities:[entity, {...entity,id:"two",name:"Second"}]}));
  assert.doesNotMatch(list, /<iframe/i);
  assert.match(list, /&lt;iframe width="1800"/);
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
  for (const html of [list, entities]) {
    assert.match(html, /&lt;b&gt;News&lt;\/b&gt;/);
    assert.match(html, /&lt;i&gt;Region&lt;\/i&gt;/);
  }
});

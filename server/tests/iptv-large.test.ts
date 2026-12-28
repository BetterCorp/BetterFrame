import test from "node:test";
import assert from "node:assert/strict";
import { packCatalogue, unpackCatalogue } from "../src/shared/iptv-catalogue.js";
import { readChannels, parseChannels } from "../src/shared/iptv.js";

const source = new URL("https://example.test/tv/list");

test("streamed M3U preserves UTF-8, split headers, CRLF, and final lines", async () => {
  const text = '\uFEFF#EXTM3U\r\n#EXTINF:-1 group-title="Télé",Café\r\n/1\n/1';
  async function* bytes() {
    for (const byte of Buffer.from(text)) yield Buffer.from([byte]);
  }
  assert.deepEqual(await readChannels(bytes(), source), parseChannels(text, source));
  async function* broken() {
    yield Buffer.from(text + "\n#EXT-X-ENDLIST");
  }
  await assert.rejects(readChannels(broken(), source), /HLS manifest/);
});

test("catalogues beyond the original byte and channel limits support deep search and selection", async () => {
  async function* feed() {
    yield Buffer.from("#EXTM3U\n");
    const padding = "a".repeat(150);
    for (let i = 0; i < 51; i++) {
      let chunk = "";
      for (let j = 0; j < 1000; j++) {
        const n = i * 1000 + j;
        chunk += `#EXTINF:-1 tvg-logo="${padding}" group-title="Region ${i}",Station ${n}\n/${n}\n`;
      }
      yield Buffer.from(chunk);
    }
  }
  const channels = await readChannels(feed(), source);
  assert.equal(channels.length, 51000);
  const catalogue = unpackCatalogue(await packCatalogue(source.href, channels));
  const tail = await catalogue.page("", 511);
  assert.equal(tail.page, 510);
  assert.deepEqual(tail.channels, channels.slice(-100));
  const search = await catalogue.page("REGION 50", 2);
  assert.equal(search.matches, 1000);
  assert.deepEqual(search.channels, channels.slice(50100,50200));
  assert.deepEqual(await catalogue.find(channels.at(-1)!.key), channels.at(-1));
  assert.equal((await catalogue.page("absent", 2)).matches, 0);
});

test("legacy uncompressed catalogues remain searchable after upgrade", async () => {
  const channels = parseChannels("#EXTM3U\n#EXTINF:-1,One\n/1", source);
  const catalogue = unpackCatalogue(JSON.stringify({url: source.href, channels}));
  assert.deepEqual((await catalogue.page("one", 9)).channels, channels);
  assert.deepEqual(await catalogue.find(channels[0]!.key), channels[0]);
});

test("rejects oversized streams even without a content length", async () => {
  async function* oversized() {
    const chunk = Buffer.from(("#" + "x".repeat(1022) + "\n").repeat(1024));
    yield Buffer.from("#EXTM3U\n");
    for (let i = 0; i < 64; i++) yield chunk;
  }
  await assert.rejects(readChannels(oversized(), source), /64 MiB/);
});

test("long escaped queries round-trip even when one JSON block exceeds 12 MiB", async () => {
  const query = "\\".repeat(7000);
  const links = Array.from({length: 1001}, (_, i) => "/channel/" + i + "?q=" + query);
  const channels = parseChannels("#EXTM3U\n" + links.join("\n"), source);
  assert.equal(channels.length, 1001);
  const catalogue = unpackCatalogue(await packCatalogue(source.href, channels));
  assert.deepEqual((await catalogue.page("", 10)).channels, channels.slice(900, 1000));
});

import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { channelKey, PlaylistError, type Channel } from "./iptv.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const batch = 1000;
const pageSize = 100;
// Per entry, up to 8192 ASCII URL bytes doubled by JSON escaping,
// plus 383 UTF-16 metadata units escaped as up to six bytes each.
const blockLimit = 20 * 1024 * 1024;

type Catalogue = { url: string } & (
  { channels: Channel[] } | { blocks: string[]; count: number }
);

// Keep one atomic encrypted source row. Ordinary page reads only inflate one block.
export async function packCatalogue(url: string, channels: Channel[]): Promise<string> {
  if (channels.length <= batch) return JSON.stringify({url, channels});
  const blocks: string[] = [];
  for (let i = 0; i < channels.length; i += batch) {
    const data = JSON.stringify(channels.slice(i, i + batch).map(({name, group, url}) => [name, group, url]));
    if (Buffer.byteLength(data) > blockLimit) throw new PlaylistError("Playlist metadata exceeds the storage limit.");
    blocks.push((await compress(data, {level: 1})).toString("base64"));
  }
  return JSON.stringify({url, blocks, count: channels.length});
}

export function unpackCatalogue(data: string) {
  const catalogue = JSON.parse(data) as Catalogue;
  const count = "channels" in catalogue ? catalogue.channels.length : catalogue.count;
  async function block(i: number): Promise<Channel[]> {
    if ("channels" in catalogue) return catalogue.channels.slice(i * batch, (i + 1) * batch);
    const bytes = await decompress(Buffer.from(catalogue.blocks[i]!, "base64"), {maxOutputLength: blockLimit});
    const entries: [string, string, string][] = JSON.parse(bytes.toString("utf8"));
    return entries.map(([name, group, url]) => ({ name, group, url, key: channelKey(url) }));
  }
  return {
    url: catalogue.url,
    async find(key: string) {
      for (let i = 0; i * batch < count; i++) {
        const channel = (await block(i)).find(c => c.key === key);
        if (channel) return channel;
      }
    },
    async page(query: string, requested: number) {
      const term = query.toLowerCase();
      const page = Math.max(1, Math.min(requested, Math.ceil(count / pageSize)));
      const start = (page - 1) * pageSize;
      if (!term) {
        const channels = (await block(Math.floor(start / batch))).slice(start % batch, start % batch + pageSize);
        return {channels, page, count, matches: count};
      }
      let matches = 0;
      const channels: Channel[] = [];
      let last: Channel[] = [];
      for (let i = 0; i * batch < count; i++) {
        for (const c of await block(i)) {
          if (!(c.name + " " + c.group).toLowerCase().includes(term)) continue;
          if (matches % pageSize === 0) last = [];
          last.push(c);
          if (matches >= start && channels.length < pageSize) channels.push(c);
          matches++;
        }
      }
      return {channels: channels.length ? channels : last, count, matches,
        page: Math.min(page, Math.ceil(matches / pageSize) || 1)};
    },
  };
}

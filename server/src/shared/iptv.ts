import { lookup } from "node:dns";
import { createHash } from "node:crypto";
import { get as http } from "node:http";
import { get as https } from "node:https";
import ipaddr from "ipaddr.js";

export interface Channel { key: string; name: string; group: string; url: string }
const limit = 64 * 1024 * 1024;
export class PlaylistError extends Error {}
const tooLarge = () => new PlaylistError("Playlist exceeds 64 MiB.");

export function channelKey(url: string) {
  return createHash("sha256").update(url).digest("hex");
}

function directory(base: URL) {
  const channels = new Map<string, Channel>();
  let header = false;
  let info = "";
  let expanded = 0;
  function accept(raw: string) {
    if (raw.length > 65536) throw new PlaylistError("Playlist line exceeds 65,536 characters.");
    const line = raw.trim();
    if (!line) return;
    if (!header) {
      if (!/^#EXTM3U(?:\s|$)/i.test(line)) throw new PlaylistError("Expected an M3U channel directory.");
      header = true;
      return;
    }
    if (/^#EXT-X-/i.test(line)) throw new PlaylistError("Use a channel directory instead of an HLS manifest.");

    if (/^#EXTINF:/i.test(line)) info = line;
    if (line.startsWith("#")) return;
    const metadata = info.replace(/\x00/g, "");
    info = "";
    if (line.length > 8192 || /[|\x00-\x1f]/.test(line) || metadata.length > 8192) return;
    const url = URL.parse(line, base);
    if (!url || !["http:", "https:", "rtsp:"].includes(url.protocol) || !url.hostname ||
        url.username || url.password || url.href.length > 8192) return;
    const attr = (name: string) => new RegExp('\\s' + name + '="([^"]*)"', 'i').exec(metadata)?.[1]?.trim();
    const name = metadata.match(/^#EXTINF:(?:[^",]|"[^"]*")*,(.*)$/i)?.[1]?.trim() ||
      attr("tvg-name") || "Channel " + (channels.size + 1);
    const key = channelKey(url.href);
    if (channels.has(key)) return;
    expanded += url.href.length;
    if (expanded > 24 * 1024 * 1024) throw new PlaylistError("Combined stream URLs exceed 24 MiB.");
    channels.set(key, {
      key, name: name.slice(0, 128), group: attr("group-title")?.slice(0, 255) ?? "", url: url.href,
    });
    if (channels.size > 200000) throw new PlaylistError("Playlist exceeds 200,000 unique channels.");
  }
  return { accept, finish() {
    if (!channels.size) throw new PlaylistError("No supported channels found in this playlist.");
    return [...channels.values()];
  }};
}

export function parseChannels(body: string, base: URL): Channel[] {
  const parser = directory(base);
  for (const line of body.split("\n")) parser.accept(line);
  return parser.finish();
}

// Keep only the unfinished line between chunks, including split UTF-8 characters.
export async function readChannels(body: AsyncIterable<Buffer>, base: URL): Promise<Channel[]> {
  const parser = directory(base);
  const decoder = new TextDecoder();
  let pending = "";
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    const lines = (pending + decoder.decode(chunk, {stream:true})).split("\n");
    pending = lines.pop()!;
    for (const line of lines) parser.accept(line);
    if (pending.length > 65536) throw new PlaylistError("Playlist line exceeds 65,536 characters.");
  }
  parser.accept(pending + decoder.decode());
  return parser.finish();
}

export function publicAddress(ip: string): boolean {
  const addr = ipaddr.process(ip);
  return addr.range() === "unicast" && (addr.kind() === "ipv4" || addr.match(ipaddr.parse("2000::"), 3));
}

// Validate the actual socket address before connecting, including literal hosts.
// Never reuse sockets, follow unchecked redirects or forward authentication.
export async function fetchChannels(source: string): Promise<Channel[]> {
  const signal = AbortSignal.timeout(55000);
  let url = new URL(source);
  for (let hop = 0; hop <= 4; hop++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.href.length > 8192) throw new Error("Invalid source");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (ipaddr.isValid(host) && !publicAddress(host)) throw new Error("Private address");
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const get = url.protocol === "https:" ? https : http;
      get(url, {
        agent: false, signal, ...{ autoSelectFamily: false },
        lookup(name, options, done) {
          lookup(name, { family: options.family ?? 0 }, (err, ip, family) => {
            if (err || !publicAddress(ip)) return done(err ?? new Error("Private address"), "", 0);
            done(null, ip, family);
          });
        },
      }, resolve).on("error", reject);
    });
    if (response.statusCode === 200 && Number(response.headers["content-length"]) > limit) {
      response.destroy();
      throw tooLarge();
    }
    if (response.statusCode !== 200) {
      response.destroy();
      if (![301,302,303,307,308].includes(response.statusCode ?? 0) || !response.headers.location)
        throw new Error("Playlist unavailable");
      const next = new URL(response.headers.location, url);
      if (url.protocol === "https:" && next.protocol !== "https:") throw new Error("Unsafe redirect");
      url = next;
      continue;
    }
    return readChannels(response, url);
  }
  throw new Error("Too many redirects");
}

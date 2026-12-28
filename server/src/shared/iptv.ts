import { lookup } from "node:dns";
import { createHash } from "node:crypto";
import { get as http } from "node:http";
import { get as https } from "node:https";
import ipaddr from "ipaddr.js";

export interface Channel { key: string; name: string; group: string; url: string }
const limit = 8 * 1024 * 1024;

export function parseChannels(body: string, base: URL): Channel[] {
  const channels = new Map<string, Channel>();
  // HLS uses the same header and EXTINF for media segments, not channels.
  if (!/^#EXTM3U(?:\s|$)/i.test(body.trimStart()) || /^\s*#EXT-X-/im.test(body)) {
    throw new Error("Expected an M3U channel directory");
  }
  let info = "";
  let expanded = 0;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^#EXTINF:/i.test(line)) info = line;
    if (!line || line.startsWith("#")) continue;
    const metadata = info.replace(/\x00/g, "");
    info = "";
    if (line.length > 8192 || /[|\x00-\x1f]/.test(line) || metadata.length > 8192) continue;
    const url = URL.parse(line, base);
    if (!url || !["http:", "https:", "rtsp:"].includes(url.protocol) || !url.hostname ||
        url.username || url.password || url.href.length > 8192) continue;
    const attr = (name: string) => new RegExp('\\s' + name + '="([^"]*)"', 'i').exec(metadata)?.[1]?.trim();
    const name = metadata.match(/^#EXTINF:(?:[^",]|"[^"]*")*,(.*)$/i)?.[1]?.trim() ||
      attr("tvg-name") || "Channel " + (channels.size + 1);
    const key = createHash("sha256").update(url.href).digest("hex");
    if (channels.has(key)) continue;
    expanded += url.href.length;
    if (expanded > limit * 2) throw new Error("Expanded playlist too large");
    channels.set(key, {
      key, name: name.slice(0, 128), group: attr("group-title")?.slice(0, 255) ?? "", url: url.href,
    });
    if (channels.size > 50000) throw new Error("Channel limit exceeded");
  }
  if (!channels.size) throw new Error("No supported channels");
  return [...channels.values()];
}

export function publicAddress(ip: string): boolean {
  const addr = ipaddr.process(ip);
  return addr.range() === "unicast" && (addr.kind() === "ipv4" || addr.match(ipaddr.parse("2000::"), 3));
}

// Validate the actual socket address before connecting, including literal hosts.
// Never reuse sockets, follow unchecked redirects or forward authentication.
export async function fetchChannels(source: string): Promise<Channel[]> {
  const signal = AbortSignal.timeout(15000);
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
    if (response.statusCode !== 200 || Number(response.headers["content-length"]) > limit) {
      response.destroy();
      if (![301,302,303,307,308].includes(response.statusCode ?? 0) || !response.headers.location)
        throw new Error("Playlist unavailable");
      const next = new URL(response.headers.location, url);
      if (url.protocol === "https:" && next.protocol !== "https:") throw new Error("Unsafe redirect");
      url = next;
      continue;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw new Error("Playlist too large");
      chunks.push(chunk);
    }
    return parseChannels(Buffer.concat(chunks).toString("utf8"), url);
  }
  throw new Error("Too many redirects");
}

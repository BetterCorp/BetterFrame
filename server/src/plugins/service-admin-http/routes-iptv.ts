import { assertBodySize, getQuery, readBody, type H3 } from "h3";
import { fetchChannels, type Channel } from "../../shared/iptv.js";
import { IptvPage } from "../../web-templates/iptv.js";
import type { AdminDeps } from "./index.js";
import { htmlPage } from "./html-response.js";

export function registerIptvRoutes(app: H3, deps: AdminDeps, notify: () => void, load = fetchChannels) {
  const redirect = (source = "", q = "", page = "1") => new Response(null, {
    status: 303, headers: { location: "/admin/iptv?" + new URLSearchParams({source, q, page}) },
  });
  const catalogue = async (id: string) => {
    const row = await deps.repo.iptvSource(id);
    return row ? JSON.parse(deps.secrets.decryptString(row.catalogue_encrypted, "iptv-source")) as
      { url: string; channels: Channel[] } : null;
  };
  const unavailable = () => new Response("Cannot load this playlist. Use a public HTTP(S) M3U channel list up to 8 MiB and 50,000 channels.", { status: 422 });

  app.get("/admin/iptv", async event => {
    const params = getQuery(event);
    const sources = await deps.repo.iptvSources();
    const source = String(params["source"] || sources[0]?.id || "");
    const channels = source ? (await catalogue(source))?.channels : [];
    if (!channels) return new Response("Unknown playlist", {status: 404});
    return htmlPage(IptvPage({user: event.context.user!.username, sources, source, channels,
      added: await deps.repo.iptvKeys(), query: String(params["q"] ?? "").slice(0,128),
      page: Math.trunc(Number(params["page"])) || 1}));
  });
  app.post("/admin/iptv", async event => {
    await assertBodySize(event, 32768);
    const body = await readBody<Record<string,string>>(event);
    const name = String(body?.["name"] ?? "").trim();
    const url = String(body?.["url"] ?? "").trim();
    if (!name || name.length > 128) return new Response("Playlist name required", {status:422});
    const channels = await load(url).catch(() => null);
    if (!channels) return unavailable();
    return redirect(await deps.repo.saveIptvSource(name, deps.secrets.encryptString(JSON.stringify({url, channels}), "iptv-source")));
  });
  app.post("/admin/iptv/remove", async event => {
    await assertBodySize(event, 4096);
    const body = await readBody<Record<string,string>>(event);
    await deps.repo.deleteIptvSource(String(body?.["source"] ?? ""));
    return redirect();
  });
  app.post("/admin/iptv/refresh", async event => {
    await assertBodySize(event, 4096);
    const body = await readBody<Record<string,string>>(event);
    const id = String(body?.["source"] ?? "");
    const data = await catalogue(id);
    if (!data) return new Response("Unknown playlist", {status:404});
    const channels = await load(data.url).catch(() => null);
    if (!channels) return unavailable();
    await deps.repo.refreshIptvSource(id, deps.secrets.encryptString(JSON.stringify({url:data.url, channels}), "iptv-source"));
    return redirect(id);
  });
  app.post("/admin/iptv/add", async event => {
    await assertBodySize(event, 4096);
    const body = await readBody<Record<string,string>>(event);
    const id = String(body?.["source"] ?? "");
    const channel = (await catalogue(id))?.channels.find(c => c.key === body?.["key"]);
    if (!channel) return new Response("Unknown channel", {status:404});
    if (!await deps.repo.addIptvChannel(channel, deps.secrets.encryptString(channel.url, "iptv-channel")))
      return new Response("Entity name already in use", {status:409});
    notify();
    return redirect(id, body?.["q"], body?.["page"]);
  });
}

import { assertBodySize, getQuery, readBody, type H3 } from "h3";
import { fetchChannels, PlaylistError } from "../../shared/iptv.js";
import { packCatalogue, unpackCatalogue } from "../../shared/iptv-catalogue.js";
import { IptvPage } from "../../web-templates/iptv.js";
import type { AdminDeps } from "./index.js";
import { htmlPage } from "./html-response.js";

export function registerIptvRoutes(app: H3, deps: AdminDeps, notify: () => void, load = fetchChannels) {
  const redirect = (source = "", q = "", page = "1") => new Response(null, {
    status: 303, headers: { location: "/admin/iptv?" + new URLSearchParams({source, q, page}) },
  });
  const catalogue = async (id: string) => {
    const row = await deps.repo.iptvSource(id);
    return row ? unpackCatalogue(deps.secrets.decryptString(row.catalogue_encrypted, "iptv-source")) : null;
  };
  let importing = false;
  async function save(url: string, persist: (encrypted: string) => Promise<Response>) {
    if (importing) return new Response("A playlist import is in progress. Try again shortly.", {status: 409});
    importing = true;
    try {
      const result = await load(url).catch((error: unknown) =>
        new Response(error instanceof PlaylistError ? error.message :
          "Cannot load this playlist. Check that the public HTTP(S) URL is reachable and returns an M3U directory.",
          {status: 422}));
      if (result instanceof Response) return result;
      const data = await packCatalogue(url, result);
      return await persist(deps.secrets.encryptString(data, "iptv-source"));
    } finally {
      importing = false;
    }
  }

  app.get("/admin/iptv", async event => {
    const params = getQuery(event);
    const sources = await deps.repo.iptvSources();
    const source = String(params["source"] || sources[0]?.id || "");
    const data = source ? await catalogue(source) : null;
    if (source && !data) return new Response("Unknown playlist", {status: 404});
    const query = String(params["q"] ?? "").slice(0,128);
    const page = await data?.page(query, Math.trunc(Number(params["page"])) || 1);
    return htmlPage(IptvPage({user: event.context.user!.username, sources, source, query,
      added: await deps.repo.iptvKeys(), ...page ?? {channels: [], page: 1, count: 0, matches: 0}}));
  });
  app.post("/admin/iptv", async event => {
    await assertBodySize(event, 32768);
    const body = await readBody<Record<string,string>>(event);
    const name = String(body?.["name"] ?? "").trim();
    const url = String(body?.["url"] ?? "").trim();
    if (!name || name.length > 128) return new Response("Playlist name required", {status:422});
    return save(url, async encrypted => redirect(await deps.repo.saveIptvSource(name, encrypted)));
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
    return save(data.url, async encrypted => {
      await deps.repo.refreshIptvSource(id, encrypted);
      return redirect(id);
    });
  });
  app.post("/admin/iptv/add", async event => {
    await assertBodySize(event, 4096);
    const body = await readBody<Record<string,string>>(event);
    const id = String(body?.["source"] ?? "");
    const channel = await (await catalogue(id))?.find(String(body?.["key"] ?? ""));
    if (!channel) return new Response("Unknown channel", {status:404});
    if (!await deps.repo.addIptvChannel(channel, deps.secrets.encryptString(channel.url, "iptv-channel")))
      return new Response("Entity name already in use", {status:409});
    notify();
    return redirect(id, body?.["q"], body?.["page"]);
  });
}

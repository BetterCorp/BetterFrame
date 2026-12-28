import { Layout } from "./layout.js";
import type { Channel } from "../shared/iptv.js";

export function IptvPage(props: {
  user: string; sources: Array<{id: string; name: string}>; source: string;
  query: string; page: number; channels: Channel[]; added: Set<string>;
}) {
  const { user, sources, source, query, channels, added } = props;
  const filtered = channels.filter(c => (c.name + " " + c.group).toLowerCase().includes(query.toLowerCase()));
  const pages = Math.ceil(filtered.length / 100);
  const page = Math.max(1, Math.min(props.page, pages));
  const link = (n: number) => "/admin/iptv?" + new URLSearchParams({ source, q: query, page: String(n) });
  return <Layout title="IPTV channels" user={user} activeNav="entities">
    <a href="/admin/entities">← Entities</a>
    <h2>IPTV channels</h2>
    <form method="post" action="/admin/iptv" style="display:flex;gap:1rem;align-items:end;flex-wrap:wrap">
      <label>Playlist name<input class="form-input" name="name" required maxlength="128" /></label>
      <label>Public M3U URL<input class="form-input" type="url" name="url" required autocomplete="off" placeholder="https://…" /></label>
      <button class="btn btn-primary">Load playlist</button>
    </form>
    <p>Only import trusted playlists. Displays connect directly to selected streams. Removing a playlist keeps its entities.</p>
    <div>{sources.map(s => <form method="post" action="/admin/iptv/remove" style="display:flex;gap:1rem;align-items:center">
      <input type="hidden" name="source" value={s.id}/>
      <a href={"/admin/iptv?source=" + s.id}>{s.name}</a>
      <button class="btn btn-sm" formaction="/admin/iptv/refresh">Refresh</button>
      <button class="btn btn-sm btn-ghost">Remove</button>
    </form>)}</div>
    {source && <div>
      <h3>{sources.find(s => s.id === source)?.name} · {filtered.length} of {channels.length} channels</h3>
      <form method="get" action="/admin/iptv">
        <input type="hidden" name="source" value={source}/>
        <input type="search" name="q" value={query} placeholder="Channel or group" aria-label="Channel or group"/>
        <button class="btn">Search</button>
      </form>
      <table><thead><tr><th>Channel</th><th>Group</th><th>Format</th><th>Entity</th></tr></thead>
        <tbody>{filtered.slice((page-1)*100, page*100).map(c => <tr>
          <td>{c.name}</td><td>{c.group}</td><td>{new URL(c.url).protocol.slice(0,-1).toUpperCase()}</td>
          <td>{added.has(c.key) ? "Added" : <form method="post" action="/admin/iptv/add">
            <input type="hidden" name="source" value={source}/>
            <input type="hidden" name="q" value={query}/>
            <input type="hidden" name="page" value={String(page)}/>
            <button class="btn btn-sm" name="key" value={c.key}>Add</button>
          </form>}</td>
        </tr>)}</tbody>
      </table>
      {page > 1 && <a class="btn" href={link(page-1)}>Previous</a>}
      {page < pages && <a class="btn" href={link(page+1)}>Next</a>}
    </div>}
  </Layout>;
}

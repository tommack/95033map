// map-edit: the map's editors, online (edit.95033map.com, behind Cloudflare Access).
//
//   /                                   -> the most recently edited draft
//   /draft/<draft>/tools/               the editors (tools/), on that draft
//   /draft/<draft>/site/?live           the preview: the public map built from the draft
//   /draft/<draft>/api/<store>          GET / PUT the editing state (as scripts/server.mjs does locally)
//   /draft/<draft>/data/<file>          what the editors and preview read: derived files, slugs.json, roads.json…
//
//   GET    /api/drafts                       the drafts, and what's published
//   POST   /api/drafts {name, from?}         a new draft, from what's published (or another draft)
//   DELETE /api/drafts/<draft>               (kept in the repo as a tag)
//   POST   /api/drafts/<draft>/update {resolve?}  bring it up to date with what's published
//   POST   /api/drafts/<draft>/publish {force?}
//   GET    /api/publications
//   POST   /api/publications/<n>/restore
//   POST   /api/seed {derived}              the first publication, from the derived files (EDIT_TOKEN only)
//
// The editors and preview are the same files as in the repo (tools/, site/), served from assets
// (scripts/assets.mjs copies them into dist/); they use relative paths, so the /draft/<draft>/ prefix
// is all that tells them which draft they're on.

import { whoIs } from './access.js';
import { DRAFT_RE } from './map-repo.js';
import { isStore } from './format.mjs';

export { MapRepo } from './map-repo.js';

const ASSET_DATA = new Set(['roads.json', 'places-osm.json', 'zcta95033.geojson']);

const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
const reply = ({ status, body }) => json(body, status);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const who = await whoIs(req, env);
    if (!who) return new Response('Sign in through Cloudflare Access.', { status: 403 });
    const editor = who === 'token' ? (req.headers.get('X-Editor') || 'agent').slice(0, 80) : who;
    // Changes only as JSON: a form on another site can't send that without asking first (CORS).
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE' && !(req.headers.get('Content-Type') || '').startsWith('application/json')) {
      return json({ error: 'send JSON' }, 415);
    }
    const repo = env.MAP_REPO.get(env.MAP_REPO.idFromName('main'));
    const p = url.pathname;
    const body = async () => { try { return await req.json(); } catch { return {}; } };
    let m;

    try {
      if (p === '/') {
        const { body: list } = await repo.listDrafts();
        let d = list.drafts[0]?.name;
        if (!d) { d = 'working'; await repo.createDraft(d, 'main', editor); }
        return Response.redirect(`${url.origin}/draft/${d}/tools/`, 302);
      }

      if (p === '/api/drafts' && req.method === 'GET') return reply(await repo.listDrafts());
      if (p === '/api/drafts' && req.method === 'POST') { const b = await body(); return reply(await repo.createDraft(String(b.name || ''), b.from || 'main', editor)); }
      if ((m = p.match(/^\/api\/drafts\/([^/]+)$/)) && req.method === 'DELETE') return reply(await repo.deleteDraft(m[1], editor));
      if ((m = p.match(/^\/api\/drafts\/([^/]+)\/update$/)) && req.method === 'POST') return reply(await repo.update(m[1], (await body()).resolve || {}, editor));
      if ((m = p.match(/^\/api\/drafts\/([^/]+)\/publish$/)) && req.method === 'POST') return reply(await repo.publish(m[1], { force: !!(await body()).force }, editor));
      if (p === '/api/publications' && req.method === 'GET') return reply(await repo.publications());
      if ((m = p.match(/^\/api\/publications\/(\d+)\/restore$/)) && req.method === 'POST') return reply(await repo.restore(Number(m[1]), editor));
      if (p === '/api/seed' && req.method === 'POST' && who === 'token') return reply(await repo.seed(await body(), editor));
      if (p.startsWith('/api/')) return json({ error: 'not found' }, 404);

      if ((m = p.match(/^\/draft\/([^/]+)(\/.*)?$/))) {
        const [, d, rest = ''] = m;
        if (!DRAFT_RE.test(d)) return json({ error: 'not found' }, 404);
        if (rest === '' || rest === '/') return Response.redirect(`${url.origin}/draft/${d}/tools/`, 302);
        let s;
        if ((s = rest.match(/^\/api\/([a-z0-9-]+)$/)) && isStore(s[1])) {
          if (req.method === 'GET') return reply(await repo.getStore(d, s[1]));
          if (req.method === 'PUT') {
            const b = await body();
            return reply(await repo.putStore(d, s[1], { rev: b.rev, state: b.state, derived: b.derived }, editor));
          }
          return json({ error: 'method not allowed' }, 405);
        }
        if ((s = rest.match(/^\/data\/([a-z0-9-]+)-derived\.json$/)) && isStore(s[1])) {
          const o = await env.BUCKET.get(`drafts/${d}/${s[1]}-derived.json`);
          return o ? new Response(o.body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }) : json({ error: 'not found' }, 404);
        }
        if ((s = rest.match(/^\/data\/([a-z0-9.-]+)$/)) && !ASSET_DATA.has(s[1])) {
          const r = await repo.readFile(d, s[1]);
          return r.status === 200 ? json(r.body) : reply(r);
        }
        if (/^\/(tools|site|data)(\/|$)/.test(rest)) {
          const a = new URL(url);
          a.pathname = rest;
          const res = await env.ASSETS.fetch(new Request(a, req));
          // Assets redirect /tools to /tools/: keep the prefix.
          const loc = res.headers.get('Location');
          if (loc && res.status >= 300 && res.status < 400) {
            return Response.redirect(new URL(`/draft/${d}${new URL(loc, a).pathname}`, url.origin).href, res.status);
          }
          return res;
        }
      }
      return new Response('not found', { status: 404 });
    } catch (e) {
      console.error(e.stack || e);
      return json({ error: e.message || String(e) }, 500);
    }
  },
};

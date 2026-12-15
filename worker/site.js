// The public map's Worker (95033map.com): the static site in site/, except the map's data, which comes
// from what was last published with the online editors (edit/, R2 bucket 95033map):
//   /data/map.json, /data/areas/<slug>.json  ->  published/<n>/… for the live publication n
// With nothing published there yet (a deploy of your own), the files built into site/data/ are served.

const LIVE_MS = 15e3;   // how long an instance trusts its copy of which publication is live
let live = { at: 0, n: null };

async function liveN(env) {
  if (Date.now() - live.at < LIVE_MS) return live.n;
  const o = env.BUCKET ? await env.BUCKET.get('published/live.json') : null;
  live = { at: Date.now(), n: o ? (await o.json()).n : null };
  return live.n;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/data\/(map\.json|areas\/[a-z0-9-]+\.json)$/);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) {
      const n = await liveN(env);
      if (n) {
        const o = await env.BUCKET.get(`published/${n}/${m[1]}`, { onlyIf: req.headers });
        if (!o) return new Response('not found', { status: 404 });
        // As the static files were: always checked, cheaply (ETag), so a publication shows at once.
        const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=0, must-revalidate', ETag: o.httpEtag });
        if (!('body' in o)) return new Response(null, { status: 304, headers });
        return new Response(req.method === 'HEAD' ? null : o.body, { headers });
      }
    }
    return env.ASSETS.fetch(req);
  },
};

// MapRepo: the one Durable Object behind the editors. It holds each open draft's editing state (what the
// editors autosave, a few times a minute), commits it to the draft's branch in the data repo once the
// editing pauses, picks up what agents push to drafts, brings drafts up to date with what's published,
// and publishes.
//
// Data repo (see repo.js): main = published, draft/<name> = drafts. Files: graph.json, layout.json,
// layout-g35.json… (one per store, see format.mjs), slugs.json (link names handed out, written on publish).
//
// What the editors derive from their state (graph-derived.json, 1.7 MB, and so on) isn't in git: the
// editors send it with each save, and it's kept in R2 with the hash of the state it was made from, so
// it's known to be stale once the state changes some other way (an agent's push, a merge). Opening the
// draft in the editors brings it up to date.
//
// R2 (bucket BUCKET):
//   drafts/<draft>/<store>-derived.json       customMetadata { state: sha1 of the state file, generatedAt, graphGeneratedAt }
//   published/<n>/map.json, areas/<slug>.json  publication n of the public map (what 95033map.com/data/ serves)
//   published/<n>/derived/<store>-derived.json what it was built from (new drafts start with these)
//   published/<n>/info.json                    { n, commit, draft, at, by, restoredFrom? }
//   published/live.json                        the info.json of the publication the public map shows

import { DurableObject } from 'cloudflare:workers';
import { DataRepo } from './repo.js';
import { formatFile, isStore } from './format.mjs';
import { mergeStores } from './merge.mjs';
import { buildAll, slugsText } from '../../site/build-map.mjs';

const COMMIT_IDLE_MS = 30e3;      // commit once the editing has paused this long
const COMMIT_MAX_MS = 3 * 60e3;   // or this long after the first unsaved change, whichever is first
const RETRY_MS = 60e3;
export const DRAFT_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const storeOf = (file) => { const m = file.match(/^(.+)\.json$/); return m && isStore(m[1]) ? m[1] : null; };
const derivedKey = (draft, store) => `drafts/${draft}/${store}-derived.json`;
const pubKey = (n, path) => `published/${n}/${path}`;

async function sha1(text) {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Canonical text of a store file, or null if it isn't valid JSON (an agent's typo: ignored, with a warning).
function canonical(text, where) {
  try { return formatFile(JSON.parse(text)); } catch (e) { console.warn(`${where}: not valid JSON, ignored (${e.message})`); return null; }
}

// "nodes 12, places 2": which parts of a store changed, for commit messages.
function summarize(before, after) {
  const a = before ? JSON.parse(before) : {}, b = after ? JSON.parse(after) : {};
  const parts = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k], y = b[k];
    if (JSON.stringify(x) === JSON.stringify(y)) continue;
    if (x && y && typeof x === 'object' && typeof y === 'object') {
      const key = (v, i) => (Array.isArray(v) ? String(v[i]?.id ?? i) : i);
      const mx = new Map(Object.keys(x).map((i) => [key(x, i), JSON.stringify(x[i])]));
      const my = new Map(Object.keys(y).map((i) => [key(y, i), JSON.stringify(y[i])]));
      let n = 0;
      for (const id of new Set([...mx.keys(), ...my.keys()])) if (mx.get(id) !== my.get(id)) n++;
      parts.push(`${k} ${n}`);
    } else parts.push(k);
  }
  return parts.join(', ');
}

const ok = (body) => ({ status: 200, body });
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

export class MapRepo extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.repo = new DataRepo(env);
    this.queue = Promise.resolve();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS drafts (
      name TEXT PRIMARY KEY, head TEXT NOT NULL, editors TEXT NOT NULL DEFAULT '[]', dirty_since INTEGER)`);
    // state: the store as the editors last saved it; base: as it is at the draft's head commit (null: not
    // in git yet). state <> base: edits not committed yet. derived_*: what R2's derived file was made from.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stores (
      draft TEXT NOT NULL, name TEXT NOT NULL, rev INTEGER NOT NULL, saved_at TEXT, state TEXT NOT NULL, base TEXT,
      derived_hash TEXT, derived_gen TEXT, derived_graph_gen TEXT, PRIMARY KEY (draft, name))`);
  }

  // One thing at a time: git work spans many awaits, and saves mustn't slip in between.
  serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  draftRow(d) { return this.sql.exec('SELECT * FROM drafts WHERE name = ?', d).toArray()[0] || null; }
  storeRows(d) { return this.sql.exec('SELECT * FROM stores WHERE draft = ? ORDER BY name', d).toArray(); }
  storeRow(d, name) { return this.sql.exec('SELECT * FROM stores WHERE draft = ? AND name = ?', d, name).toArray()[0] || null; }

  async derivedMeta(d, name) {
    const h = await this.env.BUCKET.head(derivedKey(d, name));
    const m = h?.customMetadata || {};
    return { hash: m.state || null, gen: m.generatedAt || null, graphGen: m.graphGeneratedAt || null };
  }

  // Stores whose derived file is out of date (or missing), by name.
  async staleStores(d) {
    const rows = this.storeRows(d);
    const graph = rows.find((r) => r.name === 'graph');
    const out = [];
    for (const r of rows) {
      if (r.derived_hash !== await sha1(r.state)) out.push(r.name);
      else if (r.name !== 'graph' && r.derived_graph_gen !== (graph?.derived_gen ?? null)) out.push(r.name);
    }
    return out;
  }

  // ---------- syncing with the repo ----------

  // Takes in the draft's branch head if it moved (an agent pushed, or a merge or publish here): stores
  // with no uncommitted edits take the new version; ones with edits are merged, edits winning conflicts.
  // -> the draft's row, or null if there's no such branch.
  async sync(d, { force = false } = {}) {
    await this.repo.fetch({ force });
    const head = await this.repo.head(`draft/${d}`);
    const row = this.draftRow(d);
    if (!head) {
      if (row && !this.storeRows(d).some((s) => s.state !== s.base)) this.forget(d);
      return row && this.draftRow(d);
    }
    if (row?.head === head) return row;
    const files = await this.repo.files(head);
    const theirs = {};
    for (const [f, text] of Object.entries(files)) {
      const s = storeOf(f);
      if (s) { const c = canonical(text, `draft/${d}:${f}`); if (c != null) theirs[s] = c; }
    }
    const rows = new Map(this.storeRows(d).map((r) => [r.name, r]));
    const now = new Date().toISOString();
    for (const name of new Set([...rows.keys(), ...Object.keys(theirs)])) {
      const s = rows.get(name), t = theirs[name] ?? null;
      if (!s) {
        const m = await this.derivedMeta(d, name);
        this.sql.exec(`INSERT INTO stores (draft, name, rev, saved_at, state, base, derived_hash, derived_gen, derived_graph_gen)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)`, d, name, now, t, t, m.hash, m.gen, m.graphGen);
        continue;
      }
      let state = t;
      if (s.state !== s.base) {
        const { stores } = mergeStores({ [name]: s.base ? JSON.parse(s.base) : undefined },
          { [name]: JSON.parse(s.state) }, { [name]: t ? JSON.parse(t) : undefined });
        state = stores[name] === undefined ? null : formatFile(stores[name]);
      }
      if (state == null) { this.sql.exec('DELETE FROM stores WHERE draft = ? AND name = ?', d, name); continue; }
      if (state !== s.state) this.sql.exec('UPDATE stores SET state = ?, base = ?, rev = rev + 1, saved_at = ? WHERE draft = ? AND name = ?', state, t, now, d, name);
      else this.sql.exec('UPDATE stores SET base = ? WHERE draft = ? AND name = ?', t, d, name);
    }
    this.sql.exec(`INSERT INTO drafts (name, head) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET head = excluded.head`, d, head);
    return this.draftRow(d);
  }

  forget(d) {
    this.sql.exec('DELETE FROM stores WHERE draft = ?', d);
    this.sql.exec('DELETE FROM drafts WHERE name = ?', d);
  }

  // Commits the draft's uncommitted edits to its branch. -> the branch's head.
  async commit(d) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await this.sync(d, { force: attempt > 0 });
      if (!row) throw new Error(`no draft ${d}`);
      const dirty = this.storeRows(d).filter((s) => s.state !== s.base);
      if (!dirty.length) return row.head;
      const editors = JSON.parse(row.editors);
      const lines = dirty.map((s) => `${s.name}: ${summarize(s.base, s.state) || 'reformatted'}`);
      const what = dirty.map((s) => s.name).join(', ');
      const message = `Edit ${what}\n\n${lines.join('\n')}\n`;
      const author = editors.length === 1 && editors[0].includes('@')
        ? { name: editors[0].split('@')[0], email: editors[0] } : { name: editors.join(', ') || 'map-edit' };
      const changes = Object.fromEntries(dirty.map((s) => [`${s.name}.json`, s.state]));
      const oid = await this.repo.commit({ parents: [row.head], changes, message, author });
      if (!(await this.repo.push(`draft/${d}`, oid))) continue;   // someone pushed meanwhile: merge it, try again
      for (const s of dirty) this.sql.exec('UPDATE stores SET base = state WHERE draft = ? AND name = ?', d, s.name);
      this.sql.exec(`UPDATE drafts SET head = ?, editors = '[]', dirty_since = NULL WHERE name = ?`, oid, d);
      return oid;
    }
    throw new Error(`draft/${d} kept moving; not committed`);
  }

  async alarm() {
    await this.serial(async () => {
      const drafts = this.sql.exec('SELECT DISTINCT draft FROM stores WHERE state IS NOT base').toArray().map((r) => r.draft);
      let failed = false;
      for (const d of drafts) {
        try { await this.commit(d); } catch (e) { failed = true; console.error(`commit ${d}:`, e.stack || e); }
      }
      if (failed) await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    });
  }

  async scheduleCommit(d) {
    const row = this.draftRow(d);
    const now = Date.now();
    const first = row?.dirty_since ?? now;
    if (!row?.dirty_since) this.sql.exec('UPDATE drafts SET dirty_since = ? WHERE name = ?', now, d);
    await this.ctx.storage.setAlarm(Math.min(now + COMMIT_IDLE_MS, first + COMMIT_MAX_MS));
  }

  // ---------- the editors' saves (same API as scripts/server.mjs) ----------

  getStore(d, name) {
    return this.serial(async () => {
      if (!(await this.sync(d))) return fail(404, `no draft ${d}`);
      const s = this.storeRow(d, name);
      if (!s) return ok('{"rev":0,"savedAt":null,"state":null}');
      const stale = (await this.staleStores(d)).includes(name);
      return ok(`{"rev":${s.rev},"savedAt":${JSON.stringify(s.saved_at)},"derivedStale":${stale},"state":${s.state}}`);
    });
  }

  putStore(d, name, body, who) {
    return this.serial(async () => {
      if (!this.draftRow(d) && !(await this.sync(d))) return fail(404, `no draft ${d}`);
      const s = this.storeRow(d, name);
      const cur = s?.rev ?? 0;
      if (body.rev !== cur) return fail(409, 'stale', { rev: cur });
      if (!body.state || typeof body.state !== 'object') return fail(400, 'no state');
      const text = formatFile(body.state);
      const hash = await sha1(text);
      let dh = s?.derived_hash ?? null, dg = s?.derived_gen ?? null, dgg = s?.derived_graph_gen ?? null;
      if (body.derived) {
        dh = hash; dg = body.derived.generatedAt || null; dgg = body.derived.graphGeneratedAt || null;
        await this.env.BUCKET.put(derivedKey(d, name), JSON.stringify(body.derived), {
          httpMetadata: { contentType: 'application/json' },
          customMetadata: { state: dh, generatedAt: dg || '', graphGeneratedAt: dgg || '' },
        });
      }
      const savedAt = new Date().toISOString();
      this.sql.exec(`INSERT INTO stores (draft, name, rev, saved_at, state, base, derived_hash, derived_gen, derived_graph_gen)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT (draft, name) DO UPDATE SET rev = excluded.rev, saved_at = excluded.saved_at, state = excluded.state,
          derived_hash = excluded.derived_hash, derived_gen = excluded.derived_gen, derived_graph_gen = excluded.derived_graph_gen`,
      d, name, cur + 1, savedAt, text, dh, dg, dgg);
      const editors = new Set(JSON.parse(this.draftRow(d).editors));
      if (who && !editors.has(who)) { editors.add(who); this.sql.exec('UPDATE drafts SET editors = ? WHERE name = ?', JSON.stringify([...editors]), d); }
      if (text !== s?.base) await this.scheduleCommit(d);
      return ok({ rev: cur + 1, savedAt });
    });
  }

  // A file of the draft as committed or being edited: slugs.json (for the preview), or a store.
  readFile(d, file) {
    return this.serial(async () => {
      if (!(await this.sync(d))) return fail(404, `no draft ${d}`);
      const s = storeOf(file) && this.storeRow(d, storeOf(file));
      if (s) return ok(s.state);
      const text = (await this.repo.files(this.draftRow(d).head))[file];
      return text == null ? fail(404, `no ${file}`) : ok(text);
    });
  }

  // ---------- drafts ----------

  listDrafts() {
    return this.serial(async () => {
      await this.repo.fetch({ force: true });
      const branches = await this.repo.branches();
      const main = branches.main;
      const live = await this.live();
      const drafts = [];
      for (const [b, head] of Object.entries(branches)) {
        if (!b.startsWith('draft/')) continue;
        const name = b.slice(6);
        if (!DRAFT_RE.test(name)) continue;
        const row = await this.sync(name);
        const info = await this.repo.commitInfo(head);
        const rows = this.storeRows(name);
        drafts.push({
          name, head, last: info,
          // Edits saved but not committed yet (they will be, within a few minutes).
          editing: rows.filter((s) => s.state !== s.base).map((s) => s.name),
          editedAt: rows.reduce((t, s) => (s.saved_at > t ? s.saved_at : t), info.at),
          upToDate: main ? await this.repo.contains(head, main) : true,       // has everything published
          unpublished: main ? !(await this.repo.contains(main, head)) || rows.some((s) => s.state !== s.base) : true,
          stale: await this.staleStores(name),
          live: !!live && live.commit === (row?.head ?? head) && !rows.some((s) => s.state !== s.base),
        });
      }
      drafts.sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1));
      return ok({ main: main && (await this.repo.commitInfo(main)), live, drafts });
    });
  }

  createDraft(name, from, who) {
    return this.serial(async () => {
      if (!DRAFT_RE.test(name)) return fail(400, 'Draft names are lowercase letters, digits and dashes.');
      await this.repo.fetch({ force: true });
      if (await this.repo.head(`draft/${name}`)) return fail(409, `There's already a draft ${name}.`);
      let src, copyFrom;
      if (from && from !== 'main') {
        if (!(await this.sync(from))) return fail(404, `no draft ${from}`);
        src = await this.commit(from);
        copyFrom = `drafts/${from}/`;
      } else {
        src = await this.repo.head('main');
        const live = await this.live();
        copyFrom = live && live.commit === src ? pubKey(live.n, 'derived/') : null;
      }
      if (!(await this.repo.push(`draft/${name}`, src))) return fail(409, `Couldn't create draft/${name}; try again.`);
      // The derived files go along, so the new draft opens (and publishes) without re-deriving.
      if (copyFrom) {
        const list = await this.env.BUCKET.list({ prefix: copyFrom, include: ['customMetadata', 'httpMetadata'] });
        for (const o of list.objects) {
          const obj = await this.env.BUCKET.get(o.key);
          await this.env.BUCKET.put(`drafts/${name}/${o.key.slice(copyFrom.length)}`, obj.body, { customMetadata: obj.customMetadata, httpMetadata: obj.httpMetadata });
        }
      }
      this.forget(name);
      await this.sync(name, { force: true });
      console.log(`${who} created draft/${name} from ${from || 'main'}`);
      return ok({ name, head: src });
    });
  }

  deleteDraft(name, who) {
    return this.serial(async () => {
      if (!(await this.sync(name, { force: true }))) return fail(404, `no draft ${name}`);
      const head = await this.commit(name);
      // Kept as a tag, so a deleted draft can be got back.
      const tag = `archive/${name}-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 13)}`;
      await this.repo.push(`refs/tags/${tag}`, head);
      if (!(await this.repo.push(`draft/${name}`, null, { force: true }))) return fail(409, `Couldn't delete draft/${name}; try again.`);
      this.forget(name);
      const list = await this.env.BUCKET.list({ prefix: `drafts/${name}/` });
      if (list.objects.length) await this.env.BUCKET.delete(list.objects.map((o) => o.key));
      console.log(`${who} deleted draft/${name} (kept as ${tag})`);
      return ok({ archived: tag });
    });
  }

  // Brings the draft up to date with what's published (main): a merge commit, item by item. Conflicts
  // (both sides changed the same junction, road, place…) come back to be settled: resolve is
  // { store: { path: 'draft' | 'published' } }, and once all are settled the merge is committed.
  update(d, resolve = {}, who) {
    return this.serial(async () => {
      if (!(await this.sync(d, { force: true }))) return fail(404, `no draft ${d}`);
      const head = await this.commit(d);
      const main = await this.repo.head('main');
      if (await this.repo.contains(head, main)) return ok({ upToDate: true, head });
      const base = await this.repo.mergeBase(head, main);
      const [B, D, M] = await Promise.all([base, head, main].map(async (oid) => {
        const out = {};
        if (!oid) return out;
        for (const [f, text] of Object.entries(await this.repo.files(oid))) {
          const s = storeOf(f);
          if (s) { try { out[s] = JSON.parse(text); } catch { /* a broken file: as if missing */ } }
        }
        return out;
      }));
      const { stores, conflicts } = mergeStores(B, D, M, { resolve });
      if (conflicts.length) return ok({ conflicts });
      const changes = {};
      for (const [name, v] of Object.entries(stores)) changes[`${name}.json`] = v === undefined ? null : formatFile(v);
      const mainFiles = await this.repo.files(main);
      if (mainFiles['slugs.json'] != null) changes['slugs.json'] = mainFiles['slugs.json'];   // only publishing writes it
      const n = (await this.live())?.n;
      const oid = await this.repo.commit({
        parents: [head, main], changes, author: who && who.includes('@') ? { name: who.split('@')[0], email: who } : undefined,
        message: `Bring ${d} up to date with what's published${n ? ` (publication ${n})` : ''}`,
      });
      if (!(await this.repo.push(`draft/${d}`, oid))) return fail(409, 'The draft changed meanwhile; try again.');
      await this.sync(d);
      return ok({ updated: true, head: oid, resolved: Object.values(resolve).reduce((n, r) => n + Object.keys(r).length, 0) });
    });
  }

  // ---------- publishing ----------

  async live() {
    const o = await this.env.BUCKET.get('published/live.json');
    return o ? o.json() : null;
  }

  async lastPublication() {
    const tags = Object.keys(await this.repo.tags()).map((t) => t.match(/^pub-(\d+)$/)?.[1]).filter(Boolean).map(Number);
    return Math.max(0, ...tags);
  }

  // Builds the public map from derived files, writes it to R2 as publication n, tags the commit and
  // makes it the live one. derived: { graph, layout, 'layout-g35': … } (parsed). -> { n, warnings, stats }
  async release({ commit, derived, derivedRaw, slugs, info, force }) {
    const areaLayouts = {};
    for (const [k, v] of Object.entries(derived)) if (/^layout-g\d+$/.test(k)) areaLayouts[k.slice(7)] = v;
    const built = buildAll(derived.graph, derived.layout, areaLayouts, slugs);
    if (built.warnings.length && !force) return { warnings: [...new Set(built.warnings)] };
    const n = (await this.lastPublication()) + 1;
    const put = (path, body) => this.env.BUCKET.put(pubKey(n, path), body, { httpMetadata: { contentType: 'application/json' } });
    await put('map.json', JSON.stringify(built.map));
    for (const [slug, m] of Object.entries(built.areas)) await put(`areas/${slug}.json`, JSON.stringify(m));
    for (const [store, r] of Object.entries(derivedRaw)) {
      await this.env.BUCKET.put(pubKey(n, `derived/${store}-derived.json`), r.text, { httpMetadata: { contentType: 'application/json' }, customMetadata: r.meta });
    }
    return { n, built, slugsOut: slugsText(built.slugs) };
  }

  async readDerived(prefix, names) {
    const derived = {}, derivedRaw = {};
    for (const name of names) {
      const o = await this.env.BUCKET.get(`${prefix}${name}-derived.json`);
      if (!o) continue;
      const text = await o.text();
      derived[name] = JSON.parse(text);
      derivedRaw[name] = { text, meta: o.customMetadata };
    }
    return { derived, derivedRaw };
  }

  publish(d, { force = false } = {}, who) {
    return this.serial(async () => {
      if (!(await this.sync(d, { force: true }))) return fail(404, `no draft ${d}`);
      const head = await this.commit(d);
      const main = await this.repo.head('main');
      if (main && !(await this.repo.contains(head, main))) return fail(409, 'behind', { message: 'Something was published since this draft started: bring it up to date first.' });
      const stale = await this.staleStores(d);
      if (stale.length) return fail(409, 'stale', { stores: stale, message: `Open the draft in the editors first, so they update ${stale.join(', ')}.` });
      const files = await this.repo.files(head);
      const names = Object.keys(files).map(storeOf).filter(Boolean);
      const { derived, derivedRaw } = await this.readDerived(`drafts/${d}/`, names);
      if (!derived.graph || !derived.layout) return fail(409, 'stale', { message: 'The draft has no derived graph or layout yet: open it in the editors.' });
      // A neighborhood's map is out of date if the neighborhood's junctions changed in the main layout.
      const areaStale = (derived.layout.groups || []).filter((g) => g.kind === 'area' && derived[`layout-${g.id}`] &&
        derived[`layout-${g.id}`].area?.nodes?.join() !== [...g.nodes].sort().join()).map((g) => `layout-${g.id}`);
      if (areaStale.length) return fail(409, 'stale', { stores: areaStale, message: `Open the layout editor so it updates ${areaStale.join(', ')}.` });
      const slugs = files['slugs.json'] ? JSON.parse(files['slugs.json']) : null;
      const r = await this.release({ commit: head, derived, derivedRaw, slugs, force });
      if (r.warnings) return fail(409, 'warnings', { warnings: r.warnings, message: 'The build has warnings; publish anyway?' });
      let commit = head;
      if (r.slugsOut !== files['slugs.json']) {
        commit = await this.repo.commit({ parents: [head], changes: { 'slugs.json': r.slugsOut }, message: `Publication ${r.n}: new link names` });
        if (!(await this.repo.push(`draft/${d}`, commit))) return fail(409, 'The draft changed meanwhile; try again.');
      }
      if (!(await this.repo.push('main', commit))) return fail(409, 'Something else was published meanwhile; bring the draft up to date and try again.');
      await this.repo.push(`refs/tags/pub-${r.n}`, commit);
      const info = { n: r.n, commit, draft: d, at: new Date().toISOString(), by: who || null, warnings: r.built.warnings.length ? r.built.warnings : undefined };
      await this.env.BUCKET.put(pubKey(r.n, 'info.json'), JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      await this.env.BUCKET.put('published/live.json', JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      await this.sync(d);
      const m = r.built.map;
      return ok({ ...info, junctions: m.nodes.filter((x) => !x.kind).length, lines: m.edges.length, areas: Object.keys(r.built.areas) });
    });
  }

  publications() {
    return this.serial(async () => {
      await this.repo.fetch();
      const live = await this.live();
      const out = [];
      for (const [t, oid] of Object.entries(await this.repo.tags())) {
        const n = Number(t.match(/^pub-(\d+)$/)?.[1]);
        if (!n) continue;
        const o = await this.env.BUCKET.get(pubKey(n, 'info.json'));
        out.push({ n, commit: oid, ...(o ? await o.json() : {}), live: live?.n === n });
      }
      out.sort((a, b) => b.n - a.n);
      return ok({ live, publications: out });
    });
  }

  // Puts publication n's map back, as a new publication: main gets n's editing state back (so drafts
  // that bring themselves up to date lose what came after), and keeps every link name handed out since.
  restore(n, who) {
    return this.serial(async () => {
      await this.repo.fetch({ force: true });
      const tags = await this.repo.tags();
      const old = tags[`pub-${n}`];
      if (!old) return fail(404, `no publication ${n}`);
      const main = await this.repo.head('main');
      const [oldFiles, mainFiles] = await Promise.all([this.repo.files(old), this.repo.files(main)]);
      const names = Object.keys(oldFiles).map(storeOf).filter(Boolean);
      const { derived, derivedRaw } = await this.readDerived(pubKey(n, 'derived/'), names);
      if (!derived.graph || !derived.layout) return fail(409, `Publication ${n}'s derived files are missing.`);
      const slugs = mainFiles['slugs.json'] ? JSON.parse(mainFiles['slugs.json']) : null;
      const r = await this.release({ derived, derivedRaw, slugs, force: true });
      const changes = {};
      for (const f of new Set([...Object.keys(oldFiles), ...Object.keys(mainFiles)])) if (storeOf(f)) changes[f] = oldFiles[f] ?? null;
      changes['slugs.json'] = r.slugsOut;
      const commit = await this.repo.commit({ parents: [main], changes, message: `Publication ${r.n}: publication ${n} again` });
      if (!(await this.repo.push('main', commit))) return fail(409, 'Something else was published meanwhile; try again.');
      await this.repo.push(`refs/tags/pub-${r.n}`, commit);
      const info = { n: r.n, commit, restoredFrom: n, at: new Date().toISOString(), by: who || null };
      await this.env.BUCKET.put(pubKey(r.n, 'info.json'), JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      await this.env.BUCKET.put('published/live.json', JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      return ok(info);
    });
  }

  // First publication from data already built elsewhere (the git-deployed map): derived files and
  // slugs as they are at main. Only when nothing's been published yet.
  seed({ derived }, who) {
    return this.serial(async () => {
      if (await this.live()) return fail(409, 'Already published.');
      await this.repo.fetch({ force: true });
      const main = await this.repo.head('main');
      const files = await this.repo.files(main);
      const derivedRaw = {};
      for (const [name, v] of Object.entries(derived)) {
        const text = JSON.stringify(v);
        const state = files[`${name}.json`];
        derivedRaw[name] = { text, meta: { state: state ? await sha1(canonical(state, name)) : '', generatedAt: v.generatedAt || '', graphGeneratedAt: v.graphGeneratedAt || '' } };
      }
      const slugs = files['slugs.json'] ? JSON.parse(files['slugs.json']) : null;
      const r = await this.release({ derived, derivedRaw, slugs, force: true });
      if (r.slugsOut !== files['slugs.json']) return fail(409, 'The build hands out new link names: main is out of step with the derived files.', { warnings: r.built.warnings });
      await this.repo.push(`refs/tags/pub-${r.n}`, main);
      const info = { n: r.n, commit: main, at: new Date().toISOString(), by: who || null, seeded: true, warnings: r.built.warnings.length ? r.built.warnings : undefined };
      await this.env.BUCKET.put(pubKey(r.n, 'info.json'), JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      await this.env.BUCKET.put('published/live.json', JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
      return ok(info);
    });
  }
}

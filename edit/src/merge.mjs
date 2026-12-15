// Three-way merge of the editors' saved state, item by item. Brings a draft up to date with what was
// published since it started (and merges an agent's push into edits made in the browser meanwhile).
//
//   merge3(base, draft, published, { ignore, resolve, prefer }) -> { value, conflicts }
//
// Objects merge key by key. Arrays whose items are all objects with an `id` (the picker's nodes, the
// layout's groups and places) merge as if keyed by that id. Every other value (a junction's [x, y, pin], an
// edge's list of bends, a road's style) is one value: if both sides changed it, differently, that's a
// conflict, listed with all three versions. resolve: { [path]: 'draft' | 'published' } settles conflicts;
// an unsettled one takes `prefer`'s side (default the draft's) in `value`.
//
// Paths: "$.nodes.12345", "$.places[way/123]", "$.roads.Summit Road".

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isKeyedList = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => isObj(x) && (typeof x.id === 'string' || typeof x.id === 'number'));

export function equal(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined), kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => equal(a[k], b[k]));
}

const toMap = (list) => new Map((list || []).map((x) => [String(x.id), x]));

export function merge3(base, draft, published, { ignore = [], resolve = {}, prefer = 'draft' } = {}) {
  const conflicts = [];
  const ignored = new Set(ignore);

  function go(b, d, p, path) {
    if (ignored.has(path)) return d;
    if (equal(d, p)) return d;
    if (equal(b, d)) return p;
    if (equal(b, p)) return d;
    // Both sides changed it, differently.
    if (isObj(d) && isObj(p)) return mergeObj(isObj(b) ? b : {}, d, p, path);
    const listish = (v) => v === undefined || isKeyedList(v) || (Array.isArray(v) && v.length === 0);
    if (d !== undefined && p !== undefined && listish(d) && listish(p) && listish(b)) return mergeList(b || [], d, p, path);
    const side = resolve[path];
    if (side !== 'draft' && side !== 'published') conflicts.push({ path, kind: kindOf(b, d, p), base: b, draft: d, published: p });
    return (side || prefer) === 'published' ? p : d;
  }

  function mergeObj(b, d, p, path) {
    const out = {};
    // Published order, then the keys only the draft has.
    for (const k of new Set([...Object.keys(p), ...Object.keys(d), ...Object.keys(b)])) {
      const v = go(b[k], d[k], p[k], `${path}.${k}`);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  function mergeList(b, d, p, path) {
    const bm = toMap(b), dm = toMap(d), pm = toMap(p);
    const merged = new Map();
    for (const id of new Set([...pm.keys(), ...dm.keys(), ...bm.keys()])) {
      const v = go(bm.get(id), dm.get(id), pm.get(id), `${path}[${id}]`);
      if (v !== undefined) merged.set(id, v);
    }
    // Published order; an item only the draft has goes after the item it follows in the draft.
    const order = p.map((x) => String(x.id)).filter((id) => merged.has(id));
    let after = -1;
    for (const x of d) {
      const id = String(x.id);
      const at = order.indexOf(id);
      if (at >= 0) { after = at; continue; }
      if (merged.has(id)) order.splice(++after, 0, id);
    }
    for (const id of merged.keys()) if (!order.includes(id)) order.push(id);
    return order.map((id) => merged.get(id));
  }

  const value = go(base, draft, published, '$');
  return { value, conflicts };
}

function kindOf(b, d, p) {
  if (b === undefined) return 'both added';
  if (d === undefined) return 'draft deleted, published changed';
  if (p === undefined) return 'published deleted, draft changed';
  return 'both changed';
}

// What's UI state rather than map data, per store: never a conflict, the draft's side wins.
export const IGNORE = { graph: ['$.active'] };

// Merges whole stores: { graph: state, layout: state, … } on each side (a missing store is undefined).
// -> { stores: { name: state | undefined }, conflicts: [{ store, path, … }] }
export function mergeStores(base, draft, published, { resolve = {}, prefer } = {}) {
  const stores = {}, conflicts = [];
  for (const name of new Set([...Object.keys(base), ...Object.keys(draft), ...Object.keys(published)])) {
    const r = merge3(base[name], draft[name], published[name], {
      ignore: IGNORE[name.replace(/-g\d+$/, '')] || [], resolve: resolve[name] || {}, prefer,
    });
    stores[name] = r.value;
    for (const c of r.conflicts) conflicts.push({ store: name, ...c });
  }
  return { stores, conflicts };
}

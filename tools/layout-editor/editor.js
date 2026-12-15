import {
  esc, lerp, dist, fmt, pathLen, overlaps, segProject, anchorsAt, anchorsProject,
  chevrons as chevronSize, chevronSvg, tipText, areaSvg, placeSpot, placeBadge, cornerSpot, cornerBadge, awayFrom, bunchSideRoads, bunchBranch,
  TIER_W, MINOR as MINOR_COLOR, BUNCH_PX, tierColor,
} from '../../site/shared.mjs';
import { placeKind } from '../place-kinds.mjs';
import { ICONS, iconName, placeIcon, glyphSvg, badgeHtml } from '../../site/place-icons.mjs';

const STATE_VERSION = 1;
// ?area=g35: the map of one neighborhood (the area group g35 in the main layout), saved on its own.
const AREA = new URLSearchParams(location.search).get('area');
// ?area=g35&background: opened out of sight by the main layout editor to bring this neighborhood's map
// up to date (see refreshAreas); it saves, tells the main editor, and is closed.
const BACKGROUND = !!AREA && new URLSearchParams(location.search).has('background');
let mainGroups = [], areaGroup = null, mainRoads = {}, mainSettings = {};   // from the main layout, with AREA
const API = AREA ? `../../api/layout-${AREA}` : '../../api/layout';
const DERIVED_URL = '../../data/graph-derived.json';
// Online, the tools are served under /draft/<name>/ (one draft per path); paths here are relative, and
// what's kept in the browser is per draft.
const SCOPE = location.pathname.match(/^\/draft\/[^/]+/)?.[0] ?? '';
const BUFFER_KEY = 'subway.layout.v1' + (AREA ? `.${AREA}` : '') + SCOPE;   // crash buffer of unsaved edits
const VIEW_KEY = 'subway.layout.view' + (AREA ? `.${AREA}` : '');
const SAVE_DELAY = 600;
const OCT = Math.PI / 4;
// The direction step drags snap to and the off-angle check uses (Straighten always uses 45°).
const angStep = () => settings.angleStep === 22.5 ? OCT / 2 : OCT;
// Major roads get a color of their own; everything else is a thin neutral line.
const CORRIDOR_COLORS = ['#d32f2f', '#1976d2', '#7b1fa2', '#00796b'];
const OPEN_COLOR = '#e6007e';
const PRIVATE_COLOR = '#d93025';   // private roads (Ida Dr): red dashes, whatever their tier

// ---------- state ----------
// Positions live in a plane measured in meters (an equirectangular projection of the
// area), so "geography" is a valid layout and the grid has a real-world scale.
//   pos:   nodeId -> { x, y, pin }
//   bends: edgeKey -> [{ t, x, y, pin }], sorted by t
// t is the fraction of the edge's real road length (from its canonical start), so a bend
// pins a specific point on the real road to a specific point on the schematic.
// Between bends the mapping is linear in t; that's the real <-> schematic transform.
let derived, G, proj, unproj;
let pos = new Map(), bends = new Map();
let orphans = { nodes: {}, bends: {} };   // saved entries for nodes/edges no longer in the graph
let groups = [], groupsKey = '[]';   // collapsed parts of the graph, see applyGroups
let settings = { guard: true, grid: 100, snap: true, stubSnap: true, stubMarks: false, labelMode: 'roads', offAngle: false, angleStep: 45, ghost: false, evenness: 0.75, deadEnds: 25 };
// Per road name: { major, color }. Defaults are filled in (and frozen) on load so a
// road's color doesn't shift when another road is promoted or demoted.
let roadPrefs = {};
// Per open end (node id): { through, label }. A "through" end is a road that keeps going
// after the map stops (Hwy 1, Hwy 17 north): drawn solid, ending in chevrons, with its name
// and an optional destination. Highways and major roads that carry on default to through.
let ends = {};
let loops = {};    // loop edge key -> { dir: degrees from the junction to the ring's center, r: radius, plain: drawn as a road, not a ring }
let curves = {};   // edge key -> 1: its bends are drawn as round curves (the Hwy 17 horseshoe)
let stretchTiers = {};   // edge key -> tier id: this stretch's tier, instead of its road's (Aldercroft Heights Rd past Lexington Hills)
let circles = {};  // junction id -> 'show' | 'hide', overriding plainNode's automatic choice
let lineOf = {};   // edge key -> line it's drawn as part of, for a single stretch of a road
let roadStyles = new Map();
let morph = 1;
let view = { x: 0, y: 0, w: 1000 };
let selected = new Set(), selEdge = null, selBend = null;   // selBend: { key, i }
let selAt = null;   // where the selected line was clicked (schematic), for placing the popup
// Places (see "places" below): the selected one's id, and the OSM places to search.
let places = [], selPlace = null, osmPlaces = [], placingHand = false;
let history = [];
let ready = false, animating = null;
let sideIssues = [], crossIssues = [];

const $ = (id) => document.getElementById(id);
const svg = $('svg');
const xy = (p) => [p.x, p.y];

// ---------- graph ----------
function buildGraph(d) {
  let la = 0, lo = 0;
  d.nodes.forEach(n => { la += n.lat; lo += n.lon; });
  const lat0 = la / d.nodes.length, lon0 = lo / d.nodes.length;
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110574;
  proj = (lat, lon) => [(lon - lon0) * kx, -(lat - lat0) * ky];
  unproj = ([x, y]) => [lat0 - y / ky, lon0 + x / kx];
  const projParams = { lat0, lon0, kx, ky };

  const nodes = new Map();
  for (const n of d.nodes) nodes.set(n.id, { id: n.id, name: n.name, geo: proj(n.lat, n.lon), open: false, deg: 0, stations: n.corridors || [] });
  const corrColor = new Map((d.corridors || []).map((c, i) => [c.id, CORRIDOR_COLORS[i % CORRIDOR_COLORS.length]]));
  const edges = [], seen = new Map();
  for (const e of d.edges) {
    if (!e.coords || e.coords.length < 2) continue;
    const bId = e.to ?? `open:${e.openEndOsmNode}`;
    if (!nodes.has(bId)) {
      const c = e.coords[e.coords.length - 1];
      nodes.set(bId, { id: bId, name: 'Open end', geo: proj(c[0], c[1]), open: true, deg: 0, stations: [] });
    }
    // A stable key that survives re-export: each end is "node/next OSM node along the road",
    // so parallel edges between the same two nodes stay distinct. Edges are stored in the
    // direction whose key sorts first, so a bend's t doesn't flip if the export direction does.
    const on = e.osmNodes || [];
    let a = e.from, b = bId;
    let da = `${a}/${on[1] ?? e.corridor ?? ''}`, db = `${b}/${on[on.length - 2] ?? e.corridor ?? ''}`;
    let coords = e.coords.map(c => proj(c[0], c[1]));
    const rev = da > db;
    if (rev) { [a, b, da, db] = [b, a, db, da]; coords.reverse(); }
    let key = `${da}|${db}`;
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    if (n) key += `#${n}`;
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + dist(coords[i - 1], coords[i]));
    const len = cum[cum.length - 1] || 1;
    edges.push({
      key, a, b, rev, coords, cum: cum.map(c => c / len), len, src: e,
      roads: e.roads || [], corridor: e.corridor || null, open: !e.to, refs: e.refs || [], continues: e.continues,
      loop: !!e.loop,
    });
  }

  // An edge that runs along several roads is drawn as the one that appears on the most
  // edges overall, so a long road like Soquel San Jose Rd stays one continuous line.
  // An edge on a numbered route whose street name changes along the way is named after
  // the route: CA 9 is Highway 9, River St and Central Ave, so it's "Hwy 9". Where the
  // route has one street name (CA 35 is Summit Rd here, Skyline Blvd there), that name wins.
  const count = {};
  edges.forEach(e => new Set(e.roads.filter(Boolean)).forEach(r => count[r] = (count[r] || 0) + 1));
  const corrByRef = new Map((d.corridors || []).map(c => [c.ref, c.label]));
  const roads = new Map();
  for (const e of edges) {
    const ref = e.corridor ? null : (e.src.refs || []).find(r => ROUTE_RE.test(r));
    const streets = new Set(e.roads.filter(x => x && !ROUTE_RE.test(x) && !/^(highway|state route|route|hwy)\s*\d/i.test(x)));
    e.road = !ref ? [...e.roads.filter(Boolean)].sort((u, v) => count[v] - count[u])[0] || ''
      : streets.size === 1 ? [...streets][0] : (corrByRef.get(ref) || routeLabel(ref));
    // A road can be drawn as part of another line (Central Ave as Hwy 9 through Boulder Creek).
    // Or just one stretch of it (River St north of Hwy 1 as Hwy 9, south of it as River St).
    const join = lineOf[e.key] || roadPrefs[e.road]?.joinTo;
    if (join && join !== e.road) { e.ownRoad = e.road; e.road = join; e.stretch = !!lineOf[e.key]; }
    if (!e.road) continue;
    const st = roads.get(e.road) || { len: 0, count: 0, corridor: null };
    if (!e.open) { st.len += e.len; st.count++; }
    if (e.corridor) st.corridor = corrColor.get(e.corridor) || CORRIDOR_COLORS[0];
    roads.set(e.road, st);
  }

  const { kept, hidden } = applyGroups(nodes, AREA ? areaOnly(nodes, edges, roads) : edges);
  if (AREA) { const here = new Set(kept.map(e => e.road)); for (const r of [...roads.keys()]) if (!here.has(r)) roads.delete(r); }
  for (const e of kept) { nodes.get(e.a).deg++; nodes.get(e.b).deg++; }
  const incident = new Map([...nodes.keys()].map(k => [k, []]));
  kept.forEach((e, i) => { incident.get(e.a).push(i); if (e.b !== e.a) incident.get(e.b).push(i); });
  return { nodes, edges: kept, incident, roads, hidden, projParams };
}

const ROUTE_RE = /^(CA|US|I|SR)[ -]?\d+[A-Z]?$/;
function routeLabel(ref) {
  const [, sys, num] = ref.match(/^(CA|US|I|SR)[ -]?(\S+)$/);
  return sys === 'US' ? `US ${num}` : sys === 'I' ? `I-${num}` : `Hwy ${num}`;
}

// A neighborhood's junctions: its own, and any other picked junction inside the outline they make (so
// one picked there later joins it), unless it was taken out by hand (g.out), is in another group, or
// is on a highway.
function areaMembers(g, nodes, all) {
  const own = g.nodes.filter(id => nodes.has(id) && !nodes.get(id).open && !nodes.get(id).tip);
  const hull = convexHull(own.map(id => nodes.get(id).geo));
  const ownSet = new Set(own), other = new Set(all.filter(x => x.id !== g.id).flatMap(x => x.nodes)), out = new Set(g.out || []);
  const auto = hull.length < 3 ? [] : [...nodes.values()].filter(n => !ownSet.has(n.id) && !n.open && !n.tip && !n.closed && !n.area &&
    !n.stations.length && !other.has(n.id) && !out.has(n.id) && inHull(hull, n.geo)).map(n => n.id);
  return { S: new Set([...own, ...auto]), auto };
}
function convexHull(pts) {
  pts = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => { const h = []; for (const p of list) { while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
  return pts.length < 3 ? pts : [...half(pts), ...half([...pts].reverse())];
}
function inHull(h, p) {
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length];
    if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) < 0) return false;
  }
  return true;
}

// The map of one neighborhood (?area=g35): its junctions and the roads between them. Each road out of
// it ends in an arrow saying which road it leads to ("to Hwy 17"); nothing else is kept.
function areaOnly(nodes, edges, roads) {
  const { S } = areaMembers(areaGroup, nodes, mainGroups);
  const keep = [], seen = new Set();
  for (const e of edges) {
    const ia = S.has(e.a), ib = S.has(e.b);
    if (!ia && !ib) continue;
    const out = ia && ib ? null : ia ? e.b : e.a;
    if (out === null || nodes.get(out).open) { keep.push(e); continue; }
    const inside = ia ? e.a : e.b, id = `x:to:${out}:${inside}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const names = [...new Set(edges.filter(o => o !== e && (o.a === out || o.b === out)).map(o => o.road).filter(r => r && r !== e.road && !/^\(.*\)$/.test(r)))]
      .sort((u, v) => (roads.get(v)?.len || 0) - (roads.get(u)?.len || 0));
    const label = names.length ? `to ${roadText(names[0])}` : shortName(nodes.get(out).name);
    nodes.set(id, { id, name: label, geo: [...nodes.get(out).geo], open: true, tip: 'exit', group: { id: 'to', kind: 'exit', label, nodes: [] }, inside, deg: 0, stations: [] });
    if (ia) e.b = id; else e.a = id;
    e.open = true; e.tip = 'exit'; e.group = 'to';
    keep.push(e);
  }
  for (const [id, n] of [...nodes]) if (!S.has(id) && !id.startsWith('x:to:') && !n.open) nodes.delete(id);
  return keep;
}

// Collapsed parts of the graph. A group is a set of nodes drawn as something simpler:
//   exit:   every road into the group ends in an arrow ("to Hwy 1"); one per outside node
//   branch: the whole group is one stub off its main road, labeled with its road names
// The roads that stay become stubs ending at a tip node ("x:<group>[:<outside node>]"),
// keeping their full real geometry, so the real <-> schematic transform still covers them.
// Everything else in the group is hidden; positions on it map to the group's tip.
//   closed: two or more dead ends that are really one road that doesn't go through (a
//           washed-out bridge): joined at one "road closed" node (nodes: the open ends); with
//           gap: true, not connected (an old road that's long gone in the middle): drawn as a break
//   tail:   an open-ended stub that's simply not drawn (nodes: [its open end]); with no
//           tip, positions on it map to the nearest road that is drawn
//   area:   a neighborhood (Redwood Estates): its junctions become one node that every road
//           in or out ends at; the roads inside aren't drawn, only listed (node.roads)
function applyGroups(nodes, edges) {
  const hidden = [];
  let list = edges;
  for (const g of groups) {
    if (g.kind === 'area' && AREA) continue;
    if (g.kind === 'closed') {
      // Its dead ends: open ends, or picked junctions that only one road reaches.
      const ids = g.nodes.filter(id => { const n = nodes.get(id); return n && !n.tip && !n.closed && !n.area && (n.open || list.filter(e => e.a === id || e.b === id).length === 1); });
      if (ids.length < 2) continue;
      const id = `x:${g.id}`, geos = ids.map(x => nodes.get(x).geo);
      nodes.set(id, { id, name: g.label, geo: [0, 1].map(i => geos.reduce((s, q) => s + q[i], 0) / geos.length),
        open: false, closed: true, group: g, deg: 0, stations: [] });
      for (const e of list) for (const end of ['a', 'b']) if (ids.includes(e[end])) { e[end] = id; e.open = false; }
      continue;
    }
    if (g.kind === 'area') {
      const { S, auto } = areaMembers(g, nodes, groups);
      if (!S.size) continue;
      const id = `x:${g.id}`, geos = [...S].map(x => nodes.get(x).geo);
      const keep = [], inOut = new Map(), mine = [];
      const hide = (e) => { hidden.push({ e, group: g.id }); mine.push(e); };
      for (const e of list) {
        const ia = S.has(e.a), ib = S.has(e.b);
        if (!ia && !ib) { keep.push(e); continue; }
        const out = ia && ib ? null : ia ? e.b : e.a;
        if (out === null || nodes.get(out).open || nodes.get(out).tip) { hide(e); continue; }
        // One line per road per neighbor: two ways in from the same junction on the same road
        // would just be drawn on top of each other.
        const k = `${out}|${e.road}`, c = inOut.get(k);
        if (c && c.len >= e.len) { hide(e); continue; }
        if (c) hide(c);
        inOut.set(k, e);
      }
      for (const e of inOut.values()) {
        if (S.has(e.a)) e.a = id; else e.b = id;
        e.area = g.id;
        keep.push(e);
      }
      const roadsIn = new Set([...mine, ...inOut.values()].flatMap(e => [e.ownRoad, ...e.roads]).filter(r => r && !/^\(.*\)$/.test(r)));
      for (const x of S) nodes.delete(x);
      nodes.set(id, { id, name: g.label, geo: [0, 1].map(i => geos.reduce((t, q) => t + q[i], 0) / geos.length),
        open: false, area: true, group: g, deg: 0, stations: [], roads: [...roadsIn].sort(), auto });
      list = keep;
      continue;
    }
    if (g.kind === 'tail') {
      const S = new Set(g.nodes);
      list = list.filter(e => !(S.has(e.a) || S.has(e.b)) || (hidden.push({ e, group: g.id }), false));
      continue;
    }
    const S = new Set(g.nodes.filter(id => nodes.has(id) && !nodes.get(id).open));
    if (!S.size) continue;
    const keep = [], boundary = [];
    for (const e of list) {
      const ia = S.has(e.a), ib = S.has(e.b);
      if (!ia && !ib) { keep.push(e); continue; }
      const out = ia && ib ? null : ia ? e.b : e.a;
      if (out === null || nodes.get(out).open || nodes.get(out).tip) { hidden.push({ e, group: g.id }); continue; }
      boundary.push({ e, out, inside: ia ? e.a : e.b });
    }
    const chosen = new Set();
    if (g.kind === 'branch') {
      const b = boundary.find(x => x.e.key === g.via) || boundary[0];
      if (b) chosen.add(b);
    } else {
      const per = new Map();
      for (const b of boundary) { const c = per.get(b.out); if (!c || b.e.len > c.e.len) per.set(b.out, b); }
      per.forEach(b => chosen.add(b));
    }
    for (const b of boundary) {
      if (!chosen.has(b)) { hidden.push({ e: b.e, group: g.id }); continue; }
      const id = g.kind === 'branch' ? `x:${g.id}` : `x:${g.id}:${b.out}`;
      nodes.set(id, { id, name: g.label, geo: [...nodes.get(b.inside).geo], open: true, tip: g.kind, group: g, inside: b.inside, deg: 0, stations: [] });
      if (b.e.a === b.inside) b.e.a = id; else b.e.b = id;
      b.e.open = true; b.e.tip = g.kind; b.e.group = g.id;
      keep.push(b.e);
    }
    for (const id of S) nodes.delete(id);
    list = keep;
  }
  const used = new Set(list.flatMap(e => [e.a, e.b]));
  for (const [id, n] of nodes) if (n.open && !used.has(id)) nodes.delete(id);
  return { kept: list, hidden };
}

function rebuildGraph() {
  G = buildGraph(derived);
  buildEnds();
  buildRealCrossings();
  markFreeEnds();
  if (mini) refreshMini();
}

function defaultMajor(st) { return !!st.corridor || (st.count >= 3 && st.len >= 5000); }

// Tiers: 1 highway, 2 main road, 3 secondary road (all colored), 4 connector, 5 back road,
// 6 local road (all gray; local roads are saved as 'deadend', their first name). Back roads go
// through, but only in the literal sense: narrow, for the people who live along them
// and as a way out in an emergency (Morrell Rd). Back roads are drawn dashed, local roads dotted (like stubs:
// dotted means it goes nowhere). Local roads are the ones
// only people who live on them use: dead ends, loops, and anything put there by hand (Timber Lodge Rd). A
// road's tier is set by hand, or follows from whether it's major (corridors are highways,
// other major roads main roads); a connector's stretches that don't go anywhere are local
// (see deadEnds). Each tier has its own line width; back and local roads are also left off the public
// map when it's zoomed out. Tiers set by hand are saved by id, so adding a tier doesn't
// shift them; plain numbers are from when there were four.
const TIERS = [['highway', 'Highway'], ['main', 'Main road'], ['secondary', 'Secondary road'], ['connector', 'Connector'], ['backroad', 'Back road'], ['deadend', 'Local road']];
const COLORED = 3, CONNECTOR = 4, BACK_ROAD = 5, DEAD_END = 6;
const OLD_TIERS = ['highway', 'main', 'connector', 'deadend'];
const tierNum = (v) => { const id = typeof v === 'number' ? OLD_TIERS[v - 1] : v; const i = TIERS.findIndex(t => t[0] === id); return i < 0 ? 0 : i + 1; };
const handTier = (road) => tierNum(roadPrefs[road]?.tier);
const stretchTier = (e) => tierNum(stretchTiers[e.key]);
// A line's tier set by hand: for its stretch, or else for its road.
const edgeHand = (e) => stretchTier(e) || handTier(e.road);
const edgeTier = (e) => { if (e.tip === 'branch') return branchTier(e); if (stretchTier(e)) return stretchTier(e); const t = roadStyle(e).tier; return t === CONNECTOR && e.deadEnd && !roadStyle(e).byHand ? DEAD_END : t; };
// A collapsed branch is drawn like the most important road folded into it: dotted if they're all
// local roads. Everything on a branch is a dead end, so a connector there counts as a local road.
function branchTier(e) {
  const tier = (x) => { if (stretchTier(x)) return stretchTier(x); const st = roadStyle(x); return st.tier === CONNECTOR && !st.byHand ? DEAD_END : st.tier; };
  return Math.min(tier(e), ...G.hidden.filter((h) => h.group === e.group).map((h) => tier(h.e)));
}

function computeRoadStyles() {
  roadStyles = new Map();
  const names = [...G.roads.keys()].sort((a, b) => G.roads.get(b).len - G.roads.get(a).len);
  for (const name of names) {
    const st = G.roads.get(name), pref = roadPrefs[name] || {};
    const hand = tierNum(pref.tier);
    const major = hand ? hand <= COLORED : pref.major ?? defaultMajor(st);
    const tier = hand || (major ? (st.corridor ? 1 : 2) : CONNECTOR);
    roadStyles.set(name, { major, tier, byHand: !!hand, color: tierColor(tier), private: !!pref.private });
  }
  renderLines();
}

const roadStyle = (e) => roadStyles.get(e.road) || { major: false, tier: CONNECTOR, color: tierColor(CONNECTOR) };
// Lines are colored by their own tier (a stretch can differ from its road), like the public map.
const edgeColor = (e) => tierColor(edgeTier(e));

// Point on the real road at fraction t.
function realAt(e, t) {
  const c = e.cum;
  if (t <= 0) return e.coords[0];
  if (t >= 1) return e.coords[e.coords.length - 1];
  let lo = 0, hi = c.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (c[mid] <= t) lo = mid; else hi = mid; }
  const s = (t - c[lo]) / ((c[hi] - c[lo]) || 1);
  return lerp(e.coords[lo], e.coords[hi], s);
}

// Closest point on the real road to p: { t, d }.
function realProject(e, p) {
  let best = { t: 0, d: Infinity };
  for (let i = 1; i < e.coords.length; i++) {
    const r = segProject(e.coords[i - 1], e.coords[i], p);
    if (r.d < best.d) best = { t: e.cum[i - 1] + r.s * (e.cum[i] - e.cum[i - 1]), d: r.d };
  }
  return best;
}


// Schematic anchors of an edge: start node, bends, end node.
function anchors(e) {
  const A = pos.get(e.a), B = pos.get(e.b);
  return [{ t: 0, x: A.x, y: A.y, node: e.a }, ...(bends.get(e.key) || []), { t: 1, x: B.x, y: B.y, node: e.b }];
}

// What's actually drawn: the anchors, except that a loop road is a ring hanging off its
// junction, and a line set to curve has each bend rounded off (two bends close together
// become a horseshoe). The extra points carry t values in between, so locations and the
// public map's slider follow the curve too.
function drawAnchors(e) {
  if (e.loop) return ringAnchors(e);
  const an = anchors(e);
  return curves[e.key] && an.length > 2 ? roundBends(an) : an;
}

const LOOP_DIRS = ['east', 'south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east'];
function loopDefault(e) {
  // Away from the junction's other lines: the middle of the widest gap between them.
  const P = nodeAt(e.a), angs = [];
  for (const i of G.incident.get(e.a) || []) {
    const x = G.edges[i];
    if (x === e || x.loop) continue;
    const an = anchors(x), q = xy(x.a === e.a ? an[1] : an[an.length - 2]);
    angs.push(Math.atan2(q[1] - P[1], q[0] - P[0]));
  }
  let dir = 0;
  if (angs.length) {
    angs.sort((u, v) => u - v);
    let gap = -1;
    angs.forEach((a, i) => {
      const b = i + 1 < angs.length ? angs[i + 1] : angs[0] + 2 * Math.PI;
      if (b - a > gap) { gap = b - a; dir = a + gap / 2; }
    });
    dir = Math.round(dir / OCT) * OCT;
  }
  return { dir: ((Math.round(dir * 180 / Math.PI) % 360) + 360) % 360, r: Math.max(settings.grid, 80) };
}
const loopOf = (e) => ({ ...loopDefault(e), ...(loops[e.key] || {}) });
function ringAnchors(e) {
  const P = nodeAt(e.a), { dir, r, plain } = loopOf(e), th = dir * Math.PI / 180;
  const C = [P[0] + r * Math.cos(th), P[1] + r * Math.sin(th)];
  // Drawn as a plain road: a straight line out from the junction, ending like a dead end (the whole
  // loop along it, so places on the loop land along the line).
  if (plain) return [{ t: 0, x: P[0], y: P[1], node: e.a }, { t: 1, x: P[0] + 2 * r * Math.cos(th), y: P[1] + 2 * r * Math.sin(th) }];
  // Go round the same way the real road does.
  let area = 0;
  for (let i = 1; i < e.coords.length; i++) area += e.coords[i - 1][0] * e.coords[i][1] - e.coords[i][0] * e.coords[i - 1][1];
  const sgn = area > 0 ? 1 : -1, N = 36, out = [];
  for (let k = 0; k <= N; k++) {
    const f = k / N, a = th + Math.PI + sgn * 2 * Math.PI * f;
    out.push(k === 0 || k === N ? { t: f, x: P[0], y: P[1], node: e.a } : { t: f, x: C[0] + r * Math.cos(a), y: C[1] + r * Math.sin(a) });
  }
  return out;
}
// Replace each bend with a circular arc, as big as fits: up to the line's end, or halfway to
// the next bend.
function roundBends(an) {
  const out = [an[0]];
  for (let i = 1; i < an.length - 1; i++) {
    const P = an[i - 1], B = an[i], Nx = an[i + 1];
    const l1 = dist(xy(P), xy(B)), l2 = dist(xy(B), xy(Nx));
    const u1 = [(B.x - P.x) / (l1 || 1), (B.y - P.y) / (l1 || 1)], u2 = [(Nx.x - B.x) / (l2 || 1), (Nx.y - B.y) / (l2 || 1)];
    const turn = Math.atan2(u1[0] * u2[1] - u1[1] * u2[0], u1[0] * u2[0] + u1[1] * u2[1]);
    if (l1 < 1e-6 || l2 < 1e-6 || Math.abs(turn) < 0.02) { out.push(B); continue; }
    const d = Math.min(l1 * (i > 1 ? 0.5 : 1), l2 * (i < an.length - 2 ? 0.5 : 1));
    const r = d / Math.tan(Math.abs(turn) / 2);
    const S = [B.x - u1[0] * d, B.y - u1[1] * d];
    const sd = Math.sign(turn), nrm = [-u1[1] * sd, u1[0] * sd];
    const C = [S[0] + nrm[0] * r, S[1] + nrm[1] * r];
    const tS = B.t - (B.t - P.t) * d / l1, tE = B.t + (Nx.t - B.t) * d / l2;
    const a0 = Math.atan2(S[1] - C[1], S[0] - C[0]), n = Math.max(2, Math.ceil(Math.abs(turn) / (Math.PI / 24)));
    for (let k = 0; k <= n; k++) {
      const a = a0 + turn * k / n;
      out.push({ t: tS + (tE - tS) * k / n, x: C[0] + r * Math.cos(a), y: C[1] + r * Math.sin(a) });
    }
  }
  out.push(an[an.length - 1]);
  return out;
}

// Real fraction t -> schematic point (piecewise linear between anchors).
function schemAt(e, t, an = drawAnchors(e)) { return anchorsAt(an, t); }

// Schematic point -> closest point on the schematic edge: { t, d, i } (i = segment index).
function schemProject(e, p, an = anchors(e)) { return anchorsProject(an, p); }

// The full transform: a real-world position -> nearest road -> schematic point.
function realToSchematic(lat, lon) {
  const p = proj(lat, lon);
  let best = null;
  G.edges.forEach((e, i) => {
    const r = realProject(e, p);
    if (!best || r.d < best.d) best = { edge: i, t: r.t, d: r.d };
  });
  // A road inside a collapsed part of the map shows up at that part's (nearest) tip.
  let hid = null;
  for (const h of G.hidden) {
    const r = realProject(h.e, p);
    if (r.d < (hid?.d ?? Infinity)) hid = { ...r, h };
  }
  if (hid && (!best || hid.d < best.d)) {
    const tips = [...G.nodes.values()].filter(n => n.group?.id === hid.h.group);
    tips.sort((u, v) => dist(u.geo, p) - dist(v.geo, p));
    if (tips.length) {
      const n = tips[0], ei = G.incident.get(n.id)[0], e = G.edges[ei];
      const t = e.a === n.id ? 0 : 1;
      return { edge: ei, t, d: hid.d, key: e.key, real: realAt(hid.h.e, hid.t), schematic: schemAt(e, t), beyond: n.group.label, hiddenRoad: hid.h.e.road };
    }
  }
  if (!best) return null;
  const e = G.edges[best.edge];
  return { ...best, key: e.key, real: realAt(e, best.t), schematic: schemAt(e, best.t) };
}

// Map a point on the real road into the schematic, using the similarity transform that
// takes the real chord between two anchors onto their schematic chord.
function mapViaChord(p, r0, r1, s0, s1) {
  const rx = r1[0] - r0[0], ry = r1[1] - r0[1], L2 = rx * rx + ry * ry;
  const px = p[0] - r0[0], py = p[1] - r0[1];
  if (L2 < 1) return [s0[0] + px, s0[1] + py];
  const sx = s1[0] - s0[0], sy = s1[1] - s0[1];
  const a = (sx * rx + sy * ry) / L2, b = (sy * rx - sx * ry) / L2;   // (s1-s0)/(r1-r0) as complex
  return [s0[0] + a * px - b * py, s0[1] + b * px + a * py];
}

// ---------- sides ----------
// Which side of a road a branch is on is fixed by the circular order in which lines leave
// a junction. For each junction we record that order on the real map (the direction to
// where each road first leaves a small circle around the junction; the circle grows by
// the road's start offset for grouped interchange nodes) and check the schematic leaves
// in the same order.
const TAU = 2 * Math.PI;
const ccw = (a, b) => { const d = ((b - a) % TAU + TAU) % TAU; return d < 1e-3 || d > TAU - 1e-3 ? 0 : d; };

function buildEnds() {
  G.ends = new Map([...G.nodes.keys()].map(k => [k, []]));
  G.edges.forEach((e, ei) => {
    for (const atA of [true, false]) {
      const id = atA ? e.a : e.b, n = G.nodes.get(id);
      const cs = atA ? e.coords : [...e.coords].reverse();
      const R = dist(cs[0], n.geo) + 60;
      // Round a neighborhood, a road's direction is toward the junction it leads to.
      const p = n.area ? cs[cs.length - 1] : cs.find(c => dist(c, n.geo) >= R) || cs[cs.length - 1];
      G.ends.get(id).push({ ei, atA, real: Math.atan2(p[1] - n.geo[1], p[0] - n.geo[0]) });
    }
  });
  for (const list of G.ends.values()) list.sort((u, v) => u.real - v.real);
}

// Two lines from one junction whose real roads cross each other on a bridge (Hwy 1 hooks over
// Hwy 17 at the Fishhook) have no fixed order there: either side is true to the real map. Their
// ends are left out of the junction order check, and Straighten places them freely.
function markFreeEnds() {
  for (const list of G.ends.values())
    for (const u of list)
      u.free = G.edges[u.ei].loop || list.some(v => v.ei !== u.ei && G.realCross.has(pairKey(u.ei, v.ei)));
}

function schemAngle(end) {
  const an = anchors(G.edges[end.ei]);
  const from = end.atA ? an[0] : an[an.length - 1], to = end.atA ? an[1] : an[an.length - 2];
  const dx = to.x - from.x, dy = to.y - from.y;
  return Math.hypot(dx, dy) < 1e-6 ? null : Math.atan2(dy, dx);
}

// In real order, the schematic directions must go round exactly once. Coincident lines
// count as a gap of 0, so overlapping lines are never flagged.
function orderOk(list) {
  if (list.length < 3) return true;
  let sum = 0;
  for (let i = 0; i < list.length; i++) sum += ccw(list[i].ang, list[(i + 1) % list.length].ang);
  return sum < TAU + 0.01;
}

function checkSides() {
  const out = [];
  for (const [id, ends] of G.ends) {
    if (ends.length < 3) continue;
    const list = ends.filter(e => !e.free).map(e => ({ ...e, ang: schemAngle(e) })).filter(e => e.ang !== null);
    if (orderOk(list)) continue;
    // Name the culprit: the line whose removal fixes the order. At a three-way junction any
    // one would, so prefer the branch whose road differs from the other two.
    let culprits = list.filter((_, j) => orderOk(list.filter((__, i) => i !== j)));
    if (list.length === 3) {
      const roads = list.map(e => G.edges[e.ei].road);
      const odd = [0, 1, 2].find(j => roads[(j + 1) % 3] && roads[(j + 1) % 3] === roads[(j + 2) % 3] && roads[j] !== roads[(j + 1) % 3]);
      culprits = odd === undefined ? [] : [list[odd]];
    }
    out.push({ id, culprits, ends: list });
  }
  return out;
}

// ---------- crossings ----------
// A branch can also end up on the wrong side of a road by crossing it away from the
// junction. Schematic lines must not cross unless the real roads do (over/underpasses).
function orient(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
function properCross(a, b, c, d) {
  const d1 = orient(a, b, c), d2 = orient(a, b, d), d3 = orient(c, d, a), d4 = orient(c, d, b);
  const eps = 1e-6 * (dist(a, b) * dist(c, d) || 1);
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}
function crossPoint(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]], q = [d[0] - c[0], d[1] - c[1]];
  const t = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / (r[0] * q[1] - r[1] * q[0]);
  return [a[0] + t * r[0], a[1] + t * r[1]];
}
const bbox = (pts) => pts.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
const bboxHit = (u, v, pad = 0) => u[0] - pad <= v[2] && v[0] - pad <= u[2] && u[1] - pad <= v[3] && v[1] - pad <= u[3];
const pairKey = (i, j) => i < j ? `${i}|${j}` : `${j}|${i}`;

// Pairs of edges whose real roads cross without a junction (bridges, tunnels). Computed once.
function buildRealCrossings() {
  G.realCross = new Set();
  const boxes = G.edges.map(e => bbox(e.coords));
  for (let i = 0; i < G.edges.length; i++) {
    for (let j = i + 1; j < G.edges.length; j++) {
      if (!bboxHit(boxes[i], boxes[j])) continue;
      const A = G.edges[i].coords, B = G.edges[j].coords;
      let hit = false;
      for (let x = 1; x < A.length && !hit; x++) {
        const sa = [A[x - 1], A[x]], ba = bbox(sa);
        if (!bboxHit(ba, boxes[j])) continue;
        for (let y = 1; y < B.length; y++) {
          if (!bboxHit(ba, bbox([B[y - 1], B[y]]))) continue;
          if (properCross(A[x - 1], A[x], B[y - 1], B[y])) { hit = true; break; }
        }
      }
      if (hit) G.realCross.add(pairKey(i, j));
    }
  }
}

function schemSegments() {
  const out = [];
  G.edges.forEach((e, ei) => {
    const an = drawAnchors(e);
    for (let i = 1; i < an.length; i++) {
      const a = xy(an[i - 1]), b = xy(an[i]);
      out.push({ ei, a, b, ka: an[i - 1].node ?? an[i - 1], kb: an[i].node ?? an[i], box: bbox([a, b]) });
    }
  });
  return out;
}

function checkCrossings() {
  const segs = schemSegments(), seen = new Map();
  for (let i = 0; i < segs.length; i++) {
    const S = segs[i];
    for (let j = i + 1; j < segs.length; j++) {
      const T = segs[j];
      if (!bboxHit(S.box, T.box)) continue;
      if (S.ka === T.ka || S.ka === T.kb || S.kb === T.ka || S.kb === T.kb) continue;
      const key = pairKey(S.ei, T.ei);
      if (seen.has(key) || G.realCross.has(key)) continue;
      if (properCross(S.a, S.b, T.a, T.b)) seen.set(key, { a: Math.min(S.ei, T.ei), b: Math.max(S.ei, T.ei), at: crossPoint(S.a, S.b, T.a, T.b), key });
    }
  }
  return [...seen.values()];
}

// Number of lines one edge crosses (that it doesn't cross for real).
function edgeCrossings(ei) {
  const segs = schemSegments(), mine = segs.filter(x => x.ei === ei);
  let n = 0;
  for (const S of mine) for (const T of segs) {
    if (T.ei === ei || G.realCross.has(pairKey(ei, T.ei)) || !bboxHit(S.box, T.box)) continue;
    if (S.ka === T.ka || S.ka === T.kb || S.kb === T.ka || S.kb === T.kb) continue;
    if (properCross(S.a, S.b, T.a, T.b)) n++;
  }
  return n;
}

// Everything that puts a branch on the wrong side: junction order and stray crossings.
function checkAll() { return { sides: checkSides(), crossings: checkCrossings() }; }
const problemKeys = (r) => new Set([...r.sides.map(v => 's' + issueKey(v)), ...r.crossings.map(c => 'x' + c.key)]);
const problemCount = (r) => r.sides.length + r.crossings.length;

// Repair wrong-side junctions by adding a bend close to the junction on one line, placed
// in the 45° direction that line should leave in to restore the real order. Tries the
// named culprit first, then the other lines; keeps a bend only if it fixes that junction
// without breaking another.
function fixSides() {
  let fixed = 0;
  for (const v of checkSides()) {
    const P = pos.get(v.id);
    const ends = G.ends.get(v.id);
    if (ends.length > 8) continue;
    const ks = orderedSlots(ends.map(e => schemAngle(e) ?? e.real));
    const before = checkAll();
    // A repair must fix this junction, lower the total, and not add a crossing.
    const good = () => {
      const after = checkAll();
      return !after.sides.some(x => x.id === v.id) && problemCount(after) < problemCount(before) &&
        after.crossings.every(c => before.crossings.some(o => o.key === c.key));
    };
    const tries = [...v.culprits, ...ends.filter(e => !v.culprits.some(c => c.ei === e.ei && c.atA === e.atA))];
    for (const end of tries) {
      const j = ends.findIndex(e => e.ei === end.ei && e.atA === end.atA);
      const e = G.edges[end.ei], ang = ks[j] * OCT;
      const farId = end.atA ? e.b : e.a;
      if (e.open && G.nodes.get(farId).open) {
        // A stub is only a placeholder: redraw it on the correct side.
        const F = pos.get(farId), saved = { x: F.x, y: F.y, pin: F.pin, bends: bends.get(e.key) };
        const L = Math.max(dist([P.x, P.y], [F.x, F.y]), settings.grid * 2);
        const stubL = Math.min(L, Math.max(stubLength(), settings.grid * 2));
        bends.delete(e.key);
        F.x = P.x + Math.cos(ang) * stubL; F.y = P.y + Math.sin(ang) * stubL; F.pin = false;
        if (good()) { fixed++; break; }
        Object.assign(F, { x: saved.x, y: saved.y, pin: saved.pin });
        if (saved.bends) bends.set(e.key, saved.bends);
        continue;
      }
      const an = anchors(e);
      const next = xy(end.atA ? an[1] : an[an.length - 2]);
      const f = Math.min(0.25, 150 / e.len);
      const list = bends.get(e.key) || [];
      const t = end.atA ? Math.min(f, list.length ? list[0].t / 2 : f) : Math.max(1 - f, list.length ? (1 + list[list.length - 1].t) / 2 : 1 - f);
      let ok = false;
      for (const frac of [0.35, 0.2, 0.6]) {
        const Lb = Math.max(dist([P.x, P.y], next) * frac, settings.grid);
        const b = addBend(e, t, [P.x + Math.cos(ang) * Lb, P.y + Math.sin(ang) * Lb]);
        if (!b) break;
        if (good()) { ok = true; break; }
        const l2 = bends.get(e.key);
        l2.splice(l2.indexOf(b), 1);
        if (!l2.length) bends.delete(e.key);
      }
      if (ok) { fixed++; break; }
    }
  }
  return fixed;
}

function sideMessage(v) {
  const roadOf = (e) => G.edges[e.ei].road || 'unnamed road';
  if (v.culprits.length === 1) {
    const c = v.culprits[0];
    const main = [...new Set(v.ends.filter(e => e !== c).map(roadOf))];
    return `${esc(shortName(roadOf(c)))} is on the wrong side of ${esc(main.map(shortName).join(' / '))}`;
  }
  return `Roads leave in the wrong order: ${esc(v.ends.map(roadOf).map(shortName).join(', '))}`;
}

// Where along [t0, t1] the real road strays furthest from the straight line between its ends.
function apex(e, t0, t1) {
  const r0 = realAt(e, t0), r1 = realAt(e, t1), chord = dist(r0, r1);
  let best = { t: (t0 + t1) / 2, dev: 0, chord };
  for (let i = 0; i < e.coords.length; i++) {
    const t = e.cum[i];
    if (t <= t0 || t >= t1) continue;
    const dev = chord < 1 ? dist(e.coords[i], r0) : segProject(r0, r1, e.coords[i]).d;
    if (dev > best.dev) best = { t, dev, chord };
  }
  return best;
}

function addBend(e, t, p, pin = false) {
  const list = bends.get(e.key) || [];
  if (list.some(b => Math.abs(b.t - t) < 1e-4)) return null;
  const b = { t, x: p[0], y: p[1], pin };
  list.push(b);
  list.sort((u, v) => u.t - v.t);
  bends.set(e.key, list);
  return b;
}

// Add a bend at the real road's apex within anchor segment i, placed where that apex
// sits relative to the segment's current schematic chord.
function bendAtApex(e, i, fallback) {
  const an = anchors(e), A = an[i], B = an[i + 1];
  const ap = apex(e, A.t, B.t);
  let t = ap.t, p;
  if (ap.dev > Math.max(40, 0.15 * ap.chord)) {
    p = mapViaChord(realAt(e, t), realAt(e, A.t), realAt(e, B.t), xy(A), xy(B));
  } else if (fallback) {
    ({ t } = schemProject(e, fallback));
    p = fallback;
  } else return null;
  return addBend(e, t, p);
}

// Bends for roads that obviously double back: recursively split at the apex while the
// road strays far from its chord (a U-turn has a short chord and a big deviation).
function findHairpins() {
  let added = 0;
  for (const e of G.edges) {
    if (e.corridor || e.open || e.loop) continue;   // stubs are drawn short and straight anyway; loops as rings
    for (let pass = 0; pass < 3; pass++) {
      const an = anchors(e);
      let did = false;
      for (let i = 0; i < an.length - 1 && (bends.get(e.key)?.length || 0) < 4; i++) {
        const ap = apex(e, an[i].t, an[i + 1].t);
        if (ap.dev > Math.max(250, 0.55 * ap.chord)) { if (bendAtApex(e, i)) { added++; did = true; break; } }
      }
      if (!did) break;
    }
  }
  return added;
}

// ---------- straighten ----------
// Position-based relaxation: each segment is nudged toward the nearest free 45° direction
// at its busier end and toward a target length (a blend of its real length and the median),
// with a weak pull back to geography and repulsion so nodes don't pile up.
function straighten(round = 0) {
  if (animating) return;
  if (!round) pushHistory();
  const pts = [], idx = new Map();
  const addPt = (ref, p, geo, pin) => { idx.set(ref, pts.length); pts.push({ ref, p: [p.x, p.y], geo, pin, segs: [] }); };
  for (const [id, n] of G.nodes) addPt(id, pos.get(id), n.geo, pos.get(id).pin);
  const segs = [];
  G.edges.forEach((e) => {
    if (e.loop) return;   // drawn as a ring off its junction
    const list = bends.get(e.key) || [];
    list.forEach((b, j) => addPt(b, b, realAt(e, b.t), b.pin));
    const refs = [e.a, ...list, e.b].map(r => idx.get(r));
    const ts = [0, ...list.map(b => b.t), 1];
    const ei = G.edges.indexOf(e);
    const realOf = (id, atA) => { const x = G.ends.get(id).find(x => x.ei === ei && x.atA === atA); return x && !x.free ? x.real : undefined; };
    for (let j = 1; j < refs.length; j++) {
      const L0 = Math.max(dist(realAt(e, ts[j - 1]), realAt(e, ts[j])), 1);
      segs.push({ a: refs[j - 1], b: refs[j], L0, edge: e,
        realA: j === 1 ? realOf(e.a, true) : undefined, realB: j === refs.length - 1 ? realOf(e.b, false) : undefined });
    }
  });
  segs.forEach((s, i) => { pts[s.a].segs.push(i); pts[s.b].segs.push(i); });
  const nodeIdx = [...G.nodes.keys()].map(k => idx.get(k));
  const stationIdx = [...G.nodes.values()].filter(n => !n.open).map(n => idx.get(n.id));
  const Ls = segs.map(s => s.L0).sort((a, b) => a - b);
  const Lmed = Ls[Ls.length >> 1] || 500;
  const ev = settings.evenness;
  segs.forEach(s => {
    // Open ends are placeholders for junctions not picked yet: keep them short stubs.
    s.Lt = s.edge.open ? Lmed * 0.3 : Math.max(Math.pow(s.L0, 1 - ev) * Math.pow(Lmed, ev), Lmed * 0.6);
  });
  const minGap = Lmed * 0.6;

  // Each point hands out its 8 directions to its segments, closest first, so two lines
  // leaving the same node don't get pulled onto the same direction.
  function assignSlots() {
    const want = new Map();
    for (let pi = 0; pi < pts.length; pi++) {
      const P = pts[pi];
      if (P.segs.length < 2) continue;
      // Parallel segments (same two endpoints) are one line here and share a direction.
      const groups = new Map();
      for (const si of P.segs) {
        const s = segs[si], other = s.a === pi ? s.b : s.a;
        if (!groups.has(other)) groups.set(other, []);
        groups.get(other).push(si);
      }
      if (groups.size < 2) continue;
      const setWant = (list, k) => {
        for (const si of list) {
          const s = segs[si];
          const angFromA = s.a === pi ? k * OCT : (k + 4) * OCT;
          const prio = groups.size;
          const prev = want.get(si);
          if (!prev || prio > prev.prio) want.set(si, { ang: angFromA, prio });
        }
      };
      // At a junction, hand out directions in the real circular order so no branch
      // can swap sides.
      const g = [...groups].map(([other, list]) => {
        const s = segs[list[0]], o = pts[other].p;
        return { list, real: s.a === pi ? s.realA : s.realB, cur: Math.atan2(o[1] - P.p[1], o[0] - P.p[0]) };
      });
      if (G.nodes.has(P.ref) && g.length <= 8 && g.every(x => x.real !== undefined)) {
        g.sort((u, v) => u.real - v.real);
        const ks = orderedSlots(g.map(x => x.cur));
        g.forEach((x, i) => setWant(x.list, ks[i]));
        continue;
      }
      const cands = [];
      for (const [other, list] of groups) {
        const o = pts[other].p;
        const ang = Math.atan2(o[1] - P.p[1], o[0] - P.p[0]);
        for (let k = -4; k < 4; k++) {
          const dd = Math.abs(((ang - k * OCT) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI);
          cands.push({ list, k: (k + 8) % 8, cost: dd });
        }
      }
      cands.sort((u, v) => u.cost - v.cost);
      const usedK = new Set(), done = new Set();
      for (const c of cands) {
        if (done.has(c.list) || usedK.has(c.k)) continue;
        done.add(c.list); usedK.add(c.k);
        setWant(c.list, c.k);
      }
    }
    segs.forEach((s, i) => { s.target = want.get(i)?.ang; });
  }

  // Follow-up rounds (after adding side-fixing bends) only re-settle angles, so the
  // rest of the layout stays where the first round put it.
  const ITERS = 600;
  let it = round ? Math.round(ITERS * 0.85) : 0;
  const F = pts.map(() => [0, 0]);

  // Crossing-safe moves: a point only moves if none of its lines would newly cross
  // another line (the move is halved up to twice, then skipped). Crossings present at
  // the start, and real over/underpasses, are allowed to stay. Nearby lines come from
  // a grid rebuilt every step.
  const segEdge = segs.map(sg => G.edges.indexOf(sg.edge));
  const span = bbox(pts.map(P => P.p));
  const cell = Math.max(Lmed, (span[2] - span[0]) / 150, (span[3] - span[1]) / 150, 1);
  let grid = new Map();
  const seen = new Int32Array(segs.length);
  let stamp = 0;
  const segBox = (si) => { const A = pts[segs[si].a].p, B = pts[segs[si].b].p; return [Math.min(A[0], B[0]), Math.min(A[1], B[1]), Math.max(A[0], B[0]), Math.max(A[1], B[1])]; };
  function rebuildGrid() {
    grid = new Map();
    segs.forEach((_, si) => {
      const b = segBox(si);
      for (let cx = Math.floor(b[0] / cell); cx <= Math.floor(b[2] / cell); cx++)
        for (let cy = Math.floor(b[1] / cell); cy <= Math.floor(b[3] / cell); cy++) {
          const key = cx * 100003 + cy;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(si);
        }
    });
  }
  function forNearby(b, fn) {
    stamp++;
    for (let cx = Math.floor(b[0] / cell) - 1; cx <= Math.floor(b[2] / cell) + 1; cx++)
      for (let cy = Math.floor(b[1] / cell) - 1; cy <= Math.floor(b[3] / cell) + 1; cy++) {
        const list = grid.get(cx * 100003 + cy);
        if (!list) continue;
        for (const sj of list) { if (seen[sj] === stamp) continue; seen[sj] = stamp; if (fn(sj)) return true; }
      }
    return false;
  }
  const segsCross = (si, sj) => {
    const S = segs[si], T = segs[sj];
    if (S.a === T.a || S.a === T.b || S.b === T.a || S.b === T.b) return false;
    return properCross(pts[S.a].p, pts[S.b].p, pts[T.a].p, pts[T.b].p);
  };
  const allowed = new Set();
  rebuildGrid();
  segs.forEach((_, si) => forNearby(segBox(si), (sj) => {
    if (sj !== si && (G.realCross.has(pairKey(segEdge[si], segEdge[sj])) || segsCross(si, sj))) allowed.add(pairKey(si, sj));
  }));
  function newCrossing(i) {
    for (const si of pts[i].segs) {
      if (forNearby(segBox(si), (sj) => sj !== si && !allowed.has(pairKey(si, sj)) && segsCross(si, sj))) return true;
    }
    return false;
  }
  function tryMove(i, nx, ny) {
    const P = pts[i].p, ox = P[0], oy = P[1];
    const m = Math.hypot(nx - ox, ny - oy), cap = cell * 0.5;
    if (m > cap) { nx = ox + (nx - ox) * cap / m; ny = oy + (ny - oy) * cap / m; }
    for (let a = 0; a < 3; a++) {
      P[0] = nx; P[1] = ny;
      if (!newCrossing(i)) return;
      nx = (ox + nx) / 2; ny = (oy + ny) / 2;
    }
    P[0] = ox; P[1] = oy;
  }

  function step() {
    rebuildGrid();
    if (it % 15 === 0) assignSlots();
    const heat = 1 - it / ITERS;
    F.forEach(f => { f[0] = 0; f[1] = 0; });
    // Second phase: only fix angles and let lengths float, which a loop of lines can
    // always satisfy, so the result ends up exactly on 45° directions.
    const settle = it >= ITERS * 0.6;
    for (const s of segs) {
      const A = pts[s.a].p, B = pts[s.b].p;
      const dx = B[0] - A[0], dy = B[1] - A[1];
      const ang = s.target ?? Math.round(Math.atan2(dy, dx) / OCT) * OCT;
      const ux = Math.cos(ang), uy = Math.sin(ang);
      const final = it >= ITERS * 0.9;
      let L = settle ? Math.max(dx * ux + dy * uy, s.Lt * (final ? 0.15 : 0.3)) : s.Lt;
      if (settle && !final) L += (s.Lt - L) * 0.05;
      const cx = ux * L - dx, cy = uy * L - dy;
      const wa = pts[s.a].pin ? 0 : 1, wb = pts[s.b].pin ? 0 : 1, w = wa + wb;
      if (!w) continue;
      if (settle) {
        // Gauss-Seidel: apply each correction immediately so the constraints converge.
        if (wa) tryMove(s.a, A[0] - cx * wa / w, A[1] - cy * wa / w);
        if (wb) tryMove(s.b, B[0] + cx * wb / w, B[1] + cy * wb / w);
      } else {
        // Busy junctions average their lines' pulls instead of summing them, or they overshoot.
        const da = 2 / Math.max(2, pts[s.a].segs.length), db = 2 / Math.max(2, pts[s.b].segs.length);
        F[s.a][0] -= cx * wa / w * da; F[s.a][1] -= cy * wa / w * da;
        F[s.b][0] += cx * wb / w * db; F[s.b][1] += cy * wb / w * db;
      }
    }
    const pull = settle ? 0 : 0.01;
    for (let i = 0; i < pts.length; i++) {
      F[i][0] += (pts[i].geo[0] - pts[i].p[0]) * pull;
      F[i][1] += (pts[i].geo[1] - pts[i].p[1]) * pull;
    }
    const spread = it < ITERS * 0.85;
    for (let i = 0; spread && i < stationIdx.length; i++) {
      for (let j = i + 1; j < stationIdx.length; j++) {
        const a = stationIdx[i], b = stationIdx[j], A = pts[a].p, B = pts[b].p;
        let dx = B[0] - A[0], dy = B[1] - A[1], d = Math.hypot(dx, dy);
        if (d >= minGap) continue;
        if (d < 1e-6) { dx = 1; dy = 0; d = 1; }
        const push = (minGap - d) * 0.25 / d;
        F[a][0] -= dx * push; F[a][1] -= dy * push;
        F[b][0] += dx * push; F[b][1] += dy * push;
      }
    }
    // Keep nodes off lines they aren't on.
    for (const ni of spread ? nodeIdx : []) {
      const P = pts[ni].p;
      for (const s of segs) {
        if (s.a === ni || s.b === ni) continue;
        const A = pts[s.a].p, B = pts[s.b].p;
        const r = segProject(A, B, P);
        if (r.d >= minGap * 0.5 || r.s <= 0 || r.s >= 1) continue;
        const q = lerp(A, B, r.s);
        let dx = P[0] - q[0], dy = P[1] - q[1], d = Math.hypot(dx, dy) || 1;
        const push = (minGap * 0.5 - d) * 0.3 / d;
        F[ni][0] += dx * push; F[ni][1] += dy * push;
      }
    }
    const k = settle ? 0.5 : 0.5 * (0.3 + 0.7 * heat);
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].pin) continue;
      tryMove(i, pts[i].p[0] + F[i][0] * k, pts[i].p[1] + F[i][1] * k);
    }
    it++;
  }
  function commit() {
    for (const P of pts) {
      const tgt = typeof P.ref === 'string' ? pos.get(P.ref) : P.ref;
      tgt.x = P.p[0]; tgt.y = P.p[1];
    }
  }
  setBusy(true);
  function frame() {
    for (let n = 0; n < 10 && it < ITERS; n++) step();
    commit();
    render();
    if (it < ITERS) animating = requestAnimationFrame(frame);
    else {
      animating = null;
      tidyStubs(false);
      // Anything still on the wrong side gets a bend, then one more pass to tidy around it.
      if (round < 3 && checkSides().length && fixSides()) { straighten(round + 1); return; }
      setBusy(false); render(); markDirty();
      const left = problemCount(checkAll());
      if (left) flashHint(`${left} side-of-road problem${left === 1 ? '' : 's'} left — see sidebar`);
    }
  }
  animating = requestAnimationFrame(frame);
}

// Redraw open ends as short stubs continuing in their current (45°-snapped) direction.
function stubLength() {
  const lens = [];
  for (const e of G.edges) {
    if (e.open) continue;
    const an = anchors(e);
    for (let i = 1; i < an.length; i++) lens.push(dist(xy(an[i - 1]), xy(an[i])));
  }
  lens.sort((a, b) => a - b);
  return Math.max((lens[lens.length >> 1] || 500) * 0.4, settings.grid * 2);
}

// A thin stub (a local road ending at a junction that isn't picked) and its drawn length, junction to tip.
// Branches you collapsed by hand count too: they're drawn like stubs.
const thinStub = (e) => (isStub(e) && !fullStub(e) && !e.tip) || e.tip === 'branch';
const stubTip = (e) => (e.tip ? (G.nodes.get(e.b).tip ? e.b : e.a) : stubEnd(e));
const stubLen = (e) => pathLen(anchors(e).map(xy));
// The lengths a stub snaps to: the standard one, half and twice it. Off all of them by more than
// STUB_SLACK: marked by "Show stub lengths".
const STUB_MULTS = [0.5, 1, 2], STUB_SLACK = 0.15;
const stubTargets = () => { const L = stubLength(); return STUB_MULTS.map((m) => m * L); };
const nearestTarget = (len, ts) => ts.reduce((a, t) => (Math.abs(len / t - 1) < Math.abs(len / a - 1) ? t : a));
const stubOff = (len, ts) => Math.abs(len / nearestTarget(len, ts) - 1) > STUB_SLACK;

// Each thin stub that's off the snap lengths by more than STUB_SLACK, brought to the nearest of them the
// way it already points (its last stretch longer or shorter). Skipped if that would cross another line.
function evenStubs() {
  const ts = stubTargets();
  let n = 0, skipped = 0;
  for (const e of G.edges) {
    const len = thinStub(e) && stubLen(e);
    if (!len || !stubOff(len, ts)) continue;
    const tip = stubTip(e), p = pos.get(tip), pts = anchors(e).map(xy), from = e.a === tip ? pts.slice().reverse() : pts;
    const o = from[from.length - 2], r = nearestTarget(len, ts) - pathLen(from.slice(0, -1)), d = dist([p.x, p.y], o);
    if (r <= settings.grid * 0.5 || !d) { skipped++; continue; }
    const ei = G.edges.indexOf(e), old = { x: p.x, y: p.y }, was = edgeCrossings(ei);
    p.x = o[0] + (p.x - o[0]) * r / d; p.y = o[1] + (p.y - o[1]) * r / d;
    if (edgeCrossings(ei) > was) { Object.assign(p, old); skipped++; continue; }
    n++;
  }
  return { n, skipped };
}

function tidyStubs(includePinned) {
  const L = stubLength();
  let n = 0;
  for (const e of G.edges) {
    if (!e.open) continue;
    const end = G.nodes.get(e.b).open ? e.b : e.a;
    const p = pos.get(end);
    if (p.pin && !includePinned) continue;
    const oldBends = bends.get(e.key);
    if (includePinned) bends.delete(e.key);   // a stub is a placeholder: no bends
    const an = anchors(e);
    const prev = xy(end === e.b ? an[an.length - 2] : an[1]);
    const ang = Math.round(Math.atan2(p.y - prev[1], p.x - prev[0]) / OCT) * OCT;
    // Skip a stub if redrawing it would make it cross another line.
    const ei = G.edges.indexOf(e), old = { x: p.x, y: p.y, pin: p.pin }, was = edgeCrossings(ei);
    p.x = prev[0] + Math.cos(ang) * L; p.y = prev[1] + Math.sin(ang) * L; p.pin = false;
    if (edgeCrossings(ei) > was) { Object.assign(p, old); if (oldBends) bends.set(e.key, oldBends); continue; }
    n++;
  }
  return n;
}

// Distinct 45° slots for directions given in circular order, keeping that order, with
// the least total turning from the current directions (DP over increasing slots).
function orderedSlots(cur) {
  const n = cur.length;
  const cost = (i, k) => { const d = Math.abs(((cur[i] - k * OCT) % TAU + TAU + Math.PI) % TAU - Math.PI); return d; };
  let best = { c: Infinity, ks: null };
  for (let s0 = 0; s0 < 8; s0++) {
    const dp = Array.from({ length: n }, () => new Array(8).fill(Infinity));
    const from = Array.from({ length: n }, () => new Array(8).fill(-1));
    dp[0][0] = cost(0, s0);
    for (let i = 1; i < n; i++) {
      for (let o = i; o <= 8 - (n - i); o++) {
        for (let po = i - 1; po < o; po++) {
          const v = dp[i - 1][po] + cost(i, (s0 + o) % 8);
          if (v < dp[i][o]) { dp[i][o] = v; from[i][o] = po; }
        }
      }
    }
    let o = -1, c = Infinity;
    for (let q = n - 1; q < 8; q++) if (dp[n - 1][q] < c) { c = dp[n - 1][q]; o = q; }
    if (c < best.c) {
      const ks = new Array(n);
      for (let i = n - 1; i >= 0; i--) { ks[i] = (s0 + o) % 8; o = from[i][o]; }
      best = { c, ks };
    }
  }
  return best.ks;
}

function setBusy(b) {
  ['btnStraighten', 'btnHairpins', 'btnUndo', 'btnUnpin', 'btnReset', 'btnStubs', 'btnEvenStubs', 'btnFixSides'].forEach(id => $(id).disabled = b);
}

// ---------- rendering ----------
function stageSize() { const r = svg.getBoundingClientRect(); return [r.width || 1, r.height || 1, r]; }
function upp() { return view.w / stageSize()[0]; }   // schematic units per screen pixel

function nodeAt(id) {
  const n = G.nodes.get(id), p = pos.get(id);
  return morph === 1 ? [p.x, p.y] : lerp(n.geo, [p.x, p.y], morph);
}

function edgePoints(e) {
  const an = drawAnchors(e);
  if (morph === 1) return an.map(xy);
  const pts = e.coords.map((c, k) => lerp(c, schemAt(e, e.cum[k], an), morph));
  pts[0] = nodeAt(e.a); pts[pts.length - 1] = nodeAt(e.b);
  return pts;
}

// A neighborhood's radius: Size × 70 m on the map, so it shrinks as you zoom out like the roads
// round it, but never smaller than a big junction circle.
const areaR = (size, k) => Math.max(11 * k, 70 * (size || 1));
// A neighborhood's name goes on whichever side (right, left, below, above) is furthest from its roads.
function areaLabelAt(id, x, y, gap, text, fs) {
  const angs = (G.incident.get(id) || []).map(i => {
    const e = G.edges[i], an = anchors(e), q = xy(e.a === id ? an[1] : an[an.length - 2]);
    return Math.atan2(q[1] - y, q[0] - x);
  });
  const sides = [[0, 'start'], [Math.PI, 'end'], [Math.PI / 2, 'middle'], [-Math.PI / 2, 'middle']];
  const away = (a) => Math.min(Math.PI, ...angs.map(b => Math.abs(((a - b) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI)));
  const [a, anchor] = sides.reduce((best, s) => away(s[0]) > away(best[0]) + 0.01 ? s : best);
  const tw = textWidth(text, fs), lx = x + Math.cos(a) * gap, ly = y + Math.sin(a) * (gap + fs * 0.3);
  const x0 = anchor === 'start' ? lx : anchor === 'end' ? lx - tw : lx - tw / 2;
  return { x: lx, y: ly, anchor, box: { x0, y0: ly - fs * 0.6, x1: x0 + tw, y1: ly + fs * 0.6 } };
}

const offAngle = (a, b) => {
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const st = angStep(), d = Math.abs(ang - Math.round(ang / st) * st);
  return dist(a, b) > 1 && d > 0.5 * Math.PI / 180;
};

const pathD = (pts) => 'M' + pts.map(p => fmt(p[0]) + ' ' + fmt(p[1])).join('L');

function render() {
  if (!G) return;
  const [W, H] = stageSize();
  const k = view.w / W;
  view.h = H * k;
  svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
  const editable = morph === 1 && !animating;

  // Grid (dots), coarsened when it would be too dense to see.
  let g = settings.grid;
  while (g / k < 10) g *= 5;
  const pat = $('gridPat');
  pat.setAttribute('width', g); pat.setAttribute('height', g);
  const dot = $('gridDot');
  dot.setAttribute('cx', g / 2); dot.setAttribute('cy', g / 2); dot.setAttribute('r', 1.1 * k);
  pat.setAttribute('x', -g / 2); pat.setAttribute('y', -g / 2);
  const gr = $('gridRect');
  gr.setAttribute('x', view.x); gr.setAttribute('y', view.y); gr.setAttribute('width', view.w); gr.setAttribute('height', view.h);
  gr.style.display = settings.snap && morph === 1 ? '' : 'none';

  // Ghost of real geography under the schematic.
  let ghost = '';
  if (settings.ghost && morph > 0) {
    for (const e of G.edges) ghost += `<path d="${pathD(e.coords)}" fill="none" stroke="var(--muted)" stroke-opacity=".35" stroke-width="${1.5 * k}"/>`;
  }
  $('gGhost').innerHTML = ghost;

  // Zoomed out past the dead-end level: what the public map leaves out is drawn faintly here.
  const lod = deadEnds(), coarse = settings.deadEnds != null && k > settings.deadEnds && morph === 1;
  const bunch = sideBunches(k, coarse ? lod : null);
  const faint = (dim) => dim ? ' opacity=".18"' : '';
  syncZoomUI(k, coarse);
  let lines = '', majorLines = '', hits = '', off = 0, offMarks = '', offStubs = 0;
  const stubTs = stubTargets();
  G.edges.forEach((e, i) => {
    const pts = edgePoints(e);
    const d = pathD(pts);
    const st = roadStyle(e);
    const w = lineWidth(e) * k;
    const isSel = selEdge === i;
    if (isSel) lines += `<path d="${d}" fill="none" stroke="var(--accent)" stroke-opacity=".35" stroke-width="${w + 8 * k}" stroke-linecap="round" stroke-linejoin="round"/>`;
    const stub = isStub(e) && !fullStub(e);
    // Dotted: goes nowhere (local roads, and stubs to junctions not picked yet). Dashed: a back road,
    // sketchy but maybe a way out. Private roads are red dashes.
    const plainLine = !stub && (!e.tip || e.tip === 'branch') && !isThrough(e) && !st.private;
    const back = plainLine && edgeTier(e) === BACK_ROAD, dots = stub || (plainLine && edgeTier(e) === DEAD_END);
    const dash = back ? ` stroke-dasharray="${w * 2.2} ${w * 1.5}"` : st.private ? ` stroke-dasharray="${Math.max(w * 2, 6 * k)} ${Math.max(w * 1.3, 4 * k)}"` : dots ? ` stroke-dasharray="0 ${Math.max(w * 2, 4 * k)}"` : '';
    const line = `<path d="${d}" fill="none" stroke="${st.private ? PRIVATE_COLOR : edgeColor(e)}" stroke-width="${st.private ? Math.max(w, 3 * k) : w}" stroke-linecap="${dots ? 'round' : e.tip || isThrough(e) || st.private || back ? 'butt' : 'round'}" stroke-linejoin="round"${dash}${faint((coarse && lod.edges.has(i)) || bunch.edges.has(i))}/>`;
    if (st.major) majorLines += line; else lines += line;
    if (morph === 1) {
      for (let j = 1; j < pts.length; j++) {
        if (!offAngle(pts[j - 1], pts[j])) continue;
        off++;
        if (settings.offAngle) offMarks += `<path d="${pathD([pts[j - 1], pts[j]])}" fill="none" stroke="var(--danger)" stroke-opacity=".45" stroke-width="${w + 6 * k}" stroke-linecap="round"/>`;
      }
    }
    if (settings.stubMarks && thinStub(e) && stubOff(stubLen(e), stubTs)) {
      offMarks += `<path d="${d}" fill="none" stroke="var(--warn, #e8a33d)" stroke-opacity=".55" stroke-width="${w + 7 * k}" stroke-linecap="round" stroke-linejoin="round"/>`;
      offStubs++;
    }
    hits += `<path class="hit" data-e="${i}" d="${d}" fill="none" stroke="transparent" stroke-width="${14 * k}" stroke-linecap="round" stroke-linejoin="round"/>`;
  });
  for (const b of bunch.list) lines += bunchBranch(b.at, b.dir, k).svg;
  $('gEdges').innerHTML = offMarks + lines + majorLines + (editable ? hits : '');
  $('stubOffN').textContent = settings.stubMarks ? `(${offStubs} to fix)` : '';

  let nodesSvg = '';
  const mode = settings.labelMode;
  const fs = (mode === 'both' ? 10 : 11.5) * k;
  const placed = [];   // label boxes (and node discs) already taken, in schematic units
  const stationLabels = [];
  // Dead ends joined into a closure are left with no roads: they're drawn as the closure.
  const joined = new Set(groups.filter(g => g.kind === 'closed').flatMap(g => g.nodes));
  for (const [id, n] of G.nodes) {
    if (joined.has(id) && !G.incident.get(id)?.length) continue;
    const mark = nodesSvg.length;
    drawNode(id, n);
    if ((coarse && lod.nodes.has(id)) || bunch.nodes.has(id)) nodesSvg = nodesSvg.slice(0, mark) + `<g opacity=".18">${nodesSvg.slice(mark)}</g>`;
  }
  function drawNode(id, n) {
    const [x, y] = nodeAt(id);
    const sel = selected.has(id);
    const p = pos.get(id);
    if (n.tip) {
      // Map exit: chevrons, like a road that runs off the map. Branch: a terminus bar.
      const e = G.edges[G.incident.get(id)[0]], [ux, uy] = tipDir(id);
      const col = edgeColor(e), w = lineWidth(e) * k;
      if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${12 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
      if (n.tip === 'exit') {
        nodesSvg += chevronSvg(x, y, ux, uy, chevrons(e, k), col);
      } else {
        const H = Math.max(w * 1.5, 6 * k);
        nodesSvg += `<path d="M${fmt(x - uy * H)} ${fmt(y + ux * H)}L${fmt(x + uy * H)} ${fmt(y - ux * H)}" stroke="${col}" stroke-width="${w}" stroke-linecap="round"/>`;
      }
      nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${10 * k}" fill="transparent"/>`;
      return;
    }
    if (n.area) {
      // Neighborhood: a big rounded marker with a few dots for its streets, and its name.
      const r = areaR(n.group.size, k);
      if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${r + 4 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
      nodesSvg += areaSvg(x, y, r, k, { stroke: sel ? 'var(--accent)' : 'var(--node-stroke)' }) +
        `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${r}" fill="transparent"/>`;
      placed.push({ x0: x - r, y0: y - r, x1: x + r, y1: y + r });
      const lb = areaLabelAt(id, x, y, r + 5 * k, n.group.label, 11 * k);
      stationLabels.push({ box: lb.box, svg: `<text x="${fmt(lb.x)}" y="${fmt(lb.y)}" dy="0.35em" text-anchor="${lb.anchor}" font-size="${11 * k}" font-weight="700" fill="var(--text)" stroke="var(--halo)" stroke-width="${3 * k}" paint-order="stroke" pointer-events="none">${esc(n.group.label)}</text>` });
      return;
    }
    if (n.closed && n.group.gap) {
      // Not connected: the line breaks, each side ending in a squiggle.
      const g = 10.5 * k;   // half the break, as on the public map (GAP_R)
      if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${g + 4 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
      nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${g}" fill="var(--bg)"/>`;
      for (const i of G.incident.get(id) || []) {
        const e = G.edges[i], pts = edgePoints(e), q = e.a === id ? pts[1] : pts[pts.length - 2];
        const L = Math.hypot(q[0] - x, q[1] - y) || 1, ux = (q[0] - x) / L, uy = (q[1] - y) / L, w = lineWidth(e) * k, H = Math.max(w * 1.5, 5 * k);
        // A squiggle across the line's end, as on the public map.
        const bx = x + ux * g, by = y + uy * g, A = H * 0.6;
        nodesSvg += `<path d="M${fmt(bx - uy * H)} ${fmt(by + ux * H)}Q${fmt(bx - uy * H / 2 + ux * A)} ${fmt(by + ux * H / 2 + uy * A)} ${fmt(bx)} ${fmt(by)}` +
          `Q${fmt(bx + uy * H / 2 - ux * A)} ${fmt(by - ux * H / 2 - uy * A)} ${fmt(bx + uy * H)} ${fmt(by - ux * H)}" fill="none" stroke="${edgeColor(e)}" stroke-width="${Math.max(w, 1.5 * k)}" stroke-linecap="round" pointer-events="none"/>`;
      }
      placed.push({ x0: x - g, y0: y - g, x1: x + g, y1: y + g });
      return;
    }
    if (n.closed) {
      // Road closed: a no-entry sign (red disc, white bar). Label above, or to the right of
      // a road that runs across.
      const ux = tipDir(id)[0], r = 7 * k, h = r * 0.62;
      if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${r + 4 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
      nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${r}" fill="#d93025" stroke="var(--node-fill)" stroke-width="${1.5 * k}"/>` +
        `<path d="M${fmt(x - h)} ${fmt(y)}L${fmt(x + h)} ${fmt(y)}" stroke="#fff" stroke-width="${2.6 * k}" pointer-events="none"/>`;
      placed.push({ x0: x - r, y0: y - r, x1: x + r, y1: y + r });
      if (n.group.label) {
        const cfs = 10 * k, text = n.group.label, above = Math.abs(ux) > 0.7;
        const tx = above ? x : x + r + 4 * k, ty = above ? y - r - 6 * k : y, tw = textWidth(text, cfs);
        stationLabels.push({ box: above ? { x0: tx - tw / 2, y0: ty - cfs * 0.6, x1: tx + tw / 2, y1: ty + cfs * 0.6 } : { x0: tx, y0: ty - cfs * 0.6, x1: tx + tw, y1: ty + cfs * 0.6 },
          svg: `<text x="${fmt(tx)}" y="${fmt(ty + cfs * 0.35)}" text-anchor="${above ? 'middle' : 'start'}" font-size="${cfs}" font-weight="600" fill="#d93025" stroke="var(--halo)" stroke-width="${2.5 * k}" paint-order="stroke" pointer-events="none">${esc(text)}</text>` });
      }
      return;
    }
    if (n.open && throughEdge(id)) {
      // Road continues off the map: chevrons past the end of the line.
      const e = throughEdge(id), [ux, uy] = tipDir(id), c = chevrons(e, k);
      if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${12 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
      nodesSvg += chevronSvg(x, y, ux, uy, c, edgeColor(e));
      nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${10 * k}" fill="transparent"/>`;
      return;
    }
    if (n.open || bareEnd(id)) {
      nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${(sel ? 4.5 : 2.5) * k}" fill="var(--node-fill)" stroke="${sel ? 'var(--accent)' : OPEN_COLOR}" stroke-width="${1.6 * k}"/>`;
      return;
    }
    if (plainNode(id)) {
      // No circle on the map: a small dot here, so it can still be selected and dragged.
      if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${8 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
      nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${2.5 * k}" fill="var(--node-fill)" stroke="var(--muted)" stroke-width="${1.2 * k}"/>`;
      return;
    }
    const r = (G.incident.get(id).some(i => edgeTier(G.edges[i]) === 1) ? 6.5 : 5.5) * k;
    if (sel) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${r + 4 * k}" fill="var(--accent)" fill-opacity=".3"/>`;
    nodesSvg += `<circle class="handle" data-n="${esc(id)}" cx="${fmt(x)}" cy="${fmt(y)}" r="${r}" fill="var(--node-fill)" stroke="${sel ? 'var(--accent)' : 'var(--node-stroke)'}" stroke-width="${2.5 * k}"/>`;
    if (p.pin && morph === 1) nodesSvg += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${2 * k}" fill="var(--node-stroke)" pointer-events="none"/>`;
    const rb = r * 0.6;
    placed.push({ x0: x - rb, y0: y - rb, x1: x + rb, y1: y + rb });
    if (mode === 'stations' || mode === 'both') {
      const text = shortName(n.name), tx = x + r + 4 * k;
      stationLabels.push({ box: { x0: tx, y0: y - fs * 0.6, x1: tx + textWidth(text, fs), y1: y + fs * 0.6 },
        svg: `<text x="${fmt(tx)}" y="${fmt(y + fs * 0.35)}" font-size="${fs}" fill="var(--text)" stroke="var(--halo)" stroke-width="${3 * k}" paint-order="stroke" pointer-events="none">${esc(text)}</text>` });
    }
  }
  $('gNodes').innerHTML = nodesSvg;
  // Several selected junctions: a shaded area round them that drags them all.
  let selSvg = '';
  if (editable && selected.size > 1) {
    const pts = [...selected].filter(id => G.nodes.has(id)).map(nodeAt), pad = 16 * k;
    const x0 = Math.min(...pts.map(q => q[0])) - pad, x1 = Math.max(...pts.map(q => q[0])) + pad;
    const y0 = Math.min(...pts.map(q => q[1])) - pad, y1 = Math.max(...pts.map(q => q[1])) + pad;
    selSvg = `<rect id="selBox" data-selbox="1" x="${fmt(x0)}" y="${fmt(y0)}" width="${fmt(x1 - x0)}" height="${fmt(y1 - y0)}" rx="${8 * k}" fill="var(--accent)" fill-opacity=".07" stroke="var(--accent)" stroke-opacity=".6" stroke-width="${1.2 * k}" stroke-dasharray="${5 * k} ${4 * k}"/>`;
  }
  $('gSel').innerHTML = selSvg;
  let labels = stationLabels.map(l => l.svg).join('');
  stationLabels.forEach(l => placed.push(l.box));
  const skip = { edges: new Set([...(coarse ? lod.edges : []), ...bunch.edges]), nodes: new Set([...(coarse ? lod.nodes : []), ...bunch.nodes]) };
  if ((mode === 'roads' || mode === 'both') && morph === 1) labels += roadLabels(k, placed, skip, bunch.list);
  $('gLabels').innerHTML = labels;
  $('gPlaces').innerHTML = placesSvg(k, (e) => { const i = G.edges.indexOf(e); return (coarse && lod.edges.has(i)) || bunch.edges.has(i); }, coarse);
  renderPlaces();

  let handles = '';
  if (editable) {
    G.edges.forEach((e, i) => {
      (bends.get(e.key) || []).forEach((b, j) => {
        const sel = selBend && selBend.key === e.key && selBend.i === j;
        const s = (sel ? 9 : 7) * k;
        handles += `<rect class="handle" data-b="${i}:${j}" x="${fmt(b.x - s / 2)}" y="${fmt(b.y - s / 2)}" width="${s}" height="${s}" rx="${1.5 * k}" fill="${sel ? 'var(--accent)' : 'var(--node-fill)'}" stroke="${sel ? 'var(--accent)' : roadStyle(e).color}" stroke-width="${1.8 * k}"/>`;
      });
    });
  }
  $('gHandles').innerHTML = handles;

  // Wrong-side junctions: red ring on the junction, red underlay on the culprit line.
  sideIssues = morph === 1 ? checkSides() : [];
  crossIssues = morph === 1 ? checkCrossings() : [];
  let bad = '';
  for (const v of sideIssues) {
    const [x, y] = nodeAt(v.id);
    for (const c of v.culprits) {
      const an = anchors(G.edges[c.ei]);
      const q = c.atA ? an[1] : an[an.length - 2];
      bad += `<path d="${pathD([[x, y], xy(q)])}" stroke="var(--danger)" stroke-opacity=".4" stroke-width="${16 * k}" stroke-linecap="round" fill="none"/>`;
    }
    bad += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${13 * k}" fill="none" stroke="var(--danger)" stroke-width="${3 * k}"/>`;
  }
  for (const c of crossIssues) {
    const [x, y] = c.at, r = 7 * k;
    bad += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${13 * k}" fill="var(--danger)" fill-opacity=".18" stroke="var(--danger)" stroke-width="${2.5 * k}"/>` +
      `<path d="M${fmt(x - r)} ${fmt(y - r)}L${fmt(x + r)} ${fmt(y + r)}M${fmt(x - r)} ${fmt(y + r)}L${fmt(x + r)} ${fmt(y - r)}" stroke="var(--danger)" stroke-width="${2.5 * k}"/>`;
  }
  $('gSides').innerHTML = bad;
  renderSides();
  renderOverlay();

  const realNodes = [...G.nodes.values()].filter(n => !n.open).length;
  $('sNodes').textContent = realNodes;
  $('sEdges').textContent = G.edges.length;
  $('sBends').textContent = G.edges.reduce((s, e) => s + (bends.get(e.key)?.length || 0), 0);
  $('sOff').textContent = morph === 1 ? off : '–';
  placePop();
}

const textWidth = (text, fs) => text.length * fs * 0.56;
const lineWidth = (e) => {
  const t = edgeTier(e), w = TIER_W[t - 1];
  return (isStub(e) && !fullStub(e)) || e.tip === 'branch' ? (t <= COLORED ? w * 0.6 : 1.8) : w;   // thin dashed stubs, and branches
};
// A junction left with just one line, everything else off it hidden (Pineridge Way at Highland Way),
// is really where that road ends: drawn like an open end, and its line like a stub. Not for colored roads.
function bareEnd(id) {
  const n = G.nodes.get(id), inc = G.incident.get(id);
  if (!n || n.open || n.tip || n.closed || n.area || inc?.length !== 1) return false;
  const e = G.edges[inc[0]];
  return !e.loop && !e.corridor && e.a !== e.b && (stretchTier(e) || roadStyle(e).tier) > COLORED;
}
const isStub = (e) => (e.open && !e.tip && !isThrough(e)) || (!e.open && (bareEnd(e.a) || bareEnd(e.b)));
const stubEnd = (e) => (e.open ? openEnd(e) : bareEnd(e.b) ? e.b : e.a);
// A local road's stub that carries the road on through a junction (Call of the Wild Rd past Pineridge Way)
// is drawn at the road's own weight, so the road doesn't get thinner partway along.
function fullStub(e) {
  if (!isStub(e) || edgeTier(e) !== DEAD_END) return false;
  const inner = stubEnd(e) === e.a ? e.b : e.a;
  return G.incident.get(inner).some(i => { const o = G.edges[i]; return o !== e && o.road === e.road && !isStub(o); });
}
const openEnd = (e) => (G.nodes.get(e.b).open && !G.nodes.get(e.b).tip ? e.b : e.a);
function isThrough(e) {
  if (!e.open || e.tip) return false;
  // Default: a highway or major road whose route carries on past the end (the node picker
  // says if it does; Hwy 17 stops at Hwy 1, Hwy 1 keeps going).
  return ends[openEnd(e)]?.through ?? (e.continues !== false && !!(e.corridor || e.refs.length || roadStyle(e).major));
}
// The edge of an open end node, if that road continues off the map.
function throughEdge(id) {
  const n = G.nodes.get(id);
  if (!n?.open || n.tip) return null;
  const e = G.edges[G.incident.get(id)?.[0]];
  return e && isThrough(e) ? e : null;
}
// ---------- junction circles ----------
// A junction where one road just carries on is drawn without a circle, as a plain point on the
// road: its drawn lines go just two ways, are all the same road, and none is a highway (e.g.
// its only side roads are hidden tails). Where the road changes name (Soquel San Jose Rd to
// Porter St) the circle stays: that's a place people know. The popup can show or hide it by hand.
function passThrough(id) {
  const inc = G.incident.get(id) || [];
  if (!inc.length) return false;
  const es = inc.map(i => G.edges[i]);
  const others = new Set(es.map(e => e.a === id ? e.b : e.a));
  // Where a road ends in its own loop (Amber Ridge Loop) it just carries on into the ring.
  const intoLoop = es.length === 2 && es.some(e => e.loop) && others.size === 2;
  if ((!intoLoop && (others.size !== 2 || others.has(id))) || es.some(e => edgeTier(e) === 1)) return false;
  return es.every(e => e.road && e.road === es[0].road);
}
function plainNode(id) {
  const n = G.nodes.get(id);
  if (!n || n.tip || n.open || n.closed || n.area) return false;
  return circles[id] === 'hide' || (circles[id] !== 'show' && passThrough(id));
}

// ---------- zoom levels ----------
// A zoom as people see it: how much of the map fits across a phone held upright.
const zoomText = (mpp) => { const km = mpp * 390 / 1000; return `${km < 10 ? km.toFixed(1) : Math.round(km)} km across a phone`; };
const ZMIN = 2, ZMAX = 200;
const zFromSlider = (v) => ZMIN * Math.pow(ZMAX / ZMIN, v / 100);
const zToSlider = (z) => Math.round(100 * Math.log(z / ZMIN) / Math.log(ZMAX / ZMIN));
function syncZoomUI(k, coarse) {
  const on = settings.deadEnds != null;
  $('tDeadEnds').checked = on;
  $('deadEndsZoom').disabled = !on;
  if (on && document.activeElement !== $('deadEndsZoom')) $('deadEndsZoom').value = zToSlider(settings.deadEnds);
  $('deadEndsText').textContent = on ? `past ${zoomText(settings.deadEnds)}` : '';
  $('zoomNow').textContent = `This view: ${zoomText(k)}${coarse ? ' (local roads faint)' : ''}`;
}

// Roads that don't go anywhere are left off the public map when it's zoomed out past
// settings.deadEnds (meters per screen pixel; null = always shown): open stubs, collapsed
// branches, connectors into a neighborhood, and minor roads whose far end has nothing but dead ends (a cul-de-sac with side
// streets, peeled back one leaf at a time until a junction still joins two other lines).
// Their junction circles go too, and so does the circle of a junction left joining only two
// lines once they're gone. Roads that continue off the map, exits and closures stay.
//
// Two passes: with back = false it finds the local roads only (what "Hide local roads" on the public
// map leaves off, and what makes a connector stretch local: back roads count as going somewhere, since
// they might be a way out); with back = true, also the back roads, for zooming out.
function deadEnds(back = true) {
  if (back) deadEnds(false);   // sets e.deadEnd
  const edges = new Set(), nodes = new Set();
  const hand = edgeHand;
  G.edges.forEach((e, i) => {
    // A loop that comes back to the junction it left goes nowhere either.
    if (hand(e) === DEAD_END || (back && hand(e) === BACK_ROAD) || (!hand(e) && (e.tip === 'branch' || e.a === e.b || isStub(e)))) edges.add(i);
    // Zoomed out, a connector straight into a neighborhood goes too: the public map draws the
    // neighborhood with one line to each road its roads in lead to instead.
    else if (back && (stretchTier(e) || roadStyle(e).tier) === CONNECTOR && (G.nodes.get(e.a)?.area || G.nodes.get(e.b)?.area)) edges.add(i);
  });
  const live = (id) => G.incident.get(id).filter(i => !edges.has(i));
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, n] of G.nodes) {
      if (n.tip || n.open || n.closed || n.area) continue;
      const l = live(id);
      if (l.length !== 1) continue;
      const e = G.edges[l[0]];
      // An open end's stub goes with the junction it hangs off, whatever its road's tier (Aldercroft
      // Heights Rd past Old Gold Mine Rd, made a local road for just that stretch).
      if (isStub(e) && !e.corridor && !stretchTier(e)) { edges.add(l[0]); changed = true; continue; }
      if (e.corridor || e.tip || (stretchTier(e) || roadStyle(e).tier) <= COLORED || hand(e) === CONNECTOR || (!back && hand(e) === BACK_ROAD) || isThrough(e)) continue;
      edges.add(l[0]); changed = true;
    }
  }
  for (const [id, n] of G.nodes) {
    const inc = G.incident.get(id), l = live(id);
    // A road closure's sign goes with its roads: if they're all left off, so is the sign.
    if (n.tip || n.open || n.closed) { if (!l.length) nodes.add(id); continue; }
    if (n.area) continue;
    // A highway interchange whose side roads are all left off (Santa Cruz Ridge Rd at Hwy 17) is just
    // a point on the highway when zoomed out.
    const sideLeft = l.some(i => !G.edges[i].corridor);
    // A junction left joining two lines loses its circle only where one road carries on through it;
    // where the road changes (East Zayante Rd to Upper Zayante Rd) the circle stays, as in plainNode.
    const sameRoad = l.length < 2 || l.every(i => G.edges[i].road && G.edges[i].road === G.edges[l[0]].road);
    if (!l.length || (l.length < inc.length && (n.stations.length ? !sideLeft : l.length <= 2 && sameRoad))) nodes.add(id);
  }
  if (!back) G.edges.forEach((e, i) => e.deadEnd = edges.has(i));
  return { edges, nodes };
}

// ---------- places ----------
// Shops, schools and the like: { id, name, icon, type, osm?, lat, lon, key, t, side, hidden?, corner?, lod? }. Each sits on a
// line (key) at fraction t of its real road, on one side of it (side 1 or -1: the side a left turn
// goes to, travelling the way t grows). lat/lon is the place itself (from OpenStreetMap, or the spot
// on the road for one placed by hand). A hidden one isn't drawn on the public map but stays in its
// data with its spot (drawn faint and dashed here). A corner one sits at the junction at its line's
// end (t 0 or 1) and comes out of the junction itself (see cornerSpot). One with lod 1 is left off the
// public map when zoomed out (drawn faint here then).
// Which side of line e at t point p is on (real geometry; see above).
function realSide(e, t, p) {
  const a = realAt(e, Math.max(0, t - 0.002)), b = realAt(e, Math.min(1, t + 0.002)), q = realAt(e, t);
  return (b[0] - a[0]) * (p[1] - q[1]) - (b[1] - a[1]) * (p[0] - q[0]) >= 0 ? 1 : -1;
}
// The line a place goes on: one of the road its address names, if it's near, else the nearest.
function snapReal(p, street) {
  let best = null, named = null;
  for (const e of G.edges) {
    const r = realProject(e, p);
    if (!best || r.d < best.d) best = { e, ...r };
    if (street && (e.road === street || e.roads?.includes(street)) && r.d < 400 && (!named || r.d < named.d)) named = { e, ...r };
  }
  return named || best;
}
// Where a place is drawn: its spot on the line, and the unit normal toward its side.
function placeGeom(pl, byKey) {
  const e = byKey.get(pl.key);
  if (!e) return null;
  const an = drawAnchors(e);
  const ptOf = (e, an = drawAnchors(e)) => (t) => (morph === 1 ? schemAt(e, t, an) : lerp(realAt(e, t), schemAt(e, t, an), morph));
  const pt = ptOf(e, an);
  if (!pl.corner) return { e, ...placeSpot(pt, pl.t, pl.side) };
  const end = pl.t < 0.5 ? 0 : 1, j = end ? e.b : e.a;
  const lines = (G.incident.get(j) || []).map(i => G.edges[i]).filter(x => x !== e);
  // r 0: the tick starts at the junction's center; placesSvg moves it out past the dot.
  return { e, lines, corner: true, ...cornerSpot(pt(end), awayFrom(pt, end), lines.map(x => awayFrom(ptOf(x), x.a === j ? 0 : 1)), placeSpot(pt, end, pl.side).n, 0) };
}
const placeBadges = new Map();   // id -> badge center, as last drawn (for the popup)
function addPlace(o) {
  const p = proj(o.lat, o.lon), s = snapReal(p, o.street);
  if (!s) return;
  pushHistory();
  const id = o.osm || `p${Date.now().toString(36)}`;
  places.push({ id, name: o.name, icon: o.icon, type: o.type, ...(o.osm ? { osm: o.osm } : {}), lat: o.lat, lon: o.lon, key: s.e.key, t: +s.t.toFixed(5), side: realSide(s.e, s.t, p) });
  selectPlace(id, true);
  markDirty();
}
function selectPlace(id, center = false) {
  selPlace = id; selected.clear(); selEdge = null; selBend = null;
  render();
  const b = placeBadges.get(id);
  if (center && b) { view.x = b[0] - view.w / 2; view.y = b[1] - view.h / 2; render(); saveView(); }
  renderSel(); renderPlaces();
}
// The nearest line to a schematic point (within tol), and which side of it the point is.
function schemSnap(p, tol) {
  let best = null;
  for (const e of G.edges) {
    const r = schemProject(e, p, drawAnchors(e));
    if (r.d < tol && (!best || r.d < best.d)) best = { e, t: r.t, d: r.d };
  }
  if (!best) return null;
  const an = drawAnchors(best.e), a = schemAt(best.e, Math.max(0, best.t - 0.01), an), b = schemAt(best.e, Math.min(1, best.t + 0.01), an), q = schemAt(best.e, best.t, an);
  best.side = (b[0] - a[0]) * (p[1] - q[1]) - (b[1] - a[1]) * (p[0] - q[0]) >= 0 ? 1 : -1;
  return best;
}
function placeByHand(p) {
  const s = schemSnap(p, 20 * upp());
  if (!s) { flashHint('Click on a road'); return; }
  setPlacingHand(false);
  pushHistory();
  const [lat, lon] = unproj(realAt(s.e, s.t)).map(v => +v.toFixed(6));
  const id = `p${Date.now().toString(36)}`;
  places.push({ id, name: 'New place', icon: '📍', type: 'Place', lat, lon, key: s.e.key, t: +s.t.toFixed(5), side: s.side });
  selectPlace(id);
  markDirty();
  $('plName')?.select();
}
function setPlacingHand(on) {
  placingHand = on;
  $('btnPlaceHand').classList.toggle('on', on);
  $('btnPlaceHand').textContent = on ? 'Click a road… (Esc cancels)' : 'Place by hand';
}
function placesSvg(k, faintEdge, coarse) {
  let out = '';
  const byKey = new Map(G.edges.map((e, i) => [e.key, e]));
  placeBadges.clear();
  for (const pl of places) {
    const g = placeGeom(pl, byKey);
    if (!g) continue;
    if (g.corner) g.at = [g.at[0] + g.n[0] * 6 * k, g.at[1] + g.n[1] * 6 * k];   // past the junction's dot
    const { r, c: [bx, by] } = g.corner ? cornerBadge(g, 6 * k, Math.max(lineWidth(g.e), ...g.lines.map(lineWidth)), k) : placeBadge(g, lineWidth(g.e), k), on = selPlace === pl.id;
    placeBadges.set(pl.id, [bx, by]);
    const fs = 10 * k, gap = r + 4 * k, side = Math.abs(g.n[0]) >= 0.5, [glyph, color] = placeIcon(pl.icon);
    const tx = side ? bx + Math.sign(g.n[0]) * gap : bx, ty = side ? by : by + Math.sign(g.n[1] || 1) * (gap + fs * 0.4);
    out += `<g${faintEdge(g.e) || (coarse && pl.lod) ? ' opacity=".18"' : pl.hidden ? ' opacity=".5"' : ''}>` +
      `<path d="${pathD([g.at, [bx - g.n[0] * r, by - g.n[1] * r]])}" stroke="var(--node-stroke)" stroke-width="${1.5 * k}"/>` +
      (on ? `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${r + 4 * k}" fill="var(--accent)" fill-opacity=".3"/>` : '') +
      // The public map's badge (hidden: a dashed outline round it).
      `<circle class="handle" data-place="${esc(pl.id)}" cx="${fmt(bx)}" cy="${fmt(by)}" r="${r}" fill="${color}" stroke="${on ? 'var(--accent)' : pl.hidden ? 'var(--node-stroke)' : 'var(--canvas)'}" stroke-width="${1.5 * k}"${pl.hidden ? ` stroke-dasharray="${2.5 * k} ${2 * k}"` : ''}/>` +
      `<g pointer-events="none">${glyphSvg(glyph, bx, by, r * 1.25)}</g>` +
      `<text x="${fmt(tx)}" y="${fmt(ty)}" dy="0.35em" text-anchor="${side ? (g.n[0] > 0 ? 'start' : 'end') : 'middle'}" font-size="${fs}" font-weight="600" fill="var(--text)" stroke="var(--halo)" stroke-width="${2.5 * k}" paint-order="stroke" pointer-events="none">${esc(pl.name)}</text></g>`;
  }
  return out;
}
// The sidebar: search results, and the places on this map.
let placesKey = null;
function renderPlaces(force) {
  const byKey = new Map(G.edges.map(e => [e.key, e]));
  const key = JSON.stringify([places.map(pl => [pl.id, pl.name, pl.icon, pl.key, !!pl.hidden]), selPlace]);
  if (key === placesKey && !force) return;
  placesKey = key;
  $('placeList').innerHTML = places.map(pl => {
    const e = byKey.get(pl.key);
    return `<div class="plRow${selPlace === pl.id ? ' on' : ''}" data-pl="${esc(pl.id)}"><span class="ic">${badgeHtml(pl.icon, 16)}</span><span class="nm2">${esc(pl.name)}</span>` +
      `<span class="at">${pl.hidden ? 'hidden · ' : ''}${e ? esc(roadText(e.road) || '') : '⚠ not on a drawn road'}</span></div>`;
  }).join('');
}
function renderPlaceResults() {
  const q = $('placeQ').value.trim().toLowerCase(), el = $('placeResults');
  if (!q) { el.innerHTML = ''; return; }
  const words = q.split(/\s+/);
  // Words match the start of a word in the name or the type ("school" finds every school).
  const all = osmPlaces.filter(o => { const n = `${o.name} ${placeKind(o.kind)[1]}`.toLowerCase().split(/[\s.,'’()-]+/); return words.every(w => n.some(x => x.startsWith(w))); });
  const hits = all.slice(0, 150);
  // Nearest drawn road for each, so places off this map can be told apart.
  const scored = hits.map(o => { const s = snapReal(proj(o.lat, o.lon), o.street); return { o, d: s ? s.d : Infinity }; })
    .sort((a, b) => (a.d > 400) - (b.d > 400) || a.o.name.localeCompare(b.o.name));
  el.innerHTML = scored.length ? scored.map(({ o, d }, i) => {
    const [icon, type] = placeKind(o.kind), had = places.some(pl => pl.id === o.osm);
    return `<div class="plRow" data-osm="${i}"><span class="ic">${badgeHtml(icon, 16)}</span><span class="nm2">${esc(o.name)}</span>` +
      `<span class="at">${had ? 'added' : d > 400 ? `${(d / 1000).toFixed(1)} km off` : esc(type)}</span></div>`;
  }).join('') + (all.length > hits.length ? `<div class="help">${all.length - hits.length} more; type more to narrow it down</div>` : '') : `<div class="help">${osmPlaces.length ? 'Nothing by that name' : 'No OpenStreetMap places loaded (node scripts/fetch-places.mjs)'}</div>`;
  el.querySelectorAll('[data-osm]').forEach(row => row.onclick = () => {
    const o = scored[+row.dataset.osm].o, had = places.find(pl => pl.id === o.osm);
    if (had) return selectPlace(had.id, true);
    const [icon, type] = placeKind(o.kind);
    addPlace({ name: o.name, icon, type, osm: o.osm, lat: o.lat, lon: o.lon, street: o.street });
    renderPlaceResults();
  });
}

// Side roads bunched together, as the public map draws them: dead ends and collapsed branches off one
// road whose junctions are closer than BUNCH_PX on screen become one branch each side, BUNCH_LEN
// pixels long, with all their names at its end. Here the side roads and
// the other junctions are drawn faintly, so they can still be edited. skip: what's left off already.
function sideBunches(k, skip) {
  const out = { list: [], edges: new Set(), nodes: new Set() };
  if (morph !== 1) return out;
  const gone = (i) => !!skip?.edges.has(i);
  const other = (i, id) => (G.edges[i].a === id ? G.edges[i].b : G.edges[i].a);
  const stop = (id) => { const n = G.nodes.get(id); return !!(n.tip || n.open || n.closed || n.area); };
  const leafEnd = (id) => { const n = G.nodes.get(id); return G.incident.get(id).length === 1 && ((n.open && !throughEdge(id)) || n.tip === 'branch' || bareEnd(id)); };
  // Junctions with side roads (leaves: line e, by index, to tip t) and the road carrying on past them.
  const live = new Map();
  G.edges.forEach((e, i) => {
    if (e.a === e.b || gone(i)) return;
    const t = [e.a, e.b].find(leafEnd), j = t && other(i, t);
    if (!t || stop(j)) return;
    if (!live.has(j)) live.set(j, { leaves: [] });
    live.get(j).leaves.push({ e: i, t });
  });
  for (const [j, v] of live) {
    v.carriers = G.incident.get(j).filter(i => !v.leaves.some(l => l.e === i));
    if (v.carriers.length !== 2 || v.carriers.some(gone)) live.delete(j);
  }
  const { bunches, plain } = bunchSideRoads(live, {
    pos: nodeAt, other, stop,
    ptsFrom: (i, id) => { const p = edgePoints(G.edges[i]); return G.edges[i].a === id ? p : p.slice().reverse(); },
    next: (id, c) => G.incident.get(id).filter(i => i !== c && !gone(i)),
  }, BUNCH_PX * k);
  for (const b of bunches) {
    const p = nodeAt(b.j);
    const names = [...new Set(b.leaves.flatMap(l => {
      const n = G.nodes.get(l.t), road = G.edges[l.e].road;
      return n.tip === 'branch' ? (n.group.label || '').split(/\s*,\s*/).filter(Boolean).map(shortName) : !road || /^\(.*\)$/.test(road) ? [] : [roadText(road)];
    }))];
    out.list.push({ j: b.j, at: p, dir: b.dir, tip: bunchBranch(p, b.dir, k).tip, names });
    for (const l of b.leaves) { out.edges.add(l.e); out.nodes.add(l.t); }
  }
  for (const id of plain) out.nodes.add(id);
  return out;
}

// Two chevrons past the end of a line: sizes in schematic units for zoom factor k.
function chevrons(e, k) { return chevronSize(lineWidth(e), k); }
const roadText = (road) => shortName(roadPrefs[road]?.label || road);

// Unit direction a tip node's line arrives in.
function tipDir(id) {
  const e = G.edges[G.incident.get(id)[0]], an = anchors(e);
  const tip = nodeAt(id), prev = morph === 1 ? xy(e.b === id ? an[an.length - 2] : an[1]) : nodeAt(e.a === id ? e.b : e.a);
  const L = dist(tip, prev) || 1;
  return [(tip[0] - prev[0]) / L, (tip[1] - prev[1]) / L];
}

// Text just past the end of a line (open-end stubs, map exits, collapsed branches). Several
// lines stack. Returns '' when it would overlap something already placed.
// id: a tip node, or { tip, dir } for a branch drawn without one (side roads bunched together).
function tipLabel(id, lines, fs, k, placed, attrs) {
  const free = typeof id === 'object', dir = free ? id.dir : tipDir(id), tip = free ? id.tip : nodeAt(id);
  const tw = Math.max(...lines.map(l => textWidth(Array.isArray(l) ? l[0] : l, fs)));
  const n = free ? { tip: 'branch' } : G.nodes.get(id), te = !free && (throughEdge(id) || (n.tip === 'exit' && G.edges[G.incident.get(id)[0]]));
  const gap = te ? chevrons(te, k).extent + 5 * k : (n.tip ? 8 : 5) * k;
  return tipText(tip, dir, gap, lines, fs, tw, placed, `${attrs} stroke="var(--halo)" stroke-width="${2.5 * k}" paint-order="stroke" pointer-events="none"`);
}

// Road names along the lines. Major roads first, in bigger colored type, on each edge's
// longest straight run; the same name isn't repeated within ~300px. Open-end stubs get a
// small label just past their tip, saying where the road goes.
function roadLabels(k, placed, skip, bunches = []) {
  let out = '';
  const gone = (e) => skip?.edges.has(G.edges.indexOf(e));
  // Straight runs: consecutive segments of the same road that continue in the same
  // direction through a junction are labeled as one, so a road broken up by many
  // junctions still has room for its name.
  const segs = [];
  G.edges.forEach((e) => {
    if (!e.road || ((e.open && !e.tip) || isStub(e)) && !fullStub(e) || e.loop || gone(e) || namedAtBranch(e)) return;
    const an = anchors(e);
    for (let j = 1; j < an.length; j++) {
      const a = xy(an[j - 1]), b = xy(an[j]);
      if (dist(a, b) > 1e-6) segs.push({ e, a, b, ang: (Math.atan2(b[1] - a[1], b[0] - a[0]) + 2 * Math.PI) % Math.PI });
    }
  });
  const parent = segs.map((_, i) => i);
  const find = (i) => parent[i] === i ? i : (parent[i] = find(parent[i]));
  const ptKey = (p) => `${Math.round(p[0])},${Math.round(p[1])}`;
  const at = new Map();
  segs.forEach((sg, i) => [sg.a, sg.b].forEach(p => {
    const key = sg.e.road + '|' + ptKey(p);
    if (!at.has(key)) at.set(key, []);
    at.get(key).push(i);
  }));
  for (const list of at.values()) {
    for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
      const d = Math.abs(segs[list[x]].ang - segs[list[y]].ang);
      if (Math.min(d, Math.PI - d) < 0.02) parent[find(list[x])] = find(list[y]);
    }
  }
  const runs = new Map();
  segs.forEach((sg, i) => {
    const r = find(i);
    if (!runs.has(r)) runs.set(r, { e: sg.e, ux: Math.cos(sg.ang), uy: Math.sin(sg.ang), o: sg.a, lo: Infinity, hi: -Infinity });
    const run = runs.get(r);
    for (const p of [sg.a, sg.b]) {
      const t = (p[0] - run.o[0]) * run.ux + (p[1] - run.o[1]) * run.uy;
      run.lo = Math.min(run.lo, t); run.hi = Math.max(run.hi, t);
    }
  });
  const cands = [...runs.values()].map(r => ({
    e: r.e, major: roadStyle(r.e).major, len: r.hi - r.lo,
    a: [r.o[0] + r.ux * r.lo, r.o[1] + r.uy * r.lo], b: [r.o[0] + r.ux * r.hi, r.o[1] + r.uy * r.hi],
  }));
  cands.sort((u, v) => (v.major - u.major) || (v.len - u.len));
  const byName = new Map();
  for (const c of cands) {
    const fs = (c.major ? 13 : 10.5) * k;
    if (/^\(.*\)$/.test(c.e.road)) continue;   // placeholders like "(unclassified)"
    const text = roadText(c.e.road);
    const tw = textWidth(text, fs);
    if (c.len < tw + 30 * k) continue;
    const mid = lerp(c.a, c.b, 0.5);
    if ((byName.get(c.e.road) || []).some(q => dist(q, mid) < 300 * k)) continue;
    let ang = Math.atan2(c.b[1] - c.a[1], c.b[0] - c.a[0]);
    if (ang > Math.PI / 2 + 1e-6) ang -= Math.PI;
    if (ang <= -Math.PI / 2 + 1e-6) ang += Math.PI;
    const nx = -Math.sin(ang), ny = Math.cos(ang);   // "down" in the text's own frame
    const lw = lineWidth(c.e) * k;
    const off = lw / 2 + 2.5 * k + fs * 0.5;
    const cos = Math.abs(Math.cos(ang)), sin = Math.abs(Math.sin(ang));
    const hw = (tw * cos + fs * sin) / 2, hh = (tw * sin + fs * cos) / 2;
    let spot = null;
    for (const side of [-1, 1]) {
      const cx = mid[0] + nx * off * side, cy = mid[1] + ny * off * side;
      const box = { x0: cx - hw, y0: cy - hh, x1: cx + hw, y1: cy + hh };
      if (!overlaps(box, placed)) { spot = { cx, cy, box }; break; }
    }
    if (!spot) continue;
    placed.push(spot.box);
    if (!byName.has(c.e.road)) byName.set(c.e.road, []);
    byName.get(c.e.road).push(mid);
    // Solid lines (connectors and up) are named in their own color; dashed and dotted ones in gray.
    const fill = c.major || edgeTier(c.e) < BACK_ROAD ? edgeColor(c.e) : 'var(--muted)';
    out += `<text transform="translate(${fmt(spot.cx)} ${fmt(spot.cy)}) rotate(${(ang * 180 / Math.PI).toFixed(1)})" text-anchor="middle" dy="0.35em" font-size="${fs}"${c.major ? ' font-weight="600"' : ''} fill="${fill}" stroke="var(--halo)" stroke-width="${3 * k}" paint-order="stroke" pointer-events="none">${esc(text)}</text>`;
  }
  // Exits and branches first: their labels say where the line goes, so they matter most.
  for (const n of G.nodes.values()) {
    if (!n.tip || skip?.nodes.has(n.id)) continue;
    if (n.tip === 'exit') {
      // Like a road that runs off the map: its name, then where it goes.
      const e = G.edges[G.incident.get(n.id)[0]], name = !e || /^\(.*\)$/.test(e.road || '(') ? null : roadText(e.road);
      const lines = [...(name ? [name] : []), ...(n.group.label ? [[n.group.label, 'font-weight="400" font-size="' + 9.5 * k + '" fill="var(--muted)"']] : [])];
      if (lines.length) out += tipLabel(n.id, lines, 11 * k, k, placed, `font-weight="600" fill="${e ? edgeColor(e) : 'var(--text)'}"`);
      continue;
    }
    const lines = n.group.label.split(/\s*,\s*/).filter(Boolean).map(shortName);
    out += tipLabel(n.id, lines, 9.5 * k, k, placed, 'font-style="italic" fill="var(--muted)"');
  }
  for (const b of bunches) {
    // A long list is cut short: the rest are found by zooming in.
    const lines = b.names.length > 6 ? [...b.names.slice(0, 5), `+ ${b.names.length - 5} more`] : b.names;
    if (lines.length) out += tipLabel({ tip: b.tip, dir: b.dir }, lines, 9.5 * k, k, placed, 'font-style="italic" fill="var(--muted)"');
  }
  for (const e of G.edges) {
    if (!e.open || e.tip || !isThrough(e)) continue;
    const end = openEnd(e), dest = ends[end]?.label;
    const name = /^\(.*\)$/.test(e.road || '(') ? null : roadText(e.road);
    const lines = [...(name ? [name] : []), ...(dest ? [[dest, 'font-weight="400" font-size="' + 9.5 * k + '" fill="var(--muted)"']] : [])];
    if (lines.length) out += tipLabel(end, lines, 11 * k, k, placed, `font-weight="600" fill="${edgeColor(e)}"`);
  }
  for (const e of G.edges) {
    if (!isStub(e) || !e.road || /^\(.*\)$/.test(e.road) || gone(e)) continue;
    if (fullStub(e) && byName.has(e.road)) continue;   // part of its road's line, already named along it
    out += tipLabel(stubEnd(e), [roadText(e.road)], 9.5 * k, k, placed, 'font-style="italic" fill="var(--muted)"');
  }
  return out;
}

let sidesKey = null;
function renderSides() {
  const el = $('sides');
  const key = morph !== 1 ? 'morph' : sideIssues.map(v => v.id + ':' + v.culprits.map(c => c.ei).join(',')).join('|') + '#' + crossIssues.map(c => c.key).join('|');
  if (key === sidesKey) return;
  sidesKey = key;
  if (morph !== 1) { $('btnFixSides').hidden = true; el.innerHTML = '<span class="help">Checked in the schematic view</span>'; return; }
  $('btnFixSides').hidden = !sideIssues.length;
  if (!sideIssues.length && !crossIssues.length) { el.innerHTML = '<span class="ok">✓ Every road is on the same side as on the real map</span>'; return; }
  const roadName = (ei) => esc(shortName(G.edges[ei].road || 'unnamed road'));
  el.innerHTML = sideIssues.map((v, i) => `<div class="issue" data-s="${i}"><b>${sideMessage(v)}</b><div class="at">at ${esc(G.nodes.get(v.id).name)}</div></div>`).join('') +
    crossIssues.map((c, i) => `<div class="issue" data-x="${i}"><b>${roadName(c.a)} crosses ${roadName(c.b)}</b><div class="at">they don't cross on the real map</div></div>`).join('');
  el.querySelectorAll('.issue').forEach(d => d.onclick = () => {
    let at;
    if (d.dataset.s !== undefined) {
      const v = sideIssues[Number(d.dataset.s)];
      if (!v) return;
      selected = new Set([v.id]); selEdge = null; selBend = null;
      at = nodeAt(v.id);
    } else {
      const c = crossIssues[Number(d.dataset.x)];
      if (!c) return;
      selected.clear(); selEdge = c.a; selBend = null;
      at = c.at;
    }
    const [x, y] = at, [W, H] = stageSize(), k = upp();
    view.x = x - (W * k) / 2; view.y = y - (H * k) / 2;
    render(); renderSel(); saveView();
  });
}

function shortName(name) {
  return String(name || '').replace(/\b(Road|Rd)\b/g, 'Rd').replace(/\bAvenue\b/g, 'Ave').replace(/\bStreet\b/g, 'St').replace(/\bDrive\b/g, 'Dr');
}

// Overlay: snap guides, selection box, and the linked real <-> schematic marker.
let overlay = { guides: [], box: null, marker: null };
function renderOverlay() {
  const k = upp();
  let s = '';
  for (const r of overlay.ring?.rs || []) {
    const on = r === overlay.ring.on;
    s += `<circle cx="${fmt(overlay.ring.o[0])}" cy="${fmt(overlay.ring.o[1])}" r="${fmt(r)}" fill="none" stroke="var(--accent)" stroke-opacity="${on ? '.8' : '.3'}" stroke-width="${(on ? 1.5 : 1) * k}" stroke-dasharray="${4 * k} ${3 * k}"/>`;
  }
  for (const [a, b] of overlay.guides) s += `<line x1="${fmt(a[0])}" y1="${fmt(a[1])}" x2="${fmt(b[0])}" y2="${fmt(b[1])}" stroke="var(--accent)" stroke-width="${1 * k}" stroke-dasharray="${4 * k} ${3 * k}"/>`;
  if (overlay.box) {
    const [a, b] = overlay.box;
    s += `<rect x="${Math.min(a[0], b[0])}" y="${Math.min(a[1], b[1])}" width="${Math.abs(a[0] - b[0])}" height="${Math.abs(a[1] - b[1])}" fill="var(--accent)" fill-opacity=".08" stroke="var(--accent)" stroke-width="${k}"/>`;
  }
  if (overlay.marker) {
    const [x, y] = overlay.marker;
    s += `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${11 * k}" fill="#1a73e8" fill-opacity=".18"/><circle cx="${fmt(x)}" cy="${fmt(y)}" r="${5 * k}" fill="#1a73e8" stroke="#fff" stroke-width="${2 * k}"/>`;
  }
  $('gOverlay').innerHTML = s;
}

function fit() {
  const pts = [...G.nodes.keys()].map(nodeAt);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const [W, H] = stageSize();
  const pad = 0.08;
  const w = Math.max(x1 - x0, ((y1 - y0) * W) / H, 500) * (1 + 2 * pad);
  view.w = w;
  view.x = (x0 + x1) / 2 - w / 2;
  view.y = (y0 + y1) / 2 - (w * H / W) / 2;
  render();
  saveView();
}

// ---------- selection panel ----------
function renderSel() {
  const el = $('selInfo');
  const shellBtn = (id) => shell ? `<button id="selPicker" title="Switch to the node picker at this node">Show in node picker</button>` : '';
  const pl = !selected.size && selEdge === null && places.find(x => x.id === selPlace);
  if (pl) {
    const e = G.edges.find(x => x.key === pl.key);
    el.innerHTML = `<div class="nm">Place</div>
      <div class="meta">${e ? `On ${esc(roadText(e.road) || 'an unnamed road')}` : '⚠ Its road isn\'t drawn any more.'} · ${pl.osm ? `from <a href="https://www.openstreetmap.org/${esc(pl.osm)}" target="_blank" rel="noopener">OpenStreetMap</a>` : 'placed by hand'}. Drag it along the road, or onto another one.</div>
      <div class="field">Name</div>
      <input type="text" id="plName" value="${esc(pl.name)}">
      <div class="field">Icon and type</div>
      <div class="row" style="gap:6px;flex-wrap:nowrap"><button id="plIcon" class="iconBtn" title="${esc(ICONS[iconName(pl.icon)][0])}: click to change" aria-expanded="false">${badgeHtml(pl.icon, 20)}</button><input type="text" id="plType" value="${esc(pl.type)}" placeholder="e.g. Grocery store"></div>
      <div id="plIcons" class="iconGrid" hidden>${Object.entries(ICONS).map(([name, [label]]) =>
        `<button data-icon="${name}" title="${esc(label)}"${iconName(pl.icon) === name ? ' class="on"' : ''}>${badgeHtml(name, 22)}</button>`).join('')}</div>
      <label class="row" style="gap:6px" title="Kept in the map's data with its spot, but not drawn on the public map or found by its search"><input type="checkbox" id="plHidden"${pl.hidden ? ' checked' : ''}>Hidden: not shown on the public map</label>
      <label class="row" style="gap:6px" title="Left off the public map when it's zoomed out, like the roads and junctions there"><input type="checkbox" id="plLod"${pl.lod ? ' checked' : ''}>Only when zoomed in</label>
      <label class="row" style="gap:6px" title="Like a corner store: drawn coming out of the junction at the nearer end of its road, between the roads on its side"><input type="checkbox" id="plCorner"${pl.corner ? ' checked' : ''}>At the junction</label>
      <div class="row"><button id="plFlip" title="Put it on the other side of the road">Other side</button>${pl.osm ? '<button id="plSnap" title="Put it back on the road nearest the real place">Back to its nearest road</button>' : ''}<button id="plRemove">Remove</button></div>`;
    const edit = (f) => (ev) => {
      const v = ev.target.value.trim();
      if (!v || v === pl[f]) return;
      pushHistory(); pl[f] = v; markDirty(); render(); renderPlaces();
    };
    $('plName').onchange = edit('name'); $('plType').onchange = edit('type');
    // The icon: picked from the public map's (a grid of them, opened by the button).
    $('plIcon').onclick = () => { const g = $('plIcons'); g.hidden = !g.hidden; $('plIcon').setAttribute('aria-expanded', !g.hidden); };
    $('plIcons').onclick = (ev) => {
      const name = ev.target.closest('[data-icon]')?.dataset.icon;
      if (!name || name === pl.icon) return;
      pushHistory(); pl.icon = name; markDirty(); render(); renderPlaces(); renderSel();
    };
    $('plFlip').onclick = () => { pushHistory(); pl.side = -pl.side; markDirty(); render(); placePop(); };
    $('plLod').onchange = (ev) => { pushHistory(); if (ev.target.checked) pl.lod = 1; else delete pl.lod; markDirty(); render(); };
    $('plCorner').onchange = (ev) => {
      pushHistory();
      if (ev.target.checked) { pl.corner = true; pl.t = pl.t < 0.5 ? 0 : 1; } else delete pl.corner;
      if (!pl.osm) [pl.lat, pl.lon] = unproj(realAt(G.edges.find(x => x.key === pl.key), pl.t)).map(v => +v.toFixed(6));
      markDirty(); render(); placePop();
    };
    $('plHidden').onchange = (ev) => { pushHistory(); if (ev.target.checked) pl.hidden = true; else delete pl.hidden; markDirty(); render(); renderPlaces(); };
    if ($('plSnap')) $('plSnap').onclick = () => {
      const p = proj(pl.lat, pl.lon), s = snapReal(p, osmPlaces.find(o => o.osm === pl.osm)?.street);
      pushHistory(); Object.assign(pl, { key: s.e.key, t: pl.corner ? (s.t < 0.5 ? 0 : 1) : +s.t.toFixed(5), side: realSide(s.e, s.t, p) }); markDirty(); render(); renderSel();
    };
    $('plRemove').onclick = () => { pushHistory(); places = places.filter(x => x !== pl); selPlace = null; markDirty(); render(); renderSel(); renderPlaceResults(); };
    placePop();
    return;
  }
  if (selected.size === 1 && G.nodes.get([...selected][0])?.area) {
    const n = G.nodes.get([...selected][0]), g = n.group;
    const ways = (G.incident.get(n.id) || []).map(i => G.edges[i]);
    const inRoads = [...new Set(ways.map(e => e.road).filter(r => r && !/^\(.*\)$/.test(r)))];
    el.innerHTML = `<div class="nm">Neighborhood</div>
      <div class="meta">${g.nodes.length + n.auto.length} junctions drawn as one. The roads in and out are drawn; the ones inside are only listed. To add junctions, Shift-click them with this selected.</div>
      <div class="field">Name</div>
      <input type="text" id="selLabel" value="${esc(g.label)}" placeholder="e.g. Redwood Estates">
      <label>Size <input type="range" id="selAreaSize" min="1" max="10" step="0.5" value="${g.size || 1}"> <span id="selAreaSizeV">${g.size || 1}×</span></label>
      <div class="field">Roads in and out</div>
      <div class="meta">${esc([...new Set(ways.map(e => roadText(e.road)).filter(Boolean))].join(', ') || '—')}</div>
      ${inRoads.length > 1 ? `<div class="field">Zoomed out, its line in is drawn along</div>
        <select id="selAreaMain" title="When its roads in are left off, the public map draws one line instead, along this road">
          <option value="">the road nearest the middle</option>
          ${inRoads.map(r => `<option value="${esc(r)}"${g.main === r ? ' selected' : ''}>${esc(roadText(r))}</option>`).join('')}
        </select>` : ''}
      <div class="field">Roads in it (${n.roads.length})</div>
      <div class="meta">${esc(n.roads.map(shortName).join(', ') || '—')}</div>
      <div class="row"><button id="selSubMap" class="primary" title="Lay out its streets as a map of their own, opened from the neighborhood on the public map">Edit its own map</button></div>
      ${n.auto.length || g.out?.length ? `<div class="field">Junctions inside it, added automatically</div>
        ${n.auto.map(x => `<div class="row tailrow"><span>${esc(shortName(derived.nodes.find(d => d.id === x)?.name || x))}</span><button class="small" data-out="${esc(x)}">Leave out</button></div>`).join('')}
        ${(g.out || []).map(x => `<div class="row tailrow"><span style="color:var(--muted)">${esc(shortName(derived.nodes.find(d => d.id === x)?.name || x))} (left out)</span><button class="small" data-in="${esc(x)}">Put back</button></div>`).join('')}` : ''}
      <div class="row"><button id="selExpand" title="Draw all its junctions and roads again">Expand</button></div>`;
    $('selSubMap').onclick = async () => { await flush(); location.href = `?area=${encodeURIComponent(g.id)}`; };
    // A junction picked inside the neighborhood joins it; these take one out, or put it back.
    el.querySelectorAll('[data-out], [data-in]').forEach(b => b.onclick = () => {
      const s0 = stateObj(), sg = s0.groups.find(x => x.id === g.id), x = b.dataset.out || b.dataset.in;
      sg.out = b.dataset.out ? [...new Set([...(sg.out || []), x])] : (sg.out || []).filter(y => y !== x);
      if (!sg.out.length) delete sg.out;
      pushHistory(); applyStateKeepSel(s0); markDirty();
    });
    $('selLabel').onchange = (ev) => {
      const s0 = stateObj();
      s0.groups.find(x => x.id === g.id).label = ev.target.value.trim() || g.label;
      pushHistory(); applyStateKeepSel(s0); markDirty();
    };
    $('selExpand').onclick = () => expandGroup(g.id);
    if ($('selAreaMain')) $('selAreaMain').onchange = (ev) => {
      const s0 = stateObj(), sg = s0.groups.find(x => x.id === g.id);
      if (ev.target.value) sg.main = ev.target.value; else delete sg.main;
      pushHistory(); applyStateKeepSel(s0); markDirty();
    };
    // Resizing doesn't change the graph, so it edits the group in place.
    $('selAreaSize').onpointerdown = () => pushHistory();
    $('selAreaSize').oninput = (ev) => {
      g.size = Number(ev.target.value);
      if (g.size === 1) delete g.size;
      $('selAreaSizeV').textContent = `${g.size || 1}×`;
      render();
    };
    $('selAreaSize').onchange = () => markDirty();
  } else if (selected.size === 1 && G.nodes.get([...selected][0])?.closed) {
    const g = G.nodes.get([...selected][0]).group;
    el.innerHTML = `<div class="nm">${g.gap ? 'Not connected' : 'Road closed'}</div>
      <div class="meta">The road doesn't go through here; ${g.gap ? 'drawn as a break in its line.' : 'drawn as one junction with a no-through sign.'}</div>
      <div class="row"><label style="flex:1">Drawn as</label><select id="selGapKind">
        <option value=""${g.gap ? '' : ' selected'}>Road closed sign</option><option value="1"${g.gap ? ' selected' : ''}>Not connected (a break)</option></select></div>
      <div class="field">Label</div>
      <input type="text" id="selLabel" value="${esc(g.label)}" placeholder="${g.gap ? 'optional' : 'e.g. Bridge out'}">
      <div class="row"><button id="selExpand" title="Go back to two separate dead ends">Remove closure</button></div>`;
    $('selLabel').onchange = (ev) => {
      const s0 = stateObj();
      s0.groups.find(x => x.id === g.id).label = ev.target.value.trim();
      pushHistory(); applyStateKeepSel(s0); markDirty();
    };
    $('selGapKind').onchange = (ev) => {
      const s0 = stateObj(), x = s0.groups.find(q => q.id === g.id);
      if (ev.target.value) { x.gap = true; if (x.label === 'Road closed') x.label = ''; } else { delete x.gap; if (!x.label) x.label = 'Road closed'; }
      pushHistory(); applyStateKeepSel(s0); markDirty(); renderSel();
    };
    $('selExpand').onclick = () => expandGroup(g.id);
  } else if (selected.size === 1 && G.nodes.get([...selected][0])?.group?.id === 'to') {
    const n = G.nodes.get([...selected][0]);
    el.innerHTML = `<div class="nm">Way out: ${esc(n.group.label)}</div>
      <div class="meta">A road out of ${esc(areaGroup.label)}, ending in an arrow. It's named after the road it leads to on the main map.</div>`;
  } else if (selected.size === 1 && G.nodes.get([...selected][0])?.tip) {
    const id = [...selected][0], n = G.nodes.get(id), g = n.group;
    const hiddenNames = g.nodes.map(x => derived.nodes.find(d => d.id === x)?.name).filter(Boolean);
    el.innerHTML = `<div class="nm">${g.kind === 'exit' ? 'Map exit' : 'Collapsed branch'}</div>
      <div class="meta">${g.kind === 'exit' ? 'Roads into this part of the map stop here, drawn like roads that run off the map (chevrons, the road name and the label).' : 'This cluster is drawn as one stub.'} Hidden: ${esc(hiddenNames.map(shortName).join(', ') || '—')}</div>
      <div class="field">${g.kind === 'exit' ? 'Arrow label' : 'Road names (comma-separated, one per line on the map)'}</div>
      <input type="text" id="selLabel" value="${esc(g.label)}">
      <div class="row"><button id="selExpand">Expand</button></div>`;
    $('selLabel').onchange = (ev) => {
      const s0 = stateObj();
      s0.groups.find(x => x.id === g.id).label = ev.target.value.trim() || g.label;
      pushHistory(); applyStateKeepSel(s0); markDirty();
    };
    $('selExpand').onclick = () => expandGroup(g.id);
  } else if (selected.size === 1) {
    const id = [...selected][0], n = G.nodes.get(id), p = pos.get(id);
    const st = n.stations.map(s => s.corridor).join(', ');
    const te = throughEdge(id);
    // The nearest other dead end, if it's close enough to be the same road interrupted.
    let near = null;
    if (n.open) for (const [oid, o] of G.nodes) {
      if (oid === id || !o.open || o.tip) continue;
      const d = dist(o.geo, n.geo);
      if (d < 300 && (!near || d < near.d)) near = { id: oid, d, road: G.edges[G.incident.get(oid)[0]].road || 'unnamed' };
    }
    // The nearest other dead end of the same road, which may once have joined up with this one.
    let twin = null;
    const ownRoad = deadEnd(id) && G.edges[G.incident.get(id)[0]].road;
    if (ownRoad) for (const [oid, o] of G.nodes) {
      if (oid === id || !deadEnd(oid) || G.edges[G.incident.get(oid)[0]].road !== ownRoad) continue;
      const d = dist(o.geo, n.geo);
      if (d < 5000 && (!twin || d < twin.d)) twin = { id: oid, d };
    }
    const tails = n.open ? [] : (G.incident.get(id) || []).map(i => G.edges[i]).filter(e => e.open && !e.tip);
    el.innerHTML = `<div class="nm">${te ? esc(roadText(te.road) || 'Open end') + ' (end of the map)' : esc(n.name)}</div>
      <div class="meta">${te ? 'This road keeps going after the map stops; it ends in chevrons.' : n.open ? 'Open end — the road continues to a junction that isn\'t a node yet' : `${n.deg} line${n.deg === 1 ? '' : 's'}${st ? ' · station on ' + esc(st) : ''}`}</div>
      <div class="row">
        <label><input type="checkbox" id="selPin" ${p.pin ? 'checked' : ''}> Pinned</label>
        <button class="small" id="selGeo">Move to real position</button>
      </div>
      ${near ? `<div class="row"><button id="selJoin" title="Join these dead ends into one junction with a no-through sign (e.g. a washed-out bridge)">Road closed between here and the ${esc(shortName(near.road))} end ${Math.round(near.d)} m away</button></div>` : ''}
      ${twin ? `<div class="row"><button id="selGap" title="Draw the two ends of this road as one line with a break in it: it once went through but doesn't any more">Not connected to the other ${esc(shortName(ownRoad))} end ${twin.d < 1000 ? Math.round(twin.d) + ' m' : (twin.d / 1000).toFixed(1) + ' km'} away</button></div>` : ''}
      ${n.open ? `<div class="row"><button id="selTail" title="Don't draw this stub (e.g. a side street that's only here because of a junction you picked)">Hide this tail</button></div>
        <div class="row"><label title="The road keeps going after the map stops (e.g. Hwy 1): drawn solid with chevrons and its name"><input type="checkbox" id="selThrough" ${throughEdge(id) ? 'checked' : ''}> Road continues off the map</label></div>
        ${throughEdge(id) ? `<div class="field">Where it goes (optional)</div><input type="text" id="selDest" placeholder="e.g. to Santa Cruz" value="${esc(ends[id]?.label || '')}">` : ''}` : ''}
      ${n.open || n.closed ? '' : `<div class="row"><label style="flex:1">Circle</label><select id="selCircle">
        <option value=""${circles[id] ? '' : ' selected'}>Automatic (${passThrough(id) ? 'hidden: one road carries on' : 'shown'})</option>
        <option value="show"${circles[id] === 'show' ? ' selected' : ''}>Show</option>
        <option value="hide"${circles[id] === 'hide' ? ' selected' : ''}>Hide (a plain point on the road)</option></select></div>`}
      ${tails.length ? `<div class="field">Tails (roads that stop just past here)</div>` + tails.map(t => `<div class="row tailrow"><span>${esc(shortName(t.road || 'Unnamed road'))}${throughEdge(openEnd(t)) ? ' »' : ''}</span><button class="small" data-tail="${esc(openEnd(t))}">Hide</button></div>`).join('') : ''}
      ${n.open ? '' : `<div class="row"><button id="selExit" title="Hide this node; roads into it end in an arrow (e.g. &quot;to Hwy 1&quot;)">Make it a map exit</button>${shellBtn()}</div>`}`;
    $('selPin').onchange = (ev) => { pushHistory(); p.pin = ev.target.checked; markDirty(); render(); };
    $('selGeo').onclick = () => { pushHistory(); [p.x, p.y] = n.geo; p.pin = false; markDirty(); render(); };
    if (!n.open) $('selExit').onclick = () => collapse('exit', [id]);
    $('selCircle')?.addEventListener('change', (ev) => {
      pushHistory();
      if (ev.target.value) circles[id] = ev.target.value; else delete circles[id];
      markDirty(); render(); renderSel();
    });
    if (near) $('selJoin').onclick = () => joinClosed([id, near.id]);
    if (twin) $('selGap').onclick = () => joinClosed([id, twin.id], true);
    el.querySelectorAll('[data-tail]').forEach(b => b.onclick = () => { hideTail(b.dataset.tail); selected = new Set([id]); render(); renderSel(); });
    if (n.open) {
      const setEnd = (patch) => {
        pushHistory();
        const v = { ...ends[id], ...patch };
        if (!v.label) delete v.label;
        ends[id] = v;
        markDirty(); render(); renderSel();
      };
      $('selThrough').onchange = (ev) => setEnd({ through: ev.target.checked });
      $('selTail').onclick = () => hideTail(id);
      if ($('selDest')) $('selDest').onchange = (ev) => setEnd({ label: ev.target.value.trim() });
    }
  } else if (selected.size > 1) {
    // Plain junctions only: a neighborhood (or other collapsed part) can't go inside another one.
    const ids = [...selected].filter(id => !G.nodes.get(id).open && !G.nodes.get(id).group);
    const opens = [...selected].filter(deadEnd);
    const areas = [...selected].map(id => G.nodes.get(id)).filter(n => n.area);
    el.innerHTML = `<div class="nm">${selected.size} nodes</div><div class="meta">Drag the shaded area (or any of them) to move them all. Arrow keys nudge by one grid step.</div>
      <div class="row"><button id="selPinAll">Pin</button><button id="selUnpinAll">Unpin</button></div>
      ${opens.length >= 2 && opens.length === selected.size ? `<div class="row"><button id="selJoin" title="Join these dead ends into one junction with a no-through sign (e.g. a washed-out bridge)">Join as a road closure</button>
        <button id="selGap" title="Draw these ends as one road with a break in it: it once went through but doesn't any more">Join as not connected</button></div>` : ''}
      ${areas.length === 1 && ids.length ? `<div class="row"><button id="selAddArea" title="Draw these junctions as part of the neighborhood too">Add ${ids.length} junction${ids.length === 1 ? '' : 's'} to ${esc(areas[0].group.label)}</button></div>` : ''}
      ${ids.length && !areas.length ? `<div class="row"><button id="selBranch" title="Draw these nodes and their roads as one labeled stub off the main road">Collapse into branch</button>
        <button id="selExits" title="Hide these nodes; every road into them ends in an arrow">Collapse into map exit</button></div>
        <div class="row"><button id="selArea" title="Draw these junctions as one neighborhood: the roads in and out are drawn, the ones inside are listed">Collapse into neighborhood</button></div>` : ''}`;
    const setPin = (v) => { pushHistory(); selected.forEach(id => pos.get(id).pin = v); markDirty(); render(); };
    $('selPinAll').onclick = () => setPin(true);
    $('selUnpinAll').onclick = () => setPin(false);
    if ($('selJoin')) $('selJoin').onclick = () => joinClosed(opens);
    if ($('selGap')) $('selGap').onclick = () => joinClosed(opens, true);
    if ($('selAddArea')) $('selAddArea').onclick = () => addToArea(areas[0], ids);
    if (ids.length && !areas.length) {
      $('selBranch').onclick = () => collapse('branch', ids);
      $('selExits').onclick = () => collapse('exit', ids);
      $('selArea').onclick = () => makeArea(ids);
    }
  } else if (selEdge !== null) {
    const e = G.edges[selEdge], list = bends.get(e.key) || [];
    const nm = (id) => esc(G.nodes.get(id).tip ? G.nodes.get(id).group.label : G.nodes.get(id).name);
    const chord = dist(e.coords[0], e.coords[e.coords.length - 1]);
    const rs = G.roads.get(e.road);
    const others = e.roads.filter(r => r && r !== e.road);
    // Lines it could be drawn as part of: those meeting it at either end, then the other majors.
    const joinable = e.ownRoad ? [] : [...new Set([
      ...[e.a, e.b].flatMap(id => (G.incident.get(id) || []).map(i => G.edges[i].road)),
      ...[...roadStyles].filter(([, st]) => st.major).map(([n]) => n),
    ])].filter(r => r && r !== e.road && !roadPrefs[r]?.joinTo);
    const roadCtl = e.road ? `
      <div class="field">Tier, for all of ${esc(roadText(e.road))}${rs?.len ? ` (${(rs.len / 1000).toFixed(1)} km)` : ''}</div>
      <select id="selTier"><option value="">Automatic: ${autoTierText(e)}</option>${TIERS.map(([id, t], i) => `<option value="${id}"${handTier(e.road) === i + 1 ? ' selected' : ''}>${i + 1} · ${t}</option>`).join('')}</select>
      <div class="field">Tier, for just this stretch</div>
      <select id="selStretchTier"><option value="">Same as the road</option>${TIERS.map(([id, t], i) => `<option value="${id}"${stretchTier(e) === i + 1 ? ' selected' : ''}>${i + 1} · ${t}</option>`).join('')}</select>
      <label title="Drawn as a red dashed line; the public map says it isn't open to the public"><input type="checkbox" id="selPrivate"${roadPrefs[e.road]?.private ? ' checked' : ''}> Private road (not open to the public)</label>
      <div class="field">Label on the map</div>
      <input type="text" id="selRoadLabel" placeholder="${esc(shortName(e.road))}" value="${esc(roadPrefs[e.road]?.label || '')}">
      ${e.ownRoad ? `<div class="field">${e.stretch ? `This stretch of ${esc(roadText(e.ownRoad))} is` : `${esc(roadText(e.ownRoad))} is`} drawn as part of this line</div>
      <div class="row"><button id="selUnjoin">Draw ${e.stretch ? 'this stretch' : esc(roadText(e.ownRoad))} as ${e.stretch ? esc(roadText(e.ownRoad)) : 'its own line'}</button></div>`
      : joinable.length ? `<div class="field">Draw as part of another line</div>
      <select id="selJoinTo"><option value="">— its own line —</option>${joinable.map(r => `<option value="${esc(r)}">${esc(roadText(r))}</option>`).join('')}</select>
      <label><input type="radio" name="joinScope" value="stretch" checked> Just this stretch</label>
      <label><input type="radio" name="joinScope" value="road"> All of ${esc(roadText(e.road))}${rs ? ` (${rs.count} line${rs.count === 1 ? '' : 's'})` : ''}</label>` : ''}` : '';
    const branch = e.tip ? null : branchFrom(selEdge);
    el.innerHTML = `<div class="nm">${esc(e.road || 'Unnamed road')}</div>
      <div class="meta">${others.length ? `also ${esc(others.join(', '))}<br>` : ''}${nm(e.a)} → ${nm(e.b)}<br>${(e.len / 1000).toFixed(2)} km of road, ${(chord / 1000).toFixed(2)} km straight-line · ${list.length} bend${list.length === 1 ? '' : 's'}</div>
      ${e.loop ? `<div class="field">Loop: the road comes back to this junction</div>
      <div class="row"><label>Draw as <select id="selLoopPlain"><option value="">a ring</option><option value="1"${loopOf(e).plain ? ' selected' : ''}>a road</option></select></label>
      <label>${loopOf(e).plain ? 'Direction' : 'Side'} <select id="selLoopDir">${LOOP_DIRS.map((n, i) => `<option value="${i * 45}"${loopOf(e).dir === i * 45 ? ' selected' : ''}>${n}</option>`).join('')}</select></label></div>
      <label>${loopOf(e).plain ? 'Length' : 'Size'} <input type="range" id="selLoopR" min="30" max="600" step="10" value="${loopOf(e).r}"></label>`
      : `<div class="row"><button id="selApex">Add bend at sharpest turn</button>${list.length ? '<button id="selClear">Remove bends</button>' : ''}</div>
      ${list.length ? `<label title="Draw each bend as a round curve instead of a corner. Two bends close together make a horseshoe."><input type="checkbox" id="selCurve"${curves[e.key] ? ' checked' : ''}> Round the bends</label>` : ''}`}
      ${e.open && !e.tip ? '<div class="row"><button id="selTail" title="Don\'t draw this stub (e.g. a side street that\'s only here because of a junction you picked)">Hide this tail</button></div>' : ''}
      ${branch?.nodes.length ? `<div class="row"><button id="selBranchSel" title="Select the nodes beyond this line that aren't on a major road">Select the branch beyond here (${branch.nodes.length})</button></div>` : ''}${roadCtl}`;
    if (e.road) {
      const setPref = (patch) => {
        pushHistory();
        roadPrefs[e.road] = { ...(roadPrefs[e.road] || {}), ...patch };
        if (roadPrefs[e.road].label === '') delete roadPrefs[e.road].label;
        computeRoadStyles(); updateMiniColors(); markDirty(); render(); renderSel();
      };
      $('selTier').onchange = (ev) => setTier(e.road, ev.target.value || null);
      $('selStretchTier').onchange = (ev) => {
        pushHistory();
        if (ev.target.value) stretchTiers[e.key] = ev.target.value; else delete stretchTiers[e.key];
        computeRoadStyles(); markDirty(); render(); renderSel();
      };
      $('selPrivate').onchange = (ev) => {
        pushHistory();
        const p = { ...(roadPrefs[e.road] || {}) };
        if (ev.target.checked) p.private = true; else delete p.private;
        if (Object.keys(p).length) roadPrefs[e.road] = p; else delete roadPrefs[e.road];
        computeRoadStyles(); markDirty(); render(); renderSel();
      };
      $('selRoadLabel').onchange = (ev) => setPref({ label: ev.target.value.trim() });
      // A stretch includes its twin when a divided road is two lines between the same junctions.
      const twins = G.edges.filter(x => (x.ownRoad || x.road) === (e.ownRoad || e.road) &&
        ((x.a === e.a && x.b === e.b) || (x.a === e.b && x.b === e.a))).map(x => x.key);
      const setJoin = (road, to, stretch) => {
        pushHistory();
        const ei = selEdge, key = G.edges[ei].key;
        if (stretch) for (const k of twins) { if (to) lineOf[k] = to; else delete lineOf[k]; }
        else {
          roadPrefs[road] = { ...(roadPrefs[road] || {}) };
          if (to) roadPrefs[road].joinTo = to; else delete roadPrefs[road].joinTo;
        }
        applyState(JSON.parse(JSON.stringify(stateObj())));
        const i = G.edges.findIndex(x => x.key === key);
        selEdge = i < 0 ? null : i;
        markDirty(); render(); renderSel();
      };
      $('selJoinTo')?.addEventListener('change', (ev) =>
        setJoin(e.road, ev.target.value, el.querySelector('input[name=joinScope]:checked')?.value === 'stretch'));
      $('selUnjoin')?.addEventListener('click', () => setJoin(e.ownRoad, '', e.stretch));
    }
    if (e.open && !e.tip) $('selTail').onclick = () => hideTail(openEnd(e));
    if (branch?.nodes.length) $('selBranchSel').onclick = () => {
      selected = new Set(branch.nodes); selEdge = null; pendingVia = e.key;
      render(); renderSel();
    };
    if (e.loop) {
      const setLoop = (patch, hist = true) => {
        if (hist) pushHistory();
        loops[e.key] = { ...loopOf(e), ...(loops[e.key] || {}), ...patch };
        markDirty(); render();
      };
      $('selLoopDir').onchange = (ev) => { setLoop({ dir: Number(ev.target.value) }); renderSel(); };
      $('selLoopPlain').onchange = (ev) => { setLoop({ plain: ev.target.value ? true : undefined }); renderSel(); };
      $('selLoopR').onpointerdown = () => pushHistory();
      $('selLoopR').oninput = (ev) => setLoop({ r: Number(ev.target.value) }, false);
    }
    if ($('selCurve')) $('selCurve').onchange = (ev) => {
      pushHistory();
      // Pin the bends so Straighten doesn't pull the curve back onto 45° corners.
      if (ev.target.checked) { curves[e.key] = 1; list.forEach(b => b.pin = true); } else delete curves[e.key];
      markDirty(); render(); renderSel();
    };
    if ($('selApex')) $('selApex').onclick = () => {
      pushHistory();
      const an = anchors(e);
      let bi = 0, bd = -1;
      for (let i = 0; i < an.length - 1; i++) { const ap = apex(e, an[i].t, an[i + 1].t); if (ap.dev > bd) { bd = ap.dev; bi = i; } }
      if (!bendAtApex(e, bi)) { history.pop(); flashHint('This road is already close to straight'); return; }
      markDirty(); render(); renderSel();
    };
    if (list.length) $('selClear').onclick = () => { pushHistory(); bends.delete(e.key); selBend = null; markDirty(); render(); renderSel(); };
  } else {
    el.innerHTML = '<span class="help">Nothing selected. Click a line to change its road (major, color, label), or a node to pin it or make it a map exit.</span>';
  }
  $('selPicker')?.addEventListener('click', () => shell.show('nodes', { node: [...selected][0] }));
  placePop();
}

// The popup sits beside the selection (right of it, or left if there's no room) and
// follows it as the view pans and zooms. It's hidden while nodes are being dragged.
// After dragging something, its popup stays closed until it's clicked or something else is selected.
let popAfterDrag = false;
let popHold = false;   // a slider in the popup is being dragged
const selKey = () => JSON.stringify([[...selected].sort(), selEdge, selBend]);
function placePop() {
  if (popAfterDrag && popAfterDrag !== selKey()) popAfterDrag = false;
  const pop = $('pop');
  const has = selected.size > 0 || selEdge !== null || (selPlace !== null && placeBadges.has(selPlace));
  pop.hidden = !has || morph !== 1 || popAfterDrag;
  if (pop.hidden) return;
  pop.classList.toggle('dragging', !!(drag && drag.moved && (drag.type === 'nodes' || drag.type === 'bend' || drag.type === 'place')));
  // Hold still while one of its sliders is dragged: moving would slide the slider out from under the pointer.
  if (popHold) return;
  let x0, y0, x1, y1;
  if (!selected.size && selEdge === null) {
    const [x, y] = placeBadges.get(selPlace), r = 12 * upp();
    [x0, y0, x1, y1] = [x - r, y - r, x + r, y + r];
  } else if (selected.size) {
    // A neighborhood's popup goes beside its circle, not over it (where it would catch the mouse).
    const pts = [...selected].filter(id => G.nodes.has(id)).flatMap(id => {
      const [x, y] = nodeAt(id), n = G.nodes.get(id), r = n.area ? areaR(n.group.size, upp()) : 0;
      return [[x - r, y - r], [x + r, y + r]];
    });
    if (!pts.length) { pop.hidden = true; return; }
    x0 = Math.min(...pts.map(p => p[0])); x1 = Math.max(...pts.map(p => p[0]));
    y0 = Math.min(...pts.map(p => p[1])); y1 = Math.max(...pts.map(p => p[1]));
  } else {
    const e = G.edges[selEdge];
    const b = selBend ? bends.get(selBend.key)?.[selBend.i] : null;
    const at = b ? xy(b) : selAt && schemProject(e, selAt).d < 40 * upp() ? selAt : schemAt(e, 0.5);
    [x0, y0] = at; [x1, y1] = at;
  }
  const [W, H] = stageSize(), k = upp(), gap = 18;
  const sx0 = (x0 - view.x) / k, sx1 = (x1 - view.x) / k, sy = ((y0 + y1) / 2 - view.y) / k;
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = sx1 + gap;
  if (left + pw > W - 8) left = sx0 - gap - pw;
  left = Math.max(8, Math.min(W - pw - 8, left));
  const top = Math.max(8, Math.min(H - ph - 8, sy - 24));
  pop.style.left = `${left}px`; pop.style.top = `${top}px`;
}
$('pop').addEventListener('pointerdown', (ev) => {
  if (ev.target.type !== 'range') return;
  popHold = true;
  addEventListener('pointerup', () => { popHold = false; }, { once: true });
  addEventListener('pointercancel', () => { popHold = false; }, { once: true });
});
$('popClose').onclick = () => { selected.clear(); selEdge = null; selBend = null; selPlace = null; render(); renderSel(); renderPlaces(); };

// ---------- collapsing ----------
let pendingVia = null;   // the line a "Select the branch beyond here" started from

const isMajorEdge = (e) => !!e.corridor || roadStyle(e).major;
const onMajor = (id) => G.incident.get(id).some(ei => isMajorEdge(G.edges[ei]));

// The side-road cluster a line belongs to: the nodes reachable from it without touching
// a major road. If one end of the line is on a major road, that's where the cluster hangs
// off and it isn't included.
function branchFrom(ei) {
  const e = G.edges[ei];
  if (e.open || isMajorEdge(e)) return null;
  const ends = [e.a, e.b].filter(id => !onMajor(id));
  if (!ends.length) return { nodes: [] };
  const A = ends.length === 1 ? (ends[0] === e.a ? e.b : e.a) : null;
  const S = new Set(ends), queue = [...ends];
  while (queue.length) {
    const u = queue.pop();
    for (const j of G.incident.get(u)) {
      const f = G.edges[j], v = f.a === u ? f.b : f.a, n = G.nodes.get(v);
      if (v === A || S.has(v) || n.open || n.tip || onMajor(v)) continue;
      S.add(v); queue.push(v);
    }
  }
  return { nodes: [...S], A };
}

// Default labels: an exit is named after the most important road inside it, a branch
// lists its roads in the order you meet them.
function defaultLabel(kind, ids, via) {
  const S = new Set(ids), score = new Map(), order = [];
  const seen = new Set();
  const edgesIn = G.edges.map((e, i) => i).filter(i => S.has(G.edges[i].a) || S.has(G.edges[i].b));
  if (via) edgesIn.sort((i, j) => (G.edges[j].key === via) - (G.edges[i].key === via));
  for (const i of edgesIn) {
    const e = G.edges[i];
    if (!e.road || /^\(.*\)$/.test(e.road)) continue;
    const w = e.corridor ? 3 : roadStyle(e).major ? 2 : 1;
    score.set(e.road, (score.get(e.road) || 0) + w);
    if (!seen.has(e.road)) { seen.add(e.road); order.push(e.road); }
  }
  if (kind === 'exit') {
    const top = [...score].sort((u, v) => v[1] - u[1])[0];
    return 'to ' + (top ? roadText(top[0]) : shortName(G.nodes.get(ids[0]).name));
  }
  // A branch's own roads, not the main road it hangs off.
  const main = new Set(G.edges.filter(e => isMajorEdge(e)).map(e => e.road));
  return order.filter(r => !main.has(r)).map(roadText).join(', ') || roadText(order[0] || '');
}

function applyStateKeepSel(st) {
  const sel = [...selected];
  applyState(st);
  selected = new Set(sel.filter(id => G.nodes.has(id)));
  render(); renderSel();
}

// A group id no other draft is likely to pick too (drafts are merged by id): g + 6 random digits.
// Older groups have small numbers (g35); a neighborhood's own map is saved under its group's id.
function newGroupId() {
  for (;;) {
    const id = 'g' + (100000 + Math.floor(Math.random() * 900000));
    if (!groups.some(g => g.id === id)) return id;
  }
}
function collapse(kind, ids) {
  if (animating) return;
  let via = kind === 'branch' ? pendingVia : null;
  if (kind === 'branch' && !via) {
    // Hang the branch off the line that joins it to a major road (the shortest such line).
    const S = new Set(ids);
    const cands = G.edges.filter(e => S.has(e.a) !== S.has(e.b) && !G.nodes.get(S.has(e.a) ? e.b : e.a).open);
    cands.sort((u, v) => (onMajor(S.has(v.a) ? v.b : v.a) - onMajor(S.has(u.a) ? u.b : u.a)) || (u.len - v.len));
    via = cands[0]?.key || null;
  }
  pushHistory();
  const st = stateObj();
  const old = new Map([...pos].map(([k, v]) => [k, { ...v }]));
  const oldBends = new Map([...bends].map(([k, v]) => [k, v.map(b => ({ ...b }))]));
  const id = newGroupId();
  st.groups.push({ id, kind, label: defaultLabel(kind, ids, via), nodes: ids, ...(via ? { via } : {}) });
  applyState(st);
  // Each new tip points the way its line used to leave the outside node, at stub length.
  const L = stubLength() * (kind === 'exit' ? 1.2 : 1);
  let tips = 0;
  for (const n of G.nodes.values()) {
    if (n.group?.id !== id) continue;
    tips++;
    const e = G.edges[G.incident.get(n.id)[0]], out = e.a === n.id ? e.b : e.a;
    const O = pos.get(out), list = oldBends.get(e.key) || [];
    const toward = list.length ? (e.a === out ? list[0] : list[list.length - 1]) : old.get(n.inside);
    const ang = Math.round(Math.atan2(toward.y - O.y, toward.x - O.x) / OCT) * OCT;
    bends.delete(e.key);
    pos.set(n.id, { x: O.x + Math.cos(ang) * L, y: O.y + Math.sin(ang) * L, pin: false });
  }
  pendingVia = null;
  selected = new Set([...G.nodes.values()].filter(n => n.group?.id === id).map(n => n.id).slice(0, 1));
  selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
  flashHint(tips ? `Collapsed ${ids.length} node${ids.length === 1 ? '' : 's'} into ${kind === 'exit' ? `${tips} arrow${tips === 1 ? '' : 's'}` : 'a branch'}` : 'Nothing left connects to these nodes');
}

// Junctions drawn as one neighborhood, where they were (the middle of them).
function makeArea(ids) {
  if (animating) return;
  const at = ids.map(id => nodeAt(id));
  pushHistory();
  const st = stateObj();
  const gid = newGroupId();
  st.groups.push({ id: gid, kind: 'area', label: 'Neighborhood', nodes: ids });
  applyState(st);
  const nid = `x:${gid}`;
  if (G.nodes.has(nid)) {
    pos.set(nid, { x: at.reduce((s, p) => s + p[0], 0) / at.length, y: at.reduce((s, p) => s + p[1], 0) / at.length, pin: false });
    selected = new Set([nid]);
  }
  selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
  $('selLabel')?.select();
  flashHint(`Drew ${ids.length} junctions as one neighborhood · give it a name`);
}

// More junctions into an existing neighborhood; it keeps its name, size and place.
function addToArea(n, ids) {
  if (animating) return;
  pushHistory();
  const st = stateObj();
  const g = st.groups.find(x => x.id === n.group.id);
  g.nodes = [...new Set([...g.nodes, ...ids])];
  applyState(st);
  selected = new Set(G.nodes.has(n.id) ? [n.id] : []);
  selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
  flashHint(`Added ${ids.length} junction${ids.length === 1 ? '' : 's'} to ${g.label}`);
}

// Join dead ends that are really one road that doesn't go through (a washed-out bridge).
// A dead end that can be joined to another: an open end, or a junction only one road reaches.
function deadEnd(id) {
  const n = G.nodes.get(id);
  return !!n && !n.tip && !n.closed && !n.area && (n.open || G.incident.get(id)?.length === 1);
}
// Not connected (gap): the road once went through but doesn't any more; drawn as a break in the line.
function joinClosed(ids, gap = false) {
  if (animating) return;
  const at = ids.map(id => xy(pos.get(id)));
  pushHistory();
  const st = stateObj();
  const gid = newGroupId();
  st.groups.push(gap ? { id: gid, kind: 'closed', gap: true, label: '', nodes: ids } : { id: gid, kind: 'closed', label: 'Road closed', nodes: ids });
  applyState(st);
  const nid = `x:${gid}`;
  if (G.nodes.has(nid)) {
    pos.set(nid, { x: at.reduce((s, p) => s + p[0], 0) / at.length, y: at.reduce((s, p) => s + p[1], 0) / at.length, pin: false });
    selected = new Set([nid]);
  }
  selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
}

// Hide an open-ended stub. It's listed under Lines, where it can be shown again.
function hideTail(id) {
  if (animating) return;
  const e = G.edges[G.incident.get(id)[0]];
  pushHistory();
  const st = stateObj();
  const gid = newGroupId();
  st.groups.push({ id: gid, kind: 'tail', label: e.road || 'Unnamed road', nodes: [id] });
  applyState(st);
  selected.clear(); selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
  flashHint(`Hid the ${shortName(e.road || 'unnamed')} tail · show it again under Lines`);
}

function expandGroup(gid) {
  pushHistory();
  const st = stateObj();
  const g = st.groups.find(x => x.id === gid);
  st.groups = st.groups.filter(x => x.id !== gid);
  applyState(st);
  selected = new Set(g.nodes.filter(id => G.nodes.has(id)));
  selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
}

// ---------- lines ----------
function renderLines() {
  renderTails();
  const list = [...roadStyles].filter(([, st]) => st.major || st.byHand).map(([name, st]) => ({ name, st, len: G.roads.get(name)?.len || 0 }))
    .sort((a, b) => b.len - a.len);
  const row = (m, btn) => `<div class="line" data-r="${esc(m.name)}"><span class="bar" style="background:${m.st.color};height:${Math.max(2, TIER_W[m.st.tier - 1] * 0.7)}px"></span>
    <span class="nm">${esc(roadText(m.name))}</span><span class="km">${(m.len / 1000).toFixed(1)} km</span>${btn}</div>`;
  $('lines').innerHTML = TIERS.map((_, i) => i + 1).map(t => {
    const ms = list.filter(m => m.st.tier === t);
    if (!ms.length) return '';
    const btn = (m) => t <= COLORED ? `<button class="x" data-demote="${esc(m.name)}" title="Move it down to a gray connector">✕</button>`
      : `<button class="x" data-auto="${esc(m.name)}" title="Go back to the automatic tier">✕</button>`;
    return `<div class="field" style="margin-top:${t === 1 ? 0 : 8}px">${t} · ${TIERS[t - 1][1]}${t > COLORED ? ' (set by hand)' : 's'}</div>` + ms.map(m => row(m, btn(m))).join('');
  }).join('') + privateList() || '<span class="help">No major roads</span>';
  const minors = [...G.roads].filter(([name, st]) => !roadStyles.get(name)?.major && st.count && !/^\(.*\)$/.test(name)).sort((a, b) => b[1].len - a[1].len);
  $('promote').innerHTML = '<option value="">Make another road a main road…</option>' +
    minors.map(([name, st]) => `<option value="${esc(name)}">${esc(roadText(name))} · ${(st.len / 1000).toFixed(1)} km</option>`).join('');
  $('lines').querySelectorAll('.line').forEach(row => row.onclick = (ev) => {
    const name = row.dataset.r;
    if (ev.target.dataset.demote) { setTier(name, 'connector'); return; }
    if (ev.target.dataset.auto) { setTier(name, null); return; }
    if (ev.target.dataset.public) {
      pushHistory();
      delete roadPrefs[name].private;
      if (!Object.keys(roadPrefs[name]).length) delete roadPrefs[name];
      computeRoadStyles(); markDirty(); render(); renderSel();
      return;
    }
    const ei = G.edges.map((e, i) => i).filter(i => G.edges[i].road === name).sort((i, j) => G.edges[j].len - G.edges[i].len)[0];
    if (ei === undefined) return;
    selected.clear(); selBend = null; selEdge = ei;
    const an = anchors(G.edges[ei]), mid = lerp(xy(an[0]), xy(an[an.length - 1]), 0.5);
    const [W, H] = stageSize(), k = upp();
    view.x = mid[0] - (W * k) / 2; view.y = mid[1] - (H * k) / 2;
    render(); renderSel(); saveView();
  });
}
// A branch's line whose road is one of the names listed at the branch's end needs no label of its own.
function namedAtBranch(e) {
  if (e.tip !== 'branch') return false;
  const g = G.nodes.get(G.nodes.get(e.a)?.tip ? e.a : e.b)?.group;
  const names = (g?.label || '').split(/\s*,\s*/).map(x => shortName(x).toLowerCase());
  return [roadText(e.road), shortName(e.road)].some(x => names.includes(x.toLowerCase()));
}
function privateList() {
  const names = Object.keys(roadPrefs).filter(n => roadPrefs[n].private && G.roads.has(n)).sort();
  return names.length ? `<div class="field" style="margin-top:8px">Private roads</div>` + names.map(n => `<div class="line" data-r="${esc(n)}"><span class="bar" style="background:repeating-linear-gradient(90deg, ${PRIVATE_COLOR} 0 6px, transparent 6px 10px);height:2px"></span>
    <span class="nm">${esc(roadText(n))}</span><span class="km">${((G.roads.get(n)?.len || 0) / 1000).toFixed(1)} km</span><button class="x" data-public="${esc(n)}" title="Open to the public after all">✕</button></div>`).join('') : '';
}
function renderTails() {
  const tails = groups.filter(g => g.kind === 'tail');
  $('tails').innerHTML = tails.length ? `<div class="field" style="margin-top:8px">Hidden tails</div>` + tails.map(g =>
    `<div class="line"><span class="nm">${esc(shortName(g.label))}</span><button class="x" data-g="${esc(g.id)}" title="Draw this stub again">Show</button></div>`).join('') : '';
  $('tails').querySelectorAll('button').forEach(b => b.onclick = () => expandGroup(b.dataset.g));
}
// What a road's tier would be if it weren't set by hand, for the popup's "Automatic" option.
function autoTierText(e) {
  const st = G.roads.get(e.road) || {}, pref = roadPrefs[e.road] || {};
  const major = pref.major ?? defaultMajor(st), t = major ? (st.corridor ? 1 : 2) : CONNECTOR;
  // Say what this stretch actually is: a connector that goes nowhere is drawn as a local road.
  if (t === CONNECTOR && e.deadEnd && !pref.tier) {
    const why = e.open && !e.tip ? 'ends at a junction you haven\'t picked' : 'goes nowhere';
    const elsewhere = G.edges.some(x => x.road === e.road && !x.deadEnd);
    return `Local road (${why})${elsewhere ? '; Connector elsewhere' : ''}`;
  }
  return TIERS[t - 1][1];
}
function setTier(name, tier) {
  pushHistory();
  const p = { ...(roadPrefs[name] || {}) };
  if (tier) { p.tier = tier; delete p.major; } else delete p.tier;
  roadPrefs[name] = p;
  computeRoadStyles(); updateMiniColors(); markDirty(); render(); renderSel();
}
$('promote').onchange = (ev) => { if (ev.target.value) setTier(ev.target.value, 'main'); };

let hintTimer;
function flashHint(msg) {
  const h = $('hint');
  h.textContent = msg; h.hidden = false;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => h.hidden = true, 2200);
}

// ---------- interaction ----------
function toSvg(ev) {
  const [W, , r] = stageSize();
  const k = view.w / W;
  return [view.x + (ev.clientX - r.left) * k, view.y + (ev.clientY - r.top) * k];
}

// A thin stub's tip being dragged: the circles it snaps to, so the stub comes out at one of the stub
// lengths (the rest of the stub, if it has bends, counts toward them). Null for anything else, or with it off.
function stubRing(id) {
  if (!settings.stubSnap) return null;
  const inc = G.incident.get(id) || [];
  const e = inc.length === 1 && G.edges[inc[0]];
  if (!e || !thinStub(e) || stubTip(e) !== id) return null;
  const pts = anchors(e).map(xy), from = e.a === id ? pts.slice().reverse() : pts;   // junction first
  const o = from[from.length - 2], rest = pathLen(from.slice(0, -1));
  const rs = stubTargets().map((t) => t - rest).filter((r) => r > settings.grid * 0.5);
  return rs.length ? { o, rs } : null;
}

// Points a dragged anchor should line up with: the next anchor along each of its lines.
function neighborsOf(target, moving) {
  const out = [];
  if (target.node) {
    for (const ei of G.incident.get(target.node)) {
      const e = G.edges[ei], an = anchors(e);
      if (e.loop) continue;
      if (e.a === target.node && !moving.has(an[1].node ?? an[1])) out.push(xy(an[1]));
      if (e.b === target.node && !moving.has(an[an.length - 2].node ?? an[an.length - 2])) out.push(xy(an[an.length - 2]));
    }
  } else {
    const an = anchors(target.edge), j = an.indexOf(target.bend);
    [an[j - 1], an[j + 1]].forEach(a => { if (a && !moving.has(a.node ?? a)) out.push(xy(a)); });
  }
  return out;
}

// Snap to the crossing of two 45° (or 22.5°) lines through neighbors, else onto one, else to the grid.
// ring { o, rs }: a stub's tip, which snaps first to one of the stub lengths (rs from o, the point before
// it): at one of the 45° (or 22.5°) directions if one is close, else the way it's pointing.
function snap(raw, nbs, ring) {
  const tol = 10 * upp();
  if (ring) {
    const st0 = angStep(), dr = dist(raw, ring.o);
    let best = null;
    for (const r of ring.rs) {
      for (let d = 0; d < Math.round(2 * Math.PI / st0); d++) {
        const p = [ring.o[0] + Math.cos(d * st0) * r, ring.o[1] + Math.sin(d * st0) * r], dd = dist(p, raw);
        if (dd < tol * 1.3 && (!best || dd < best.d)) best = { p, d: dd, guides: [[ring.o, p]], ring: { ...ring, on: r } };
      }
    }
    if (best) return best;
    const r = dr && ring.rs.find((r) => Math.abs(dr - r) < tol);
    if (r) {
      const p = [ring.o[0] + (raw[0] - ring.o[0]) * r / dr, ring.o[1] + (raw[1] - ring.o[1]) * r / dr];
      return { p, guides: [[ring.o, p]], ring: { ...ring, on: r } };
    }
    return { ...snap(raw, nbs), ring };
  }
  const lines = [], st = angStep(), nd = Math.round(Math.PI / st);
  for (const n of nbs) for (let d = 0; d < nd; d++) lines.push({ o: n, v: [Math.cos(d * st), Math.sin(d * st)] });
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const A = lines[i], B = lines[j];
      if (A.o === B.o) continue;
      const den = A.v[0] * B.v[1] - A.v[1] * B.v[0];
      if (Math.abs(den) < 1e-9) continue;
      const s = ((B.o[0] - A.o[0]) * B.v[1] - (B.o[1] - A.o[1]) * B.v[0]) / den;
      const p = [A.o[0] + s * A.v[0], A.o[1] + s * A.v[1]];
      const d = dist(p, raw);
      if (d < tol * 1.3 && (!best || d < best.d)) best = { p, d, guides: [[A.o, p], [B.o, p]] };
    }
  }
  if (best) return best;
  for (const L of lines) {
    const s = (raw[0] - L.o[0]) * L.v[0] + (raw[1] - L.o[1]) * L.v[1];
    const p = [L.o[0] + s * L.v[0], L.o[1] + s * L.v[1]];
    const d = dist(p, raw);
    if (d < tol && (!best || d < best.d)) best = { p, d, guides: [[L.o, p]] };
  }
  if (best) {
    // Slide along the guide to the nearest grid crossing if one is close.
    if (settings.snap) {
      const g = settings.grid, q = [Math.round(best.p[0] / g) * g, Math.round(best.p[1] / g) * g];
      if (dist(q, best.p) < tol * 0.6 && !offAngle(best.guides[0][0], q)) best.p = q;
    }
    return best;
  }
  if (settings.snap) {
    const g = settings.grid;
    return { p: [Math.round(raw[0] / g) * g, Math.round(raw[1] / g) * g], guides: [] };
  }
  return { p: raw, guides: [] };
}

let drag = null;
function startNodesDrag(primary, p) {
  selEdge = null; selBend = null;
  const ids = [...selected].filter(id => G.nodes.has(id));
  drag = { type: 'nodes', ids, primary, start: p, orig: new Map(ids.map(i => [i, xy(pos.get(i))])), snap: snapshot(), moved: false };
  // Bends on lines between two moving nodes travel with them.
  drag.bendOrig = [];
  for (const e of G.edges) if (selected.has(e.a) && selected.has(e.b)) (bends.get(e.key) || []).forEach(b => drag.bendOrig.push([b, xy(b)]));
  render(); renderSel();
}

// "Select area": the next drag on empty space draws a selection box instead of panning.
let boxMode = false;
function setBoxMode(on) { boxMode = on; $('btnBox').classList.toggle('on', on); svg.classList.toggle('boxing', on); }
$('btnBox').onclick = () => setBoxMode(!boxMode);

svg.addEventListener('pointerdown', (ev) => {
  if (!G || ev.button !== 0) return;
  const t = ev.target.dataset || {};
  const p = toSvg(ev);
  const editable = morph === 1 && !animating;
  if (placingHand && editable) { placeByHand(p); drag = { type: 'none' }; return; }
  if (t.place !== undefined && editable) {
    selPlace = t.place; selected.clear(); selEdge = null; selBend = null;
    drag = { type: 'place', id: t.place, start: p, snap: snapshot(), moved: false };
    render(); renderSel(); renderPlaces();
    return;
  }
  if (t.n !== undefined || t.b !== undefined || t.e !== undefined) selPlace = null;
  if (t.n !== undefined && editable) {
    const id = t.n;
    if (ev.shiftKey) {
      selected.has(id) ? selected.delete(id) : selected.add(id);
      selEdge = null; selBend = null;
      render(); renderSel();
      drag = { type: 'none' };
      return;
    }
    if (!selected.has(id)) { selected = new Set([id]); }
    startNodesDrag(id, p);
  } else if (t.selbox !== undefined && editable && !boxMode && !ev.shiftKey) {
    // Dragging the shaded area moves the whole selection; snapping follows the junction nearest the grab.
    const ids = [...selected].filter(id => G.nodes.has(id));
    const near = ids.reduce((best, id) => dist(nodeAt(id), p) < dist(nodeAt(best), p) ? id : best, ids[0]);
    startNodesDrag(near, p);
    drag.area = true;
  } else if (t.b !== undefined && editable) {
    const [ei, j] = t.b.split(':').map(Number);
    const e = G.edges[ei], b = bends.get(e.key)[j];
    selBend = { key: e.key, i: j }; selEdge = ei; selected.clear();
    drag = { type: 'bend', edge: e, bend: b, start: p, orig: xy(b), snap: snapshot(), moved: false };
    render(); renderSel();
  } else if (t.e !== undefined && editable) {
    selEdge = Number(t.e); selected.clear(); selBend = null; selAt = p;
    drag = { type: 'pan', start: [ev.clientX, ev.clientY], view: { ...view }, moved: false, clickEdge: true };
    render(); renderSel();
  } else if ((ev.shiftKey || boxMode) && editable) {
    drag = { type: 'box', start: p, add: ev.shiftKey };
  } else {
    drag = { type: 'pan', start: [ev.clientX, ev.clientY], view: { ...view }, moved: false };
  }
});

svg.addEventListener('pointermove', (ev) => {
  if (!G) return;
  if (!drag) { hoverLink(ev); return; }
  // The button went up somewhere we didn't hear about: the drag is over.
  if (ev.pointerType === 'mouse' && !(ev.buttons & 1)) { endDrag(ev); return; }
  // Capture only once something is dragging: capturing on pointerdown would retarget
  // the click/dblclick that follows to the <svg> itself.
  if (!svg.hasPointerCapture(ev.pointerId)) svg.setPointerCapture(ev.pointerId);
  const p = toSvg(ev);
  if (drag.type === 'pan') {
    const k = upp();
    const dx = ev.clientX - drag.start[0], dy = ev.clientY - drag.start[1];
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    view.x = drag.view.x - dx * k; view.y = drag.view.y - dy * k;
    render();
  } else if (drag.type === 'box') {
    overlay.box = [drag.start, p];
    renderOverlay();
  } else if (drag.type === 'place') {
    // Along its road, or onto another one: the nearest line to the pointer, on the side it's on.
    if (!drag.moved && dist(p, drag.start) < 3 * upp()) return;
    if (!drag.moved) { history.push(drag.snap); drag.moved = true; }
    const pl = places.find(x => x.id === drag.id), s = pl && schemSnap(p, 60 * upp());
    if (!s) return;
    const t = pl.corner ? (s.t < 0.5 ? 0 : 1) : +s.t.toFixed(5);   // a corner place stays at a junction
    Object.assign(pl, { key: s.e.key, t, side: s.side });
    if (!pl.osm) [pl.lat, pl.lon] = unproj(realAt(s.e, t)).map(v => +v.toFixed(6));
    render();
  } else if (drag.type === 'nodes' || drag.type === 'bend') {
    const dx = p[0] - drag.start[0], dy = p[1] - drag.start[1];
    if (!drag.moved && Math.hypot(dx, dy) < 3 * upp()) return;
    if (!drag.moved) { history.push(drag.snap); drag.moved = true; drag.baseIssues = problemKeys(checkAll()); }
    const before = movedPoints();
    if (drag.type === 'nodes') {
      const o = drag.orig.get(drag.primary);
      const raw = [o[0] + dx, o[1] + dy];
      const moving = new Set(drag.ids);
      const s = ev.altKey ? { p: raw, guides: [] } : snap(raw, neighborsOf({ node: drag.primary }, moving), drag.ids.length === 1 ? stubRing(drag.primary) : null);
      const ddx = s.p[0] - o[0], ddy = s.p[1] - o[1];
      for (const id of drag.ids) {
        const q = pos.get(id), oo = drag.orig.get(id);
        q.x = oo[0] + ddx; q.y = oo[1] + ddy;
      }
      for (const [b, oo] of drag.bendOrig) { b.x = oo[0] + ddx; b.y = oo[1] + ddy; }
      overlay.guides = s.guides; overlay.ring = s.ring || null;
    } else {
      const raw = [drag.orig[0] + dx, drag.orig[1] + dy];
      const s = ev.altKey ? { p: raw, guides: [] } : snap(raw, neighborsOf({ edge: drag.edge, bend: drag.bend }, new Set([drag.bend])));
      drag.bend.x = s.p[0]; drag.bend.y = s.p[1];
      overlay.guides = s.guides;
    }
    // Guard: refuse a position that creates a new wrong-side junction.
    if (settings.guard) {
      const now = checkAll();
      const fresh = now.sides.filter(v => !drag.baseIssues.has('s' + issueKey(v)));
      const freshX = now.crossings.filter(c => !drag.baseIssues.has('x' + c.key));
      if (fresh.length || freshX.length) {
        before.forEach(([q, x, y]) => { q.x = x; q.y = y; });
        overlay.guides = []; overlay.ring = null;
        showBlocked(fresh.length ? sideMessage(fresh[0]) : `${esc(shortName(G.edges[freshX[0].a].road || 'unnamed road'))} would cross ${esc(shortName(G.edges[freshX[0].b].road || 'unnamed road'))}`);
      } else hideBlocked();
    }
    render();
  }
});

const issueKey = (v) => v.id + ':' + v.culprits.map(c => c.ei + (c.atA ? 'a' : 'b')).join(',');

// Current positions of everything the active drag moves, to restore on a refused move.
function movedPoints() {
  if (drag.type === 'bend') return [[drag.bend, drag.bend.x, drag.bend.y]];
  const out = drag.ids.map(id => { const q = pos.get(id); return [q, q.x, q.y]; });
  (drag.bendOrig || []).forEach(([b]) => out.push([b, b.x, b.y]));
  return out;
}

function showBlocked(msg) {
  const h = $('hint');
  h.innerHTML = `Blocked: ${msg} <span style="opacity:.7">(turn off in sidebar)</span>`;
  h.hidden = false;
  clearTimeout(hintTimer);
}
function hideBlocked() { if (drag?.type) { const h = $('hint'); if (h.textContent.startsWith('Blocked')) h.hidden = true; } }

// On the window, so a release over the popup or outside the map still ends the drag.
window.addEventListener('pointerup', (ev) => endDrag(ev));
function endDrag(ev) {
  if (!drag) return;
  hideBlocked();
  popAfterDrag = drag.moved && (drag.type === 'nodes' || drag.type === 'bend') ? selKey() : false;
  if (!drag.moved && drag.type !== 'box' && !drag.area) clickAt(ev);
  if (drag.type === 'nodes' && drag.moved) {
    drag.ids.forEach(id => pos.get(id).pin = true);
    markDirty();
  } else if (drag.type === 'bend' && drag.moved) {
    drag.bend.pin = true;
    markDirty();
  } else if (drag.type === 'place' && drag.moved) {
    markDirty(); renderSel();
  } else if (drag.type === 'box') {
    const [a, b] = overlay.box || [drag.start, drag.start];
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
    if (!drag.add) selected.clear();
    setBoxMode(false);
    for (const id of G.nodes.keys()) {
      const [x, y] = nodeAt(id);
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) selected.add(id);
    }
    selEdge = null; selBend = null;
    overlay.box = null;
    renderSel();
  } else if (drag.type === 'pan') {
    if (!drag.moved && !drag.clickEdge) { selected.clear(); selEdge = null; selBend = null; selPlace = null; renderSel(); }
    saveView();
  }
  overlay.guides = []; overlay.ring = null;
  drag = null;
  render();
}

// Geometric hit test. Clicks re-render the SVG, so by the time a dblclick fires the
// element that was under the pointer has been replaced and ev.target is the <svg>.
function hitTest(p) {
  const tol = 9 * upp();
  let best = null;
  G.edges.forEach((e, ei) => (bends.get(e.key) || []).forEach((b, j) => {
    const d = dist(p, xy(b));
    if (d < tol && (!best || d < best.d)) best = { type: 'bend', ei, j, d };
  }));
  if (best) return best;
  for (const id of G.nodes.keys()) if (dist(p, nodeAt(id)) < tol) return { type: 'node', id };
  G.edges.forEach((e, ei) => {
    const r = schemProject(e, p), rd = e.loop || curves[e.key] ? schemProject(e, p, drawAnchors(e)).d : r.d;
    r.d = rd;
    const d = ei === selEdge ? r.d - tol / 2 : r.d;   // overlapping lines: prefer the selected one
    if (r.d < tol && (!best || d < best.d)) best = { type: 'edge', ei, d, r };
  });
  return best;
}

// Double-clicks are detected by hand: re-rendering on pointerdown replaces the element
// under the pointer, and the browser then never pairs the two clicks into a dblclick.
let lastClick = null;
function clickAt(ev) {
  const now = performance.now();
  const dbl = lastClick && now - lastClick.time < 400 && Math.hypot(ev.clientX - lastClick.x, ev.clientY - lastClick.y) < 6;
  lastClick = dbl ? null : { time: now, x: ev.clientX, y: ev.clientY };
  if (dbl) onDoubleClick(ev);
}

function onDoubleClick(ev) {
  if (!G || morph !== 1 || animating) return;
  const p = toSvg(ev);
  const h = hitTest(p);
  if (h?.type === 'bend') {
    removeBend(G.edges[h.ei], h.j);
  } else if (h?.type === 'edge') {
    const e = G.edges[h.ei];
    const r = h.r;
    if (e.loop) return;   // a loop is always drawn as a ring
    pushHistory();
    const b = bendAtApex(e, r.i, p);
    if (!b) { history.pop(); return; }
    selBend = { key: e.key, i: bends.get(e.key).indexOf(b) };
    markDirty(); render(); renderSel();
  }
}

function removeBend(e, j) {
  pushHistory();
  const list = bends.get(e.key);
  list.splice(j, 1);
  if (!list.length) bends.delete(e.key);
  selBend = null;
  markDirty(); render(); renderSel();
}

svg.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const p = toSvg(ev);
  // The same way round as the public map and the node picker; a trackpad pinch (ctrlKey) zooms faster.
  const f = Math.exp(ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015));
  const w = Math.max(50, Math.min(view.w * f, 500000));
  const s = w / view.w;
  view.x = p[0] - (p[0] - view.x) * s;
  view.y = p[1] - (p[1] - view.y) * s;
  view.w = w;
  render();
  clearTimeout(svg._vt); svg._vt = setTimeout(saveView, 300);
}, { passive: false });

window.addEventListener('keydown', (ev) => {
  if (!G || ev.target.tagName === 'INPUT') return;
  if ((ev.metaKey || ev.ctrlKey) && ev.key === 'z') { ev.preventDefault(); undo(); return; }
  if (morph !== 1 || animating) return;
  if ((ev.key === 'Delete' || ev.key === 'Backspace') && selBend) {
    const e = G.edges.find(x => x.key === selBend.key);
    if (e) removeBend(e, selBend.i);
    ev.preventDefault();
  } else if ((ev.key === 'Delete' || ev.key === 'Backspace') && selPlace && !selected.size && selEdge === null) {
    $('plRemove')?.click();
    ev.preventDefault();
  } else if (ev.key === 'p' || ev.key === 'P') {
    if (!selected.size) return;
    pushHistory();
    const v = ![...selected].every(id => pos.get(id).pin);
    selected.forEach(id => pos.get(id).pin = v);
    markDirty(); render(); renderSel();
  } else if (ev.key === 'Escape') {
    setBoxMode(false); setPlacingHand(false);
    selected.clear(); selEdge = null; selBend = null; selPlace = null; render(); renderSel();
  } else if (ev.key.startsWith('Arrow') && selected.size) {
    ev.preventDefault();
    const g = ev.shiftKey ? settings.grid * 5 : settings.grid;
    const [dx, dy] = { ArrowLeft: [-g, 0], ArrowRight: [g, 0], ArrowUp: [0, -g], ArrowDown: [0, g] }[ev.key];
    pushHistory();
    selected.forEach(id => { const q = pos.get(id); q.x += dx; q.y += dy; q.pin = true; });
    markDirty(); render();
  }
});

window.addEventListener('resize', () => render());

// ---------- real <-> schematic link ----------
let mini, miniMarker, miniEdges = [];
function initMini() {
  mini = L.map('mini', { zoomControl: false, attributionControl: true, preferCanvas: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, className: 'basemap', attribution: '© OpenStreetMap',
  }).addTo(mini);
  L.control.zoom({ position: 'topright' }).addTo(mini);
  const bounds = L.latLngBounds([]);
  derived.edges.forEach(e => e.coords?.forEach(c => bounds.extend(c)));
  refreshMini();
  mini.fitBounds(bounds, { padding: [8, 8] });
  miniMarker = L.circleMarker([0, 0], { radius: 6, color: '#fff', weight: 2, fillColor: '#1a73e8', fillOpacity: 1, interactive: false });
  mini.on('mousemove', (ev) => {
    const r = realToSchematic(ev.latlng.lat, ev.latlng.lng);
    if (!r || r.d > 400) { clearLink(); return; }
    showLink(r, false);
  });
  mini.on('mouseout', clearLink);
}

function refreshMini() {
  miniEdges.forEach(l => l.remove());
  miniEdges = G.edges.map(e => L.polyline(e.src.coords, { color: edgeColor(e), weight: e.corridor ? 4 : roadStyle(e).major ? 3 : 2, opacity: 0.85, interactive: false }).addTo(mini));
  // Collapsed parts of the map, faint.
  G.hidden.forEach(h => miniEdges.push(L.polyline(h.e.src.coords, { color: MINOR_COLOR, weight: 1.5, opacity: 0.6, dashArray: '3 4', interactive: false }).addTo(mini)));
}

function updateMiniColors() {
  G.edges.forEach((e, i) => miniEdges[i]?.setStyle({ color: edgeColor(e), weight: e.corridor ? 4 : roadStyle(e).major ? 3 : 2 }));
}

function showLink(r, fromSchematic) {
  const e = G.edges[r.edge];
  const ll = unproj(r.real);
  miniMarker.setLatLng(ll).addTo(mini);
  if (fromSchematic && !mini.getBounds().pad(-0.1).contains(ll)) mini.panTo(ll, { animate: false });
  overlay.marker = morph === 1 ? r.schematic : lerp(r.real, r.schematic, morph);
  renderOverlay();
  const name = e.roads.filter(Boolean).join(' / ') || 'Unnamed road';
  $('miniNote').textContent = r.beyond
    ? `${r.hiddenRoad || 'Road'} is in a collapsed part of the map · shown at “${r.beyond}”`
    : `${name} · ${Math.round(r.t * e.len)} m of ${Math.round(e.len)} m${r.d > 20 && !fromSchematic ? ` · ${Math.round(r.d)} m off road` : ''}`;
}

function clearLink() {
  if (miniMarker) miniMarker.remove();
  overlay.marker = null;
  renderOverlay();
  $('miniNote').textContent = 'Hover a line or the map to see the same spot in both.';
}

function hoverLink(ev) {
  const t = ev.target.dataset || {};
  if (t.e === undefined || morph !== 1) { if (overlay.marker && !locating) clearLink(); return; }
  const e = G.edges[Number(t.e)];
  const p = toSvg(ev);
  const sp = schemProject(e, p);
  showLink({ edge: Number(t.e), t: sp.t, d: 0, real: realAt(e, sp.t), schematic: schemAt(e, sp.t) }, true);
}

let locating = false;
$('btnLocate').onclick = () => {
  if (!navigator.geolocation) { flashHint('Location isn\'t available in this browser'); return; }
  $('btnLocate').textContent = 'Locating…';
  navigator.geolocation.getCurrentPosition((g) => {
    $('btnLocate').textContent = 'Show my location';
    const r = realToSchematic(g.coords.latitude, g.coords.longitude);
    if (!r || r.d > 2000) { flashHint('You\'re more than 2 km from any road on the map'); return; }
    locating = true;
    showLink(r, true);
    mini.setView(unproj(r.real), 15);
    const k = upp(), [W, H] = stageSize();
    view.x = r.schematic[0] - (W * k) / 2; view.y = r.schematic[1] - (H * k) / 2;
    render();
    setTimeout(() => { locating = false; }, 4000);
  }, (err) => {
    $('btnLocate').textContent = 'Show my location';
    flashHint(err.message || 'Couldn\'t get your location');
  }, { enableHighAccuracy: true, timeout: 15000 });
};

// ---------- undo ----------
function snapshot() { return JSON.stringify(stateObj()); }
function pushHistory() { history.push(snapshot()); if (history.length > 100) history.shift(); }
function undo() {
  if (animating || !history.length) return;
  applyState(JSON.parse(history.pop()));
  selBend = null;
  markDirty(); render(); renderSel();
}

// ---------- state ----------
const r1 = (v) => Math.round(v * 10) / 10;
function stateObj() {
  const nodesOut = { ...orphans.nodes }, bendsOut = { ...orphans.bends };
  for (const g of groups) for (const id of g.nodes) if (g.saved?.[id]) nodesOut[id] = g.saved[id];
  for (const [id, p] of pos) nodesOut[id] = p.pin ? [r1(p.x), r1(p.y), 1] : [r1(p.x), r1(p.y)];
  for (const [k, list] of bends) bendsOut[k] = list.map(b => b.pin ? [+b.t.toFixed(5), r1(b.x), r1(b.y), 1] : [+b.t.toFixed(5), r1(b.x), r1(b.y)]);
  return {
    version: STATE_VERSION,
    settings: { grid: settings.grid, evenness: settings.evenness, labelMode: settings.labelMode, angleStep: settings.angleStep, deadEnds: settings.deadEnds },
    roads: roadPrefs,
    groups: groups.map(({ saved, ...g }) => g),
    ends,
    lineOf,
    circles,
    loops,
    curves,
    stretchTiers,
    places,
    nodes: nodesOut,
    bends: bendsOut,
  };
}

// Nodes the layout hasn't seen yet are placed by carrying their real position along with
// the average displacement (real -> schematic) of the nearest laid-out nodes.
function placeNew(id) {
  const n = G.nodes.get(id);
  const known = [...pos.keys()].filter(k => k !== id).map(k => ({ g: G.nodes.get(k).geo, p: pos.get(k) }));
  if (!known.length) return [...n.geo];
  known.sort((a, b) => dist(a.g, n.geo) - dist(b.g, n.geo));
  let sx = 0, sy = 0, sw = 0;
  for (const k of known.slice(0, 5)) {
    const w = 1 / (dist(k.g, n.geo) + 50);
    sx += (k.p.x - k.g[0]) * w; sy += (k.p.y - k.g[1]) * w; sw += w;
  }
  return [n.geo[0] + sx / sw, n.geo[1] + sy / sw];
}

function applyState(s) {
  s = s || {};
  if (s.settings) Object.assign(settings, s.settings);
  // The graph depends on which parts are collapsed and which roads are drawn as part of
  // another line; rebuild it only when those change.
  roadPrefs = JSON.parse(JSON.stringify(s.roads || {}));
  for (const p of Object.values(roadPrefs)) delete p.color;   // roads were once colored one by one
  lineOf = { ...(s.lineOf || {}) };
  circles = { ...(s.circles || {}) };
  loops = JSON.parse(JSON.stringify(s.loops || {}));
  curves = { ...(s.curves || {}) };
  stretchTiers = { ...(s.stretchTiers || {}) };
  places = JSON.parse(JSON.stringify(s.places || []));
  if (selPlace && !places.some(pl => pl.id === selPlace)) selPlace = null;
  const joins = Object.entries(roadPrefs).filter(([, p]) => p.joinTo).map(([n, p]) => [n, p.joinTo]).sort();
  const gk = JSON.stringify([s.groups || [], joins, Object.entries(lineOf).sort()]);
  if (!G || gk !== groupsKey) {
    groups = JSON.parse(JSON.stringify(s.groups || [])); groupsKey = gk;
    rebuildGraph();
    selected.clear(); selEdge = null; selBend = null;
  }
  ends = JSON.parse(JSON.stringify(s.ends || {}));
  computeRoadStyles();
  pos = new Map(); bends = new Map(); orphans = { nodes: {}, bends: {} };
  const savedNodes = s.nodes || {};
  // Hidden nodes keep their saved positions inside their group, for when it's expanded.
  const hiddenIn = new Map(groups.flatMap(g => g.nodes.map(id => [id, g])));
  groups.forEach(g => g.saved = {});
  for (const [id, v] of Object.entries(savedNodes)) {
    if (G.nodes.has(id)) pos.set(id, { x: v[0], y: v[1], pin: !!v[2] });
    else if (hiddenIn.has(id)) hiddenIn.get(id).saved[id] = v;
    else if (!id.startsWith('x:')) orphans.nodes[id] = v;
  }
  let added = 0;
  for (const id of G.nodes.keys()) {
    if (pos.has(id)) continue;
    const [x, y] = placeNew(id);
    pos.set(id, { x, y, pin: false });
    added++;
  }
  const keys = new Set(G.edges.map(e => e.key));
  for (const [k, list] of Object.entries(s.bends || {})) {
    if (keys.has(k)) bends.set(k, list.map(v => ({ t: v[0], x: v[1], y: v[2], pin: !!v[3] })).sort((a, b) => a.t - b.t));
    else orphans.bends[k] = list;
  }
  // A place whose line was split or rerouted (a junction added or removed along it) goes back on the
  // nearest line at its real spot. Not one whose line is hidden in a collapsed part: its ends are gone too.
  for (const pl of places) {
    if (keys.has(pl.key) || !pl.key.split('|').every(s => G.nodes.has(s.split('/')[0]))) continue;
    const p = proj(pl.lat, pl.lon), sn = snapReal(p);
    if (sn && sn.d < 300) Object.assign(pl, { key: sn.e.key, t: +sn.t.toFixed(5), side: realSide(sn.e, sn.t, p) });
  }
  return added;
}

// What the public map needs: node positions, and for each edge the anchors that define the
// real <-> schematic transform, with t measured along the edge's coords in graph-derived.json.
//
// Version 2 is what the public map is built from (site/build-map.mjs): it adds resolved road
// styles, map exits and collapsed branches, and the projection. Edges are given in their
// canonical direction (a -> b, see buildGraph); `rev` says the graph's coords run b -> a.
const DERIVED_VERSION = 3;   // 3: a collapsed branch's tier is its most important road's
function derivedObj() {
  const styles = {};
  const lod = deadEnds(), local = deadEnds(false);
  for (const [name, st] of roadStyles) styles[name] = { major: st.major, tier: st.tier, label: roadPrefs[name]?.label || undefined, corridor: G.roads.get(name)?.corridor ? true : undefined, private: st.private || undefined };
  return {
    version: DERIVED_VERSION,
    generatedAt: new Date().toISOString(),
    graphGeneratedAt: derived.generatedAt,
    units: 'meters in an equirectangular plane; y points down (SVG)',
    proj: G.projParams,
    roads: styles,
    // Zoom levels, in meters per screen pixel: past `deadEnds`, edges and nodes with lod 1 are hidden.
    // "Hide local roads" hides those with local 1 at any zoom.
    zoom: { deadEnds: settings.deadEnds ?? null },
    groups: groups.map(({ saved, ...g }) => g),
    // Places on drawn lines (see "places"): t along the line's coords, side 1 = left going along it.
    places: places.filter(pl => G.edges.some(e => e.key === pl.key)),
    nodes: [...G.nodes.values()].map(n => ({
      id: n.id, name: n.tip || n.closed || n.area ? undefined : n.name, x: r1(pos.get(n.id).x), y: r1(pos.get(n.id).y),
      kind: n.tip || (n.closed ? 'closed' : n.area ? 'area' : throughEdge(n.id) ? 'through' : n.open || bareEnd(n.id) ? 'open' : undefined),
      label: n.tip || n.closed || n.area ? n.group.label || undefined : throughEdge(n.id) ? ends[n.id]?.label || undefined : undefined,
      gap: n.closed && n.group.gap ? 1 : undefined,   // not connected: a break in the line, no sign
      ll: n.area ? unproj(n.geo).map(v => +v.toFixed(6)) : undefined,
      roads: n.area ? n.roads : undefined,
      size: n.area && n.group.size ? n.group.size : undefined,
      main: n.area && n.group.main ? n.group.main : undefined,   // the road its stand-in line is drawn along
      stations: n.stations.length ? n.stations.map(s => s.corridor) : undefined,
      lod: lod.nodes.has(n.id) ? 1 : undefined,
      local: local.nodes.has(n.id) ? 1 : undefined,
      plain: plainNode(n.id) ? 1 : undefined,
    })),
    edges: G.edges.map((e, i) => ({
      key: e.key, src: e.src.id, rev: e.rev || undefined, a: e.a, b: e.b, road: e.road, roads: e.roads,
      corridor: e.corridor || undefined, kind: e.tip || (isThrough(e) ? 'through' : isStub(e) ? 'stub' : undefined), full: fullStub(e) ? 1 : undefined,
      anchors: drawAnchors(e).map(a => [+a.t.toFixed(5), r1(a.x), r1(a.y)]),
      tier: edgeTier(e),
      lod: lod.edges.has(i) ? 1 : undefined,
      local: local.edges.has(i) ? 1 : undefined,
    })),
    hidden: G.hidden.map(h => ({ key: h.e.key, src: h.e.src.id, rev: h.e.rev || undefined, group: h.group, road: h.e.road || undefined })),
    area: AREA ? { id: AREA, label: areaGroup.label, nodes: [...areaGroup.nodes].sort() } : undefined,
  };
}

// ---------- persistence (same scheme as the node picker) ----------
let rev = 0, serverMode = false, conflict = false, inflight = false, saveTimer = null;
let changeSeq = 0, savedSeq = 0;
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
function setStatus(cls, text) { const s = $('saveStatus'); s.className = cls; s.textContent = text; }

function writeBuffer() {
  try { localStorage.setItem(BUFFER_KEY, JSON.stringify({ baseRev: rev, dirty: changeSeq !== savedSeq, state: stateObj() })); } catch {}
}

function markDirty() {
  if (!ready) return;
  changeSeq++;
  writeBuffer();
  if (!serverMode) { setStatus('local', 'Browser only — not saved to disk'); return; }
  if (conflict) return;
  setStatus('pending', 'Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, SAVE_DELAY);
}

async function flush() {
  if (inflight || conflict || changeSeq === savedSeq) return;
  inflight = true;
  const seq = changeSeq;
  try {
    const r = await fetch(API, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rev, state: stateObj(), derived: derivedObj() }),
    });
    if (r.status === 409) {
      conflict = true;
      setStatus('conflict', 'Changed elsewhere — reload');
      if (!BACKGROUND) alert('The saved layout was changed by another tab or window. Your edits here are kept in this browser, but not saved. Reload to pick up the other changes.');
    } else if (!r.ok) {
      throw new Error(`HTTP ${r.status}`);
    } else {
      const j = await r.json();
      rev = j.rev;
      savedSeq = seq;
      writeBuffer();
      channel?.postMessage({ type: 'layout-saved', rev });
      scheduleAreaRefresh();
      setStatus(changeSeq === savedSeq ? 'saved' : 'pending', changeSeq === savedSeq ? `Saved ${clock(j.savedAt)}` : 'Saving…');
    }
  } catch (e) {
    setStatus('offline', 'Not saved — server unreachable');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 5000);
  } finally {
    inflight = false;
    if (!conflict && changeSeq !== savedSeq) { clearTimeout(saveTimer); saveTimer = setTimeout(flush, SAVE_DELAY); }
  }
}

window.addEventListener('beforeunload', ev => {
  if (changeSeq !== savedSeq && serverMode) { ev.preventDefault(); ev.returnValue = ''; }
});

async function loadState() {
  let buffer = null, server = null;
  try { buffer = JSON.parse(localStorage.getItem(BUFFER_KEY)); } catch {}
  try {
    const r = await fetch(API, { cache: 'no-store' });
    if (r.ok && (r.headers.get('content-type') || '').includes('json')) server = await r.json();
  } catch {}
  serverMode = !!server;
  if (server) {
    rev = server.rev;
    if (buffer?.dirty && buffer.baseRev === server.rev) { applyState(buffer.state); return { pending: true, fresh: false }; }
    if (buffer?.dirty && buffer.baseRev !== server.rev) {
      try { localStorage.setItem(BUFFER_KEY + '.orphaned', JSON.stringify(buffer)); } catch {}
    }
    if (server.state) { applyState(server.state); return { pending: false, savedAt: server.savedAt, fresh: false, stale: !!server.derivedStale }; }
    applyState(null);
    return { pending: false, fresh: true };
  }
  if (buffer?.state) { applyState(buffer.state); return { pending: false, fresh: false }; }
  applyState(null);
  return { pending: false, fresh: true };
}

function saveView() { try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch {} }
function loadView() { try { return JSON.parse(localStorage.getItem(VIEW_KEY)); } catch { return null; } }

// ---------- controls ----------
// The road point nearest the middle of the view stays where it is, so the slider morphs the map
// around what you're looking at.
const morphPt = (e, k, m, an = drawAnchors(e)) => lerp(e.coords[k], schemAt(e, e.cum[k], an), m);
$('morph').oninput = (ev) => {
  const c = [view.x + view.w / 2, view.y + view.h / 2];
  let pin = null;
  for (const e of G?.edges || []) {
    const an = drawAnchors(e);
    for (let k = 0; k < e.coords.length; k++) {
      const d = dist(morphPt(e, k, morph, an), c);
      if (!pin || d < pin.d) pin = { e, k, d };
    }
  }
  const before = pin && morphPt(pin.e, pin.k, morph);
  morph = ev.target.value / 1000;
  if (pin) {
    const after = morphPt(pin.e, pin.k, morph);
    view.x += after[0] - before[0]; view.y += after[1] - before[1];
    saveView();
  }
  if (morph !== 1) { selected.clear(); selEdge = null; selBend = null; renderSel(); }
  render();
};
$('labelMode').onchange = (ev) => { settings.labelMode = ev.target.value; render(); markDirty(); };
$('tSnap').onchange = (ev) => { settings.snap = ev.target.checked; render(); };
const syncAngleUI = () => {
  $('angleStep').value = String(settings.angleStep);
  document.querySelectorAll('.angName').forEach(x => { x.textContent = `off ${settings.angleStep}°`; });
};
$('angleStep').onchange = (ev) => { settings.angleStep = Number(ev.target.value); syncAngleUI(); render(); markDirty(); };
$('btnFixSides').onclick = () => {
  setMorph(1);
  pushHistory();
  const before = checkSides().length;
  const n = fixSides();
  if (!n) { history.pop(); flashHint('Couldn\'t fix these automatically — move the lines by hand'); return; }
  const left = checkSides().length;
  flashHint(`Fixed ${before - left} of ${before}${left ? ' — move the rest by hand' : ''}`);
  markDirty(); render();
};
$('tGuard').onchange = (ev) => { settings.guard = ev.target.checked; };
// Dead-end zoom level: a log slider from 2 to 200 m per pixel.
let lastDeadEnds = 25;
const setDeadEnds = (z) => { pushHistory(); settings.deadEnds = z; if (z != null) lastDeadEnds = z; markDirty(); render(); };
$('tDeadEnds').onchange = (ev) => setDeadEnds(ev.target.checked ? lastDeadEnds : null);
$('deadEndsZoom').oninput = (ev) => { settings.deadEnds = lastDeadEnds = Math.round(zFromSlider(+ev.target.value) * 10) / 10; render(); };
$('deadEndsZoom').onchange = () => markDirty();
$('btnDeadEndsHere').onclick = () => setDeadEnds(Math.round(upp() * 10) / 10);
$('placeQ').oninput = renderPlaceResults;
$('btnPlaceHand').onclick = () => setPlacingHand(!placingHand);
$('placeList').onclick = (ev) => { const row = ev.target.closest('[data-pl]'); if (row) selectPlace(row.dataset.pl, true); };
const osmLoaded = fetch('../../data/places-osm.json', { cache: 'no-store' }).then(r => (r.ok ? r.json() : { places: [] })).then(d => { osmPlaces = d.places || []; renderPlaceResults(); }).catch(() => {});
$('tOff').onchange = (ev) => { settings.offAngle = ev.target.checked; render(); };
$('tStubSnap').onchange = (ev) => { settings.stubSnap = ev.target.checked; };
$('tStubMarks').onchange = (ev) => { settings.stubMarks = ev.target.checked; render(); };
$('tGeo').onchange = (ev) => { settings.ghost = ev.target.checked; render(); };
$('evenness').oninput = (ev) => { settings.evenness = ev.target.value / 100; };
$('evenness').onchange = () => markDirty();
$('btnStraighten').onclick = () => { setMorph(1); straighten(); };
$('btnHairpins').onclick = () => {
  setMorph(1);
  pushHistory();
  const n = findHairpins();
  if (!n) { history.pop(); flashHint('No new hairpins found'); return; }
  flashHint(`Added ${n} bend${n === 1 ? '' : 's'}`);
  markDirty(); render();
};
$('btnUndo').onclick = undo;
$('btnUnpin').onclick = () => {
  pushHistory();
  pos.forEach(p => p.pin = false);
  bends.forEach(list => list.forEach(b => b.pin = false));
  markDirty(); render(); renderSel();
};
$('btnReset').onclick = () => {
  if (!confirm('Start the layout over from real geography? (Undo can bring it back.)')) return;
  pushHistory();
  for (const [id, n] of G.nodes) pos.set(id, { x: n.geo[0], y: n.geo[1], pin: false });
  bends = new Map();
  selected.clear(); selEdge = null; selBend = null;
  markDirty(); render(); renderSel();
};
$('btnFit').onclick = fit;
$('btnEvenStubs').onclick = () => {
  setMorph(1);
  pushHistory();
  const { n, skipped } = evenStubs();
  if (n) markDirty();
  render();
  flashHint(`${n} stub${n === 1 ? '' : 's'} evened out${skipped ? `; ${skipped} left (they'd cross a line, or bend too close to their tip)` : ''}`);
};
$('btnStubs').onclick = () => {
  setMorph(1);
  pushHistory();
  tidyStubs(true);
  markDirty(); render();
};

function setMorph(m) { morph = m; $('morph').value = Math.round(m * 1000); }

function setSourceLine() {
  if (AREA) {
    $('sourceLine').innerHTML = `The streets of this neighborhood, a map of their own · <a href="./">← Main layout</a>`;
    return;
  }
  const hiddenN = groups.filter(g => g.kind === 'exit' || g.kind === 'branch' || g.kind === 'area').reduce((n, g) => n + g.nodes.length, 0);
  $('sourceLine').innerHTML = `Graph from the <a href="../node-picker/">node picker</a>, saved ${esc(new Date(derived.generatedAt).toLocaleString())}` +
    (hiddenN ? ` · ${hiddenN} node${hiddenN === 1 ? '' : 's'} collapsed` : '');
}

// ---------- tools shell / live updates ----------
// tools/index.html shows the node picker, this editor and the public preview as tabs.
const shell = window.parent !== window ? window.parent.subwayShell : null;
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('subway' + SCOPE) : null;
if (channel) channel.onmessage = (ev) => { if (ev.data?.type === 'graph-saved') reloadGraph(); };

// The node picker saved a new graph: rebuild on it, keeping this layout.
async function reloadGraph() {
  if (!ready) return;
  if (animating || drag) { setTimeout(reloadGraph, 500); return; }
  let d;
  try { d = await (await fetch(DERIVED_URL, { cache: 'no-store' })).json(); } catch { return; }
  if (d.generatedAt === derived.generatedAt) return;
  const st = stateObj();
  derived = d; G = null;
  const added = applyState(st);
  selected.clear(); selEdge = null; selBend = null;
  setSourceLine(); render(); renderSel();
  flashHint(`Graph updated from the node picker${added ? ` · ${added} new node${added === 1 ? '' : 's'} placed` : ''}`);
  markDirty();   // the derived file is tied to the graph it was made from
}

// Exposed once booted (the shell waits for it).
const focusApi = {
  get() {
    if (!G) return null;
    const c = [view.x + view.w / 2, view.y + view.h / 2];
    let best = null;
    G.edges.forEach((e) => { const r = schemProject(e, c); if (!best || r.d < best.d) best = { e, ...r }; });
    const id = selected.size === 1 ? [...selected][0] : null;
    const node = id && !G.nodes.get(id).open ? id : null;
    const [lat, lon] = unproj(best ? realAt(best.e, best.t) : c);
    return { lat, lon, mpp: upp(), node };
  },
  set(f) {
    if (!G || !f) return;
    let at = null;
    if (f.node && G.nodes.has(f.node)) { at = xy(pos.get(f.node)); selected = new Set([f.node]); selEdge = null; selBend = null; }
    else if (f.lat != null) { const r = realToSchematic(f.lat, f.lon); if (r) at = r.schematic; }
    if (!at) return;
    const [W, H] = stageSize();
    if (f.mpp) view.w = Math.max(200, Math.min(W * f.mpp, 200000));
    view.h = view.w * H / W;
    view.x = at[0] - view.w / 2; view.y = at[1] - view.h / 2;
    render(); renderSel(); saveView();
  },
};

// ---------- neighborhood maps ----------
// Is a layout's derived file out of date? (g: the neighborhood, for its own map.)
function derivedStale(d, g) {
  return (d.version || 0) < DERIVED_VERSION || d.graphGeneratedAt !== derived.generatedAt ||
    (g && d.area?.nodes?.join() !== [...g.nodes].sort().join());
}
// Each neighborhood's own map is derived from the graph and from the neighborhood's junctions in the
// main layout. Once the main layout is saved with either changed, the main editor brings the maps up
// to date: each out-of-date one is opened out of sight (?area=g35&background), saves and is closed.
let areaTimer = null, areaBusy = false;
function scheduleAreaRefresh() {
  if (AREA || !serverMode) return;
  clearTimeout(areaTimer);
  areaTimer = setTimeout(refreshAreas, 2000);
}
async function refreshAreas() {
  if (areaBusy) return scheduleAreaRefresh();
  if (changeSeq !== savedSeq) return;   // the next save schedules it again
  areaBusy = true;
  const was = $('saveStatus').textContent;
  try {
    for (const g of groups.filter(x => x.kind === 'area')) {
      let d = null;
      let edited = false;   // its state changed without the editor (an agent, a merge)
      try { const r = await fetch(`../../data/layout-${g.id}-derived.json`, { cache: 'no-store' }); if (r.ok) d = await r.json(); } catch {}
      if (d) try { const r = await fetch(`../../api/layout-${g.id}`, { cache: 'no-store' }); if (r.ok) edited = !!(await r.json()).derivedStale; } catch {}
      if (!d || !(edited || derivedStale(d, g))) continue;   // no map of its own yet, or up to date
      setStatus('pending', `Updating the ${g.label} map…`);
      const ok = await refreshArea(g.id);
      if (!ok) flashHint(`Couldn't update the ${g.label} map; open it to update it`);
    }
  } finally {
    areaBusy = false;
    if (changeSeq === savedSeq && !conflict) setStatus('saved', was);
  }
}
function refreshArea(id) {
  return new Promise((resolve) => {
    const f = document.createElement('iframe');
    // Laid out (the editor needs a size) but out of sight.
    f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1000px;height:700px;visibility:hidden';
    f.src = `?area=${encodeURIComponent(id)}&background`;
    const done = (ok) => { clearTimeout(timer); window.removeEventListener('message', onMsg); f.remove(); resolve(ok); };
    const onMsg = (ev) => { if (ev.source === f.contentWindow && ev.data?.type === 'area-refreshed') done(!!ev.data.ok); };
    const timer = setTimeout(() => done(false), 60000);
    window.addEventListener('message', onMsg);
    document.body.appendChild(f);
  });
}

// ---------- boot ----------
async function boot() {
  try {
    const r = await fetch(DERIVED_URL, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    derived = await r.json();
  } catch (e) {
    $('loading').innerHTML = 'No graph yet. Pick some nodes in the <a href="../node-picker/">node picker</a> first<br>(it writes data/graph-derived.json when it saves).';
    return;
  }
  if (AREA) {
    // A neighborhood's map: which junctions it has, and its name, come from the main layout.
    try {
      const main = (await (await fetch('../../api/layout', { cache: 'no-store' })).json()).state || {};
      mainGroups = main.groups || []; mainRoads = main.roads || {}; mainSettings = main.settings || {};
      areaGroup = mainGroups.find(g => g.id === AREA && g.kind === 'area');
    } catch {}
    if (!areaGroup) { $('loading').innerHTML = `There's no neighborhood ${esc(AREA)} in the main layout. <a href="./">Back to the main layout</a>`; return; }
    document.title = `${areaGroup.label} — Layout Editor`;
    document.querySelector('.titlebar h1').innerHTML = `${esc(areaGroup.label)} <span style="font-weight:400;color:var(--muted)">map</span>`;
  }
  const st = await loadState();
  setSourceLine();
  $('labelMode').value = settings.labelMode; $('tSnap').checked = settings.snap; syncAngleUI();
  $('evenness').value = Math.round(settings.evenness * 100);
  $('loading').remove();
  const v = loadView();
  if (v && v.w) { view = v; render(); } else fit();
  initMini();
  ready = true;
  renderSel();
  if (st.fresh) {
    // First run: start from geography, bend the obvious hairpins, then straighten. A neighborhood's
    // roads start with the styles they have on the main map.
    if (AREA) {
      const { deadEnds, ...rest } = mainSettings;   // zooming out to hide roads is for the big map
      Object.assign(settings, rest);
      $('labelMode').value = settings.labelMode; syncAngleUI(); $('evenness').value = Math.round(settings.evenness * 100);
      roadPrefs = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(mainRoads).filter(([r]) => G.roads.has(r)))));
      computeRoadStyles();
    }
    for (const [id, n] of G.nodes) pos.set(id, { x: n.geo[0], y: n.geo[1], pin: false });
    findHairpins();
    history = [];
    fit();
    straighten();
  } else if (st.pending) {
    markDirty();
  } else {
    setStatus(serverMode ? 'saved' : 'local', serverMode ? (st.savedAt ? `Saved ${clock(st.savedAt)}` : 'Nothing to save yet') : 'Browser only — not saved to disk');
  }
  // The derived file is rewritten if it's out of date: from an older version of this editor, made
  // from an older graph, or (a neighborhood's map) for a different set of the neighborhood's junctions.
  // Or if its state was changed without the editor (an agent's edit, a merge: derivedStale).
  if (serverMode && !st.fresh && !st.pending && st.stale) markDirty();
  else if (serverMode && !st.fresh && !st.pending) {
    try {
      const d = await (await fetch(`../../data/layout${AREA ? `-${AREA}` : ''}-derived.json`, { cache: 'no-store' })).json();
      if (derivedStale(d, areaGroup)) markDirty();
    } catch { markDirty(); }
  }
  if (BACKGROUND) {
    clearTimeout(saveTimer);
    await flush();
    parent.postMessage({ type: 'area-refreshed', id: AREA, ok: !conflict && changeSeq === savedSeq }, location.origin);
    return;
  }
  if (!AREA) scheduleAreaRefresh();
  window.subwayFocus = focusApi;
  window.layoutEditor = { get G() { return G; }, collapse, expandGroup, branchFrom, get groups() { return groups; },
    selectEdge(i) { selected.clear(); selEdge = i; render(); renderSel(); }, selectNodes(ids) { selected = new Set(ids); selEdge = null; render(); renderSel(); },
    checkSides, checkCrossings, fixSides, realToSchematic, schemAt, realAt, straighten, findHairpins, flush, stateObj, derivedObj,
    get pos() { return pos; }, get bends() { return bends; }, get view() { return view; },
    // For the Nodes tab, which shows the OpenStreetMap places and adds them here (this editor owns the list).
    area: AREA ? { id: AREA, label: areaGroup.label } : null, selectPlace,
    get places() { return places; }, get osmPlaces() { return osmPlaces; }, osmLoaded,
    // Meters from a spot to the line a place there would go on.
    placeOff(o) { const s = snapReal(proj(o.lat, o.lon), o.street); return s ? s.d : Infinity; },
    addOsmPlace(osm) {
      const had = places.find(pl => pl.id === osm), o = osmPlaces.find(x => x.osm === osm);
      if (had || !o) { if (had) selectPlace(had.id, true); return had || null; }
      const [icon, type] = placeKind(o.kind);
      addPlace({ name: o.name, icon, type, osm: o.osm, lat: o.lat, lon: o.lon, street: o.street });
      renderPlaceResults();
      return places.find(pl => pl.id === osm) || null;
    },
    removePlace(id) {
      if (!places.some(pl => pl.id === id)) return;
      pushHistory(); places = places.filter(pl => pl.id !== id);
      if (selPlace === id) selPlace = null;
      markDirty(); render(); renderSel(); renderPlaces(); renderPlaceResults();
    } };
}
boot();

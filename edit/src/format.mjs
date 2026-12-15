// How the editing state is written to the data repo: one file per store (graph.json, layout.json,
// layout-g35.json…). Objects and lists of objects get one entry per line, and small values (a junction's
// [x, y, pin]) stay on the line with their key, so moving a junction is a one-line diff.
//
// Any valid JSON reads back the same; this is only the layout the Worker writes. An agent may write the
// files any way it likes (`node scripts/data.mjs format` tidies them).

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const leaf = (v) => !isObj(v) && !(Array.isArray(v) && v.some((x) => isObj(x) || (Array.isArray(x) && x.some(isObj))));

export function format(v, ind = '') {
  if (leaf(v) && JSON.stringify(v).length <= 160) return JSON.stringify(v);
  const next = ind + ' ';
  if (Array.isArray(v)) return v.length ? `[\n${v.map((x) => next + format(x, next)).join(',\n')}\n${ind}]` : '[]';
  const ks = Object.keys(v).filter((k) => v[k] !== undefined);
  return ks.length ? `{\n${ks.map((k) => `${next}${JSON.stringify(k)}: ${format(v[k], next)}`).join(',\n')}\n${ind}}` : '{}';
}

export const formatFile = (v) => format(v) + '\n';

// The stores: graph (node picker), layout (layout editor), layout-g35 (a neighborhood's own map).
export const STORE_RE = /^(graph|layout|layout-g\d+)$/;
export const isStore = (name) => STORE_RE.test(name);

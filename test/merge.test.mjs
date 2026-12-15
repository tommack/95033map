// The data repo's merge (edit/src/merge.mjs): bringing a draft up to date with what's published.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { merge3, mergeStores } from '../edit/src/merge.mjs';
import { format, formatFile } from '../edit/src/format.mjs';

const layout = (over = {}) => ({ version: 1, settings: { grid: 10 }, roads: {}, groups: [], places: [], nodes: { 1: [0, 0], 2: [10, 0], 3: [20, 0] }, bends: {}, ...over });

test('edits to different items both survive', () => {
  const base = layout();
  const draft = layout({ nodes: { ...base.nodes, 1: [5, 5] } });
  const pub = layout({ nodes: { ...base.nodes, 3: [25, 0, 1] }, roads: { 'Summit Road': { tier: 'major' } } });
  const { value, conflicts } = merge3(base, draft, pub);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(value.nodes, { 1: [5, 5], 2: [10, 0], 3: [25, 0, 1] });
  assert.deepEqual(value.roads, { 'Summit Road': { tier: 'major' } });
});

test('the same junction moved on both sides is a conflict, settled by resolve', () => {
  const base = layout();
  const draft = layout({ nodes: { ...base.nodes, 2: [11, 1] } });
  const pub = layout({ nodes: { ...base.nodes, 2: [12, 2] } });
  const r = merge3(base, draft, pub);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].path, '$.nodes.2');
  assert.equal(r.conflicts[0].kind, 'both changed');
  assert.deepEqual(r.value.nodes[2], [11, 1]);
  const s = merge3(base, draft, pub, { resolve: { '$.nodes.2': 'published' } });
  assert.deepEqual(s.conflicts, []);
  assert.deepEqual(s.value.nodes[2], [12, 2]);
});

test('lists of objects with ids merge by id, keeping new items in place', () => {
  const g = (id, label) => ({ id, kind: 'area', label, nodes: [] });
  const base = layout({ groups: [g('g1', 'A'), g('g2', 'B')] });
  const draft = layout({ groups: [g('g1', 'A'), g('g500123', 'New'), g('g2', 'B')] });
  const pub = layout({ groups: [g('g1', 'A2')] });   // g2 deleted, g1 renamed
  const { value, conflicts } = merge3(base, draft, pub);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(value.groups.map((x) => [x.id, x.label]), [['g1', 'A2'], ['g500123', 'New']]);
});

test('deleted on one side, changed on the other', () => {
  const base = layout({ places: [{ id: 'node/1', name: 'Store' }] });
  const draft = layout({ places: [] });
  const pub = layout({ places: [{ id: 'node/1', name: 'Store & Deli' }] });
  const r = merge3(base, draft, pub);
  assert.equal(r.conflicts[0].kind, 'draft deleted, published changed');
  assert.equal(r.conflicts[0].path, '$.places[node/1]');
});

test("the node picker's active node is never a conflict", () => {
  const base = { version: 3, active: null, nodes: [] };
  const { stores, conflicts } = mergeStores({ graph: base }, { graph: { ...base, active: 'a' } }, { graph: { ...base, active: 'b' } });
  assert.deepEqual(conflicts, []);
  assert.equal(stores.graph.active, 'a');
});

test('a store only one side has (a new neighborhood map) is kept', () => {
  const { stores, conflicts } = mergeStores({ layout: layout() }, { layout: layout(), 'layout-g500123': layout() }, { layout: layout() });
  assert.deepEqual(conflicts, []);
  assert.ok(stores['layout-g500123']);
});

test('the file format reads back the same, one junction per line', () => {
  const state = JSON.parse(readFileSync(new URL('../data/layout.json', import.meta.url), 'utf8')).state;
  const text = formatFile(state);
  assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(state)));
  const id = Object.keys(state.nodes)[0];
  assert.ok(text.includes(`\n  ${JSON.stringify(id)}: ${JSON.stringify(state.nodes[id])}`));
  assert.equal(format({ a: undefined, b: 1 }), '{\n "b": 1\n}');
});

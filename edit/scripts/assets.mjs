// Copies what the editors need into dist/, which wrangler serves as the Worker's static assets:
// tools/, site/ (for the preview; not its built data), and the reference data the editors read.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.resolve(ROOT, 'edit/dist');
await fs.rm(OUT, { recursive: true, force: true });
await fs.cp(path.join(ROOT, 'tools'), path.join(OUT, 'tools'), { recursive: true });
await fs.cp(path.join(ROOT, 'site'), path.join(OUT, 'site'), { recursive: true, filter: (src) => !/[/\\]site[/\\](data|recent)([/\\]|$)/.test(src) });
await fs.mkdir(path.join(OUT, 'data'));
for (const f of ['roads.json', 'places-osm.json', 'zcta95033.geojson']) await fs.copyFile(path.join(ROOT, 'data', f), path.join(OUT, 'data', f));
console.log(`edit/dist: tools, site, data (${(await fs.readdir(path.join(OUT, 'data'))).join(', ')})`);

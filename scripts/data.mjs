// The data repo (the editing state: graph.json, layout*.json, slugs.json), for working on it from
// this computer, e.g. a coding agent editing a draft. It lives in Cloudflare Artifacts, repo
// 95033map-data in namespace 95033map; see its README for how drafts work.
//
//   node scripts/data.mjs clone [dir]     # clones it (default ../data), signed in through wrangler
//   node scripts/data.mjs format [dir]    # rewrites the store files one entry per line, as the editors do
//   node scripts/data.mjs credential      # (git's credential helper; set up by clone)
//
// No token is stored: git asks `data.mjs credential` whenever it needs one, which gets a short-lived
// one from wrangler (logged in to the Cloudflare account: `npx wrangler login`).

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatFile, isStore } from '../edit/src/format.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAMESPACE = '95033map', REPO = '95033map-data';
const wrangler = (...args) => execFileSync('npx', ['wrangler', ...args], { cwd: path.join(ROOT, 'edit'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function token(ttl = 3600) {
  const out = JSON.parse(wrangler('artifacts', 'repos', 'issue-token', REPO, '--namespace', NAMESPACE, '--scope', 'write', '--ttl', String(ttl), '--json'));
  const t = out.token ?? out.plaintext ?? out;
  return String(t).split('?expires=')[0];
}

function remote() {
  const info = JSON.parse(wrangler('artifacts', 'repos', 'get', REPO, '--namespace', NAMESPACE, '--json'));
  return info.remote ?? info.result?.remote;
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'credential') {
  // git credential helper protocol: answer "get" with a username and password.
  if (process.argv[4] === 'get' || arg === 'get') process.stdout.write(`username=x\npassword=${token()}\n`);
} else if (cmd === 'clone') {
  const dir = path.resolve(arg || path.join(ROOT, '..', 'data'));
  const helper = `!node ${JSON.stringify(fileURLToPath(import.meta.url))} credential`;
  // The empty helper first clears any global ones (e.g. osxkeychain), which would save a short-lived
  // token and keep offering it after it expires.
  execFileSync('git', ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'clone', remote(), dir], { stdio: 'inherit' });
  execFileSync('git', ['-C', dir, 'config', 'credential.helper', '']);
  execFileSync('git', ['-C', dir, 'config', '--add', 'credential.helper', helper]);
  console.log(`${dir}: drafts are branches draft/<name>; see README.md there.`);
} else if (cmd === 'format') {
  const dir = path.resolve(arg || path.join(ROOT, '..', 'data'));
  for (const f of await fs.readdir(dir)) {
    if (!isStore(f.replace(/\.json$/, '')) || !f.endsWith('.json')) continue;
    const file = path.join(dir, f), text = await fs.readFile(file, 'utf8');
    const out = formatFile(JSON.parse(text));
    if (out !== text) { await fs.writeFile(file, out); console.log(`formatted ${f}`); }
  }
} else {
  console.error('usage: node scripts/data.mjs clone [dir] | format [dir]');
  process.exitCode = 1;
}

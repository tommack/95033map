// The data repo (Cloudflare Artifacts), held as a full clone in memory: refs, reading the files at a
// commit, writing a commit, pushing. There's no working tree: commits are built from blobs and trees.
//
// Branches: main is what's published; draft/<name> are drafts. Tags: pub-<n> for each publication,
// archive/<draft>-<time> for deleted drafts.

import git from 'isomorphic-git';
import http from 'isomorphic-git/http/web';
import { MemoryFS } from './memory-fs.js';

export const REPO = '95033map-data';
const DIR = '/repo';
const FETCH_EVERY_MS = 5000;
const enc = new TextEncoder(), dec = new TextDecoder();

export class DataRepo {
  constructor(env) {
    this.env = env;
    this.fs = null;
    this.url = null;
    this.token = null;   // { secret, until }
    this.fetchedAt = 0;
  }

  async auth() {
    if (this.token && this.token.until > Date.now() + 60e3 && this.url) return this.token.secret;
    const repo = await this.env.ARTIFACTS.get(REPO);
    try {
      if (!this.url) this.url = (await repo.info()).remote;
      const tok = await repo.createToken('write', 3600);
      this.token = { secret: String(tok.plaintext ?? tok.token ?? tok).split('?expires=')[0], until: Date.now() + 3600e3 };
    } finally {
      repo[Symbol.dispose]?.();
    }
    return this.token.secret;
  }

  async opts() {
    const secret = await this.auth();
    return { fs: this.fs, http, dir: DIR, url: this.url, onAuth: () => ({ username: 'x', password: secret }) };
  }

  // Up to date with the remote (at most every few seconds unless forced).
  async fetch({ force = false } = {}) {
    if (!this.fs) {
      this.fs = new MemoryFS();
      await this.fs.promises.mkdir(DIR);
      try {
        await git.clone({ ...(await this.opts()), noCheckout: true, singleBranch: false });
      } catch (e) {
        this.fs = null;
        throw e;
      }
    } else if (force || Date.now() - this.fetchedAt > FETCH_EVERY_MS) {
      await git.fetch({ ...(await this.opts()), singleBranch: false, tags: true, prune: true, pruneTags: true });
    } else {
      return;
    }
    this.fetchedAt = Date.now();
  }

  // { 'main': oid, 'draft/x': oid, … } as of the last fetch.
  async branches() {
    const names = await git.listBranches({ fs: this.fs, dir: DIR, remote: 'origin' });
    const out = {};
    for (const b of names) if (b !== 'HEAD') out[b] = await git.resolveRef({ fs: this.fs, dir: DIR, ref: `refs/remotes/origin/${b}` });
    return out;
  }

  async head(branch) {
    try { return await git.resolveRef({ fs: this.fs, dir: DIR, ref: `refs/remotes/origin/${branch}` }); } catch { return null; }
  }

  async tags() {
    const names = await git.listTags({ fs: this.fs, dir: DIR });
    const out = {};
    for (const t of names) out[t] = await git.resolveRef({ fs: this.fs, dir: DIR, ref: `refs/tags/${t}` });
    return out;
  }

  async commitInfo(oid) {
    const { commit } = await git.readCommit({ fs: this.fs, dir: DIR, oid });
    return { oid, message: commit.message.trim(), author: commit.author.name, email: commit.author.email,
      at: new Date(commit.author.timestamp * 1000).toISOString(), parents: commit.parent };
  }

  // The top-level files at a commit: { 'graph.json': text, … }.
  async files(oid) {
    const { tree } = await git.readTree({ fs: this.fs, dir: DIR, oid });
    const out = {};
    for (const e of tree) {
      if (e.type !== 'blob') continue;
      const { blob } = await git.readBlob({ fs: this.fs, dir: DIR, oid: e.oid });
      out[e.path] = dec.decode(blob);
    }
    return out;
  }

  // Is `ancestor` in the history of `oid` (or the same commit)?
  async contains(oid, ancestor) {
    if (oid === ancestor) return true;
    return git.isDescendent({ fs: this.fs, dir: DIR, oid, ancestor, depth: -1 });
  }

  async mergeBase(a, b) {
    const [base] = await git.findMergeBase({ fs: this.fs, dir: DIR, oids: [a, b] });
    return base || null;
  }

  // A commit on `parents[0]`'s tree with `changes` applied ({ path: text, or null to delete}).
  async commit({ parents, changes, message, author }) {
    const { fs } = this;
    const entries = new Map();
    if (parents[0]) {
      const { tree } = await git.readTree({ fs, dir: DIR, oid: parents[0] });
      for (const e of tree) entries.set(e.path, e);
    }
    for (const [path, text] of Object.entries(changes)) {
      if (text == null) { entries.delete(path); continue; }
      const oid = await git.writeBlob({ fs, dir: DIR, blob: enc.encode(text) });
      entries.set(path, { mode: '100644', path, oid, type: 'blob' });
    }
    const tree = await git.writeTree({ fs, dir: DIR, tree: [...entries.values()] });
    const now = Math.floor(Date.now() / 1000);
    const who = { name: author?.name || 'map-edit', email: author?.email || 'map-edit@95033map.com', timestamp: now, timezoneOffset: 0 };
    return git.writeCommit({ fs, dir: DIR, commit: {
      message: message.endsWith('\n') ? message : message + '\n', tree, parent: parents.filter(Boolean),
      author: who, committer: { name: 'map-edit', email: 'map-edit@95033map.com', timestamp: now, timezoneOffset: 0 },
    } });
  }

  // Points the remote's ref (refs/heads/… or refs/tags/…) at oid; null deletes it. Without force, only a
  // fast-forward. -> true, or false if the remote refused (it moved: fetch and try again).
  async push(ref, oid, { force = false } = {}) {
    const local = ref.startsWith('refs/tags/') ? ref : `refs/heads/${ref.replace(/^refs\/heads\//, '')}`;
    const opts = await this.opts();
    // A delete is pushed from a local ref too: point it at what the remote has.
    const value = oid || (local.startsWith('refs/heads/') ? await this.head(local.slice(11)) : await git.resolveRef({ fs: this.fs, dir: DIR, ref: local }).catch(() => null));
    if (!value) return !oid;
    await git.writeRef({ fs: this.fs, dir: DIR, ref: local, value, force: true });
    let res;
    try {
      res = await git.push({ ...opts, ref: local, remoteRef: local, force, delete: !oid });
    } catch (e) {
      if (/rejected|not a fast-forward|PushRejected|failed to update|fetch first/i.test(`${e.code} ${e.message}`)) return false;
      throw e;
    }
    if (!res.ok) return false;
    if (local.startsWith('refs/heads/')) {
      const remote = `refs/remotes/origin/${local.slice('refs/heads/'.length)}`;
      if (oid) await git.writeRef({ fs: this.fs, dir: DIR, ref: remote, value: oid, force: true });
      else await git.deleteRef({ fs: this.fs, dir: DIR, ref: remote }).catch(() => {});
    } else if (!oid) {
      await git.deleteRef({ fs: this.fs, dir: DIR, ref: local }).catch(() => {});
    }
    return true;
  }
}

// A small in-memory file system with the promise API isomorphic-git needs (Workers have no disk).

const err = (code, p) => Object.assign(new Error(`${code}: ${p}`), { code });
const norm = (p) => {
  const out = [];
  for (const seg of String(p).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return '/' + out.join('/');
};
const parent = (p) => norm(p).split('/').slice(0, -1).join('/') || '/';
let ino = 1;

class Stat {
  constructor(node) {
    this.type = node.dir ? 'dir' : 'file';
    this.mode = node.dir ? 0o40755 : 0o100644;
    this.size = node.dir ? 0 : node.data.length;
    this.ino = node.ino; this.mtimeMs = node.mtime; this.ctimeMs = node.mtime;
    this.uid = 1; this.gid = 1; this.dev = 1;
  }
  isFile() { return this.type === 'file'; }
  isDirectory() { return this.type === 'dir'; }
  isSymbolicLink() { return false; }
}

export class MemoryFS {
  constructor() {
    this.nodes = new Map([['/', { dir: true, ino: ino++, mtime: Date.now() }]]);
    const self = this;
    const enc = new TextEncoder(), dec = new TextDecoder();
    this.promises = {
      async readFile(p, opts) {
        const n = self.nodes.get(norm(p));
        if (!n) throw err('ENOENT', p);
        if (n.dir) throw err('EISDIR', p);
        const enc8 = typeof opts === 'string' ? opts : opts?.encoding;
        return enc8 ? dec.decode(n.data) : n.data;
      },
      async writeFile(p, data) {
        p = norm(p);
        const dirNode = self.nodes.get(parent(p));
        if (!dirNode) throw err('ENOENT', p);
        if (!dirNode.dir) throw err('ENOTDIR', p);
        const bytes = typeof data === 'string' ? enc.encode(data) : new Uint8Array(data.buffer ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data);
        self.nodes.set(p, { dir: false, data: bytes, ino: self.nodes.get(p)?.ino ?? ino++, mtime: Date.now() });
      },
      async unlink(p) {
        p = norm(p);
        const n = self.nodes.get(p);
        if (!n) throw err('ENOENT', p);
        if (n.dir) throw err('EISDIR', p);
        self.nodes.delete(p);
      },
      async readdir(p) {
        p = norm(p);
        const n = self.nodes.get(p);
        if (!n) throw err('ENOENT', p);
        if (!n.dir) throw err('ENOTDIR', p);
        const pre = p === '/' ? '/' : p + '/';
        const out = [];
        for (const k of self.nodes.keys()) if (k !== p && k.startsWith(pre) && !k.slice(pre.length).includes('/')) out.push(k.slice(pre.length));
        return out;
      },
      async mkdir(p) {
        p = norm(p);
        if (self.nodes.has(p)) throw err('EEXIST', p);
        if (!self.nodes.get(parent(p))) throw err('ENOENT', p);
        self.nodes.set(p, { dir: true, ino: ino++, mtime: Date.now() });
      },
      async rmdir(p) {
        p = norm(p);
        if (!self.nodes.has(p)) throw err('ENOENT', p);
        if ((await self.promises.readdir(p)).length) throw err('ENOTEMPTY', p);
        self.nodes.delete(p);
      },
      async stat(p) {
        const n = self.nodes.get(norm(p));
        if (!n) throw err('ENOENT', p);
        return new Stat(n);
      },
      async lstat(p) { return self.promises.stat(p); },
      async readlink(p) { throw err('ENOENT', p); },
      async symlink(_t, p) { throw err('EPERM', p); },
      async chmod() {},
    };
  }
}

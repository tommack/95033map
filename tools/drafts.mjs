// The drafts menu in the tools' tab bar, online only (edit.95033map.com, where the tools are served
// under /draft/<name>/): which draft you're editing, switching drafts, starting one, bringing one up to
// date with what's published (choosing a side where both changed the same thing), publishing, and
// putting an earlier publication back. See edit/src/index.js for the API.

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
async function api(method, path, body) {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  return { status: r.status, ...j };
}

function init(draft) {
  const shell = window.subwayShell;
  const nav = document.querySelector('nav');
  const btn = document.createElement('button');
  btn.id = 'draftBtn';
  btn.innerHTML = `Draft <b>${esc(draft)}</b> <span class="badge"></span> ▾`;
  nav.querySelector('b').after(btn);
  const panel = document.createElement('div');
  panel.id = 'draftPanel';
  panel.hidden = true;
  document.body.appendChild(panel);
  const dialog = document.createElement('dialog');
  dialog.id = 'conflicts';
  document.body.appendChild(dialog);
  const toast = document.createElement('div');
  toast.id = 'draftToast';
  toast.hidden = true;
  document.body.appendChild(toast);
  let list = null, pubs = null, busy = false;

  const say = (msg, ms = 4000) => {
    toast.textContent = msg; toast.hidden = false;
    clearTimeout(say.t); say.t = setTimeout(() => { toast.hidden = true; }, ms);
  };
  btn.onclick = () => { panel.hidden = !panel.hidden; if (!panel.hidden) refresh(true); };
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !panel.hidden) panel.hidden = true; });
  document.addEventListener('pointerdown', (ev) => { if (!panel.hidden && !panel.contains(ev.target) && !btn.contains(ev.target)) panel.hidden = true; });

  // Saves the editors' pending edits, so what's sent to the server is what's on screen.
  async function flushEditors() {
    for (const f of document.querySelectorAll('main iframe')) {
      try { await (f.contentWindow.nodePicker || f.contentWindow.layoutEditor)?.flush?.(); } catch {}
    }
  }

  async function refresh(withPubs = false) {
    const r = await api('GET', '/api/drafts');
    if (r.error) { panel.innerHTML = `<p class="err">${esc(r.error)}</p>`; return; }
    list = r;
    if (withPubs) { const p = await api('GET', '/api/publications'); if (!p.error) pubs = p.publications; }
    render();
  }

  function render() {
    const me = list.drafts.find((d) => d.name === draft);
    const badge = btn.querySelector('.badge');
    badge.className = 'badge' + (!me ? ' gone' : !me.upToDate ? ' behind' : me.live ? ' live' : me.unpublished ? ' changed' : '');
    badge.title = !me ? 'deleted' : !me.upToDate ? 'Behind what’s published' : me.live ? 'Same as the public map' : me.unpublished ? 'Unpublished changes' : '';
    if (panel.hidden) return;
    const status = [];
    if (!me) status.push('<p class="err">This draft no longer exists.</p>');
    else {
      if (me.live) status.push('<p>This is what’s on 95033map.com.</p>');
      else if (!me.upToDate) status.push('<p class="warn">Something was published since this draft started: bring it up to date before publishing.</p>');
      else status.push(me.unpublished ? '<p>Has changes that aren’t published.</p>' : '<p>No changes from what’s published.</p>');
      if (me.stale.length) status.push(`<p class="warn">Changed outside the editors (${esc(me.stale.join(', '))}): the editors need to bring what they derive up to date before publishing. <button data-act="derive">Update now</button></p>`);
      if (me.editing.length) status.push('<p class="muted">Edits are saved; they go into the draft’s history after a short pause.</p>');
      status.push(`<p class="muted">Last: ${esc(me.last.message.split('\n')[0])} · ${esc(me.last.author)} · ${ago(me.last.at)}</p>`);
    }
    const others = list.drafts.map((d) => `<li class="${d.name === draft ? 'on' : ''}">
      <a href="/draft/${encodeURIComponent(d.name)}/tools/${location.hash}">${esc(d.name)}</a>
      ${d.live ? '<span class="tag live">live</span>' : ''}${!d.upToDate ? '<span class="tag behind">behind</span>' : ''}${d.stale.length ? '<span class="tag behind">needs update</span>' : ''}
      <div class="muted">${esc(d.last.message.split('\n')[0])} · ${esc(d.last.author)} · ${ago(d.editedAt)}</div></li>`).join('');
    const pubList = (pubs || []).slice(0, 8).map((p) => `<li>
      <b>${p.n}</b> ${p.live ? '<span class="tag live">live</span>' : `<button data-act="restore" data-n="${p.n}">Put back</button>`}
      <div class="muted">${p.restoredFrom ? `publication ${p.restoredFrom} again` : p.seeded ? 'first online' : `from ${esc(p.draft)}`} · ${esc(p.by || '')} · ${p.at ? ago(p.at) : ''}</div></li>`).join('');
    panel.innerHTML = `
      <section><h3>${esc(draft)}</h3>${status.join('')}
        ${me ? `<div class="row">
          <button data-act="update" ${me.upToDate ? 'disabled' : 'class="primary"'}>Bring up to date</button>
          <button data-act="publish" ${me.upToDate && me.unpublished && !me.stale.length ? 'class="primary"' : ''} ${me.live ? 'disabled' : ''}>Publish…</button>
          <button data-act="delete" class="quiet">Delete draft…</button></div>` : ''}</section>
      <section><h4>Drafts</h4><ul>${others}</ul>
        <form class="row"><input name="name" placeholder="new-draft-name" pattern="[a-z0-9][a-z0-9-]{0,39}" required>
          <select name="from"><option value="main">from what’s published</option><option value="${esc(draft)}">from this draft</option></select>
          <button>Start</button></form></section>
      <section><h4>Published</h4><ul>${pubList || '<li class="muted">…</li>'}</ul></section>`;
    panel.querySelector('form').onsubmit = async (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.target);
      if (f.get('from') === draft) await flushEditors();
      await act(async () => {
        const r = await api('POST', '/api/drafts', { name: f.get('name'), from: f.get('from') });
        if (r.error) return say(r.error);
        location.href = `/draft/${encodeURIComponent(r.name)}/tools/${location.hash}`;
      });
    };
    panel.querySelectorAll('[data-act]').forEach((b) => { b.onclick = () => ACTIONS[b.dataset.act](b); });
  }

  async function act(fn) {
    if (busy) return;
    busy = true; panel.classList.add('busy');
    try { await fn(); } catch (e) { say(e.message || String(e)); } finally { busy = false; panel.classList.remove('busy'); }
  }

  const ACTIONS = {
    update: () => act(async () => {
      await flushEditors();
      const r = await api('POST', `/api/drafts/${draft}/update`, {});
      if (r.error) return say(r.message || r.error);
      if (r.conflicts) return showConflicts(r.conflicts);
      if (r.upToDate) { say('Already up to date.'); return refresh(); }
      say('Up to date. Reloading…');
      setTimeout(() => location.reload(), 600);
    }),
    publish: () => act(async () => {
      await flushEditors();
      if (!confirm(`Publish draft “${draft}” to 95033map.com?`)) return;
      let r = await api('POST', `/api/drafts/${draft}/publish`, {});
      if (r.error === 'warnings') {
        if (!confirm(`The build has warnings:\n\n• ${r.warnings.join('\n• ')}\n\nPublish anyway?`)) return;
        r = await api('POST', `/api/drafts/${draft}/publish`, { force: true });
      }
      if (r.error) { say(r.message || r.error, 8000); return refresh(true); }
      say(`Published: publication ${r.n} (${r.junctions} junctions, ${r.lines} lines).`, 8000);
      refresh(true);
    }),
    delete: () => act(async () => {
      if (!confirm(`Delete draft “${draft}”? It’s kept in the data repo’s history (as a tag), but leaves this list.`)) return;
      await flushEditors();
      const r = await api('DELETE', `/api/drafts/${draft}`);
      if (r.error) return say(r.error);
      location.href = '/';
    }),
    restore: (b) => act(async () => {
      if (!confirm(`Put publication ${b.dataset.n} back on 95033map.com? It becomes a new publication, and what was published since is undone in what’s published (drafts keep their own changes).`)) return;
      const r = await api('POST', `/api/publications/${b.dataset.n}/restore`, {});
      if (r.error) return say(r.message || r.error);
      say(`Publication ${b.dataset.n} is back, as publication ${r.n}.`, 8000);
      refresh(true);
    }),
    // Opens the tabs whose editors bring their derived files up to date when they load.
    derive: () => act(async () => {
      say('Updating: opening the editors…', 60000);
      for (const tab of ['nodes', 'layout']) await shell.show(tab);
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        await refresh();
        if (!list.drafts.find((d) => d.name === draft)?.stale.length) { say('Up to date.'); return; }
      }
      say('Still not up to date; open the Nodes and Layout tabs and check their save status.', 8000);
    }),
  };

  // Where both the draft and what's published changed the same thing: pick a side for each.
  function showConflicts(conflicts) {
    const ed = document.querySelector('main iframe[title="Layout"]')?.contentWindow?.layoutEditor;
    const nodeName = (id) => ed?.G?.nodes?.get(id)?.name;
    const short = (v) => (v === undefined ? '(deleted)' : JSON.stringify(v).slice(0, 70));
    const describe = (c) => {
      let m;
      if (c.store === 'graph') {
        if ((m = c.path.match(/^\$\.nodes\[(.+)\]/))) return { what: `Junction ${c.draft?.name || c.published?.name || m[1]}`, show: { tab: 'nodes', node: m[1] } };
        if ((m = c.path.match(/^\$\.corridors\[(.+?)\]/))) return { what: `Corridor ${m[1]}` };
        return { what: c.path.slice(2) };
      }
      const map = c.store === 'layout' ? '' : ` (${c.store.slice(7)} map)`;
      if ((m = c.path.match(/^\$\.nodes\.(.+)$/))) return { what: `Where ${nodeName(m[1]) || `junction ${m[1]}`} is drawn${map}`, show: !map && { tab: 'layout', node: m[1] } };
      if ((m = c.path.match(/^\$\.places\[(.+?)\]/))) return { what: `Place ${c.draft?.name || c.published?.name || m[1]}${map}`, place: !map && m[1] };
      if ((m = c.path.match(/^\$\.groups\[(.+?)\]/))) return { what: `Group ${c.draft?.label || c.published?.label || m[1]}${map}` };
      if ((m = c.path.match(/^\$\.roads\.(.+?)(\.|$)/))) return { what: `How ${m[1]} is drawn${map}` };
      if ((m = c.path.match(/^\$\.bends\.(.+)$/))) return { what: `Bends in a line${map}` };
      return { what: `${c.path.slice(2)}${map}` };
    };
    const rows = conflicts.map((c, i) => {
      const d = describe(c);
      return `<tr><td>${esc(d.what)} ${d.show || d.place ? `<button type="button" data-show="${i}">Show</button>` : ''}
          <div class="muted">${esc(c.kind)}</div></td>
        <td><label><input type="radio" name="c${i}" value="draft" checked> draft <code>${esc(short(c.draft))}</code></label></td>
        <td><label><input type="radio" name="c${i}" value="published"> published <code>${esc(short(c.published))}</code></label></td></tr>`;
    }).join('');
    dialog.innerHTML = `<form method="dialog">
      <h3>Both changed: ${conflicts.length} thing${conflicts.length === 1 ? '' : 's'}</h3>
      <p class="muted">Everything else from what’s published comes in as is. For each of these, keep the draft’s version or take the published one.</p>
      <div class="row"><button type="button" data-all="draft">All draft</button><button type="button" data-all="published">All published</button></div>
      <div class="scroll"><table>${rows}</table></div>
      <div class="row end"><button value="cancel">Cancel</button><button value="ok" class="primary">Bring up to date</button></div></form>`;
    dialog.querySelectorAll('[data-all]').forEach((b) => { b.onclick = () => dialog.querySelectorAll(`input[value="${b.dataset.all}"]`).forEach((x) => { x.checked = true; }); });
    dialog.querySelectorAll('[data-show]').forEach((b) => {
      b.onclick = async () => {
        const d = describe(conflicts[b.dataset.show]);
        dialog.close(); panel.hidden = true;
        if (d.show) await shell.show(d.show.tab, { node: d.show.node });
        else if (d.place) { await shell.show('layout'); (await shell.editor())?.selectPlace(d.place, true); }
        say('Open the drafts menu and Bring up to date again to choose.', 6000);
      };
    });
    dialog.onclose = () => {
      if (dialog.returnValue !== 'ok') return;
      const resolve = {};
      conflicts.forEach((c, i) => {
        const side = dialog.querySelector(`input[name="c${i}"]:checked`).value;
        (resolve[c.store] ||= {})[c.path] = side;
      });
      act(async () => {
        const r = await api('POST', `/api/drafts/${draft}/update`, { resolve });
        if (r.error) return say(r.message || r.error);
        if (r.conflicts) return showConflicts(r.conflicts);   // something else changed meanwhile
        say('Up to date. Reloading…');
        setTimeout(() => location.reload(), 600);
      });
    };
    dialog.returnValue = '';
    dialog.showModal();
  }

  refresh();
  setInterval(() => { if (!document.hidden && !busy) refresh(!panel.hidden); }, 60000);
}

// Last, so the helpers above exist when it runs.
const here = location.pathname.match(/^\/draft\/([^/]+)\//);
if (here) init(here[1]);

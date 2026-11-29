'use strict';

// ---------- segédek ----------
const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;

let config = { exec: false }; // feature flagek a szervertől (/api/config)

const KIND_LABEL = { deployment: 'Deployment', statefulset: 'StatefulSet', daemonset: 'DaemonSet' };

async function api(method, path, { raw = false, signal, body } = {}) {
  const headers = {};
  if (method !== 'GET') headers['X-Requested-With'] = 'pod-manager';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('api/' + path, { method, headers, signal, cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) {
    let msg = res.status + ' ' + res.statusText;
    try { const j = await res.json(); if (j.error) msg = j.error; } catch { /* nem JSON */ }
    throw new Error(msg);
  }
  return raw ? res : res.json();
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), type === 'err' ? 8000 : 4000);
}

function age(ts) {
  if (!ts) return '';
  let s = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return s + 's';
  let m = Math.floor(s / 60); if (m < 60) return m + 'm';
  let h = Math.floor(m / 60); if (h < 48) return h + 'h' + (h < 10 ? ' ' + (m % 60) + 'm' : '');
  return Math.floor(h / 24) + 'd';
}

function statusClass(pod) {
  const s = pod.status || '';
  const [a, b] = (pod.ready || '0/0').split('/');
  if (/Err|BackOff|Fail|OOM|Evicted|Unknown|ExitCode|Signal|NotReady|Invalid|Lost/i.test(s)) return 'b-red';
  if (s === 'Running') return a === b ? 'b-green' : 'b-yellow';
  if (s === 'Completed' || s === 'Succeeded') return 'b-gray';
  if (s === 'Terminating') return 'b-gray';
  return 'b-yellow';
}

function containerColor(c) {
  if (c.state === 'Running') return c.ready ? 'var(--green)' : 'var(--yellow)';
  if (c.state === 'Completed') return 'var(--gray)';
  if (/Err|BackOff|OOM|Error|exit/i.test(c.state)) return 'var(--red)';
  return 'var(--yellow)';
}

function readyBadge(ready, desired) {
  const cls = desired === 0 ? 'b-gray' : ready >= desired ? 'b-green' : ready === 0 ? 'b-red' : 'b-yellow';
  return `<span class="badge ${cls}">${ready}/${desired}</span>`;
}

function setCrumbs(parts) {
  const html = ['<a href="#/">Namespaces</a>'];
  for (const p of parts) {
    html.push('<span class="sep">/</span>' + (p.href ? `<a href="${esc(p.href)}">${esc(p.label)}</a>` : esc(p.label)));
  }
  $('#crumbs').innerHTML = html.join('');
}

// ---------- megerősítő ablak ----------
function confirmDialog({ title = 'Confirm', text, typeToConfirm = null, okLabel = 'Yes', list = '' }) {
  return new Promise((resolve) => {
    const modal = $('#confirmModal'), input = $('#confirmInput'), ok = $('#confirmOk');
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmList').textContent = list;
    $('#confirmList').classList.toggle('hidden', !list);
    ok.textContent = okLabel;
    $('#confirmTypeWrap').classList.toggle('hidden', !typeToConfirm);
    $('#confirmExpected').textContent = typeToConfirm || '';
    input.value = '';
    ok.disabled = !!typeToConfirm;
    input.oninput = () => { ok.disabled = input.value !== typeToConfirm; };
    const done = (v) => {
      modal.classList.add('hidden');
      ok.onclick = $('#confirmCancel').onclick = input.onkeydown = document.onkeydown = null;
      resolve(v);
    };
    ok.onclick = () => done(true);
    $('#confirmCancel').onclick = () => done(false);
    document.onkeydown = (e) => { if (e.key === 'Escape') done(false); };
    input.onkeydown = (e) => { if (e.key === 'Enter' && !ok.disabled) done(true); };
    modal.classList.remove('hidden');
    (typeToConfirm ? input : ok).focus();
  });
}

async function runAction(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { toast(e.message, 'err'); } finally { if (btn) btn.disabled = false; }
}

function deleteSummary(res) {
  const failed = Object.keys(res.failed || {});
  if (failed.length) toast(`Failed to delete (${failed.length}): ${failed.join(', ')}`, 'err');
  toast(`${res.deleted.length} pod(s) deleted`, 'ok');
}

// ---------- POD tábla (közös) ----------
function podTable(ns, pods, { showOwner = false, filter = '' } = {}) {
  const f = filter.toLowerCase();
  const list = f ? pods.filter((p) => p.name.toLowerCase().includes(f) || p.status.toLowerCase().includes(f) || (p.node || '').toLowerCase().includes(f)) : pods;
  if (!list.length) return `<div class="empty">${pods.length ? 'No matches' : 'No pods'}</div>`;
  const rows = list.map((p) => {
    const dots = p.containers.map((c) =>
      `<span class="cdot" style="background:${containerColor(c)}" title="${esc((c.init ? 'init: ' : '') + c.name + ' – ' + c.state + (c.restarts ? ', restart: ' + c.restarts : ''))}"></span>`).join('');
    return `<tr>
      <td><a class="mono" href="#/ns/${enc(ns)}/pod/${enc(p.name)}">${esc(p.name)}</a><div class="containers">${dots}</div></td>
      <td><span class="badge ${statusClass(p)}">${esc(p.status)}</span></td>
      <td>${esc(p.ready)}</td>
      <td>${p.restarts ? `<span style="color:var(--yellow)">${p.restarts}</span>` : 0}</td>
      <td title="${esc(p.created)}">${age(p.created)}</td>
      ${showOwner ? `<td class="small muted">${esc(p.owner || '-')}</td>` : ''}
      <td class="small">${esc(p.node || '-')}</td>
      <td class="small mono">${esc(p.ip || '-')}</td>
      <td class="actions">
        <button class="btn sm" data-act="logs" data-pod="${esc(p.name)}">Logs</button>
        ${config.exec && p.phase === 'Running' && p.status !== 'Terminating' ? `<a class="btn sm" href="${termHref(ns, p.name)}">Terminal</a>` : ''}
        ${p.status === 'Terminating' ? `<button class="btn sm warn" data-act="force-delete" data-pod="${esc(p.name)}">Force delete</button>` : ''}
        <button class="btn sm danger" data-act="delete-pod" data-pod="${esc(p.name)}">Delete</button>
      </td></tr>`;
  }).join('');
  return `<table><thead><tr>
    <th>Name</th><th>Status</th><th>Ready</th><th>Restarts</th><th>Age</th>
    ${showOwner ? '<th>Owner</th>' : ''}<th>Node</th><th>IP</th><th></th>
  </tr></thead><tbody>${rows}</tbody></table>`;
}

const termHref = (ns, pod) => `#/ns/${enc(ns)}/pod/${enc(pod)}/terminal`;

// Vágólapra másolás. A navigator.clipboard secure contextet (HTTPS) igényel, http-n textarea fallback.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* nincs jogosultság */ }
    ta.remove();
    return ok;
  }
}

// POD táblában lévő gombok kezelése
function bindPodActions(root, ns, getPods, reload) {
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const pod = btn.dataset.pod;
    if (btn.dataset.act === 'logs') {
      const p = getPods().find((x) => x.name === pod);
      openLogs(ns, pod, p ? p.containers : []);
    } else if (btn.dataset.act === 'delete-pod' || btn.dataset.act === 'force-delete') {
      const force = btn.dataset.act === 'force-delete';
      confirmDialog({
        title: force ? 'Force delete pod' : 'Delete pod',
        text: `Delete pod "${pod}" in namespace "${ns}"?` + (force ? ' (grace period: 0)' : ''),
        okLabel: 'Delete',
      }).then((ok) => ok && runAction(btn, async () => {
        await api('DELETE', `namespaces/${enc(ns)}/pods/${enc(pod)}${force ? '?force=true' : ''}`);
        toast(`${pod} deleted`, 'ok');
        reload();
      }));
    }
  });
}

// ---------- nézetek ----------
let current = null; // { load: fn } – az aktuális nézet frissítő függvénye

function viewNamespaces() {
  setCrumbs([]);
  const saved = sessionStorage.getItem('nsFilter') || '';
  app.innerHTML = `
    <h2>Namespaces</h2>
    <div class="sub">Start typing a namespace name. Press Enter to open the first match.</div>
    <div class="toolbar"><button class="btn warn" id="cleanAll" title="Delete all Completed (Succeeded) pods in every namespace. Shows the list first.">Clean all completed pods (all namespaces)</button></div>
    <input type="search" id="nsSearch" class="search-big" placeholder="Search namespaces…" value="${esc(saved)}" autofocus>
    <label class="ns-opt"><input type="checkbox" id="nsUnhealthy"${sessionStorage.getItem('nsUnhealthy') === '1' ? ' checked' : ''}> Only namespaces with unhealthy pods <span class="muted">(a pod is not Running, or not all of its containers are ready)</span></label>
    <div class="ns-legend muted">Counters: <span class="c-green">running</span> / <span class="c-yellow">pending</span> (not started yet; <span class="c-red">red&nbsp;!</span> = pending for over 5 min) / <span class="c-red">failing</span> (error states, e.g. CrashLoopBackOff). Completed pods are not counted.</div>
    <div id="nsList" class="ns-grid"></div>`;
  const search = $('#nsSearch'), listEl = $('#nsList'), unh = $('#nsUnhealthy');
  let all = [];

  const render = () => {
    const f = search.value.trim().toLowerCase();
    sessionStorage.setItem('nsFilter', search.value);
    sessionStorage.setItem('nsUnhealthy', unh.checked ? '1' : '0');
    let items = f ? all.filter((n) => n.name.toLowerCase().includes(f)) : all;
    if (unh.checked) items = items.filter((n) => n.unhealthy > 0);
    listEl.innerHTML = items.length ? items.map((n, i) => `
      <a class="ns-card${i === 0 && f ? ' sel' : ''}" href="#/ns/${enc(n.name)}">
        <span class="name">${esc(n.name)}</span>
        <span class="ns-meta">
          ${n.status !== 'Active' ? `<span class="badge b-yellow">${esc(n.status)}</span>` : ''}
          <span class="podcount" title="Running / pending / failing pods${n.stuck ? ` (${n.stuck} pending for over 5 min)` : ''}"><span class="${n.running ? 'c-green' : 'muted'}">${n.running}</span><span class="muted">/</span><span class="${n.stuck ? 'c-red' : n.pending ? 'c-yellow' : 'muted'}">${n.pending}${n.stuck ? '!' : ''}</span><span class="muted">/</span><span class="${n.errors ? 'c-red' : 'muted'}">${n.errors}</span></span>
        </span>
      </a>`).join('') : '<div class="empty">No matches</div>';
    return items;
  };
  search.addEventListener('input', render);
  unh.addEventListener('change', render);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const items = render();
      if (items.length) location.hash = '#/ns/' + enc(items[0].name);
    }
  });
  $('#cleanAll').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    runAction(btn, async () => {
      const pods = await api('GET', 'completed-pods'); // előnézet, semmit nem töröl
      if (!pods.length) { toast('There are no Completed pods in the cluster'); return; }
      const byNs = {};
      pods.forEach((p) => { (byNs[p.namespace] ||= []).push(p.name); });
      const list = Object.entries(byNs).map(([ns, names]) => `${ns} (${names.length})\n` + names.map((n) => '  ' + n).join('\n')).join('\n\n');
      const ok = await confirmDialog({
        title: 'Delete all Completed pods',
        text: `${pods.length} Completed (Succeeded) pod(s) in ${Object.keys(byNs).length} namespace(s) will be deleted. Only the pods listed below are deleted.`,
        okLabel: `Delete ${pods.length} pods`,
        list,
      });
      if (!ok) return;
      const res = await api('POST', 'clean-completed?confirm=all-namespaces', { body: { pods } });
      deleteSummary(res);
      await current.load();
    });
  });
  search.focus();
  search.setSelectionRange(search.value.length, search.value.length);

  return {
    load: async () => { all = await api('GET', 'namespaces'); render(); },
  };
}

function viewNamespace(ns, tab) {
  setCrumbs([{ label: ns }]);
  tab = tab === 'pods' ? 'pods' : 'workloads';
  app.innerHTML = `
    <h2>${esc(ns)}</h2>
    <div class="toolbar">
      <a class="btn ${tab === 'pods' ? 'primary' : ''}" href="#/ns/${enc(ns)}/pods">List all pods</a>
      <button class="btn warn" id="clean" title="Delete all Completed (Succeeded) pods">Clean <span class="count" id="cntC">–</span></button>
      <button class="btn danger" id="delAll">Delete all pods</button>
      <span class="spacer"></span>
      <input type="search" id="filter" placeholder="Filter…">
    </div>
    <div class="tabs">
      <a class="tab ${tab === 'workloads' ? 'active' : ''}" href="#/ns/${enc(ns)}">Workloads <span class="count" id="cntW">–</span></a>
      <a class="tab ${tab === 'pods' ? 'active' : ''}" href="#/ns/${enc(ns)}/pods">Pods <span class="count" id="cntP">–</span></a>
    </div>
    <div id="content"><div class="empty">Loading…</div></div>`;

  const content = $('#content'), filter = $('#filter');
  let workloads = [], pods = [];

  const render = () => {
    const f = filter.value.trim().toLowerCase();
    $('#cntW').textContent = workloads.length;
    $('#cntP').textContent = pods.length;
    $('#cntC').textContent = pods.filter((p) => p.phase === 'Succeeded').length;
    if (tab === 'pods') { content.innerHTML = podTable(ns, pods, { showOwner: true, filter: f }); return; }

    const list = f ? workloads.filter((w) => w.name.toLowerCase().includes(f) || w.kind.includes(f)) : workloads;
    if (!list.length) { content.innerHTML = `<div class="empty">${workloads.length ? 'No matches' : 'No Deployments / StatefulSets / DaemonSets'}</div>`; return; }
    content.innerHTML = `<table><thead><tr>
        <th>Kind</th><th>Name</th><th>Ready</th><th>Up-to-date</th><th>Image</th><th>Age</th><th></th>
      </tr></thead><tbody>${list.map((w) => {
        const href = `#/ns/${enc(ns)}/${w.kind}/${enc(w.name)}`;
        return `<tr class="clickable" data-href="${esc(href)}">
          <td><span class="badge b-blue kind">${KIND_LABEL[w.kind]}</span></td>
          <td><a href="${esc(href)}">${esc(w.name)}</a></td>
          <td>${readyBadge(w.ready, w.desired)}</td>
          <td>${w.updated}</td>
          <td class="small muted mono">${w.images.map(esc).join('<br>')}</td>
          <td>${age(w.created)}</td>
          <td class="actions">
            <button class="btn sm danger" data-wact="delete-pods" data-kind="${w.kind}" data-name="${esc(w.name)}">Delete pods</button>
            <button class="btn sm warn" data-wact="restart" data-kind="${w.kind}" data-name="${esc(w.name)}">Rollout restart</button>
            ${w.kind === 'deployment' ? scaleButtons(w, 'sm') : ''}
          </td></tr>`;
      }).join('')}</tbody></table>`;
  };

  const load = async () => {
    // Mindkét fülön mindkettőt lekérjük, hogy a számlálók mindig helyesek legyenek.
    [workloads, pods] = await Promise.all([
      api('GET', `namespaces/${enc(ns)}/workloads`),
      api('GET', `namespaces/${enc(ns)}/pods`),
    ]);
    render();
  };

  filter.addEventListener('input', render);
  bindPodActions(content, ns, () => pods, () => load().catch((e) => toast(e.message, 'err')));
  content.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-wact]');
    if (btn) { workloadAction(btn, ns, btn.dataset.kind, btn.dataset.name, load); return; }
    const row = e.target.closest('tr[data-href]');
    if (row && !e.target.closest('a,button')) location.hash = row.dataset.href;
  });

  $('#clean').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const n = pods.filter((p) => p.phase === 'Succeeded').length;
    if (!n) { toast('There are no Completed pods in this namespace'); return; }
    const ok = await confirmDialog({
      title: 'Delete Completed pods',
      text: `${n} Completed (Succeeded) pod(s) in namespace "${ns}" will be deleted.`,
      okLabel: 'Clean',
    });
    if (ok) runAction(btn, async () => {
      deleteSummary(await api('POST', `namespaces/${enc(ns)}/clean-completed`));
      await load();
    });
  });

  $('#delAll').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const ok = await confirmDialog({
      title: 'Delete all pods',
      text: `ALL pods in namespace "${ns}" will be deleted (${pods.length || '?'}). Pods managed by a controller will be recreated; all others are gone for good.`,
      okLabel: 'Delete all',
    });
    if (ok) runAction(btn, async () => {
      deleteSummary(await api('DELETE', `namespaces/${enc(ns)}/pods?confirm=${enc(ns)}`));
      await load();
    });
  });

  return { load };
}

function scaleButtons(w, size = '') {
  return [0, 1].map((n) => `<button class="btn ${size}" data-wact="scale" data-replicas="${n}" data-kind="${w.kind}" data-name="${esc(w.name)}"${w.desired === n ? ' disabled title="Already at this replica count"' : ''}>Scale to ${n}</button>`).join(' ');
}

async function workloadAction(btn, ns, kind, name, reload) {
  if (btn.dataset.wact === 'scale') {
    const n = btn.dataset.replicas;
    const ok = await confirmDialog({
      title: `Scale to ${n}`,
      text: `Deployment "${name}" will be scaled to ${n} replica(s).` + (n === '0' ? ' All of its pods will stop!' : ''),
      okLabel: `Scale to ${n}`,
    });
    if (ok) runAction(btn, async () => {
      await api('POST', `namespaces/${enc(ns)}/workloads/deployment/${enc(name)}/scale?replicas=${n}`);
      toast(`${name}: scaled to ${n}`, 'ok');
      await reload();
    });
  } else if (btn.dataset.wact === 'restart') {
    const ok = await confirmDialog({
      title: 'Rollout restart',
      text: `Rollout restart of ${KIND_LABEL[kind]} "${name}". Its pods are restarted one by one, following the rollout strategy.`,
      okLabel: 'Restart',
    });
    if (ok) runAction(btn, async () => {
      await api('POST', `namespaces/${enc(ns)}/workloads/${kind}/${enc(name)}/restart`);
      toast(`${name}: rollout restart started`, 'ok');
      await reload();
    });
  } else {
    const ok = await confirmDialog({
      title: 'Delete pods',
      text: `All pods of ${KIND_LABEL[kind]} "${name}" will be deleted at once (the controller recreates them). This can cause a short outage!`,
      okLabel: 'Delete pods',
    });
    if (ok) runAction(btn, async () => {
      deleteSummary(await api('DELETE', `namespaces/${enc(ns)}/workloads/${kind}/${enc(name)}/pods`));
      await reload();
    });
  }
}

function viewWorkload(ns, kind, name) {
  setCrumbs([{ label: ns, href: `#/ns/${enc(ns)}` }, { label: `${KIND_LABEL[kind] || kind}/${name}` }]);
  app.innerHTML = `
    <h2><span class="badge b-blue kind">${esc(KIND_LABEL[kind] || kind)}</span> ${esc(name)}</h2>
    <div class="toolbar">
      <button class="btn danger" data-wact="delete-pods">Delete pods</button>
      <button class="btn warn" data-wact="restart">Rollout restart</button>
      <span id="scaleBtns"></span>
      <span class="spacer"></span>
      <input type="search" id="filter" placeholder="Filter pods…">
    </div>
    <dl class="info-grid" id="info"></dl>
    <h3>Pods</h3>
    <div id="content"><div class="empty">Loading…</div></div>`;

  const content = $('#content'), filter = $('#filter');
  let pods = [];
  const render = () => { content.innerHTML = podTable(ns, pods, { filter: filter.value.trim() }); };
  const load = async () => {
    const data = await api('GET', `namespaces/${enc(ns)}/workloads/${enc(kind)}/${enc(name)}`);
    const w = data.workload;
    pods = data.pods;
    if (kind === 'deployment') $('#scaleBtns').innerHTML = scaleButtons(w);
    $('#info').innerHTML = `
      <dt>Ready</dt><dd>${readyBadge(w.ready, w.desired)} <span class="muted small">up-to-date: ${w.updated}</span></dd>
      <dt>Selector</dt><dd class="mono small">${esc(w.selector)}</dd>
      <dt>Image</dt><dd class="mono small">${w.images.map(esc).join('<br>')}</dd>
      <dt>Age</dt><dd>${age(w.created)}</dd>`;
    render();
  };
  filter.addEventListener('input', render);
  bindPodActions(content, ns, () => pods, () => load().catch((e) => toast(e.message, 'err')));
  // Delegálás, mert a scale gombok minden frissítéskor újrarajzolódnak
  app.querySelector('.toolbar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-wact]');
    if (b) workloadAction(b, ns, kind, name, load);
  });
  return { load };
}

// ---------- pod részletek ----------
const fmtTime = (t) => (t ? new Date(t).toLocaleString() : '-');
const kvRows = (obj) => Object.entries(obj || {}).sort(([a], [b]) => a.localeCompare(b));
const chips = (obj) => kvRows(obj).map(([k, v]) => `<span class="chip" title="${esc(k)}=${esc(v)}">${esc(k)}=${esc(v)}</span>`).join('') || '<span class="muted">-</span>';
const listOrDash = (a) => (a && a.length ? a.map(esc).join('<br>') : '<span class="muted">-</span>');

function stateBadge(st) {
  const txt = st.state + (st.reason ? ` (${st.reason})` : '');
  const cls = st.state === 'Running' ? 'b-green'
    : st.state === 'Terminated' ? (st.exitCode === 0 ? 'b-gray' : 'b-red')
    : /Err|BackOff|Fail|Invalid/i.test(st.reason || '') ? 'b-red' : 'b-yellow';
  return `<span class="badge ${cls}">${esc(txt)}</span>`;
}

function stateDetail(st) {
  const bits = [];
  if (st.started) bits.push('started ' + fmtTime(st.started));
  if (st.finished) bits.push('finished ' + fmtTime(st.finished));
  if (st.exitCode != null) bits.push('exit code ' + st.exitCode);
  if (st.signal) bits.push('signal ' + st.signal);
  if (st.message) bits.push(st.message);
  return bits.map(esc).join(' · ');
}

function containerCard(c) {
  const row = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  const kinds = { init: 'init', ephemeral: 'ephemeral' };
  const res = (list) => list.map((r) => `${esc(r.key)}: ${esc(r.value)}`).join(', ');
  return `<div class="card">
    <div class="card-head"><strong>${esc(c.name)}</strong>
      ${kinds[c.kind] ? `<span class="badge b-blue kind">${kinds[c.kind]}${c.sidecar ? ' · sidecar' : ''}</span>` : ''}
      ${stateBadge(c.state)}
      ${c.ready ? '<span class="badge b-green">ready</span>' : '<span class="badge b-gray">not ready</span>'}
      ${c.restarts ? `<span class="badge b-yellow">restarts: ${c.restarts}</span>` : ''}</div>
    <dl class="info-grid flat">
      ${row('Image', `<span class="mono small">${esc(c.image)}</span>`)}
      ${row('Image ID', c.imageID && `<span class="mono small">${esc(c.imageID)}</span>`)}
      ${row('Container ID', c.containerID && `<span class="mono small">${esc(c.containerID)}</span>`)}
      ${row('State', stateDetail(c.state))}
      ${row('Last state', c.lastState && stateBadge(c.lastState) + ' ' + stateDetail(c.lastState))}
      ${row('Ports', c.ports && c.ports.map(esc).join(', '))}
      ${row('Command', c.command && `<span class="mono small">${esc(c.command.join(' '))}</span>`)}
      ${row('Args', c.args && `<span class="mono small">${esc(c.args.join(' '))}</span>`)}
      ${row('Requests', c.requests && res(c.requests))}
      ${row('Limits', c.limits && res(c.limits))}
      ${row('Liveness', c.liveness && `<span class="mono small">${esc(c.liveness)}</span>`)}
      ${row('Readiness', c.readiness && `<span class="mono small">${esc(c.readiness)}</span>`)}
      ${row('Startup', c.startup && `<span class="mono small">${esc(c.startup)}</span>`)}
      ${row('Env from', c.envFrom && c.envFrom.map(esc).join('<br>'))}
      ${row('Environment', c.env && `<div class="mono small">${c.env.map((e) => `${esc(e.key)}=${esc(e.value)}`).join('<br>')}</div>`)}
      ${row('Mounts', c.mounts && `<div class="mono small">${c.mounts.map(esc).join('<br>')}</div>`)}
    </dl></div>`;
}

function podDetailHtml(d) {
  const o = d.owner;
  const ownerHtml = !o ? '<span class="muted">-</span>'
    : o.workloadKind ? `${esc(o.kind)}/${esc(o.name)} → <a href="#/ns/${enc(d.namespace)}/${enc(o.workloadKind)}/${enc(o.workloadName)}">${esc(KIND_LABEL[o.workloadKind])} ${esc(o.workloadName)}</a>`
    : `${esc(o.kind)}/${esc(o.name)}`;
  const pod = { status: d.status, ready: d.ready };
  const conds = d.conditions.length ? `<table><thead><tr><th>Type</th><th>Status</th><th>Last transition</th><th>Reason</th><th>Message</th></tr></thead><tbody>${d.conditions.map((c) =>
    `<tr><td>${esc(c.type)}</td><td><span class="badge ${c.status === 'True' ? 'b-green' : 'b-yellow'}">${esc(c.status)}</span></td><td title="${esc(c.changed)}">${age(c.changed)}</td><td>${esc(c.reason)}</td><td class="small">${esc(c.message)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">No conditions</div>';
  const vols = d.volumes.length ? `<table><thead><tr><th>Name</th><th>Type</th><th>Source</th></tr></thead><tbody>${d.volumes.map((v) =>
    `<tr><td>${esc(v.name)}</td><td>${esc(v.type)}</td><td class="mono small">${esc(v.source)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">No volumes</div>';
  let events = '<div class="empty">No events</div>';
  if (d.eventsError) events = `<div class="empty">Events unavailable: ${esc(d.eventsError)}</div>`;
  else if (d.events.length) events = `<table><thead><tr><th>Type</th><th>Reason</th><th>Age</th><th>From</th><th>Message</th></tr></thead><tbody>${d.events.map((e) =>
    `<tr><td><span class="badge ${e.type === 'Warning' ? 'b-yellow' : 'b-gray'}">${esc(e.type)}</span></td><td>${esc(e.reason)}</td><td title="${esc(e.time)}">${age(e.time)}${e.count > 1 ? ` <span class="muted">(x${e.count})</span>` : ''}</td><td class="small">${esc(e.from)}</td><td class="small">${esc(e.message)}</td></tr>`).join('')}</tbody></table>`;

  return `
    <dl class="info-grid">
      <dt>Status</dt><dd><span class="badge ${statusClass(pod)}">${esc(d.status)}</span> <span class="muted small">phase ${esc(d.phase)}, ready ${esc(d.ready)}</span>${d.reason ? ` <span class="small">${esc(d.reason)}: ${esc(d.message)}</span>` : ''}</dd>
      <dt>Namespace</dt><dd>${esc(d.namespace)}</dd>
      <dt>UID</dt><dd class="mono small">${esc(d.uid)}</dd>
      <dt>Node</dt><dd>${esc(d.node || '-')} <span class="muted small">${esc(d.hostIP || '')}</span></dd>
      <dt>Pod IP</dt><dd class="mono small">${d.ips.length ? d.ips.map(esc).join(', ') : '-'}</dd>
      <dt>Controlled by</dt><dd>${ownerHtml}</dd>
      <dt>Created</dt><dd>${fmtTime(d.created)} <span class="muted">(${age(d.created)} ago)</span></dd>
      <dt>Started</dt><dd>${fmtTime(d.startTime)}</dd>
      ${d.deleted ? `<dt>Deleting since</dt><dd>${fmtTime(d.deleted)}</dd>` : ''}
      <dt>QoS class</dt><dd>${esc(d.qos)}</dd>
      <dt>Service account</dt><dd>${esc(d.serviceAccount)}</dd>
      <dt>Priority</dt><dd>${esc(d.priorityClass || '-')}${d.priority != null ? ` (${d.priority})` : ''}</dd>
      <dt>Restart policy</dt><dd>${esc(d.restartPolicy)}</dd>
      <dt>Grace period</dt><dd>${d.gracePeriod != null ? d.gracePeriod + 's' : '-'}</dd>
    </dl>
    <h3>Labels</h3><div class="chips">${chips(d.labels)}</div>
    <h3>Annotations</h3><div class="chips">${chips(d.annotations)}</div>
    <h3>Conditions</h3><div class="tablewrap">${conds}</div>
    <h3>Containers</h3>${d.containers.map(containerCard).join('')}
    <h3>Volumes</h3><div class="tablewrap">${vols}</div>
    <h3>Scheduling</h3>
    <dl class="info-grid">
      <dt>Node selector</dt><dd>${chips(d.nodeSelector)}</dd>
      <dt>Tolerations</dt><dd class="mono small">${listOrDash(d.tolerations)}</dd>
      ${d.affinity ? `<dt>Affinity</dt><dd><details><summary class="muted">show</summary><pre class="mono small">${esc(JSON.stringify(d.affinity, null, 2))}</pre></details></dd>` : ''}
    </dl>
    <h3>Events</h3><div class="tablewrap">${events}</div>`;
}

// Egyszerű YAML szintaxiskiemelés (nincs külső függőség). Minden darab esc()-en megy át.
function highlightYaml(text) {
  const span = (cls, t) => `<span class="y-${cls}">${esc(t)}</span>`;
  const value = (v) => {
    if (!v) return '';
    if (v.startsWith('#')) return span('comment', v);
    if (/^(true|false|null|~)$/i.test(v)) return span('bool', v);
    if (/^-?\d+(\.\d+)?$/.test(v)) return span('num', v);
    if (/^[|>][+-]?\d*$/.test(v)) return span('punct', v);
    return span('str', v);
  };
  const keyLine = /^(\s*(?:-\s+)*)("[^"]*"|'[^']*'|[^\s#:'"-][^:]*?|-[^\s:][^:]*?)(:)(\s+(.*))?$/;
  return text.split('\n').map((line) => {
    const m = keyLine.exec(line);
    if (m) return esc(m[1]) + span('key', m[2]) + span('punct', ':') + (m[4] ? esc(m[4].slice(0, m[4].length - m[5].length)) + value(m[5]) : '');
    const l = /^(\s*-\s+)(.*)$/.exec(line);
    if (l) return span('punct', l[1]) + value(l[2]);
    return value(line.trim()) ? esc(line.match(/^\s*/)[0]) + value(line.trim()) : esc(line);
  }).join('\n');
}

function viewPod(ns, name) {
  setCrumbs([{ label: ns, href: `#/ns/${enc(ns)}/pods` }, { label: 'pod' }, { label: name }]);
  let tab = 'details', detail = null, yamlText = null;
  app.innerHTML = `
    <h2>${esc(name)}</h2>
    <div class="toolbar">
      <button class="btn" id="pdLogs">Logs</button>
      <a class="btn hidden" id="pdTerm" href="${termHref(ns, name)}">Terminal</a>
      <button class="btn danger" id="pdDelete">Delete</button>
      <span class="spacer"></span>
    </div>
    <div class="tabs">
      <a class="tab active" data-tab="details">Details</a>
      <a class="tab" data-tab="yaml">YAML</a>
    </div>
    <div id="podBody"><div class="empty">Loading…</div></div>
    <div id="podYaml" class="hidden">
      <div class="toolbar">
        <button class="btn sm" id="yamlCopy">Copy</button>
        <label class="term-font muted small">Font <input type="range" id="yamlFont" min="10" max="24" step="1"> <span id="yamlFontVal"></span></label>
      </div>
      <pre id="yamlOut" class="yaml mono"></pre>
    </div>`;
  const body = $('#podBody');

  // YAML betűméret (külön tárolva a terminálétól)
  const setYamlFont = (v) => {
    v = Math.min(24, Math.max(10, v));
    $('#yamlFont').value = v;
    $('#yamlFontVal').textContent = v + 'px';
    $('#yamlOut').style.fontSize = v + 'px';
    localStorage.setItem('yamlFontSize', v);
  };
  const savedYaml = parseInt(localStorage.getItem('yamlFontSize'), 10);
  setYamlFont(savedYaml >= 10 && savedYaml <= 24 ? savedYaml : 13);
  $('#yamlFont').addEventListener('input', (e) => setYamlFont(parseInt(e.target.value, 10)));
  $('#yamlOut').addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setYamlFont(parseInt($('#yamlFont').value, 10) + (e.deltaY < 0 ? 1 : -1));
  }, { passive: false });

  const showTab = () => {
    app.querySelectorAll('.tab[data-tab]').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    body.classList.toggle('hidden', tab !== 'details');
    $('#podYaml').classList.toggle('hidden', tab !== 'yaml');
  };
  const load = async () => {
    try {
      detail = await api('GET', `namespaces/${enc(ns)}/pods/${enc(name)}`);
    } catch (e) {
      detail = null;
      body.innerHTML = `<div class="empty">Cannot load pod: ${esc(e.message)}</div>`;
      return;
    }
    $('#pdTerm').classList.toggle('hidden', !(config.exec && detail.phase === 'Running' && !detail.deleted));
    body.innerHTML = podDetailHtml(detail);
    if (tab === 'yaml') await loadYaml();
  };
  const loadYaml = async () => {
    const res = await api('GET', `namespaces/${enc(ns)}/pods/${enc(name)}/yaml`, { raw: true });
    const t = await res.text();
    if (t !== yamlText) { yamlText = t; $('#yamlOut').innerHTML = highlightYaml(t); }
  };

  app.querySelector('.tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab[data-tab]');
    if (!t) return;
    tab = t.dataset.tab;
    showTab();
    if (tab === 'yaml') loadYaml().catch((err) => { $('#yamlOut').textContent = 'Error: ' + err.message; });
  });
  $('#yamlCopy').addEventListener('click', async () => toast((await copyText(yamlText || '')) ? 'YAML copied' : 'Copy failed', 'ok'));
  $('#pdLogs').addEventListener('click', () => openLogs(ns, name, detail ? detail.containers.map((c) => ({
    name: c.name, init: c.kind === 'init', state: c.state.state + (c.state.reason ? ` (${c.state.reason})` : '') })) : []));
  $('#pdDelete').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const ok = await confirmDialog({ title: 'Delete pod', text: `Delete pod "${name}" in namespace "${ns}"?`, okLabel: 'Delete' });
    if (ok) runAction(btn, async () => {
      await api('DELETE', `namespaces/${enc(ns)}/pods/${enc(name)}`);
      toast(`${name} deleted`, 'ok');
      location.hash = `#/ns/${enc(ns)}/pods`;
    });
  });
  return { load };
}

// ---------- terminál ----------
let xtermPromise = null;
function loadXterm() {
  if (!xtermPromise) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'vendor/xterm/xterm.css';
    document.head.appendChild(css);
    const script = (src) => new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error('Cannot load ' + src));
      document.head.appendChild(el);
    });
    xtermPromise = script('vendor/xterm/xterm.js').then(() => script('vendor/xterm/addon-fit.js'))
      .catch((e) => { xtermPromise = null; throw e; });
  }
  return xtermPromise;
}

function viewTerminal(ns, name) {
  setCrumbs([{ label: ns, href: `#/ns/${enc(ns)}/pods` }, { label: name, href: `#/ns/${enc(ns)}/pod/${enc(name)}` }, { label: 'terminal' }]);
  const storedSize = parseInt(localStorage.getItem('termFontSize'), 10);
  const fontSize = storedSize >= 10 && storedSize <= 24 ? storedSize : 14;
  app.innerHTML = `
    <h2>${esc(name)} <span class="muted small">terminal</span></h2>
    <div class="toolbar term-bar">
      <label>Container <select id="termContainer"></select></label>
      <label>Shell <select id="termShell"><option value="auto">auto</option><option value="bash">bash</option><option value="sh">sh</option></select></label>
      <label class="term-font">Font <input type="range" id="termFont" min="10" max="24" step="1" value="${fontSize}"> <span id="termFontVal">${fontSize}px</span></label>
      <button class="btn" id="termReconnect">Reconnect</button>
      <a class="btn" href="#/ns/${enc(ns)}/pod/${enc(name)}">Close</a>
      <span id="termStatus" class="muted small">Loading…</span>
    </div>
    <div id="term" class="term"></div>`;

  const status = $('#termStatus'), termEl = $('#term');
  const setStatus = (t) => { status.textContent = t; };
  let closed = false, term = null, fit = null, ws = null, ro = null, copyTimer = null;

  const send = (obj) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };
  const sendResize = () => { if (term) send({ type: 'resize', cols: term.cols, rows: term.rows }); };

  const connect = () => {
    if (closed || !term) return;
    if (ws) { ws.onclose = null; ws.close(); }
    term.reset();
    const url = new URL(`api/namespaces/${enc(ns)}/pods/${enc(name)}/exec`, location.href);
    url.search = new URLSearchParams({ container: $('#termContainer').value, shell: $('#termShell').value });
    const httpUrl = url.href;
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    setStatus('Connecting…');
    const sock = new WebSocket(url.href);
    ws = sock;
    sock.binaryType = 'arraybuffer';
    let opened = false, exited = false;
    sock.onopen = () => { opened = true; setStatus('Connected'); fit.fit(); sendResize(); term.focus(); };
    sock.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        exited = true;
        if (m.type === 'exit') { setStatus(`Disconnected (exit code ${m.code})`); term.write(`\r\n\x1b[90m[process exited with code ${m.code}]\x1b[0m\r\n`); }
        else { setStatus('Error: ' + m.message); term.write(`\r\n\x1b[31m${m.message}\x1b[0m\r\n`); }
      } else {
        term.write(new Uint8Array(ev.data));
      }
    };
    sock.onclose = async () => {
      if (closed || ws !== sock) return;
      if (opened) { if (!exited) setStatus('Disconnected'); return; }
      // Nem sikerült megnyitni: a sima GET érthető hibaüzenetet ad (ugyanazok az ellenőrzések)
      let msg = 'connection failed';
      try {
        const res = await fetch(httpUrl, { cache: 'no-store' });
        const j = await res.json().catch(() => ({}));
        if (j.error) msg = j.error;
      } catch { /* hálózati hiba */ }
      setStatus('Error: ' + msg);
      term.write(`\r\n\x1b[31m${msg}\x1b[0m\r\n`);
    };
  };

  const setFont = (v) => {
    v = Math.min(24, Math.max(10, v));
    $('#termFont').value = v;
    $('#termFontVal').textContent = v + 'px';
    localStorage.setItem('termFontSize', v);
    if (term) { term.options.fontSize = v; fit.fit(); }
  };

  (async () => {
    if (!config.exec) { setStatus('Terminal is disabled on this server (ENABLE_EXEC)'); return; }
    let detail;
    try {
      [detail] = await Promise.all([api('GET', `namespaces/${enc(ns)}/pods/${enc(name)}`), loadXterm()]);
    } catch (e) { setStatus('Error: ' + e.message); return; }
    if (closed) return;
    const containers = detail.containers.filter((c) => c.kind === 'container');
    $('#termContainer').innerHTML = containers.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('');
    if (detail.phase !== 'Running') { setStatus(`Pod is not running (${detail.status})`); return; }

    term = new window.Terminal({ fontSize, cursorBlink: true, scrollback: 5000,
      fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace', theme: { background: '#000000' } });
    fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(termEl);
    fit.fit();

    const enc8 = new TextEncoder();
    term.onData((d) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(enc8.encode(d)); });
    term.onBinary((d) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(Uint8Array.from(d, (c) => c.charCodeAt(0))); });
    term.onResize(sendResize);
    // Kijelölés = másolás (mint PuTTY / Linux terminálok), debounce-olva
    term.onSelectionChange(() => {
      clearTimeout(copyTimer);
      copyTimer = setTimeout(async () => {
        const sel = term.getSelection();
        if (sel && await copyText(sel)) setStatus('Copied');
      }, 150);
    });
    // Jobb gomb = beillesztés
    termEl.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      try { term.paste(await navigator.clipboard.readText()); }
      catch { setStatus('Paste blocked by browser – use Ctrl+Shift+V'); }
    });
    // Ctrl + görgő = betűméret
    termEl.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setFont(parseInt($('#termFont').value, 10) + (e.deltaY < 0 ? 1 : -1));
    }, { passive: false });
    ro = new ResizeObserver(() => fit.fit());
    ro.observe(termEl);

    connect();
  })();

  $('#termFont').addEventListener('input', (e) => setFont(parseInt(e.target.value, 10)));
  $('#termReconnect').addEventListener('click', connect);
  $('#termContainer').addEventListener('change', connect);
  $('#termShell').addEventListener('change', connect);

  return {
    load: async () => {}, // az auto-refresh ne nyúljon a terminálhoz
    cleanup: () => {
      closed = true;
      clearTimeout(copyTimer);
      if (ro) ro.disconnect();
      if (ws) { ws.onclose = null; ws.close(); }
      if (term) term.dispose();
    },
  };
}

// ---------- log ablak ----------
const log = { ns: '', pod: '', abort: null, text: '', timer: null };
const MAX_LOG_CHARS = 5_000_000;

function openLogs(ns, pod, containers) {
  Object.assign(log, { ns, pod });
  $('#logTitle').textContent = `${ns} / ${pod}`;
  const sel = $('#logContainer');
  const list = containers.length ? containers : [{ name: '', init: false, state: '' }];
  sel.innerHTML = list.map((c) =>
    `<option value="${esc(c.name)}">${esc((c.init ? 'init: ' : '') + (c.name || '(default)'))}${c.state ? ' – ' + esc(c.state) : ''}</option>`).join('');
  // Alapértelmezés: első nem-init konténer
  const firstMain = list.find((c) => !c.init);
  if (firstMain) sel.value = firstMain.name;
  $('#logFilter').value = '';
  $('#logModal').classList.remove('hidden');
  loadLogs();
}

function closeLogs() {
  if (log.abort) log.abort.abort();
  log.abort = null;
  $('#logModal').classList.add('hidden');
  $('#logOutput').textContent = '';
  log.text = '';
}

function logQuery(extra = {}) {
  const p = new URLSearchParams({
    container: $('#logContainer').value,
    tail: $('#logTail').value,
    previous: $('#logPrevious').checked,
    timestamps: $('#logTimestamps').checked,
    ...extra,
  });
  return `namespaces/${enc(log.ns)}/pods/${enc(log.pod)}/logs?${p}`;
}

function renderLog() {
  const out = $('#logOutput');
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  const f = $('#logFilter').value.toLowerCase();
  out.textContent = f ? log.text.split('\n').filter((l) => l.toLowerCase().includes(f)).join('\n') : log.text;
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function scheduleRender() {
  if (!log.timer) log.timer = setTimeout(() => { log.timer = null; renderLog(); }, 150);
}

async function loadLogs() {
  if (log.abort) log.abort.abort();
  const ctrl = new AbortController();
  log.abort = ctrl;
  log.text = '';
  const out = $('#logOutput');
  out.textContent = 'Loading…';
  const follow = $('#logFollow').checked;
  $('#logDownload').href = 'api/' + logQuery({ download: 'true' });

  try {
    const res = await api('GET', logQuery({ follow }), { raw: true, signal: ctrl.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    out.textContent = '';
    out.scrollTop = out.scrollHeight;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      log.text += dec.decode(value, { stream: true });
      if (log.text.length > MAX_LOG_CHARS) log.text = log.text.slice(-MAX_LOG_CHARS * 0.8);
      scheduleRender();
    }
    if (follow && log.abort === ctrl) {
      log.text += '\n--- stream closed ---\n';
    }
    if (!log.text) log.text = '(empty log)';
    renderLog();
    if (!follow) out.scrollTop = out.scrollHeight;
  } catch (e) {
    if (e.name !== 'AbortError') out.textContent = 'Error: ' + e.message;
  }
}

$('#logClose').addEventListener('click', closeLogs);
$('#logModal').addEventListener('click', (e) => { if (e.target.id === 'logModal') closeLogs(); });
['#logContainer', '#logTail', '#logFollow', '#logPrevious', '#logTimestamps'].forEach((s) =>
  $(s).addEventListener('change', loadLogs));
// Betűméret (külön tárolva a terminálétól és a YAML-étól)
function setLogFont(v) {
  v = Math.min(24, Math.max(10, v));
  $('#logFont').value = v;
  $('#logFontVal').textContent = v + 'px';
  $('#logOutput').style.fontSize = v + 'px';
  localStorage.setItem('logFontSize', v);
}
const savedLogFont = parseInt(localStorage.getItem('logFontSize'), 10);
setLogFont(savedLogFont >= 10 && savedLogFont <= 24 ? savedLogFont : 13);
$('#logFont').addEventListener('input', (e) => setLogFont(parseInt(e.target.value, 10)));
$('#logOutput').addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setLogFont(parseInt($('#logFont').value, 10) + (e.deltaY < 0 ? 1 : -1));
}, { passive: false });
$('#logReload').addEventListener('click', loadLogs);
$('#logFilter').addEventListener('input', renderLog);
$('#logWrap').addEventListener('change', (e) => $('#logOutput').classList.toggle('wrap', e.target.checked));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#logModal').classList.contains('hidden') && $('#confirmModal').classList.contains('hidden')) closeLogs();
});

// ---------- router + frissítés ----------
let loading = false;
async function refresh() {
  if (!current || loading) return;
  loading = true;
  try { await current.load(); } catch (e) { toast(e.message, 'err'); } finally { loading = false; }
}

function route() {
  if (current && current.cleanup) current.cleanup();
  closeLogs();
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] === 'ns' && parts[1]) {
    if (parts[2] === 'pod' && parts[3]) current = parts[4] === 'terminal' ? viewTerminal(parts[1], parts[3]) : viewPod(parts[1], parts[3]);
    else if (parts.length >= 4) current = viewWorkload(parts[1], parts[2], parts[3]);
    else current = viewNamespace(parts[1], parts[2]);
  } else {
    current = viewNamespaces();
  }
  loading = false;
  refresh();
}

window.addEventListener('hashchange', route);
$('#refresh').addEventListener('click', refresh);
const autoEl = $('#autorefresh');
autoEl.checked = localStorage.getItem('autorefresh') !== 'false';
autoEl.addEventListener('change', () => localStorage.setItem('autorefresh', autoEl.checked));
setInterval(() => {
  if (autoEl.checked && !document.hidden && $('#confirmModal').classList.contains('hidden')) refresh();
}, 5000);

// Előbb a feature flagek, hogy a Terminal gombok az első renderkor már helyesek legyenek.
api('GET', 'config').then((c) => { config = c; }).catch(() => {}).finally(route);

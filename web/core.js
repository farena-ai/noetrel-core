// Noetrel Core Workbench Frontend Controller (Zero Companion / Zero Persona).
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  authenticated: false,
  settings: null,
  projects: [],
  conversations: [],
  agents: [],
  tools: [],
  activeProjectId: null,
  activeConvId: null,
  running: false,
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function boot() {
  const status = await api('/api/auth/status');
  if (!status.authenticated) {
    $('#auth-gate').hidden = false;
    $('#app-shell').hidden = true;
    return;
  }
  state.authenticated = true;
  $('#auth-gate').hidden = true;
  $('#app-shell').hidden = false;
  $('#mode-pill').textContent = status.mode === 'team' ? 'Enterprise Team' : 'Workstation';
  await refreshCoreState();
  if (!status.onboarded) showOnboarding();
}

async function refreshCoreState() {
  const [setRes, projRes, convRes, agRes, toolsRes] = await Promise.all([
    api('/api/settings'),
    api('/api/projects'),
    api('/api/conversations'),
    api('/api/agents'),
    api('/api/tools'),
  ]);
  state.settings = setRes.settings;
  state.projects = projRes.projects;
  state.conversations = convRes.conversations;
  state.agents = agRes.agents;
  state.tools = toolsRes.tools ?? [];

  $('#private-local-indicator').textContent = setRes.privateLocal ? 'Network: PRIVATE LOCAL' : 'Network: Standard';
  $('#tools-count-pill').textContent = `Tools: ${state.tools.length} active`;
  renderProjects();
  renderConversations();
  renderRoleSelectors();
  renderDrawerTools();
  if (!state.activeConvId && state.conversations.length) {
    await selectConversation(state.conversations[0].id);
  }
  await refreshProjectFiles();
}

function renderDrawerTools() {
  const box = $('#drawer-tools-list');
  if (!box) return;
  box.innerHTML = '';
  for (const t of state.tools) {
    const c = el('div', 'card-lite');
    c.append(el('strong', '', t.name), el('span', 'badge', ` ${t.category}/${t.risk}`), el('div', 'muted', t.description));
    box.append(c);
  }
}

async function refreshProjectFiles() {
  const pid = state.activeProjectId || state.conversations.find((c) => c.id === state.activeConvId)?.projectId;
  const gitBadge = $('#active-git-badge');
  const gitBox = $('#drawer-git');
  const fileList = $('#drawer-file-list');
  if (!pid) {
    gitBadge.hidden = true;
    gitBox.textContent = 'Select or attach a project workspace to browse files and git status.';
    fileList.innerHTML = '';
    return;
  }
  try {
    const data = await api(`/api/projects/${pid}/files`);
    const branch = (data.git || '').split('\n')[0]?.replace(/^##\s*/, '') || 'workspace';
    gitBadge.hidden = false;
    gitBadge.textContent = branch.slice(0, 32);
    gitBox.textContent = data.git || 'Clean working tree (or non-git folder).';
    fileList.innerHTML = '';
    for (const f of data.files) {
      const btn = el('button', 'list-item', f);
      btn.type = 'button';
      btn.onclick = async () => {
        const res = await api(`/api/projects/${pid}/file?path=${encodeURIComponent(f)}`);
        const pre = $('#drawer-file-preview');
        pre.hidden = false;
        pre.textContent = `// ${res.path}\n` + res.content.split('\n').slice(0, 120).map((l, i) => `${i + 1}: ${l}`).join('\n');
      };
      fileList.append(btn);
    }
  } catch (err) {
    gitBox.textContent = err.message;
  }
}

function showOnboarding() {
  const sel = $('#ob-provider');
  sel.innerHTML = '';
  for (const p of state.settings?.providers ?? []) {
    const opt = el('option', '', `${p.label} (${p.defaultModel})`);
    opt.value = p.id;
    sel.append(opt);
  }
  $('#onboarding-modal').hidden = false;
}

function renderProjects() {
  const box = $('#project-list');
  box.innerHTML = '';
  const allBtn = el('button', `list-item ${!state.activeProjectId ? 'active' : ''}`, 'All Workspaces');
  allBtn.type = 'button';
  allBtn.onclick = () => {
    state.activeProjectId = null;
    renderProjects();
    renderConversations();
  };
  box.append(allBtn);
  for (const p of state.projects) {
    const b = el('button', `list-item ${state.activeProjectId === p.id ? 'active' : ''}`, `${p.name}`);
    b.type = 'button';
    b.title = p.path;
    b.onclick = () => {
      state.activeProjectId = p.id;
      renderProjects();
      renderConversations();
      void refreshProjectFiles();
    };
    box.append(b);
  }
}

function renderConversations() {
  const box = $('#conv-list');
  box.innerHTML = '';
  const list = state.activeProjectId
    ? state.conversations.filter((c) => c.projectId === state.activeProjectId)
    : state.conversations;
  for (const c of list) {
    const b = el('button', `list-item ${state.activeConvId === c.id ? 'active' : ''}`, c.title);
    b.type = 'button';
    b.onclick = () => void selectConversation(c.id);
    box.append(b);
  }
}

function renderRoleSelectors() {
  const sel = $('#active-role-select');
  sel.innerHTML = '';
  for (const a of state.agents) {
    const opt = el('option', '', a.name);
    opt.value = a.id;
    sel.append(opt);
  }
  const active = state.conversations.find((c) => c.id === state.activeConvId);
  if (active) sel.value = active.agentId;
}

async function selectConversation(id) {
  state.activeConvId = id;
  renderConversations();
  const conv = state.conversations.find((c) => c.id === id);
  $('#active-conv-title').textContent = conv?.title ?? 'Task';
  if (conv) $('#active-role-select').value = conv.agentId;
  const data = await api(`/api/conversations/${id}/messages`);
  const feed = $('#messages-feed');
  feed.innerHTML = '';
  for (const m of data.messages) appendMessageBubble(m.role, m.content, m.model, m.receipts);
  renderDrawer(data.checkpoint, data.snapshots);
}

function renderFormattedBody(container, text) {
  container.innerHTML = '';
  const parts = String(text || '').split(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g);
  for (let i = 0; i < parts.length; i += 3) {
    const prose = parts[i];
    if (prose) container.append(el('div', '', prose));
    if (i + 2 < parts.length) {
      const code = parts[i + 2];
      const wrap = el('div', 'code-block-wrap');
      const pre = el('pre', 'code-box', code);
      const copy = el('button', 'btn btn-sm code-copy-btn', 'Copy');
      copy.type = 'button';
      copy.onclick = () => {
        void navigator.clipboard?.writeText(code);
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
      };
      wrap.append(copy, pre);
      container.append(wrap);
    }
  }
}

function appendMessageBubble(role, content, model, receipts) {
  const feed = $('#messages-feed');
  const card = el('div', `msg msg-${role}`);
  const meta = el('div', 'msg-meta');
  meta.append(el('span', '', role.toUpperCase()), el('span', '', model || ''));
  const body = el('div', 'msg-body');
  renderFormattedBody(body, content);
  card.append(meta, body);
  if (Array.isArray(receipts) && receipts.length) {
    const rc = el('div', 'receipt-row', receipts.map((r) => `✓ ${r.summary || r.tool}`).join(' · '));
    card.append(rc);
  }
  feed.append(card);
  feed.scrollTop = feed.scrollHeight;
  return body;
}

function renderDrawer(checkpoint, snapshots) {
  const cpBox = $('#drawer-checkpoint');
  cpBox.textContent = checkpoint ? `Step ${checkpoint.step}: ${checkpoint.summary}` : 'No interrupted checkpoint active.';
  const list = $('#drawer-snapshots');
  list.innerHTML = '';
  if (!snapshots?.length) {
    list.append(el('div', 'muted', 'No file edits recorded in this thread yet.'));
    return;
  }
  for (const s of snapshots) {
    const card = el('div', 'card-lite stack');
    card.append(el('strong', '', s.filePath), el('span', 'muted', s.createdAt));
    const diffHost = el('div', '');
    const row = el('div', 'row-gap');
    const diffBtn = el('button', 'btn btn-sm', 'Inspect Diff');
    diffBtn.type = 'button';
    diffBtn.onclick = async () => {
      const d = await api(`/api/snapshots/${s.id}/diff`);
      diffHost.innerHTML = '';
      const box = el('div', 'diff-box');
      for (const l of d.lines || []) {
        const prefix = l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  ';
        box.append(el('div', `diff-line diff-${l.kind}`, prefix + l.text));
      }
      diffHost.append(box);
    };
    const undoBtn = el('button', 'btn btn-sm btn-danger', 'Restore Undo');
    undoBtn.type = 'button';
    undoBtn.onclick = async () => {
      const r = await api(`/api/snapshots/${s.id}/restore`, { method: 'POST', body: '{}' });
      alert(r.message);
    };
    row.append(diffBtn, undoBtn);
    card.append(row, diffHost);
    list.append(card);
  }
}

function showApprovalCard(approval) {
  const bar = $('#approvals-bar');
  bar.hidden = false;
  const card = el('div', 'approval-card');
  const info = el('div', '');
  info.append(el('strong', '', `Approval Required: ${approval.toolName} (${approval.risk})`), el('div', 'muted', approval.summary));
  const actions = el('div', 'row-gap');
  const decide = async (decision) => {
    await api(`/api/approvals/${approval.id}/decide`, { method: 'POST', body: JSON.stringify({ decision }) });
    card.remove();
    if (!bar.children.length) bar.hidden = true;
  };
  const bAllow = el('button', 'btn btn-sm btn-emerald', 'Allow');
  bAllow.onclick = () => void decide('allow');
  const bAlways = el('button', 'btn btn-sm', 'Always Allow');
  bAlways.onclick = () => void decide('always');
  const bSand = el('button', 'btn btn-sm', 'Sandbox Copy');
  bSand.onclick = () => void decide('sandbox');
  const bDeny = el('button', 'btn btn-sm btn-danger', 'Deny');
  bDeny.onclick = () => void decide('deny');
  actions.append(bAllow, bAlways, bSand, bDeny);
  card.append(info, actions);
  bar.append(card);
}

async function sendTurn(prompt) {
  if (!state.activeConvId) {
    const created = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: prompt.slice(0, 48), projectId: state.activeProjectId || undefined, agentId: $('#active-role-select').value || 'engineer' }),
    });
    state.conversations.unshift(created.conversation);
    state.activeConvId = created.conversation.id;
    renderConversations();
    $('#active-conv-title').textContent = created.conversation.title;
  }

  appendMessageBubble('user', prompt);
  const assistantBody = appendMessageBubble('assistant', '');
  const proseNode = el('div', '');
  const toolsContainer = el('div', '');
  assistantBody.append(toolsContainer, proseNode);
  const liveToolCards = new Map();
  let streamText = '';
  $('#run-controls').hidden = false;
  state.running = true;

  try {
    const res = await fetch(`/api/conversations/${state.activeConvId}/turn`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx !== -1) {
        const frame = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 2);
        if (frame.startsWith('data:')) {
          const ev = JSON.parse(frame.slice(5).trim());
          if (ev.type === 'start') $('#active-model-badge').textContent = `${ev.providerId}/${ev.model}`;
          if (ev.type === 'text') {
            streamText += ev.delta;
            renderFormattedBody(proseNode, streamText);
          }
          if (ev.type === 'tool_start') {
            const card = el('div', 'tool-card');
            const head = el('div', 'tool-card-head');
            const badge = el('span', 'badge badge-cyan', 'running...');
            head.append(el('span', '', `⚡ ${ev.call.name}`), badge);
            const out = el('div', 'tool-card-out', JSON.stringify(ev.call.arguments).slice(0, 180));
            card.append(head, out);
            toolsContainer.append(card);
            liveToolCards.set(ev.call.id, { badge, out });
          }
          if (ev.type === 'tool_result') {
            const entry = liveToolCards.get(ev.call.id);
            if (entry) {
              entry.badge.className = `badge ${ev.result.ok ? 'badge-green' : 'badge-amber'}`;
              entry.badge.textContent = ev.result.ok ? 'passed ✓' : 'failed ✗';
              entry.out.textContent = String(ev.result.output || '').slice(0, 420);
            }
          }
          if (ev.type === 'approval_required') showApprovalCard(ev.approval);
          if (ev.type === 'safety_notice') proseNode.append(el('div', 'card-lite mt-sm', `[Safety Notice] ${ev.notice}`));
          if (ev.type === 'error') proseNode.append(el('div', 'error-text mt-sm', `[Error] ${ev.message}`));
        }
        idx = buf.indexOf('\n\n');
      }
      $('#messages-feed').scrollTop = $('#messages-feed').scrollHeight;
    }
    await selectConversation(state.activeConvId);
  } finally {
    $('#run-controls').hidden = true;
    state.running = false;
  }
}

async function loadViewData(view) {
  if (view === 'agents') {
    const [ag, wr, fr, gl] = await Promise.all([api('/api/agents'), api('/api/war-room'), api('/api/factory'), api('/api/goals')]);
    const agBox = $('#agents-list');
    agBox.innerHTML = '';
    for (const a of ag.agents) {
      const c = el('div', 'card-lite');
      c.append(el('strong', '', `${a.name} (${a.id})`), el('div', 'muted', a.title), el('p', '', a.directive));
      agBox.append(c);
    }
    const wrBox = $('#war-room-list');
    wrBox.innerHTML = '';
    for (const r of wr.rooms) wrBox.append(el('div', 'card-lite', `[${r.status.toUpperCase()} · ${r.rounds}r] ${r.objective}`));
    const frBox = $('#factory-list');
    frBox.innerHTML = '';
    for (const r of fr.runs) frBox.append(el('div', 'card-lite', `[${r.status}] ${r.objective} (~${r.estimatedLocalSavingsTokens} local tokens saved)`));
    const glBox = $('#goals-list');
    glBox.innerHTML = '';
    for (const g of gl.goals) glBox.append(el('div', 'card-lite', `[${g.status}] ${g.objective} — check: ${g.doneWhenCommand} (exit ${g.lastCheckExitCode ?? '-'})`));
  }

  if (view === 'business') {
    const data = await api('/api/biz/overview');
    const tBox = $('#biz-tables-list');
    tBox.innerHTML = '';
    for (const t of data.tables) tBox.append(el('div', 'card-lite', `${t.name} — Columns: ${t.columns.join(', ')}`));
    const fBox = $('#biz-flows-list');
    fBox.innerHTML = '';
    for (const f of data.taskflows) fBox.append(el('div', 'card-lite', `[${f.status}] ${f.name} (${f.steps.length} steps)`));
    const iBox = $('#biz-invoices-list');
    iBox.innerHTML = '';
    for (const inv of data.invoices) iBox.append(el('div', 'card-lite', `${inv.number} · ${inv.clientName} · $${inv.total.toFixed(2)} (${inv.status})`));
    const eBox = $('#biz-expenses-list');
    eBox.innerHTML = '';
    for (const exp of data.expenses) eBox.append(el('div', 'card-lite', `${exp.date} · ${exp.vendor} [${exp.category}] — $${exp.amount.toFixed(2)}`));
  }

  if (view === 'ecosystem') {
    await renderMcpCatalog();
    const [sk, pl] = await Promise.all([api('/api/skills'), api('/api/plugins')]);
    const skBox = $('#skills-list');
    skBox.innerHTML = '';
    for (const s of sk.skills) {
      const row = el('div', 'card-lite row-gap');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = s.enabled;
      cb.style.width = 'auto';
      cb.onchange = () => void api(`/api/skills/${s.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: cb.checked }) });
      const txt = el('div', '');
      txt.append(el('strong', '', s.name), el('div', 'muted', s.summary));
      row.append(cb, txt);
      skBox.append(row);
    }
    const plBox = $('#plugins-list');
    plBox.innerHTML = '';
    const livePlugMap = new Map((pl.live || []).map((x) => [x.id, x.tools]));
    for (const p of pl.plugins) {
      const row = el('div', 'card-lite row-gap');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = p.enabled;
      cb.style.width = 'auto';
      cb.onchange = async () => {
        const r = await api(`/api/plugins/${p.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: cb.checked }) });
        await refreshCoreState();
        await loadViewData('ecosystem');
        if (cb.checked && r.live && r.tools?.length) {
          alert(`Plugin "${p.name}" started in isolated process — registered: ${r.tools.join(', ')}`);
        }
      };
      const txt = el('div', '');
      const liveTools = livePlugMap.get(p.id);
      txt.append(
        el('strong', '', `${p.name} `),
        el('span', `badge ${liveTools ? 'badge-green' : ''}`, liveTools ? `LIVE (${liveTools.length} tools)` : p.sha256),
        el('div', 'muted', p.description),
      );
      row.append(cb, txt);
      plBox.append(row);
    }
  }

  if (view === 'models') {
    const [setRes, healthRes] = await Promise.all([api('/api/settings'), api('/api/models/health')]);
    const pBox = $('#providers-list');
    pBox.innerHTML = '';
    for (const p of setRes.settings.providers) {
      const c = el('div', 'card-lite stack');
      const top = el('div', 'section-head');
      top.append(el('strong', '', p.label), el('span', `badge ${p.local ? 'badge-green' : 'badge-cyan'}`, p.local ? 'Local' : 'Cloud'));
      const meta = el('div', 'muted', `${p.baseUrl} · Model: ${p.defaultModel}`);
      const actions = el('div', 'row-gap');
      if (p.needsKey) {
        const keyBtn = el('button', 'btn btn-sm', 'Set API Key');
        keyBtn.onclick = async () => {
          const val = prompt(`Paste API key for ${p.label} (encrypted in CoreVault):`);
          if (!val?.trim()) return;
          await api('/api/vault', { method: 'POST', body: JSON.stringify({ name: `provider:${p.id}`, value: val.trim() }) });
          alert(`Encrypted key saved for ${p.label}.`);
        };
        actions.append(keyBtn);
      }
      const modelBtn = el('button', 'btn btn-sm', 'Edit Model');
      modelBtn.onclick = async () => {
        const mdl = prompt(`Default model ID for ${p.label}:`, p.defaultModel);
        if (!mdl?.trim()) return;
        const updated = setRes.settings.providers.map((x) => (x.id === p.id ? { ...x, defaultModel: mdl.trim(), enabled: true } : x));
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ providers: updated }) });
        await loadViewData('models');
      };
      const probeBtn = el('button', 'btn btn-sm', 'Probe Models');
      probeBtn.onclick = async () => {
        const r = await api('/api/models/probe', { method: 'POST', body: JSON.stringify({ providerId: p.id }) });
        alert(r.ok ? `Connected! Found ${r.models.length} models: ${r.models.slice(0, 8).join(', ')}` : `Probe failed: ${r.error}`);
      };
      const defBtn = el('button', 'btn btn-sm btn-primary', setRes.settings.defaultProviderId === p.id ? 'Default ✓' : 'Set Default');
      defBtn.onclick = async () => {
        const updatedProviders = setRes.settings.providers.map((x) => (x.id === p.id ? { ...x, enabled: true } : x));
        await api('/api/settings', { method: 'PUT', body: JSON.stringify({ defaultProviderId: p.id, defaultModel: p.defaultModel, providers: updatedProviders }) });
        await loadViewData('models');
      };
      actions.append(modelBtn, probeBtn, defBtn);
      c.append(top, meta, actions);
      pBox.append(c);
    }
    const uBox = $('#usage-scorecard');
    uBox.innerHTML = '';
    uBox.append(el('div', 'card-lite', `Today Spend: $${healthRes.usage.todayUsd.toFixed(4)} · Total Turns: ${healthRes.usage.totalTurns}`));
    for (const m of healthRes.usage.byModel) {
      uBox.append(el('div', 'card-lite', `${m.providerId}/${m.model} · ${m.turns} turns · ${m.okRate}% OK · ${m.avgLatencyMs}ms avg`));
    }
    const mBox = $('#mesh-list');
    mBox.innerHTML = '';
    for (const n of healthRes.mesh) mBox.append(el('div', 'card-lite', `${n.label} (${n.baseUrl}) · ${n.healthy ? 'Healthy' : 'Down'}`));
  }

  if (view === 'infra') {
    const data = await api('/api/infra');
    $('#pilot-mode-select').value = data.pilotMode;
    const cBox = $('#channels-list');
    cBox.innerHTML = '';
    for (const ch of data.channels) cBox.append(el('div', 'card-lite', `[${ch.kind}] ${ch.label} ${ch.hasSecret ? '· Vault Key Saved' : ''}`));
    const sBox = $('#ssh-list');
    sBox.innerHTML = '';
    for (const h of data.sshHosts) sBox.append(el('div', 'card-lite', `${h.label} — ${h.username}@${h.host}:${h.port} [${h.role}]`));
  }

  if (view === 'governance') {
    const [setRes, keysRes, auditRes, teamRes] = await Promise.all([
      api('/api/settings'),
      api('/api/auth/keys'),
      api('/api/audit?limit=40'),
      api('/api/team/overview'),
    ]);
    $('#set-approval').value = setRes.settings.approvalPolicy;
    $('#set-format').value = setRes.settings.outputFormat;
    $('#set-budget').value = String(setRes.settings.dailyBudgetUsd ?? 0);
    $('#set-private-local').checked = Boolean(setRes.settings.privateLocal);
    $('#set-team-mode').checked = Boolean(setRes.settings.teamModeEnabled);

    const kBox = $('#apikeys-list');
    kBox.innerHTML = '';
    for (const k of keysRes.keys) kBox.append(el('div', 'card-lite', `${k.label} (${k.role}) · created ${k.createdAt.slice(0, 10)}`));

    const tmBox = $('#team-members-list');
    tmBox.innerHTML = '';
    for (const m of teamRes.members) tmBox.append(el('div', 'card-lite', `${m.displayName} <${m.email}> · ${m.role} (${m.status})`));

    const aBox = $('#audit-list');
    aBox.innerHTML = '';
    for (const ev of auditRes.events) aBox.append(el('div', 'card-lite', `[${ev.outcome}] ${ev.action} · ${ev.target} (${ev.at.slice(11, 19)})`));
  }
}

async function renderMcpCatalog() {
  const q = encodeURIComponent($('#mcp-search').value.trim());
  const cat = encodeURIComponent($('#mcp-category').value);
  const data = await api(`/api/mcp/catalog?category=${cat}&q=${q}`);
  const installedIds = new Set(data.installed.map((i) => i.id));
  const liveMap = new Map((data.live || []).map((l) => [l.serverId, l]));
  const grid = $('#mcp-catalog-grid');
  grid.innerHTML = '';
  for (const item of data.catalog) {
    const card = el('div', 'card-lite stack');
    const head = el('div', 'section-head');
    head.append(el('strong', '', item.name), el('span', `badge ${item.network ? 'badge-cyan' : 'badge-green'}`, item.network ? item.category : 'Offline-safe'));
    card.append(head, el('div', 'muted', item.summary));
    const actions = el('div', 'row-gap');
    const isInstalled = installedIds.has(item.id);
    const liveInfo = liveMap.get(item.id);
    const btn = el('button', `btn btn-sm ${isInstalled ? 'btn-emerald' : 'btn-primary'}`, isInstalled ? 'Installed ✓' : 'Install');
    btn.type = 'button';
    btn.onclick = async () => {
      const targetPath = item.path ? prompt(`Enter local ${item.path} path for ${item.name}:`) : undefined;
      if (item.path && !targetPath) return;
      const secret = item.secretKey ? prompt(`Enter ${item.secretLabel || item.secretKey} (encrypted in vault):`) : undefined;
      await api('/api/mcp/install', { method: 'POST', body: JSON.stringify({ id: item.id, targetPath, secret }) });
      await renderMcpCatalog();
    };
    actions.append(btn);
    if (isInstalled) {
      const connBtn = el('button', 'btn btn-sm', liveInfo ? `Live (${liveInfo.toolCount} tools) · Disconnect` : 'Connect Live');
      connBtn.type = 'button';
      connBtn.onclick = async () => {
        try {
          if (liveInfo) {
            await api(`/api/mcp/${item.id}/disconnect`, { method: 'POST', body: '{}' });
          } else {
            const res = await api(`/api/mcp/${item.id}/connect`, { method: 'POST', body: '{}' });
            alert(`Connected ${item.name}: registered ${res.tools.length} live tools.`);
          }
          await refreshCoreState();
          await renderMcpCatalog();
        } catch (err) {
          alert(`MCP connection failed: ${err.message}`);
        }
      };
      actions.append(connBtn);
    }
    card.append(actions);
    grid.append(card);
  }
}

// --- Event Wiring ---
$('#login-form').onsubmit = async (e) => {
  e.preventDefault();
  $('#login-error').hidden = true;
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ token: $('#login-token').value }) });
    $('#login-token').value = '';
    await boot();
  } catch (err) {
    $('#login-error').textContent = err.message;
    $('#login-error').hidden = false;
  }
};

$('#logout-btn').onclick = async () => {
  await api('/api/auth/logout', { method: 'POST', body: '{}' });
  location.reload();
};

$('#theme-toggle').onclick = () => {
  const html = document.documentElement;
  html.dataset.theme = html.dataset.theme === 'dark' ? 'light' : 'dark';
};

$$('.nav-btn').forEach((btn) => {
  btn.onclick = async () => {
    $$('.nav-btn').forEach((b) => b.classList.remove('active'));
    $$('.view').forEach((v) => v.classList.remove('active'));
    btn.classList.add('active');
    const view = btn.dataset.view;
    $(`#view-${view}`).classList.add('active');
    await loadViewData(view);
  };
});

$('#ob-skip').onclick = async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify({ onboarded: true }) });
  $('#onboarding-modal').hidden = true;
};

$('#ob-finish').onclick = async () => {
  const providerId = $('#ob-provider').value;
  const apiKey = $('#ob-apikey').value.trim();
  const projectPath = $('#ob-project-path').value.trim();
  const approvalPolicy = $('#ob-policy').value;
  if (apiKey) await api('/api/vault', { method: 'POST', body: JSON.stringify({ name: `provider:${providerId}`, value: apiKey }) });
  const providers = (state.settings?.providers ?? []).map((p) => (p.id === providerId ? { ...p, enabled: true } : p));
  const chosen = providers.find((p) => p.id === providerId);
  await api('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({ onboarded: true, defaultProviderId: providerId, defaultModel: chosen?.defaultModel, approvalPolicy, providers }),
  });
  if (projectPath) {
    const name = projectPath.split(/[\\/]/).filter(Boolean).pop() || 'Workspace';
    await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, path: projectPath }) });
  }
  $('#onboarding-modal').hidden = true;
  await refreshCoreState();
};

$('#btn-new-project').onclick = async () => {
  const name = prompt('Project name:');
  if (!name) return;
  const path = prompt('Absolute folder path on disk:');
  if (!path) return;
  await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, path }) });
  await refreshCoreState();
};

$('#btn-new-conv').onclick = async () => {
  const res = await api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'New Engineering Task', projectId: state.activeProjectId || undefined, agentId: $('#active-role-select').value || 'engineer' }),
  });
  state.conversations.unshift(res.conversation);
  await selectConversation(res.conversation.id);
};

$('#active-role-select').onchange = async () => {
  if (!state.activeConvId) return;
  await api(`/api/conversations/${state.activeConvId}`, { method: 'PATCH', body: JSON.stringify({ agentId: $('#active-role-select').value }) });
};

$('#btn-toggle-drawer').onclick = () => { $('#wb-drawer').hidden = !$('#wb-drawer').hidden; };
$('#btn-close-drawer').onclick = () => { $('#wb-drawer').hidden = true; };

$('#btn-run-diag').onclick = async () => {
  const pid = state.activeProjectId || state.conversations.find((c) => c.id === state.activeConvId)?.projectId;
  if (!pid) { alert('Select or attach a project workspace first.'); return; }
  $('#wb-drawer').hidden = false;
  const box = $('#drawer-diag-out');
  box.hidden = false;
  box.textContent = 'Running workspace diagnostics...';
  try {
    const d = await api(`/api/projects/${pid}/diagnostics`, { method: 'POST', body: '{}' });
    box.textContent = d.ok
      ? `✓ Diagnostics clean (${d.checker}, exit 0)`
      : `✗ ${d.checker} (exit ${d.exitCode}):\n` + (d.items?.length ? d.items.map((x) => `${x.file}:${x.line} ${x.message}`).join('\n') : d.rawOutput);
  } catch (err) {
    box.textContent = `Diagnostics failed: ${err.message}`;
  }
};

$('#btn-export-md').onclick = () => {
  if (!state.activeConvId) { alert('Select a task thread first.'); return; }
  window.open(`/api/conversations/${state.activeConvId}/export?format=md`, '_blank');
};

$('#chat-form').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('#chat-input').value.trim();
  if (!text || state.running) return;
  $('#chat-input').value = '';
  await sendTurn(text);
};

$('#btn-steer').onclick = async () => {
  if (!state.activeConvId) return;
  const note = $('#steer-input').value.trim();
  if (!note) return;
  await api(`/api/conversations/${state.activeConvId}/steer`, { method: 'POST', body: JSON.stringify({ note }) });
  $('#steer-input').value = '';
};
$('#btn-pause').onclick = () => state.activeConvId && void api(`/api/conversations/${state.activeConvId}/pause`, { method: 'POST', body: '{}' });
$('#btn-abort').onclick = () => state.activeConvId && void api(`/api/conversations/${state.activeConvId}/abort`, { method: 'POST', body: '{}' });

$('#war-room-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/war-room', { method: 'POST', body: JSON.stringify({ objective: $('#wr-objective').value, projectId: state.activeProjectId || undefined }) });
  $('#wr-objective').value = '';
  await loadViewData('agents');
};

$('#factory-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/factory', { method: 'POST', body: JSON.stringify({ objective: $('#factory-objective').value, projectId: state.activeProjectId || undefined }) });
  $('#factory-objective').value = '';
  await loadViewData('agents');
};

$('#goal-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/goals', { method: 'POST', body: JSON.stringify({ objective: $('#goal-objective').value, doneWhenCommand: $('#goal-cmd').value, projectId: state.activeProjectId || undefined }) });
  $('#goal-objective').value = '';
  $('#goal-cmd').value = '';
  await loadViewData('agents');
};

$('#biz-table-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/biz/tables', { method: 'POST', body: JSON.stringify({ name: $('#biz-table-name').value, columns: $('#biz-table-cols').value }) });
  $('#biz-table-name').value = '';
  await loadViewData('business');
};
$('#biz-flow-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/biz/taskflows', { method: 'POST', body: JSON.stringify({ name: $('#biz-flow-name').value, steps: $('#biz-flow-steps').value }) });
  $('#biz-flow-name').value = '';
  await loadViewData('business');
};
$('#biz-inv-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/biz/invoices', {
    method: 'POST',
    body: JSON.stringify({ clientName: $('#biz-inv-client').value, items: [{ description: $('#biz-inv-desc').value, qty: 1, unitPrice: Number($('#biz-inv-amt').value) }] }),
  });
  $('#biz-inv-client').value = '';
  $('#biz-inv-desc').value = '';
  $('#biz-inv-amt').value = '';
  await loadViewData('business');
};
$('#biz-exp-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/biz/expenses', { method: 'POST', body: JSON.stringify({ vendor: $('#biz-exp-vendor').value, category: $('#biz-exp-cat').value, amount: Number($('#biz-exp-amt').value) }) });
  $('#biz-exp-vendor').value = '';
  $('#biz-exp-amt').value = '';
  await loadViewData('business');
};

$('#mcp-search').oninput = () => void renderMcpCatalog();
$('#mcp-category').onchange = () => void renderMcpCatalog();
$('#btn-reset-circuits').onclick = async () => { await api('/api/models/reset-circuits', { method: 'POST', body: '{}' }); await loadViewData('models'); };
$('#mesh-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/mesh/nodes', { method: 'POST', body: JSON.stringify({ label: $('#mesh-label').value, baseUrl: $('#mesh-url').value }) });
  $('#mesh-label').value = '';
  $('#mesh-url').value = '';
  await loadViewData('models');
};
$('#channel-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/channels', { method: 'POST', body: JSON.stringify({ kind: $('#ch-kind').value, label: $('#ch-label').value, endpoint: $('#ch-endpoint').value, secret: $('#ch-secret').value }) });
  $('#ch-label').value = '';
  $('#ch-endpoint').value = '';
  $('#ch-secret').value = '';
  await loadViewData('infra');
};
$('#ssh-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/ssh', { method: 'POST', body: JSON.stringify({ label: $('#ssh-label').value, host: $('#ssh-host').value, username: $('#ssh-user').value }) });
  $('#ssh-label').value = '';
  $('#ssh-host').value = '';
  await loadViewData('infra');
};
$('#pilot-mode-select').onchange = () => void api('/api/pilot/mode', { method: 'PUT', body: JSON.stringify({ mode: $('#pilot-mode-select').value }) });

$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  await api('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({
      approvalPolicy: $('#set-approval').value,
      outputFormat: $('#set-format').value,
      dailyBudgetUsd: Number($('#set-budget').value || 0),
      privateLocal: $('#set-private-local').checked,
      teamModeEnabled: $('#set-team-mode').checked,
    }),
  });
  await refreshCoreState();
  await loadViewData('governance');
};

$('#apikey-form').onsubmit = async (e) => {
  e.preventDefault();
  const res = await api('/api/auth/keys', { method: 'POST', body: JSON.stringify({ label: $('#apikey-label').value }) });
  $('#apikey-label').value = '';
  $('#apikey-created').hidden = false;
  $('#apikey-created').textContent = `Save token now (shown once): ${res.token}`;
  await loadViewData('governance');
};

$('#team-member-form').onsubmit = async (e) => {
  e.preventDefault();
  const res = await api('/api/team/members', { method: 'POST', body: JSON.stringify({ email: $('#tm-email').value, displayName: $('#tm-name').value, role: $('#tm-role').value }) });
  $('#tm-email').value = '';
  $('#tm-name').value = '';
  $('#team-invite-out').hidden = false;
  $('#team-invite-out').textContent = `One-time invite code for ${res.member.email}: ${res.inviteCode}`;
  await loadViewData('governance');
};

// --- Command Palette (Ctrl+K), Drawer Tabs & Slash Chips ---
function openPalette() {
  $('#cmd-palette').hidden = false;
  $('#cmd-input').value = '';
  renderPalette('');
  $('#cmd-input').focus();
}
function closePalette() {
  $('#cmd-palette').hidden = true;
}
function renderPalette(q) {
  const query = q.trim().toLowerCase();
  const items = [
    ...$$('.nav-btn').map((b) => ({ label: `View: ${b.textContent}`, run: () => b.click() })),
    ...state.agents.map((a) => ({ label: `Role: ${a.name} (${a.id})`, run: () => { $('#active-role-select').value = a.id; $('#active-role-select').dispatchEvent(new Event('change')); } })),
    { label: 'Action: New Engineering Task', run: () => $('#btn-new-conv').click() },
    { label: 'Action: Attach Workspace Project', run: () => $('#btn-new-project').click() },
    { label: 'Action: Toggle Light / Dark Theme', run: () => $('#theme-toggle').click() },
  ].filter((x) => !query || x.label.toLowerCase().includes(query));
  const box = $('#cmd-results');
  box.innerHTML = '';
  for (const it of items) {
    const b = el('button', 'list-item', it.label);
    b.type = 'button';
    b.onclick = () => { closePalette(); it.run(); };
    box.append(b);
  }
}
$('#btn-open-palette').onclick = openPalette;
$('#cmd-input').oninput = (e) => renderPalette(e.target.value);
$('#cmd-palette').onclick = (e) => { if (e.target === $('#cmd-palette')) closePalette(); };
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  if (e.key === 'Escape' && !$('#cmd-palette').hidden) closePalette();
});
$('#chat-input').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); $('#chat-form').requestSubmit(); }
});
$$('.chip-btn').forEach((btn) => {
  btn.onclick = () => {
    const inp = $('#chat-input');
    inp.value = btn.dataset.slash + inp.value;
    inp.focus();
  };
});
$$('.tab-btn').forEach((btn) => {
  btn.onclick = () => {
    $$('.tab-btn').forEach((b) => b.classList.remove('active'));
    $$('.dtab').forEach((d) => d.classList.remove('active'));
    btn.classList.add('active');
    $(`#dtab-${btn.dataset.dtab}`).classList.add('active');
  };
});

void boot();

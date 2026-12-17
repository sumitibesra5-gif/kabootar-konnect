let authToken = null;
let currentUser = null;
let presetsCache = [];
let activeConfigCache = null;

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  const res = await fetch(`/api/v1${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.code = data.error;
    throw err;
  }
  return data;
}

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

const loginForm = document.getElementById('login-form');
const cpForm = document.getElementById('change-pass-form');
const loginError = document.getElementById('login-error');
const cpError = document.getElementById('cp-error');

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.classList.add('hidden');
  try {
    const usernameOrEmail = document.getElementById('login-user').value.trim();
    const password = document.getElementById('login-pass').value;
    const data = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ usernameOrEmail, password, platform: 'web' }),
    });
    if (data.user.role !== 'admin') {
      throw new Error('Administrator privileges are required.');
    }
    authToken = data.token;
    currentUser = data.user;
    if (data.user.mustChangePassword) {
      loginForm.classList.add('hidden');
      cpForm.classList.remove('hidden');
      document.getElementById('cp-current').value = password;
    } else {
      await enterDashboard();
    }
  } catch (err) {
    loginError.textContent = err.message;
    loginError.classList.remove('hidden');
  }
});

cpForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  cpError.classList.add('hidden');
  try {
    const currentPassword = document.getElementById('cp-current').value;
    const newPassword = document.getElementById('cp-new').value;
    await api('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    currentUser.mustChangePassword = false;
    await enterDashboard();
  } catch (err) {
    cpError.textContent = err.message;
    cpError.classList.remove('hidden');
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  try { await api('/auth/logout', { method: 'POST' }); } catch {}
  authToken = null;
  currentUser = null;
  document.getElementById('dashboard-view').classList.add('hidden');
  document.getElementById('login-view').classList.remove('hidden');
  loginForm.classList.remove('hidden');
  cpForm.classList.add('hidden');
});

async function enterDashboard() {
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('dashboard-view').classList.remove('hidden');
  document.getElementById('admin-identity').textContent = `Signed in as ${currentUser.username} (${currentUser.role})`;
  await loadOverview();
  await loadAiManager();
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    const tab = btn.dataset.tab;
    document.getElementById(`tab-${tab}`).classList.remove('hidden');
    if (tab === 'overview') await loadOverview();
    if (tab === 'users') await loadUsers();
    if (tab === 'rooms') await loadRooms();
    if (tab === 'moderation') await loadReports();
    if (tab === 'ai-manager') await loadAiManager();
    if (tab === 'logs') await loadLogs();
  });
});

async function loadOverview() {
  const stats = await api('/admin/analytics');
  const grid = document.getElementById('stats-grid');
  clear(grid);
  const cards = [
    ['Total Users', stats.totalUsers],
    ['Online Users', stats.onlineUsers],
    ['Banned Users', stats.bannedUsers],
    ['Active Rooms', stats.totalRooms],
    ['Active VPN Peers', stats.activeVpnSessions],
    ['Relayed Packets', stats.udpRelay?.relayedPackets ?? 0],
    ['AI Requests (24h)', stats.aiRequests24h],
    ['AI Tokens (24h)', stats.aiTokens24h],
    ['Active AI Preset', stats.activeAiPreset],
    ['Active AI Model', stats.activeAiModel],
  ];
  for (const [label, value] of cards) {
    const card = el('div', null, 'stat-card');
    card.appendChild(el('div', label, 'muted small'));
    card.appendChild(el('div', value, 'stat-value'));
    grid.appendChild(card);
  }
}

async function loadUsers() {
  const q = document.getElementById('user-search').value.trim();
  const data = await api(`/admin/users?q=${encodeURIComponent(q)}`);
  const tbody = document.getElementById('users-tbody');
  clear(tbody);
  for (const u of data.users) {
    const tr = el('tr');
    tr.appendChild(el('td', u.username));
    tr.appendChild(el('td', u.email));
    tr.appendChild(el('td', u.role));
    const status = u.is_banned ? `Banned (${u.ban_reason || ''})` : u.suspended_until ? 'Suspended' : u.is_online ? 'Online' : 'Offline';
    tr.appendChild(el('td', status));
    tr.appendChild(el('td', new Date(u.created_at).toLocaleDateString()));
    const actionsTd = el('td');
    if (u.role !== 'admin') {
      if (u.is_banned || u.suspended_until) {
        const unbanBtn = el('button', 'Unban', 'btn-secondary');
        unbanBtn.onclick = async () => {
          await api(`/admin/users/${u.id}/unban`, { method: 'POST' });
          await loadUsers();
        };
        actionsTd.appendChild(unbanBtn);
      } else {
        const banBtn = el('button', 'Ban', 'btn-danger');
        banBtn.onclick = async () => {
          const reason = prompt(`Reason for banning ${u.username}:`);
          if (!reason) return;
          const hoursStr = prompt('Suspension hours (leave blank for permanent ban):');
          const durationHours = hoursStr && Number(hoursStr) > 0 ? Number(hoursStr) : null;
          await api(`/admin/users/${u.id}/ban`, { method: 'POST', body: JSON.stringify({ reason, durationHours }) });
          await loadUsers();
        };
        actionsTd.appendChild(banBtn);
      }
    }
    tr.appendChild(actionsTd);
    tbody.appendChild(tr);
  }
}

async function loadRooms() {
  const [roomsData, vpnData] = await Promise.all([api('/admin/rooms'), api('/admin/vpn-sessions')]);
  const rBody = document.getElementById('rooms-tbody');
  clear(rBody);
  for (const r of roomsData.rooms) {
    const tr = el('tr');
    tr.appendChild(el('td', r.code));
    tr.appendChild(el('td', r.name));
    tr.appendChild(el('td', r.owner_username));
    tr.appendChild(el('td', `10.88.${r.subnet_octet}.0/24`));
    tr.appendChild(el('td', `${r.member_count}/${r.max_players}`));
    tr.appendChild(el('td', r.ai_preset_key));
    const td = el('td');
    const delBtn = el('button', 'Delete', 'btn-danger');
    delBtn.onclick = async () => {
      if (!confirm(`Delete room ${r.name}?`)) return;
      await api(`/admin/rooms/${r.id}`, { method: 'DELETE' });
      await loadRooms();
    };
    td.appendChild(delBtn);
    tr.appendChild(td);
    rBody.appendChild(tr);
  }

  const vBody = document.getElementById('vpn-tbody');
  clear(vBody);
  for (const s of vpnData.sessions) {
    const tr = el('tr');
    tr.appendChild(el('td', s.room_name));
    tr.appendChild(el('td', s.username));
    tr.appendChild(el('td', s.virtual_ip));
    tr.appendChild(el('td', s.public_endpoint || 'Pending'));
    tr.appendChild(el('td', s.relay_only ? 'Relay' : 'P2P'));
    tr.appendChild(el('td', s.vpn_connected ? 'Yes' : 'No'));
    tr.appendChild(el('td', s.latency_ms !== null ? `${s.latency_ms} ms` : '-'));
    vBody.appendChild(tr);
  }
}

async function loadReports() {
  const data = await api('/admin/reports');
  const tbody = document.getElementById('reports-tbody');
  clear(tbody);
  for (const r of data.reports) {
    const tr = el('tr');
    tr.appendChild(el('td', r.reporter_username));
    tr.appendChild(el('td', r.sender_username));
    tr.appendChild(el('td', r.message_content));
    tr.appendChild(el('td', r.reason));
    tr.appendChild(el('td', r.status));
    const td = el('td');
    if (r.status === 'open') {
      const delMsg = el('button', 'Delete Msg', 'btn-danger');
      delMsg.onclick = async () => {
        await api(`/admin/reports/${r.id}/resolve`, { method: 'POST', body: JSON.stringify({ action: 'delete_message' }) });
        await loadReports();
      };
      const dismiss = el('button', 'Dismiss', 'btn-secondary');
      dismiss.style.marginLeft = '6px';
      dismiss.onclick = async () => {
        await api(`/admin/reports/${r.id}/resolve`, { method: 'POST', body: JSON.stringify({ action: 'dismiss' }) });
        await loadReports();
      };
      td.appendChild(delMsg);
      td.appendChild(dismiss);
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

function bindSlider(inputId, spanId) {
  const input = document.getElementById(inputId);
  const span = document.getElementById(spanId);
  input.oninput = () => { span.textContent = input.value; };
}
bindSlider('ai-formality', 'val-formality');
bindSlider('ai-friendliness', 'val-friendliness');
bindSlider('ai-humor', 'val-humor');
bindSlider('ai-sarcasm', 'val-sarcasm');
bindSlider('ai-creativity', 'val-creativity');
bindSlider('ai-tech', 'val-tech');

async function loadAiManager() {
  const [presetsRes, cfgRes, verRes] = await Promise.all([
    api('/admin/ai/presets'),
    api('/admin/ai/config'),
    api('/admin/ai/versions'),
  ]);
  presetsCache = presetsRes.presets;
  activeConfigCache = cfgRes.config;

  const presetSel = document.getElementById('ai-preset');
  const pgPresetSel = document.getElementById('pg-preset');
  clear(presetSel);
  clear(pgPresetSel);
  for (const p of presetsCache) {
    presetSel.appendChild(new Option(p.label, p.key));
    pgPresetSel.appendChild(new Option(p.label, p.key));
  }

  applyConfigToForm(activeConfigCache);
  renderAiVersions(verRes.versions);
}

function applyConfigToForm(c) {
  document.getElementById('ai-active-badge').textContent = `Active v${c.version} • Preset: ${c.presetKey} • Model: ${c.modelId}`;
  document.getElementById('ai-preset').value = c.presetKey;
  document.getElementById('ai-name').value = c.aiName;
  document.getElementById('ai-personality').value = c.personality;
  document.getElementById('ai-tone').value = c.tone;
  document.getElementById('ai-style').value = c.communicationStyle;
  document.getElementById('ai-formality').value = c.formalityLevel;
  document.getElementById('val-formality').textContent = c.formalityLevel;
  document.getElementById('ai-friendliness').value = c.friendliness;
  document.getElementById('val-friendliness').textContent = c.friendliness;
  document.getElementById('ai-humor').value = c.humorLevel;
  document.getElementById('val-humor').textContent = c.humorLevel;
  document.getElementById('ai-sarcasm').value = c.sarcasmLevel;
  document.getElementById('val-sarcasm').textContent = c.sarcasmLevel;
  document.getElementById('ai-creativity').value = c.creativity;
  document.getElementById('val-creativity').textContent = c.creativity;
  document.getElementById('ai-tech').value = c.technicalEmphasis;
  document.getElementById('val-tech').textContent = c.technicalEmphasis;
  document.getElementById('ai-key-status').textContent = c.hasApiKey ? `Configured (${c.maskedApiKey})` : 'Not set';
  document.getElementById('ai-apikey').value = '';
  document.getElementById('ai-model').value = c.modelId;
  document.getElementById('ai-temp').value = c.temperature;
  document.getElementById('ai-maxtokens').value = c.maxTokens;
  document.getElementById('ai-limit').value = c.dailyRequestLimit;
  document.getElementById('ai-length').value = c.responseLength;
  document.getElementById('ai-language').value = c.preferredLanguage;
  document.getElementById('ai-emoji').value = c.emojiUsage;
  document.getElementById('ai-terminology').value = c.terminologyLevel;
  document.getElementById('ai-enabled').checked = c.aiEnabled;
  document.getElementById('ai-markdown').checked = c.markdownUsage;
  document.getElementById('ai-nongaming').checked = c.allowNonGaming;
  document.getElementById('ai-mentiononly').checked = c.respondOnlyWhenMentioned;
  document.getElementById('ai-participategen').checked = c.participateGeneral;
  document.getElementById('ai-techexplain').checked = c.allowTechnicalExplanations;
  document.getElementById('ai-memory').checked = c.memoryEnabled;
  document.getElementById('ai-isolate').checked = c.isolateRoomContext;
  document.getElementById('ai-dmcontext').checked = c.allowDmContext;
  document.getElementById('ai-maxhist').value = c.maxHistoryMessages;
  document.getElementById('ai-retention').value = c.contextRetentionMinutes;
  document.getElementById('perm-questions').checked = c.permissions?.answer_questions !== false;
  document.getElementById('perm-minecraft').checked = c.permissions?.help_minecraft !== false;
  document.getElementById('perm-vpn').checked = c.permissions?.troubleshoot_vpn !== false;
  document.getElementById('perm-net').checked = c.permissions?.explain_networking !== false;
  document.getElementById('perm-rec').checked = c.permissions?.gaming_recommendations !== false;
  document.getElementById('ai-custom-enabled').checked = c.customInstructionsEnabled;
  document.getElementById('ai-custom-prompt').value = c.customSystemPrompt;
  document.getElementById('pg-preset').value = c.presetKey;
  document.getElementById('pg-model').value = c.modelId;
}

document.getElementById('ai-preset').addEventListener('change', (e) => {
  const p = presetsCache.find((x) => x.key === e.target.value);
  if (!p) return;
  document.getElementById('ai-personality').value = p.personality;
  document.getElementById('ai-tone').value = p.tone;
  document.getElementById('ai-style').value = p.communicationStyle;
  document.getElementById('ai-formality').value = p.formalityLevel;
  document.getElementById('val-formality').textContent = p.formalityLevel;
  document.getElementById('ai-friendliness').value = p.friendliness;
  document.getElementById('val-friendliness').textContent = p.friendliness;
  document.getElementById('ai-humor').value = p.humorLevel;
  document.getElementById('val-humor').textContent = p.humorLevel;
  document.getElementById('ai-sarcasm').value = p.sarcasmLevel;
  document.getElementById('val-sarcasm').textContent = p.sarcasmLevel;
  document.getElementById('ai-creativity').value = p.creativity;
  document.getElementById('val-creativity').textContent = p.creativity;
  document.getElementById('ai-tech').value = p.technicalEmphasis;
  document.getElementById('val-tech').textContent = p.technicalEmphasis;
  document.getElementById('ai-emoji').value = p.emojiUsage;
});

document.getElementById('ai-reset-prompt').addEventListener('click', () => {
  document.getElementById('ai-custom-prompt').value =
    'You are Mili (@mili), the official AI assistant of Kabootar Konect. Help players troubleshoot WireGuard Virtual LAN connections, host and join Minecraft Java & Bedrock LAN worlds, and enjoy gaming together.';
});

document.getElementById('save-ai-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('ai-save-status');
  statusEl.textContent = 'Saving...';
  const payload = {
    aiName: document.getElementById('ai-name').value.trim(),
    presetKey: document.getElementById('ai-preset').value,
    personality: document.getElementById('ai-personality').value.trim(),
    tone: document.getElementById('ai-tone').value.trim(),
    communicationStyle: document.getElementById('ai-style').value.trim(),
    formalityLevel: Number(document.getElementById('ai-formality').value),
    friendliness: Number(document.getElementById('ai-friendliness').value),
    humorLevel: Number(document.getElementById('ai-humor').value),
    sarcasmLevel: Number(document.getElementById('ai-sarcasm').value),
    creativity: Number(document.getElementById('ai-creativity').value),
    technicalEmphasis: Number(document.getElementById('ai-tech').value),
    modelId: document.getElementById('ai-model').value.trim(),
    temperature: Number(document.getElementById('ai-temp').value),
    maxTokens: Number(document.getElementById('ai-maxtokens').value),
    dailyRequestLimit: Number(document.getElementById('ai-limit').value),
    responseLength: document.getElementById('ai-length').value,
    preferredLanguage: document.getElementById('ai-language').value.trim(),
    emojiUsage: document.getElementById('ai-emoji').value,
    terminologyLevel: document.getElementById('ai-terminology').value,
    aiEnabled: document.getElementById('ai-enabled').checked,
    markdownUsage: document.getElementById('ai-markdown').checked,
    allowNonGaming: document.getElementById('ai-nongaming').checked,
    respondOnlyWhenMentioned: document.getElementById('ai-mentiononly').checked,
    participateGeneral: document.getElementById('ai-participategen').checked,
    allowTechnicalExplanations: document.getElementById('ai-techexplain').checked,
    memoryEnabled: document.getElementById('ai-memory').checked,
    isolateRoomContext: document.getElementById('ai-isolate').checked,
    allowDmContext: document.getElementById('ai-dmcontext').checked,
    maxHistoryMessages: Number(document.getElementById('ai-maxhist').value),
    contextRetentionMinutes: Number(document.getElementById('ai-retention').value),
    customInstructionsEnabled: document.getElementById('ai-custom-enabled').checked,
    customSystemPrompt: document.getElementById('ai-custom-prompt').value,
    permissions: {
      answer_questions: document.getElementById('perm-questions').checked,
      help_minecraft: document.getElementById('perm-minecraft').checked,
      troubleshoot_vpn: document.getElementById('perm-vpn').checked,
      explain_networking: document.getElementById('perm-net').checked,
      gaming_recommendations: document.getElementById('perm-rec').checked,
      participate_room_chat: document.getElementById('ai-participategen').checked,
      use_memory: document.getElementById('ai-memory').checked,
    },
  };
  const keyInput = document.getElementById('ai-apikey').value.trim();
  if (keyInput) payload.openrouterApiKey = keyInput;

  const saved = await api('/admin/ai/config', { method: 'PUT', body: JSON.stringify(payload) });
  statusEl.textContent = `Saved live version v${saved.config.version}`;
  await loadAiManager();
});

function renderAiVersions(versions) {
  const tbody = document.getElementById('ai-versions-tbody');
  clear(tbody);
  for (const v of versions) {
    const tr = el('tr');
    tr.appendChild(el('td', `v${v.version}${v.isActive ? ' (Active)' : ''}`));
    tr.appendChild(el('td', v.presetKey));
    tr.appendChild(el('td', v.modelId));
    tr.appendChild(el('td', new Date(v.createdAt).toLocaleString()));
    const td = el('td');
    if (!v.isActive) {
      const btn = el('button', 'Restore', 'btn-secondary');
      btn.onclick = async () => {
        await api(`/admin/ai/versions/${v.id}/restore`, { method: 'POST' });
        await loadAiManager();
      };
      td.appendChild(btn);
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

document.getElementById('pg-run-btn').addEventListener('click', async () => {
  const out = document.getElementById('pg-output');
  out.textContent = 'Running OpenRouter playground test...';
  try {
    const data = await api('/admin/ai/playground', {
      method: 'POST',
      body: JSON.stringify({
        testMessage: document.getElementById('pg-message').value,
        presetKey: document.getElementById('pg-preset').value,
        modelId: document.getElementById('pg-model').value.trim() || undefined,
        customSystemPrompt: document.getElementById('pg-prompt').value || undefined,
      }),
    });
    out.textContent = `[Model: ${data.modelId} | ${data.latencyMs}ms | ${data.promptTokens}+${data.completionTokens} tokens]\n\n${data.reply}`;
  } catch (err) {
    out.textContent = `Error: ${err.message}`;
  }
});

async function loadLogs() {
  const [audit, sys] = await Promise.all([api('/admin/logs/audit'), api('/admin/logs/system')]);
  const aBody = document.getElementById('audit-tbody');
  clear(aBody);
  for (const l of audit.logs) {
    const tr = el('tr');
    tr.appendChild(el('td', l.actor_username || 'system'));
    tr.appendChild(el('td', l.action));
    tr.appendChild(el('td', l.target_id || l.target_type));
    tr.appendChild(el('td', new Date(l.created_at).toLocaleString()));
    aBody.appendChild(tr);
  }
  const sBody = document.getElementById('sys-tbody');
  clear(sBody);
  for (const l of sys.logs) {
    const tr = el('tr');
    tr.appendChild(el('td', l.level));
    tr.appendChild(el('td', l.module));
    tr.appendChild(el('td', l.message));
    tr.appendChild(el('td', new Date(l.created_at).toLocaleString()));
    sBody.appendChild(tr);
  }
}

document.getElementById('refresh-overview').onclick = loadOverview;
document.getElementById('user-search-btn').onclick = loadUsers;
document.getElementById('refresh-rooms').onclick = loadRooms;
document.getElementById('refresh-reports').onclick = loadReports;
document.getElementById('refresh-logs').onclick = loadLogs;

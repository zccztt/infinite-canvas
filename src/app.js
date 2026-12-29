import { chooseApiForJob, normalizeBaseUrl, safeErrorMessage } from './core.js';
import { generateImage, listModels } from './api-adapters.js';

const STORAGE_KEY = 'infinite-canvas.workspace.v1';
const DB_NAME = 'infinite-canvas.assets.v1';
const dbPromise = openDatabase();
const credentialStatus = new Map();
const objectUrls = new Map();
const memoryAssets = new Map();
const pendingJobs = [];
const activeCounts = new Map();
const activeControllers = new Map();
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const HISTORY_RENDER_LIMIT = 120;
let editingApiId = null;
let state = loadState();
let dragState = null;
let saveTimer = 0;
let historyRenderLimit = HISTORY_RENDER_LIMIT;

const $ = (selector) => document.querySelector(selector);
const apiList = $('#api-list');
const canvasBoard = $('#canvas-board');
const canvasWorld = $('#canvas-world');
const canvasItems = $('#canvas-items');

function openDatabase() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

function loadState() {
  const empty = { apis: [], items: [], history: [], viewport: { x: 0, y: 0, scale: 1 } };
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return empty;
    const apis = Array.isArray(parsed.apis) ? parsed.apis.map(sanitizeApi).filter(Boolean) : [];
    const items = Array.isArray(parsed.items) ? parsed.items.filter(validCanvasItem).slice(0, 4000) : [];
    const history = Array.isArray(parsed.history) ? parsed.history.filter(validHistoryItem).slice(0, 5000) : [];
    const viewport = parsed.viewport || empty.viewport;
    return {
      apis,
      items,
      history,
      viewport: {
        x: finiteNumber(viewport.x, 0),
        y: finiteNumber(viewport.y, 0),
        scale: clamp(finiteNumber(viewport.scale, 1), 0.25, 2.2),
      },
    };
  } catch {
    return empty;
  }
}

function sanitizeApi(api) {
  if (!api || typeof api !== 'object') return null;
  try {
    const baseUrl = normalizeBaseUrl(api.baseUrl);
    const adapter = ['openai', 'gemini'].includes(api.adapter) ? api.adapter : 'openai';
    const models = Array.isArray(api.models)
      ? api.models.filter((model) => typeof model?.id === 'string').map((model) => ({ id: model.id.slice(0, 180), label: String(model.label || model.id).slice(0, 180) })).slice(0, 300)
      : [];
    const selectedModel = models.some((model) => model.id === api.selectedModel) ? api.selectedModel : (models[0]?.id || '');
    let routePrefix = null;
    if (typeof api.routePrefix === 'string') {
      const base = new URL(baseUrl);
      const candidate = new URL(api.routePrefix);
      if (candidate.origin === base.origin && candidate.pathname.startsWith(base.pathname.replace(/\/$/, ''))) routePrefix = candidate.toString().replace(/\/$/, '');
    }
    return {
      id: String(api.id || crypto.randomUUID()),
      name: String(api.name || 'API 服务').slice(0, 48),
      baseUrl,
      adapter,
      enabled: api.enabled !== false,
      selected: api.selected !== false,
      concurrency: clamp(finiteNumber(api.concurrency, 2), 1, 8),
      models,
      selectedModel,
      routePrefix,
      modelStatus: '',
      metrics: sanitizeMetrics(api.metrics),
    };
  } catch {
    return null;
  }
}

function sanitizeMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return { completed: 0, failed: 0, totalDurationMs: 0, avgDurationMs: 0 };
  const completed = Math.max(0, Math.floor(finiteNumber(metrics.completed, 0)));
  const failed = Math.max(0, Math.floor(finiteNumber(metrics.failed, 0)));
  const totalDurationMs = Math.max(0, finiteNumber(metrics.totalDurationMs, 0));
  return { completed, failed, totalDurationMs, avgDurationMs: totalDurationMs / Math.max(1, completed) };
}

function validCanvasItem(item) {
  return item && typeof item.id === 'string' && typeof item.assetId === 'string' && typeof item.prompt === 'string';
}

function validHistoryItem(item) {
  return item && typeof item.id === 'string' && typeof item.prompt === 'string' && typeof item.status === 'string';
}

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(number, min, max) {
  return Math.min(max, Math.max(min, number));
}

function persist() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      const safeApis = state.apis.map(({ id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix, metrics }) => ({
        id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix, metrics: sanitizeMetrics(metrics),
      }));
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ apis: safeApis, items: state.items, history: state.history, viewport: state.viewport }));
    } catch {
      toast('部分工作区信息无法保存，请检查浏览器存储空间。', 'error');
    }
  }, 120);
}

function writeAsset(blob) {
  const id = crypto.randomUUID();
  memoryAssets.set(id, blob);
  void persistAsset(id, blob).catch(() => {});
  return id;
}

async function persistAsset(id, blob) {
  const db = await dbPromise;
  if (!db) return;
  await new Promise((resolve, reject) => {
    const transaction = db.transaction('assets', 'readwrite');
    transaction.objectStore('assets').put({ id, blob, createdAt: Date.now() });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('图片保存失败。'));
  });
}

async function readAsset(id) {
  if (memoryAssets.has(id)) return memoryAssets.get(id);
  const db = await dbPromise;
  if (!db) return null;
  return new Promise((resolve) => {
    const transaction = db.transaction('assets', 'readonly');
    const request = transaction.objectStore('assets').get(id);
    request.onsuccess = () => resolve(request.result?.blob || null);
    request.onerror = () => resolve(null);
  });
}

async function assetUrl(id) {
  if (!id) return '';
  if (objectUrls.has(id)) return objectUrls.get(id);
  const blob = await readAsset(id);
  if (!blob) return '';
  const url = URL.createObjectURL(blob);
  objectUrls.set(id, url);
  return url;
}

function html(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function toast(message, kind = '') {
  const element = document.createElement('div');
  element.className = `toast ${kind}`;
  element.textContent = message;
  $('#toast-region').append(element);
  window.setTimeout(() => element.remove(), 4200);
}

async function localPost(path, payload) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`本地服务返回 HTTP ${response.status}。`);
  }
  if (!response.ok) throw new Error(result?.error || `本地服务返回 HTTP ${response.status}。`);
  return result;
}

async function refreshCredentialStatus() {
  const response = await fetch('/api/providers/status', { cache: 'no-store' });
  if (!response.ok) throw new Error('无法读取本地服务状态。');
  const result = await response.json();
  credentialStatus.clear();
  for (const provider of result.providers || []) credentialStatus.set(provider.id, Boolean(provider.credentialSet));
}

async function syncProviderConfig(api) {
  try {
    const result = await localPost('/api/providers/configure', { api });
    credentialStatus.set(api.id, Boolean(result.credentialSet));
    renderApis();
  } catch {
    toast(`无法同步「${api.name}」的本地服务设置。`, 'error');
  }
}

function adapterName(api) {
  return api.adapter === 'gemini' ? 'Gemini 原生' : 'OpenAI 兼容';
}

function render() {
  renderApis();
  renderCanvas();
  renderRecentHistory();
  renderHistoryGrid();
  updateView();
  updateQueueStatus();
}

function renderApis() {
  $('#api-count').textContent = String(state.apis.length);
  const enabledCount = state.apis.filter((api) => api.enabled && api.selected && api.selectedModel).length;
  $('#selected-count').textContent = `${enabledCount} 个 API 已选`;
  $('#refresh-all-button').disabled = !state.apis.length;

  if (!state.apis.length) {
    apiList.innerHTML = '<div class="api-empty">还没有 API 服务<br /><span>添加服务后即可开始生成</span></div>';
    return;
  }

  apiList.innerHTML = state.apis.map((api) => {
    const modelControl = api.models.length
      ? `<select data-action="model" data-id="${html(api.id)}" aria-label="${html(api.name)} 模型">${api.models.map((model) => `<option value="${html(model.id)}" ${model.id === api.selectedModel ? 'selected' : ''}>${html(model.label)}</option>`).join('')}</select>`
      : `<input data-action="manual-model-input" data-id="${html(api.id)}" aria-label="手动填写模型 ID" placeholder="模型列表未获取，可手动输入" />`;
    const credentialText = credentialStatus.get(api.id) ? '凭据在本地服务内存中' : '尚未设置凭据';
    const status = api.modelStatus ? `<div class="api-status ${api.modelStatus.kind}">${html(api.modelStatus.text)}</div>` : '';
    const metrics = sanitizeMetrics(api.metrics);
    const performanceText = metrics.completed ? `平均 ${(metrics.avgDurationMs / 1000).toFixed(1)} 秒 · 成功 ${metrics.completed}` : '等待首个出图结果';
    return `<article class="api-card ${api.enabled ? '' : 'is-disabled'}" data-api-card="${html(api.id)}">
      <div class="api-card-top">
        <input class="api-select" data-action="select-api" data-id="${html(api.id)}" type="checkbox" ${api.selected ? 'checked' : ''} ${api.enabled ? '' : 'disabled'} aria-label="选择 ${html(api.name)} 用于生成" />
        <div class="api-name-wrap"><div class="api-name" title="${html(api.name)}">${html(api.name)}</div><div class="api-subtitle" title="${html(api.baseUrl)}">${html(api.baseUrl)} · ${adapterName(api)}</div></div>
        <button class="toggle ${api.enabled ? 'is-on' : ''}" data-action="toggle-api" data-id="${html(api.id)}" type="button" aria-label="${api.enabled ? '禁用' : '启用'} ${html(api.name)}" aria-pressed="${api.enabled}"></button>
      </div>
      <div class="api-model-row">${modelControl}<button class="model-refresh" data-action="refresh-api" data-id="${html(api.id)}" type="button" title="获取模型">↻</button></div>
      ${api.models.length ? '' : `<div class="manual-model-row"><button data-action="add-model" data-id="${html(api.id)}" type="button">添加模型 ID</button></div>`}
      ${status}
      <div class="api-performance">${html(performanceText)}</div>
      <div class="api-card-bottom"><span class="credential-state ${credentialStatus.get(api.id) ? 'is-set' : ''}">${credentialText}</span><div class="api-mini-actions"><label class="concurrency-label" title="此 API 的独立并发上限">并发 <input class="api-concurrency" data-action="concurrency" data-id="${html(api.id)}" type="number" min="${Math.max(1, activeCounts.get(api.id) || 1)}" max="8" value="${api.concurrency}" aria-label="${html(api.name)} 并发上限" /></label><button data-action="edit-api" data-id="${html(api.id)}" type="button">设置</button><button data-action="remove-api" data-id="${html(api.id)}" type="button">移除</button></div></div>
    </article>`;
  }).join('');
}

function renderCanvas() {
  const { x, y, scale } = state.viewport;
  canvasWorld.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  $('#zoom-label').textContent = `${Math.round(scale * 100)}%`;
  $('#canvas-empty').classList.toggle('hidden', state.items.length > 0);
  canvasItems.innerHTML = state.items.map(canvasItemMarkup).join('');
  for (const item of state.items) attachImage(item.id, `[data-image-holder="${cssEscape(item.id)}"]`);
}

function canvasItemMarkup(item) {
  return `<article class="canvas-card" data-item-id="${html(item.id)}" style="left:${Number(item.x) || 0}px;top:${Number(item.y) || 0}px">
    <header class="canvas-card-head" data-drag-handle="true"><span class="card-kind-icon">✳</span><span class="canvas-card-title">${html(item.apiName || '生成图片')} · ${html(item.model || '')}</span><button class="card-action" data-action="download-item" data-id="${html(item.id)}" type="button" title="下载图片">↓</button><button class="card-action" data-action="remove-item" data-id="${html(item.id)}" type="button" title="从画布移除">×</button></header>
    <div class="canvas-card-image" data-image-holder="${html(item.id)}"><span>加载图片…</span></div>
    <div class="canvas-card-copy"><div class="canvas-card-prompt" title="${html(item.prompt)}">${html(item.prompt)}</div><div class="canvas-card-meta"><span>${html(item.apiName || 'API')}</span><span class="meta-dot"></span><span>${html(formatDate(item.createdAt))}</span></div></div>
  </article>`;
}

function appendCanvasItem(item) {
  canvasItems.insertAdjacentHTML('beforeend', canvasItemMarkup(item));
  $('#canvas-empty').classList.add('hidden');
  attachImage(item.id, `[data-image-holder="${cssEscape(item.id)}"]`);
}

async function attachImage(id, selector) {
  const url = await assetUrl(state.items.find((item) => item.id === id)?.assetId);
  const holder = document.querySelector(selector);
  if (!holder || !url) {
    if (holder) holder.textContent = '图片暂不可用';
    return;
  }
  const img = document.createElement('img');
  img.src = url;
  img.alt = '生成结果';
  holder.replaceChildren(img);
}

function cssEscape(value) {
  if (window.CSS?.escape) return CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`);
}

function renderRecentHistory() {
  $('#history-count').textContent = String(state.history.length);
  const recent = state.history.slice(0, 5);
  if (!recent.length) {
    $('#recent-history').innerHTML = '<div class="history-empty-small">还没有生成记录</div>';
    return;
  }
  $('#recent-history').innerHTML = recent.map((entry) => `<button class="recent-item" data-action="open-history" data-id="${html(entry.id)}" type="button">
    <span class="recent-thumb" data-recent-image="${html(entry.id)}">${entry.status === 'success' ? '✳' : '·'}</span>
    <span class="recent-text"><span class="recent-prompt">${html(entry.prompt || '空提示词')}</span><span class="recent-sub">${html(entry.apiName || '等待调度')} · ${formatDate(entry.createdAt)}</span></span>
    <span class="history-status-dot ${entry.status}" title="${html(statusLabel(entry.status))}"></span>
  </button>`).join('');
  for (const entry of recent) {
    if (entry.assetId) attachRecentImage(entry.id, entry.assetId);
  }
}

async function attachRecentImage(entryId, assetId) {
  const url = await assetUrl(assetId);
  const holder = document.querySelector(`[data-recent-image="${cssEscape(entryId)}"]`);
  if (!holder || !url) return;
  const image = document.createElement('img');
  image.src = url;
  image.alt = '';
  holder.replaceChildren(image);
}

function renderHistoryGrid() {
  const query = ($('#history-search')?.value || '').trim().toLowerCase();
  const matchingEntries = state.history.filter((entry) => !query || `${entry.prompt} ${entry.apiName} ${entry.model}`.toLowerCase().includes(query));
  const entries = matchingEntries.slice(0, historyRenderLimit);
  $('#history-total-label').textContent = matchingEntries.length > entries.length
    ? `${matchingEntries.length} 条记录，已显示 ${entries.length} 条`
    : `${matchingEntries.length} 条记录`;
  if (!entries.length) {
    $('#history-grid').innerHTML = '<div class="history-empty"><strong>这里还没有匹配的记录</strong>完成生图后，图片和调用信息会自动保存在这里。</div>';
    return;
  }
  $('#history-grid').innerHTML = entries.map((entry) => `<article class="history-card" data-history-card="${html(entry.id)}">
    <div class="history-image" data-history-image="${html(entry.id)}">${entry.status === 'success' ? '加载图片…' : html(statusLabel(entry.status))}</div>
    <div class="history-card-body"><div class="history-card-prompt" title="${html(entry.prompt)}">${html(entry.prompt || '空提示词')}</div>
      <div class="history-card-meta"><span>${html(entry.apiName || '等待调度')}</span><span>·</span><span>${html(entry.model || '')}</span><span>·</span><span>${formatDate(entry.createdAt)}</span></div>
      <div class="history-card-state ${html(entry.status)}">${html(statusLabel(entry.status))}</div>
      ${entry.error ? `<div class="history-card-error" title="${html(entry.error)}">${html(entry.error)}</div>` : ''}
      <div class="history-card-actions">${entry.assetId ? `<button data-action="restore-history" data-id="${html(entry.id)}" type="button">放到画布</button><button data-action="download-history" data-id="${html(entry.id)}" type="button">下载图片</button>` : ''}<button data-action="retry-history" data-id="${html(entry.id)}" type="button">重新生成</button></div>
  </div></article>`).join('') + (matchingEntries.length > entries.length ? '<button class="history-load-more" data-action="load-more-history" type="button">加载更多记录</button>' : '');
  for (const entry of entries) {
    if (entry.assetId) attachHistoryImage(entry.id, entry.assetId);
  }
}

async function attachHistoryImage(entryId, assetId) {
  const url = await assetUrl(assetId);
  const holder = document.querySelector(`[data-history-image="${cssEscape(entryId)}"]`);
  if (!holder || !url) return;
  const image = document.createElement('img');
  image.src = url;
  image.alt = '生图历史结果';
  holder.replaceChildren(image);
}

function updateView() {
  const history = state.activeView === 'history';
  $('#canvas-view').classList.toggle('hidden', history);
  $('#composer').classList.toggle('hidden', history);
  $('#canvas-actions').classList.toggle('hidden', history);
  $('#history-view').classList.toggle('hidden', !history);
  $('#history-actions').classList.toggle('hidden', !history);
  $('#canvas-tab').classList.toggle('is-active', !history);
  $('#history-tab').classList.toggle('is-active', history);
  $('#canvas-tab').setAttribute('aria-selected', String(!history));
  $('#history-tab').setAttribute('aria-selected', String(history));
}

function statusLabel(status) {
  return ({ queued: '排队中', running: '生成中', success: '已完成', failed: '失败', cancelled: '已取消' })[status] || '未知状态';
}

function formatDate(value) {
  if (!value) return '刚刚';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '刚刚';
  return dateFormatter.format(date);
}

function updateQueueStatus() {
  const running = activeControllers.size;
  const queued = pendingJobs.length;
  const region = $('#queue-status');
  if (!running && !queued) {
    region.classList.add('hidden');
    return;
  }
  region.classList.remove('hidden');
  region.innerHTML = `<span class="queue-spinner" aria-hidden="true"></span><span>${running} 项生成中 · ${queued} 项排队中</span><button data-action="cancel-jobs" type="button">取消剩余任务</button>`;
}

function openApiModal(api = null) {
  editingApiId = api?.id || null;
  $('#api-modal-title').textContent = api ? '编辑 API 服务' : '添加 API 服务';
  $('#api-name').value = api?.name || '';
  $('#api-base-url').value = api?.baseUrl || '';
  $('#api-adapter').value = api?.adapter || 'openai';
  $('#api-concurrency').value = String(api?.concurrency || 2);
  $('#api-credential').value = '';
  $('#api-credential').placeholder = api && credentialStatus.get(api.id) ? '留空保留本地服务中的凭据' : '服务要求认证时填写';
  $('#api-form-error').classList.add('hidden');
  $('#api-modal').showModal();
  $('#api-name').focus();
}

function closeApiModal() {
  $('#api-modal').close();
  $('#api-credential').value = '';
  editingApiId = null;
}

async function saveApiFromForm(event) {
  event.preventDefault();
  const formError = $('#api-form-error');
  formError.classList.add('hidden');
  try {
    const name = $('#api-name').value.trim();
    const baseUrl = normalizeBaseUrl($('#api-base-url').value);
    const adapter = $('#api-adapter').value;
    const concurrency = clamp(Number($('#api-concurrency').value) || 1, 1, 8);
    if (!name) throw new Error('请填写服务名称。');
    const existing = state.apis.find((api) => api.id === editingApiId);
    const credential = $('#api-credential').value;
    const changedAdapter = existing && (existing.adapter !== adapter || existing.baseUrl !== baseUrl);
    const api = existing
      ? { ...existing, name, baseUrl, adapter, concurrency, ...(changedAdapter ? { models: [], selectedModel: '', routePrefix: null } : {}) }
      : { id: crypto.randomUUID(), name, baseUrl, adapter, concurrency, enabled: true, selected: true, models: [], selectedModel: '', routePrefix: null };
    const configured = await localPost('/api/providers/configure', { api, credential });
    credentialStatus.set(api.id, Boolean(configured.credentialSet));
    if (existing) state.apis = state.apis.map((item) => item.id === api.id ? api : item);
    else state.apis.push(api);
    persist();
    closeApiModal();
    render();
    await refreshApiModels(api.id, { quiet: true });
  } catch (error) {
    formError.textContent = safeErrorMessage(error);
    formError.classList.remove('hidden');
  }
}

async function refreshApiModels(apiId, { quiet = false } = {}) {
  const api = state.apis.find((item) => item.id === apiId);
  if (!api) return;
  api.modelStatus = { kind: 'loading', text: '正在获取模型…' };
  renderApis();
  try {
    const result = await listModels(api);
    api.models = result.models;
    api.selectedModel = result.models.some((model) => model.id === api.selectedModel) ? api.selectedModel : (result.models[0]?.id || '');
    api.routePrefix = result.routePrefix || null;
    api.modelStatus = result.builtIn ? { kind: 'info', text: '此格式使用内置模型目录' } : { kind: 'success', text: `已获取 ${result.models.length} 个模型` };
    persist();
    render();
    if (!quiet) toast(`${api.name} 的模型列表已更新。`);
  } catch (error) {
    const message = safeErrorMessage(error);
    api.modelStatus = { kind: 'error', text: `${message} · 可手动添加模型` };
    renderApis();
    if (!quiet) toast(`${api.name} 获取模型失败，请检查地址、认证或 CORS。`, 'error');
  }
}

function addManualModel(apiId) {
  const api = state.apis.find((item) => item.id === apiId);
  const input = apiList.querySelector(`[data-action="manual-model-input"][data-id="${cssEscape(apiId)}"]`);
  const modelId = input?.value.trim();
  if (!api || !modelId) {
    input?.focus();
    return;
  }
  if (!api.models.some((model) => model.id === modelId)) api.models.push({ id: modelId, label: modelId });
  api.selectedModel = modelId;
  api.modelStatus = { kind: 'info', text: '已手动添加模型' };
  persist();
  renderApis();
}

function submitGeneration() {
  const prompt = $('#prompt-input').value.trim();
  if (!prompt) {
    toast('先写下你想生成的画面。', 'error');
    $('#prompt-input').focus();
    return;
  }
  const selectedApis = state.apis.filter((api) => api.enabled && api.selected && api.selectedModel);
  if (!selectedApis.length) {
    toast('请启用并选择至少一个 API，然后选好模型。', 'error');
    return;
  }
  const count = clamp(Number($('#count-input').value) || 1, 1, 8);
  const dispatchMode = $('#dispatch-mode').value;
  const batchId = crypto.randomUUID();
  const promptOptions = {
    prompt,
    negativePrompt: $('#negative-input').value.trim(),
    size: $('#size-input').value,
    quality: $('#quality-input').value,
    createdAt: new Date().toISOString(),
  };
  const jobs = dispatchMode === 'per-api'
    ? selectedApis.flatMap((preferredApi) => Array.from({ length: count }, () => ({ preferredApi })))
    : Array.from({ length: count }, () => ({ preferredApi: selectedApis[0] }));
  for (const { preferredApi } of jobs) {
      const historyId = crypto.randomUUID();
      const job = {
        id: crypto.randomUUID(),
        batchId,
        historyId,
        preferredApiId: preferredApi.id,
        apiIds: selectedApis.map((api) => api.id),
        ...promptOptions,
      };
      pendingJobs.push(job);
      state.history.unshift({ id: historyId, batchId, apiId: preferredApi.id, prompt, negativePrompt: promptOptions.negativePrompt, size: promptOptions.size, quality: promptOptions.quality, apiName: preferredApi.name, model: preferredApi.selectedModel, status: 'queued', createdAt: promptOptions.createdAt, assetId: '', error: '' });
  }
  $('#prompt-input').value = '';
  persist();
  render();
  pumpQueue();
}

function pumpQueue() {
  let scheduled = true;
  while (scheduled && pendingJobs.length) {
    scheduled = false;
    for (let index = 0; index < pendingJobs.length; index += 1) {
      const job = pendingJobs[index];
      const api = chooseApiForJob(job, state.apis, activeCounts);
      if (!api) continue;
      pendingJobs.splice(index, 1);
      scheduled = true;
      const current = state.history.find((entry) => entry.id === job.historyId);
      if (current) {
        current.status = 'running';
        current.apiId = api.id;
        current.apiName = api.name;
        current.model = api.selectedModel;
      }
      activeCounts.set(api.id, (activeCounts.get(api.id) || 0) + 1);
      const controller = new AbortController();
      activeControllers.set(job.id, { controller, batchId: job.batchId, apiId: api.id });
      persist();
      renderRecentHistory();
      updateQueueStatus();
      runJob(job, api, controller.signal).finally(() => {
        activeControllers.delete(job.id);
        activeCounts.set(api.id, Math.max(0, (activeCounts.get(api.id) || 1) - 1));
        pumpQueue();
        updateQueueStatus();
      });
    }
  }
  updateQueueStatus();
}

async function runJob(job, api, signal) {
  const history = state.history.find((entry) => entry.id === job.historyId);
  if (!history) return;
  const startedAt = performance.now();
  try {
    const outputs = await generateImage(api, { ...job, signal });
    let firstAssetId = '';
    for (const output of outputs) {
      const blob = await outputToBlob(output, signal);
      const assetId = writeAsset(blob);
      if (!firstAssetId) firstAssetId = assetId;
      const item = addCanvasResult({ job, api, assetId });
      appendCanvasItem(item);
      renderRecentHistory();
    }
    recordApiMetric(api, performance.now() - startedAt, true);
    history.status = 'success';
    history.apiName = api.name;
    history.model = api.selectedModel;
    history.assetId = firstAssetId;
    history.error = '';
    persist();
    renderRecentHistory();
    if (state.activeView === 'history') renderHistoryGrid();
  } catch (error) {
    const cancelled = signal.aborted || error?.name === 'AbortError';
    history.status = cancelled ? 'cancelled' : 'failed';
    history.apiName = api.name;
    history.model = api.selectedModel;
    history.error = cancelled ? '任务已取消' : safeErrorMessage(error);
    recordApiMetric(api, performance.now() - startedAt, false);
    persist();
    renderRecentHistory();
    if (state.activeView === 'history') renderHistoryGrid();
    if (!cancelled) toast(`${api.name} 生成失败：${history.error}`, 'error');
  }
}

async function outputToBlob(output, signal) {
  if (output?.blob instanceof Blob) return output.blob;
  if (typeof output?.base64 === 'string') {
    const clean = output.base64.replace(/^data:[^,]*,/, '').replace(/\s/g, '');
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type: output.mimeType || 'image/png' });
  }
  if (typeof output?.url === 'string') {
    const response = await fetch(output.url, { signal: signal || AbortSignal.timeout(30000), referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error('图片地址读取失败。');
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error('图片地址返回的内容不是图片。');
    return blob;
  }
  throw new Error('没有可保存的图片内容。');
}

function addCanvasResult({ job, api, assetId }) {
  const index = state.items.length;
  const boardRect = canvasBoard.getBoundingClientRect();
  const centerX = (-state.viewport.x + Math.max(boardRect.width, 500) / 2) / state.viewport.scale;
  const centerY = (-state.viewport.y + Math.max(boardRect.height, 400) / 2) / state.viewport.scale;
  const item = {
    id: crypto.randomUUID(),
    assetId,
    prompt: job.prompt,
    negativePrompt: job.negativePrompt,
    apiId: api.id,
    apiName: api.name,
    model: api.selectedModel,
    createdAt: new Date().toISOString(),
    x: centerX - 126 + (index % 4) * 28,
    y: centerY - 135 + (index % 4) * 28,
  };
  state.items.push(item);
  return item;
}

function recordApiMetric(api, durationMs, succeeded) {
  const metrics = sanitizeMetrics(api.metrics);
  if (succeeded) {
    metrics.completed += 1;
    metrics.totalDurationMs += Math.max(0, durationMs);
  } else {
    metrics.failed += 1;
  }
  metrics.avgDurationMs = metrics.totalDurationMs / Math.max(1, metrics.completed);
  api.metrics = metrics;
}

function cancelRemainingJobs() {
  for (const job of pendingJobs.splice(0)) {
    const history = state.history.find((entry) => entry.id === job.historyId);
    if (history) {
      history.status = 'cancelled';
      history.error = '任务已取消';
    }
  }
  for (const { controller } of activeControllers.values()) controller.abort();
  persist();
  render();
}

function setView(view) {
  state.activeView = view;
  historyRenderLimit = HISTORY_RENDER_LIMIT;
  updateView();
  if (view === 'history') renderHistoryGrid();
  persist();
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function downloadAsset(assetId, prefix = 'canvas-image') {
  const blob = await readAsset(assetId);
  if (!blob) {
    toast('找不到图片文件。', 'error');
    return;
  }
  const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png';
  downloadBlob(blob, `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`);
}

function removeCanvasItem(itemId) {
  state.items = state.items.filter((item) => item.id !== itemId);
  persist();
  renderCanvas();
}

function restoreHistory(entryId) {
  const entry = state.history.find((item) => item.id === entryId);
  if (!entry?.assetId) return;
  const boardRect = canvasBoard.getBoundingClientRect();
  const item = {
    id: crypto.randomUUID(), assetId: entry.assetId, prompt: entry.prompt, negativePrompt: entry.negativePrompt || '',
    apiId: entry.apiId || '', apiName: entry.apiName || '历史结果', model: entry.model || '', createdAt: entry.createdAt,
    x: (-state.viewport.x + boardRect.width / 2) / state.viewport.scale - 126 + (state.items.length % 5) * 25,
    y: (-state.viewport.y + boardRect.height / 2) / state.viewport.scale - 135 + (state.items.length % 5) * 25,
  };
  state.items.push(item);
  persist();
  setView('canvas');
  renderCanvas();
  toast('图片已放到画布。');
}

function retryHistory(entryId) {
  const entry = state.history.find((item) => item.id === entryId);
  if (!entry) return;
  $('#prompt-input').value = entry.prompt;
  $('#negative-input').value = entry.negativePrompt || '';
  if ($('#quality-input')) $('#quality-input').value = entry.quality || 'standard';
  if ($('#size-input')) $('#size-input').value = entry.size || '1024x1024';
  if (entry.apiId) {
    const currentlySelected = state.apis.some((api) => api.selected && api.enabled);
    for (const api of state.apis) api.selected = api.enabled && (api.id === entry.apiId || (currentlySelected && api.selected));
  }
  setView('canvas');
  renderApis();
  submitGeneration();
}

function viewHistoryEntry(entryId) {
  const entry = state.history.find((item) => item.id === entryId);
  if (!entry) return;
  setView('history');
  const search = $('#history-search');
  search.value = entry.prompt.slice(0, 70);
  renderHistoryGrid();
}

async function bootstrap() {
  try {
    const result = await localPost('/api/providers/sync', { apis: state.apis });
    credentialStatus.clear();
    for (const provider of result.providers || []) credentialStatus.set(provider.id, Boolean(provider.credentialSet));
    renderApis();
  } catch {
    toast('本地服务连接失败，请重新启动应用服务。', 'error');
  }
}

function canvasCenter() {
  if (!state.items.length) {
    state.viewport = { x: canvasBoard.clientWidth / 2, y: canvasBoard.clientHeight / 2, scale: 1 };
  } else {
    const xs = state.items.map((item) => item.x + 126);
    const ys = state.items.map((item) => item.y + 135);
    const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
    const midY = (Math.min(...ys) + Math.max(...ys)) / 2;
    state.viewport.x = canvasBoard.clientWidth / 2 - midX * state.viewport.scale;
    state.viewport.y = canvasBoard.clientHeight / 2 - midY * state.viewport.scale;
  }
  persist();
  renderCanvas();
}

function zoomAt(factor, clientX = canvasBoard.clientWidth / 2, clientY = canvasBoard.clientHeight / 2) {
  const bounds = canvasBoard.getBoundingClientRect();
  const px = clientX - bounds.left;
  const py = clientY - bounds.top;
  const oldScale = state.viewport.scale;
  const newScale = clamp(oldScale * factor, 0.25, 2.2);
  const ratio = newScale / oldScale;
  state.viewport.x = px - (px - state.viewport.x) * ratio;
  state.viewport.y = py - (py - state.viewport.y) * ratio;
  state.viewport.scale = newScale;
  canvasWorld.style.transform = `translate(${state.viewport.x}px, ${state.viewport.y}px) scale(${newScale})`;
  $('#zoom-label').textContent = `${Math.round(newScale * 100)}%`;
  persist();
}

function handleBoardPointerDown(event) {
  if (event.button !== 0) return;
  const card = event.target.closest('.canvas-card');
  const dragHandle = event.target.closest('[data-drag-handle]');
  if (card && dragHandle) {
    const item = state.items.find((entry) => entry.id === card.dataset.itemId);
    if (!item) return;
    dragState = { type: 'item', id: item.id, startX: event.clientX, startY: event.clientY, itemX: item.x, itemY: item.y };
    canvasBoard.setPointerCapture(event.pointerId);
    event.preventDefault();
    return;
  }
  if (card || event.target.closest('button, input, textarea, select')) return;
  dragState = { type: 'pan', startX: event.clientX, startY: event.clientY, x: state.viewport.x, y: state.viewport.y };
  canvasBoard.classList.add('is-panning');
  canvasBoard.setPointerCapture(event.pointerId);
}

function handleBoardPointerMove(event) {
  if (!dragState) return;
  const dx = event.clientX - dragState.startX;
  const dy = event.clientY - dragState.startY;
  if (dragState.type === 'pan') {
    state.viewport.x = dragState.x + dx;
    state.viewport.y = dragState.y + dy;
    canvasWorld.style.transform = `translate(${state.viewport.x}px, ${state.viewport.y}px) scale(${state.viewport.scale})`;
  } else {
    const item = state.items.find((entry) => entry.id === dragState.id);
    const card = canvasItems.querySelector(`[data-item-id="${cssEscape(dragState.id)}"]`);
    if (item && card) {
      item.x = dragState.itemX + dx / state.viewport.scale;
      item.y = dragState.itemY + dy / state.viewport.scale;
      card.style.left = `${item.x}px`;
      card.style.top = `${item.y}px`;
    }
  }
}

function handleBoardPointerUp() {
  if (!dragState) return;
  dragState = null;
  canvasBoard.classList.remove('is-panning');
  persist();
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('图片导出失败。'));
    reader.readAsDataURL(blob);
  });
}

async function exportWorkspace() {
  const ids = [...new Set([...state.items.map((item) => item.assetId), ...state.history.map((entry) => entry.assetId).filter(Boolean)])];
  const assets = {};
  for (const id of ids) {
    const blob = await readAsset(id);
    if (blob) assets[id] = await blobToDataUrl(blob);
  }
  const apis = state.apis.map(({ id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix }) => ({
    id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix,
  }));
  const payload = { format: 'infinite-canvas', version: 1, exportedAt: new Date().toISOString(), apis, items: state.items, history: state.history, viewport: state.viewport, assets };
  downloadBlob(new Blob([JSON.stringify(payload)], { type: 'application/json' }), `infinite-canvas-${new Date().toISOString().slice(0, 10)}.json`);
  toast('画布和历史图片已导出，文件中不含 API 凭据。');
}

async function importWorkspace(file) {
  if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    if (payload?.format !== 'infinite-canvas' || payload.version !== 1) throw new Error('文件格式不受支持。');
    const apis = Array.isArray(payload.apis) ? payload.apis.map(sanitizeApi).filter(Boolean) : [];
    const items = Array.isArray(payload.items) ? payload.items.filter(validCanvasItem).slice(0, 4000) : [];
    const history = Array.isArray(payload.history) ? payload.history.filter(validHistoryItem).slice(0, 5000) : [];
    const assetPairs = Object.entries(payload.assets || {}).slice(0, 5000);
    for (const [id, dataUrl] of assetPairs) {
      if (typeof id !== 'string' || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;
      const response = await fetch(dataUrl);
      const blob = await response.blob();
      memoryAssets.set(id, blob);
      const db = await dbPromise;
      if (db) await new Promise((resolve, reject) => {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').put({ id, blob, createdAt: Date.now() });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
    state = {
      apis,
      items,
      history,
      viewport: {
        x: finiteNumber(payload.viewport?.x, 0),
        y: finiteNumber(payload.viewport?.y, 0),
        scale: clamp(finiteNumber(payload.viewport?.scale, 1), 0.25, 2.2),
      },
      activeView: 'canvas',
    };
    credentialStatus.clear();
    await localPost('/api/providers/sync', { apis });
    await refreshCredentialStatus();
    persist();
    render();
    toast('画布已导入。API 凭据需要重新填写。');
  } catch (error) {
    toast(`导入失败：${safeErrorMessage(error)}`, 'error');
  }
}

apiList.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const apiId = button.dataset.id;
  const api = state.apis.find((item) => item.id === apiId);
  switch (button.dataset.action) {
    case 'toggle-api':
      if (api) {
        api.enabled = !api.enabled;
        if (!api.enabled) api.selected = false;
        else if (!state.apis.some((item) => item.selected && item.enabled)) api.selected = true;
        syncProviderConfig(api);
        persist(); renderApis(); pumpQueue();
      }
      break;
    case 'select-api':
      break;
    case 'refresh-api': refreshApiModels(apiId); break;
    case 'edit-api': if (api) openApiModal(api); break;
    case 'remove-api':
      if (api && window.confirm(`移除「${api.name}」？已有历史记录会保留。`)) {
        state.apis = state.apis.filter((item) => item.id !== apiId);
        credentialStatus.delete(apiId);
        localPost('/api/providers/remove', { id: apiId }).catch(() => {});
        persist(); render(); pumpQueue();
      }
      break;
    case 'add-model': addManualModel(apiId); break;
  }
});

apiList.addEventListener('change', (event) => {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const api = state.apis.find((item) => item.id === control.dataset.id);
  if (!api) return;
  if (control.dataset.action === 'select-api') {
    api.selected = control.checked;
  } else if (control.dataset.action === 'model') {
    api.selectedModel = control.value;
  } else if (control.dataset.action === 'concurrency') {
    const current = activeCounts.get(api.id) || 0;
    api.concurrency = clamp(Number(control.value) || 1, Math.max(1, current), 8);
    if (Number(control.value) < current) toast(`该 API 当前有 ${current} 项运行中，完成后可降低并发上限。`);
    syncProviderConfig(api);
  }
  persist();
  renderApis();
  pumpQueue();
});

apiList.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches('[data-action="manual-model-input"]')) {
    event.preventDefault();
    addManualModel(event.target.dataset.id);
  }
});

canvasItems.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const item = state.items.find((entry) => entry.id === button.dataset.id);
  if (!item) return;
  if (button.dataset.action === 'remove-item') removeCanvasItem(item.id);
  if (button.dataset.action === 'download-item') downloadAsset(item.assetId);
});

$('#history-grid').addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  if (button.dataset.action === 'load-more-history') {
    historyRenderLimit += HISTORY_RENDER_LIMIT;
    renderHistoryGrid();
    return;
  }
  const entry = state.history.find((item) => item.id === button.dataset.id);
  if (!entry) return;
  if (button.dataset.action === 'restore-history') restoreHistory(entry.id);
  if (button.dataset.action === 'retry-history') retryHistory(entry.id);
  if (button.dataset.action === 'download-history' && entry.assetId) downloadAsset(entry.assetId, 'canvas-history');
});

$('#recent-history').addEventListener('click', (event) => {
  const item = event.target.closest('[data-action="open-history"]');
  if (item) viewHistoryEntry(item.dataset.id);
});

canvasBoard.addEventListener('pointerdown', handleBoardPointerDown);
canvasBoard.addEventListener('pointermove', handleBoardPointerMove);
canvasBoard.addEventListener('pointerup', handleBoardPointerUp);
canvasBoard.addEventListener('pointercancel', handleBoardPointerUp);
canvasBoard.addEventListener('wheel', (event) => {
  event.preventDefault();
  zoomAt(Math.exp(-event.deltaY * 0.001), event.clientX, event.clientY);
}, { passive: false });

$('#add-api-button').addEventListener('click', () => openApiModal());
$('#add-api-row').addEventListener('click', () => openApiModal());
$('#api-form').addEventListener('submit', saveApiFromForm);
$('#close-api-modal').addEventListener('click', closeApiModal);
$('#cancel-api-modal').addEventListener('click', closeApiModal);
$('#canvas-tab').addEventListener('click', () => setView('canvas'));
$('#history-tab').addEventListener('click', () => setView('history'));
$('#view-history-button').addEventListener('click', () => setView('history'));
$('#generate-button').addEventListener('click', submitGeneration);
$('#zoom-in-button').addEventListener('click', () => zoomAt(1.18));
$('#zoom-out-button').addEventListener('click', () => zoomAt(1 / 1.18));
$('#center-button').addEventListener('click', canvasCenter);
$('#refresh-all-button').addEventListener('click', () => Promise.all(state.apis.filter((api) => api.enabled).map((api) => refreshApiModels(api.id, { quiet: true }))));
$('#queue-status').addEventListener('click', (event) => {
  if (event.target.closest('[data-action="cancel-jobs"]')) cancelRemainingJobs();
});
$('#history-search').addEventListener('input', () => {
  historyRenderLimit = HISTORY_RENDER_LIMIT;
  renderHistoryGrid();
});
$('#export-button').addEventListener('click', exportWorkspace);
$('#import-button').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', (event) => {
  importWorkspace(event.target.files?.[0]);
  event.target.value = '';
});
$('#prompt-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submitGeneration();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('#api-modal').open) closeApiModal();
});

render();
bootstrap();
if (state.items.length) {
  // Restored project cards are positioned by the saved viewport.
}

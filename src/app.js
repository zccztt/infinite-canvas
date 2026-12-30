import { chooseApiForJob, normalizeBaseUrl, safeErrorMessage } from './core.js';
import { generateImage, listModels } from './api-adapters.js';
import { assignGroup, connectNodes, createCanvas, disconnectNodes, displayNode, findCanvas, incomingNodes, insertGraph, insertNode, layoutNodes, loadCanvases, MAX_REFERENCES, NODE_WIDTH, nodeBounds, nodeHeight, PORT_Y, removeNodes, replayNodeEdit, resolveGenerator, serializeCanvases, updateNodes } from './canvas-workspace.js';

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
let localIdSequence = 0;
let state = loadState();
let dragState = null;
let saveTimer = 0;
let historyRenderLimit = HISTORY_RENDER_LIMIT;
let composerReference = null;
let composerSourceItemId = '';
let imageDetailSource = null;
let importingWorkspace = false;
const canvasDrafts = new Map();
const selectedNodes = new Set();
const runningNodes = new Map();
const nodeFailures = new Map();
let clipboardGraph = null;
let connecting = null;
let spaceHeld = false;
let editingNodeId = '';
let menuPoint = null;
let materialType = 'image';
let materialPoint = null;
let minimapTransform = null;

const $ = (selector) => document.querySelector(selector);
const apiList = $('#api-list');
const canvasBoard = $('#canvas-board');
const canvasWorld = $('#canvas-world');
const canvasLinks = $('#canvas-links');
const canvasItems = $('#canvas-items');

function createLocalId(prefix = 'id') {
  localIdSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${localIdSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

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
  let parsed;
  try {
    parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch { /* Start with an empty workspace if the saved data cannot be read. */ }
  return readWorkspace(parsed);
}

function readWorkspace(data) {
  const apis = Array.isArray(data?.apis) ? data.apis.map(sanitizeApi).filter(Boolean) : [];
  const history = Array.isArray(data?.history) ? data.history.map(normalizeHistoryItem).filter(Boolean).slice(0, 5000) : [];
  return { ...loadCanvases(data), apis, history, activeView: 'canvas' };
}

function activeCanvas() {
  return findCanvas(state);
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
      id: String(api.id || createLocalId('provider')),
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

function normalizeHistoryItem(item) {
  if (!item || typeof item.id !== 'string' || typeof item.prompt !== 'string' || typeof item.status !== 'string') return null;
  const { id, prompt, status } = item;
  const normalized = { id, prompt, status };
  for (const field of ['batchId', 'canvasId', 'targetNodeId', 'apiId', 'negativePrompt', 'size', 'quality', 'format', 'apiName', 'model', 'createdAt', 'assetId', 'referenceAssetId', 'referenceItemId', 'error']) {
    if (typeof item[field] === 'string') normalized[field] = item[field];
  }
  if (Array.isArray(item.referenceAssetIds)) normalized.referenceAssetIds = item.referenceAssetIds.filter((id) => typeof id === 'string').slice(0, MAX_REFERENCES);
  if (normalized.status === 'queued' || normalized.status === 'running') {
    normalized.status = 'cancelled';
    normalized.error = '页面已关闭，任务中断。';
  }
  return normalized;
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
  saveTimer = window.setTimeout(saveWorkspace, 120);
}

function saveWorkspace() {
  window.clearTimeout(saveTimer);
  saveTimer = 0;
  try {
    const apis = state.apis.map(({ id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix, metrics }) => ({
      id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix, metrics: sanitizeMetrics(metrics),
    }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...serializeCanvases(state), apis, history: state.history }));
  } catch {
    toast('部分工作区信息无法保存，请检查浏览器存储空间。', 'error');
  }
}

function writeAsset(blob) {
  const id = createLocalId('asset');
  memoryAssets.set(id, blob);
  void persistAssets([[id, blob]]).catch(() => {});
  return id;
}

async function persistAssets(assets) {
  const db = await dbPromise;
  if (!db || !assets.length) return;
  await new Promise((resolve, reject) => {
    const transaction = db.transaction('assets', 'readwrite');
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('图片保存失败。'));
    const store = transaction.objectStore('assets');
    for (const [id, blob] of assets) store.put({ id, blob, createdAt: Date.now() });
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
  renderCanvasPicker();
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

function renderCanvasPicker() {
  const picker = $('#canvas-select');
  picker.replaceChildren(...state.canvases.map(({ id, name, items }) => new Option(`${name} · ${items.length} 个节点`, id)));
  picker.value = state.activeCanvasId;
}

function renderNodeEditControls() {
  const canvas = activeCanvas();
  $('#undo-button').disabled = canvas.undo.length === 0;
  $('#redo-button').disabled = canvas.redo.length === 0;
}

function switchCanvas(id) {
  const canvas = findCanvas(state, id);
  if (!canvas) return;
  if (id !== state.activeCanvasId) {
    finishBoardDrag();
    connecting = null;
    selectedNodes.clear();
    canvasDrafts.set(state.activeCanvasId, {
      prompt: $('#prompt-input').value,
      negativePrompt: $('#negative-input').value,
      reference: composerReference,
      sourceItemId: composerSourceItemId,
      format: $('#composer-format').value,
    });
    state.activeCanvasId = id;
    const draft = canvasDrafts.get(id);
    $('#prompt-input').value = draft?.prompt || '';
    $('#negative-input').value = draft?.negativePrompt || '';
    $('#composer-format').value = draft?.format || '';
    composerReference = draft?.reference || null;
    composerSourceItemId = draft?.sourceItemId || '';
    $('#reference-thumb').removeAttribute('src');
    renderComposerReference();
    imageDetailSource = null;
    if ($('#image-detail-modal').open) $('#image-detail-modal').close();
  }
  $('#canvas-select').value = id;
  setView('canvas');
  renderCanvas();
}

function addCanvas() {
  const canvas = createCanvas(createLocalId('canvas'), `画布 ${state.canvases.length + 1}`);
  state.canvases.push(canvas);
  renderCanvasPicker();
  switchCanvas(canvas.id);
}

function editNodes(direction) {
  if (state.activeView !== 'canvas' || dragState) return false;
  connecting = null;
  if (!replayNodeEdit(activeCanvas(), direction)) return false;
  persist();
  renderCanvas();
  return true;
}

function renderCanvas() {
  if (dragState) return;
  const { items, viewport: { x, y, scale } } = activeCanvas();
  canvasWorld.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  $('#zoom-label').textContent = `${Math.round(scale * 100)}%`;
  $('#canvas-empty').classList.toggle('hidden', items.length > 0);
  canvasItems.innerHTML = items.map(canvasItemMarkup).join('');
  Array.from(canvasItems.children).forEach((card, index) => {
    const holder = card.querySelector('[data-image-holder]');
    if (holder) void attachImage(items[index].assetId, holder);
  });
  renderGroupFrames();
  renderCanvasLinks();
  renderNodeEditControls();
  renderSelection();
  renderMinimap();
  renderComposerMaterials();
  const choice = $('#canvas-select').selectedOptions[0];
  if (choice) choice.textContent = `${activeCanvas().name} · ${items.length} 个节点`;
}

const nodeTypes = {
  image: ['▧', '图片'], text: ['文', '文本'], reference: ['◎', '参考图'], settings: ['≡', '参数'], generator: ['✳', '图片生成'],
};

function nodeLabel(item) {
  return item.label || nodeTypes[item.type || 'image'][1];
}

function nodeAction(item, action, label, title = label) {
  return `<button data-action="${action}" data-id="${html(item.id)}" type="button" title="${html(title)}" aria-label="${html(title)}">${label}</button>`;
}

function canvasItemMarkup(item) {
  const type = item.type || 'image';
  const generator = type === 'generator';
  const shown = displayNode(item);
  const job = runningNodes.get(item.id);
  const failed = nodeFailures.has(item.id);
  const inputs = generator ? incomingNodes(activeCanvas(), item.id).length : 0;
  const versions = item.versions || [];
  const versionIndex = versions.findIndex(({ assetId }) => assetId === item.assetId);
  const body = item.assetId
    ? `<button class="canvas-card-image" data-image-holder data-action="show-details" data-id="${html(item.id)}" type="button" aria-label="查看图片和生成提示词">加载图片…</button>`
    : generator
      ? `<div class="generator-preview">${job ? '<span class="spinner"></span>' : '<b>✳</b>'}<span>${job ? (job.running ? `正在生成 · ${job.count - job.total}/${job.count}` : '等待生成') : failed ? '生成失败，可重新生成' : inputs ? '按当前连线生成图片' : '连接输入或编辑提示词'}</span></div>`
      : '';
  const summary = type === 'settings'
    ? [item.model || '使用工作区所选服务', item.size || '1024x1024', `${item.count || 1} 张`, item.format?.toUpperCase() || '原格式'].join(' · ')
    : shown.prompt || (type === 'text' ? '点击编辑填写提示词' : '');
  const status = job ? (job.running ? '生成中' : '排队中') : (generator ? (failed ? '生成失败' : item.assetId ? '已生成' : '待生成') : item.model ? '已生成' : nodeTypes[type][1]);
  return `<article class="canvas-card node-${type}" data-item-id="${html(item.id)}" style="left:${item.x}px;top:${item.y}px">
    ${generator ? `<button class="node-port input-port" data-port="input" type="button" aria-label="连接到 ${html(nodeLabel(item))}"></button>` : ''}
    <button class="node-port output-port" data-port="output" type="button" aria-label="${html(nodeLabel(item))} 的输出"></button>
    <header class="canvas-card-head"><span class="card-kind-icon">${nodeTypes[type][0]}</span><span class="canvas-card-title" title="${html(nodeLabel(item))}">${html(nodeLabel(item))}</span><span class="node-badge" title="${html(nodeFailures.get(item.id) || status)}">${status}</span>${item.assetId ? nodeAction(item, 'download-item', '↓', '下载图片') : ''}${nodeAction(item, 'remove-item', '×', '从画布移除')}</header>
    ${body}
    <div class="canvas-card-copy">
      ${summary ? `<div class="canvas-card-prompt" title="${html(summary)}">${html(summary)}</div>` : ''}
      ${shown.model ? `<div class="canvas-card-meta">${html(shown.model)}</div>` : ''}
      ${versions.length ? `<div class="version-picker"><label>版本<select data-version aria-label="切换生成版本">${versions.map((_, index) => `<option value="${index}" ${index === versionIndex ? 'selected' : ''}>${index + 1} / ${versions.length}</option>`).join('')}</select></label>${nodeAction(item, 'remove-version', '丢弃', '丢弃当前生成版本')}</div>` : ''}
      <div class="canvas-card-actions">
        ${generator || type === 'text' || type === 'settings' ? nodeAction(item, 'edit-node', '编辑') : ''}
        ${generator && !job ? nodeAction(item, 'run-node', '生成') : ''}
        ${item.assetId && shown.prompt ? nodeAction(item, 'use-prompt', '使用提示词') : ''}
        ${nodeAction(item, 'branch-node', '＋ 派生')}
      </div>
    </div>
  </article>`;
}

function graphChanged(canvas = activeCanvas()) {
  persist();
  if (canvas.id !== state.activeCanvasId) return;
  renderCanvas();
}

function addCanvasNode(canvas, item) {
  if (insertNode(canvas, item)) graphChanged(canvas);
}

function renderCanvasLinks() {
  const { items, links } = activeCanvas();
  const byId = new Map(items.map((item) => [item.id, dragState?.positions?.get(item.id) ? { ...item, ...dragState.positions.get(item.id) } : item]));
  const referenceNumbers = new Map();
  const paths = links.map(({ from, to }) => {
    const source = byId.get(from);
    const target = byId.get(to);
    if (!source || !target) return '';
    const type = source.type === 'text' ? 'text' : source.type === 'settings' ? 'settings' : 'image';
    const index = (referenceNumbers.get(to) || 0) + 1;
    if (type === 'image') referenceNumbers.set(to, index);
    return wireMarkup(source.x + NODE_WIDTH, source.y + PORT_Y, target.x, target.y + PORT_Y, type, type === 'image' ? index : 0);
  });
  for (const item of byId.values()) {
    const parent = byId.get(item.parentItemId);
    if (parent) paths.push(wireMarkup(parent.x + NODE_WIDTH, parent.y + PORT_Y, item.x, item.y + PORT_Y, 'lineage'));
  }
  const source = byId.get(connecting?.from);
  if (source && connecting.point) paths.push(wireMarkup(source.x + NODE_WIDTH, source.y + PORT_Y, connecting.point.x, connecting.point.y, 'preview'));
  canvasLinks.innerHTML = paths.join('');
}

function wireMarkup(x, y, targetX, targetY, type, index) {
  const bend = Math.max(36, Math.min(140, Math.abs(targetX - x) * 0.45));
  const number = index ? `<g transform="translate(${(x + targetX) / 2},${(y + targetY) / 2})"><circle r="9"/><text y="3">${index}</text></g>` : '';
  return `<g class="wire-${type}"><path d="M ${x} ${y} C ${x + bend} ${y}, ${targetX - bend} ${targetY}, ${targetX} ${targetY}" />${number}</g>`;
}

function worldPoint(clientX, clientY) {
  const { left, top } = canvasBoard.getBoundingClientRect();
  const { x, y, scale } = activeCanvas().viewport;
  return { x: (clientX - left - x) / scale, y: (clientY - top - y) / scale };
}

function renderMinimap() {
  const map = $('#minimap');
  const { items, viewport: { x, y, scale } } = activeCanvas();
  const bounds = nodeBounds(items.map((item) => dragState?.positions?.has(item.id) ? { ...item, ...dragState.positions.get(item.id) } : item));
  const width = canvasBoard.clientWidth / scale;
  const height = canvasBoard.clientHeight / scale;
  map.classList.toggle('hidden', !bounds || !width);
  if (!bounds || !width || !height) { minimapTransform = null; return; }
  const left = Math.min(bounds.left, -x / scale);
  const top = Math.min(bounds.top, -y / scale);
  const right = Math.max(bounds.right, -x / scale + width);
  const bottom = Math.max(bounds.bottom, -y / scale + height);
  const ratio = Math.min(148 / (right - left), 84 / (bottom - top));
  const tx = (160 - (right - left) * ratio) / 2 - left * ratio;
  const ty = (96 - (bottom - top) * ratio) / 2 - top * ratio;
  minimapTransform = { tx, ty, ratio };
  map.innerHTML = items.map((item) => {
    const position = dragState?.positions?.get(item.id) || item;
    return `<rect class="map-node map-${item.type || 'image'}" x="${position.x * ratio + tx}" y="${position.y * ratio + ty}" width="${NODE_WIDTH * ratio}" height="${nodeHeight(item) * ratio}" rx="2"/>`;
  }).join('') + `<rect class="map-window" x="${-x / scale * ratio + tx}" y="${-y / scale * ratio + ty}" width="${width * ratio}" height="${height * ratio}" rx="2"/>`;
}

function renderGroupFrames() {
  const { items, groups } = activeCanvas();
  const members = new Map();
  for (const item of items) {
    if (!item.groupId) continue;
    if (!members.has(item.groupId)) members.set(item.groupId, []);
    members.get(item.groupId).push(dragState?.positions?.has(item.id) ? { ...item, ...dragState.positions.get(item.id) } : item);
  }
  $('#canvas-groups').innerHTML = groups.map(({ id, name }) => {
    const bounds = nodeBounds(members.get(id) || []);
    if (!bounds) return '';
    return `<div class="group-frame" style="left:${bounds.left - 19}px;top:${bounds.top - 37}px;width:${bounds.right - bounds.left + 38}px;height:${bounds.bottom - bounds.top + 55}px"><span>${html(name)}</span></div>`;
  }).join('');
}

function renderSelection() {
  const items = activeCanvas().items;
  const ids = new Set(items.map(({ id }) => id));
  for (const id of selectedNodes) if (!ids.has(id)) selectedNodes.delete(id);
  for (const card of canvasItems.children) {
    card.classList.toggle('is-selected', selectedNodes.has(card.dataset.itemId));
    card.classList.toggle('is-connecting', connecting?.from === card.dataset.itemId);
  }
  $('#selection-actions').classList.toggle('hidden', selectedNodes.size === 0);
  $('#selection-label').textContent = `已选 ${selectedNodes.size} 个`;
}

function copySelected() {
  const { items, links, groups } = activeCanvas();
  if (!selectedNodes.size) return false;
  const nodes = items.filter(({ id }) => selectedNodes.has(id));
  const groupIds = new Set(nodes.map(({ groupId }) => groupId));
  clipboardGraph = {
    items: nodes.map((item) => ({ ...item })),
    links: links.filter(({ from, to }) => selectedNodes.has(from) && selectedNodes.has(to)),
    groups: groups.filter(({ id }) => groupIds.has(id)),
  };
  return true;
}

function pasteGraph() {
  if (!clipboardGraph) return false;
  const canvas = activeCanvas();
  const center = canvasCenterInWorld(canvas);
  const bounds = nodeBounds(clipboardGraph.items);
  const nearOriginal = clipboardGraph.items.every((item) => canvas.items.some(({ id }) => id === item.id));
  const offset = nearOriginal ? { x: 36, y: 36 } : { x: center.x - bounds.left - NODE_WIDTH / 2, y: center.y - bounds.top - 90 };
  const ids = new Map(clipboardGraph.items.map(({ id }) => [id, createLocalId('item')]));
  const groupIds = new Map(clipboardGraph.groups.map(({ id }) => [id, createLocalId('group')]));
  const nodes = clipboardGraph.items.map((item) => ({
    ...item, id: ids.get(item.id), parentItemId: ids.get(item.parentItemId) || '',
    groupId: groupIds.get(item.groupId) || '', x: item.x + offset.x, y: item.y + offset.y,
  }));
  selectedNodes.clear();
  for (const { id } of nodes) selectedNodes.add(id);
  insertGraph(canvas, nodes, clipboardGraph.links.map(({ from, to }) => ({ from: ids.get(from), to: ids.get(to) })),
    clipboardGraph.groups.map((group) => ({ ...group, id: groupIds.get(group.id) })));
  graphChanged(canvas);
  return true;
}

function selectionAction(action) {
  const canvas = activeCanvas();
  if (!selectedNodes.size) return;
  if (action === 'copy') { if (copySelected()) toast('已复制节点，可粘贴到任意画布。'); return; }
  if (action === 'duplicate') { copySelected(); pasteGraph(); return; }
  if (action === 'group') {
    const name = window.prompt('分组名称', '我的分组')?.trim().slice(0, 48);
    if (!name) return;
    assignGroup(canvas, selectedNodes, { id: createLocalId('group'), name });
  }
  if (action === 'ungroup') assignGroup(canvas, selectedNodes, null);
  if (action === 'remove') removeNodes(canvas, selectedNodes);
  graphChanged(canvas);
}

function showNodeMenu(point, clientX, clientY) {
  menuPoint = point;
  const menu = $('#node-menu');
  const rect = $('#canvas-view').getBoundingClientRect();
  menu.classList.remove('hidden');
  menu.style.left = `${clamp(clientX - rect.left, 5, Math.max(5, rect.width - menu.offsetWidth - 5))}px`;
  menu.style.top = `${clamp(clientY - rect.top, 5, Math.max(5, rect.height - menu.offsetHeight - 5))}px`;
}

function createNode(type, point) {
  return {
    id: createLocalId('item'), type, assetId: '', prompt: '', label: nodeTypes[type][1],
    x: point.x, y: point.y,
    ...(type === 'settings' ? { size: '1024x1024', quality: 'standard', count: 1 } : {}),
  };
}

function branchNode(item) {
  const canvas = activeCanvas();
  const node = createNode('generator', placeCanvasNode(canvas, canvasCenterInWorld(canvas), item.id));
  insertGraph(canvas, [node], [{ from: item.id, to: node.id }]);
  selectedNodes.clear();
  selectedNodes.add(node.id);
  graphChanged(canvas);
  openNodeEditor(node);
}

function renderComposerMaterials() {
  const select = $('#composer-reference-select');
  const items = activeCanvas().items.filter((item) => item.assetId);
  select.replaceChildren(new Option('＋ 添加参考', ''));
  for (const item of items) select.add(new Option(nodeLabel(item) + (displayNode(item).prompt ? ` · ${displayNode(item).prompt.slice(0, 18)}` : ''), item.id));
  select.disabled = !items.length;
}

function chooseMaterial(type, point = null) {
  materialType = type;
  materialPoint = point;
  $('#material-file').click();
}

async function addMaterials(files, type, point) {
  const canvas = activeCanvas();
  const nodes = [];
  const origin = point || placeCanvasNode(canvas, canvasCenterInWorld(canvas));
  for (const file of files.slice(0, 24)) {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 12_000_000) {
      toast('仅支持 12 MB 以内的 PNG、JPEG 或 WebP 图片。', 'error');
      continue;
    }
    const node = createNode(type, { x: origin.x + 275 * (nodes.length % 3), y: origin.y + 394 * Math.floor(nodes.length / 3) });
    node.label = file.name.slice(0, 48);
    node.assetId = writeAsset(file);
    node.createdAt = new Date().toISOString();
    nodes.push(node);
  }
  if (!nodes.length) return;
  insertGraph(canvas, nodes);
  graphChanged(canvas);
}

function openNodeEditor(item) {
  const dialog = $('#node-modal');
  editingNodeId = item.id;
  $('#node-modal-title').textContent = `编辑${nodeTypes[item.type][1]}节点`;
  $('#node-name').value = nodeLabel(item);
  $('#node-prompt').value = item.prompt;
  $('#node-negative').value = item.negativePrompt || '';
  const generator = item.type === 'generator';
  const settings = item.type === 'settings';
  $('#node-text-fields').classList.toggle('hidden', settings);
  $('#node-settings-fields').classList.toggle('hidden', !settings);
  $('#node-negative-field').classList.toggle('hidden', !generator);
  $('#node-mention-field').classList.toggle('hidden', !generator);
  const model = $('#node-model');
  model.replaceChildren(new Option('使用工作区所选服务', ''));
  const models = state.apis.flatMap((api) => api.models.map((entry) => ({ api, entry })));
  for (const { api, entry } of models) model.add(new Option(`${api.name} · ${entry.label}`, JSON.stringify([api.id, entry.id])));
  if (item.apiId && item.model && !models.some(({ api, entry }) => api.id === item.apiId && entry.id === item.model)) {
    model.add(new Option(`未配置 · ${item.model}`, JSON.stringify([item.apiId, item.model])));
  }
  model.value = item.apiId && item.model ? JSON.stringify([item.apiId, item.model]) : '';
  $('#node-size').value = item.size || '1024x1024';
  $('#node-quality').value = item.quality || 'standard';
  $('#node-format').value = item.format || '';
  $('#node-count').value = item.count || 1;
  const incoming = generator ? incomingNodes(activeCanvas(), item.id) : [];
  $('#node-mention').replaceChildren(new Option('选择参考图', ''),
    ...incoming.filter((source) => source.type !== 'text' && source.type !== 'settings').map((source, index) => new Option(`@${index + 1} · ${nodeLabel(source)}`, String(index + 1))));
  $('#node-inputs').innerHTML = incoming.length ? `<strong>输入连线</strong>${incoming.map((source) => `<div><span>${html(nodeLabel(source))}</span><button class="text-button" type="button" data-disconnect="${html(source.id)}">断开</button></div>`).join('')}` : '';
  if (!dialog.open) dialog.showModal();
}

function saveNode(event) {
  event.preventDefault();
  const canvas = activeCanvas();
  const item = canvas.items.find(({ id }) => id === editingNodeId);
  if (!item) return $('#node-modal').close();
  const label = $('#node-name').value.trim() || nodeTypes[item.type][1];
  const patch = { label };
  if (item.type === 'settings') {
    const [apiId = '', model = ''] = JSON.parse($('#node-model').value || '[]');
    Object.assign(patch, { apiId, model, size: $('#node-size').value, quality: $('#node-quality').value, format: $('#node-format').value, count: Number($('#node-count').value) });
  } else {
    Object.assign(patch, { prompt: $('#node-prompt').value, negativePrompt: item.type === 'generator' ? $('#node-negative').value : '' });
  }
  updateNodes(canvas, new Map([[item.id, patch]]));
  $('#node-modal').close();
  graphChanged(canvas);
}

async function attachImage(assetId, holder) {
  const url = await assetUrl(assetId);
  if (!holder?.isConnected) return;
  if (!url) {
    holder.textContent = '图片暂不可用';
    return;
  }
  const img = document.createElement('img');
  img.src = url;
  img.alt = '点击查看图片和生成提示词';
  holder.replaceChildren(img);
}

function renderComposerReference() {
  const chip = $('#reference-chip');
  const image = $('#reference-thumb');
  if (!composerReference) {
    chip.classList.add('hidden');
    image.removeAttribute('src');
    $('#reference-label').textContent = '';
    return;
  }
  chip.classList.remove('hidden');
  const item = activeCanvas().items.find((entry) => entry.id === composerSourceItemId);
  $('#reference-label').textContent = item?.prompt || composerReference.label || '画布参考图';
  const reference = composerReference;
  const { assetId } = reference;
  void assetUrl(assetId).then((url) => {
    if (composerReference === reference && url) image.src = url;
  });
}

function clearComposerReference() {
  composerReference = null;
  composerSourceItemId = '';
  renderComposerReference();
}

function applyItemToComposer(item, useReference = false, fromHistory = false) {
  $('#prompt-input').value = item.prompt || '';
  $('#negative-input').value = item.negativePrompt || '';
  composerSourceItemId = fromHistory ? '' : item.id;
  composerReference = useReference ? { assetId: item.assetId, label: item.prompt || '' } : null;
  $('#reference-thumb').removeAttribute('src');
  renderComposerReference();
  setView('canvas');
  $('#prompt-input').focus();
  toast(useReference ? '提示词和参考图已放入创作区。' : '提示词已放入创作区。');
}

async function openImageDetails(itemId, fromHistory = false) {
  const sourceItem = fromHistory
    ? state.history.find((entry) => entry.id === itemId && entry.assetId)
    : activeCanvas().items.find((entry) => entry.id === itemId);
  if (!sourceItem) return;
  const item = displayNode(sourceItem);
  const source = { id: item.id, fromHistory };
  imageDetailSource = source;
  $('#image-detail-title').textContent = `${item.apiName || '生成图片'} · ${item.model || '图片详情'}`;
  $('#image-detail-prompt').textContent = item.prompt || '没有保存提示词。';
  $('#image-detail-negative').textContent = item.negativePrompt || '';
  $('#image-detail-negative-section').classList.toggle('hidden', !item.negativePrompt);
  $('#image-detail-meta').textContent = [formatDate(item.createdAt), item.size, item.quality, item.format?.toUpperCase(), item.referenceAssetIds?.length ? `${item.referenceAssetIds.length} 张参考图` : item.referenceAssetId ? '使用过参考图' : ''].filter(Boolean).join(' · ');
  const url = await assetUrl(item.assetId);
  if (imageDetailSource !== source || (!fromHistory && !activeCanvas().items.includes(sourceItem))) return;
  if (url) $('#image-detail-preview').src = url;
  else $('#image-detail-preview').removeAttribute('src');
  $('#image-detail-modal').showModal();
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
    <span class="history-status-dot ${html(entry.status)}" title="${html(statusLabel(entry.status))}"></span>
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
    <button class="history-image" data-history-image="${html(entry.id)}" data-action="show-history-details" data-id="${html(entry.id)}" type="button" aria-label="查看生成图片和提示词" ${entry.status === 'success' ? '' : 'disabled'}>${entry.status === 'success' ? '加载图片…' : html(statusLabel(entry.status))}</button>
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
      : { id: createLocalId('provider'), name, baseUrl, adapter, concurrency, enabled: true, selected: true, models: [], selectedModel: '', routePrefix: null };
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
  if (importingWorkspace) return;
  const rawPrompt = $('#prompt-input').value.trim();
  const suppliedReferences = composerReference?.assetIds || (composerReference?.assetId ? [composerReference.assetId] : []);
  let prompt = rawPrompt;
  const mentionedReferences = new Set();
  prompt = prompt.replace(/(^|\s)@(\d+)\b/g, (full, space, index) => {
    const assetId = suppliedReferences[Number(index) - 1];
    if (!assetId) return full;
    mentionedReferences.add(assetId);
    return `${space}参考图 ${index}`;
  }).trim();
  if (/@\d+\b/.test(prompt)) {
    toast('提示词里的 @ 编号没有对应的参考图。', 'error');
    return;
  }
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
  const canvas = activeCanvas();
  const promptOptions = {
    prompt,
    negativePrompt: $('#negative-input').value.trim(),
    size: $('#size-input').value,
    quality: $('#quality-input').value,
    format: $('#composer-format').value,
    referenceAssetIds: [...new Set([...mentionedReferences, ...suppliedReferences])].slice(0, MAX_REFERENCES),
    referenceItemId: composerSourceItemId,
  };
  const jobs = dispatchMode === 'per-api'
    ? selectedApis.flatMap((api) => Array.from({ length: count }, () => api))
    : Array.from({ length: count }, () => selectedApis[0]);
  $('#prompt-input').value = '';
  clearComposerReference();
  enqueueGeneration(canvas, promptOptions, jobs, selectedApis);
}

function runGenerator(item) {
  if (importingWorkspace || runningNodes.has(item.id)) return;
  const canvas = activeCanvas();
  try {
    const { settings, ...inputs } = resolveGenerator(canvas, item);
    if (!inputs.prompt.trim()) throw new Error('请填写生成指令，或连入一个有内容的文本节点。');
    let apis = state.apis.filter((api) => api.enabled && api.selected && api.selectedModel);
    if (settings?.apiId && settings.model) {
      const api = state.apis.find((entry) => entry.id === settings.apiId && entry.enabled && entry.models.some(({ id }) => id === settings.model));
      if (!api) throw new Error('参数节点绑定的服务或模型不可用，请检查设置。');
      apis = [{ ...api, selectedModel: settings.model }];
    }
    if (!apis.length) throw new Error('请先选择一个可用服务和模型。');
    const count = settings?.count || 1;
    nodeFailures.delete(item.id);
    runningNodes.set(item.id, { count, total: count, running: 0 });
    enqueueGeneration(canvas, {
      ...inputs,
      size: settings?.size || $('#size-input').value,
      quality: settings?.quality || $('#quality-input').value,
      format: settings ? settings.format || '' : $('#composer-format').value,
      targetNodeId: item.id,
    }, Array.from({ length: count }, () => apis[0]), apis);
  } catch (error) {
    toast(safeErrorMessage(error), 'error');
  }
}

function enqueueGeneration(canvas, options, preferredApis, availableApis) {
  const batchId = createLocalId('batch');
  const origin = canvasCenterInWorld(canvas);
  const createdAt = new Date().toISOString();
  for (const api of preferredApis) {
    const historyId = createLocalId('history');
    const modelByApi = new Map(availableApis.map((entry) => [entry.id, entry.selectedModel]));
    const job = { ...options, id: createLocalId('job'), batchId, historyId, canvasId: canvas.id, origin,
      preferredApiId: api.id, apiIds: [...modelByApi.keys()], modelByApi, createdAt };
    pendingJobs.push(job);
    state.history.unshift({ ...options, id: historyId, batchId, canvasId: canvas.id, apiId: api.id, apiName: api.name, model: api.selectedModel, status: 'queued', createdAt, assetId: '', error: '' });
  }
  persist();
  render();
  pumpQueue();
}

function updateNodeJob(job, transition) {
  const status = runningNodes.get(job.targetNodeId);
  if (!status) return;
  if (transition === 'start') status.running += 1;
  else {
    status.total -= 1;
    if (transition === 'finish') status.running -= 1;
    if (status.total <= 0) runningNodes.delete(job.targetNodeId);
  }
  if (job.canvasId === state.activeCanvasId) renderCanvas();
}

function pumpQueue() {
  let scheduled = true;
  while (scheduled && pendingJobs.length) {
    scheduled = false;
    for (let index = 0; index < pendingJobs.length; index += 1) {
      const job = pendingJobs[index];
      const candidates = state.apis.filter((api) => job.modelByApi.has(api.id) && api.enabled)
        .map((api) => ({ ...api, selectedModel: job.modelByApi.get(api.id) }));
      if (!candidates.length) {
        pendingJobs.splice(index, 1);
        const history = state.history.find((entry) => entry.id === job.historyId);
        if (history) { history.status = 'failed'; history.error = '所选服务已禁用或移除。'; }
        if (job.targetNodeId) nodeFailures.set(job.targetNodeId, '所选服务已禁用或移除。');
        updateNodeJob(job, 'cancel');
        persist();
        renderRecentHistory();
        if (state.activeView === 'history') renderHistoryGrid();
        scheduled = true;
        continue;
      }
      const api = chooseApiForJob(job, candidates, activeCounts);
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
      updateNodeJob(job, 'start');
      persist();
      renderRecentHistory();
      updateQueueStatus();
      runJob(job, api, controller.signal).finally(() => {
        updateNodeJob(job, 'finish');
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
    const referenceImages = [];
    let referenceBytes = 0;
    for (const id of job.referenceAssetIds || []) {
      const referenceBlob = await readAsset(id);
      if (!referenceBlob) throw new Error('找不到参考图片，请重新选择画布节点。');
      const dataUrl = await blobToDataUrl(referenceBlob);
      referenceBytes += dataUrl.length;
      if (dataUrl.length > 18_000_000 || referenceBytes > 20_000_000) throw new Error('参考图片太大，请缩小后再试。');
      referenceImages.push(dataUrl);
    }
    const outputs = await generateImage(api, { ...job, referenceImages, signal });
    let firstAssetId = '';
    const results = [];
    for (const output of outputs) {
      if (signal.aborted) throw new DOMException('任务已取消', 'AbortError');
      const blob = await convertOutput(await outputToBlob(output, signal), job.format);
      const assetId = writeAsset(blob);
      if (!firstAssetId) firstAssetId = assetId;
      results.push({ assetId, format: blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1] || job.format });
    }
    if (signal.aborted) throw new DOMException('任务已取消', 'AbortError');
    if (job.targetNodeId) {
      const canvas = findCanvas(state, job.canvasId);
      const target = canvas?.items.find(({ id }) => id === job.targetNodeId);
      if (target) {
        const versions = [...(target.versions || []), ...results.map(({ assetId, format }) => resultDetails(job, api, assetId, format))].slice(-30);
        if (updateNodes(canvas, new Map([[target.id, { versions, assetId: versions.at(-1).assetId }]]))) graphChanged(canvas);
      }
    } else {
      for (const { assetId, format } of results) addCanvasResult({ job, api, assetId, format });
    }
    recordApiMetric(state.apis.find((entry) => entry.id === api.id), performance.now() - startedAt, true);
    history.status = 'success';
    history.apiName = api.name;
    history.model = api.selectedModel;
    history.assetId = firstAssetId;
    history.format = results[0]?.format || job.format;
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
    if (!cancelled && job.targetNodeId) nodeFailures.set(job.targetNodeId, history.error);
    recordApiMetric(state.apis.find((entry) => entry.id === api.id), performance.now() - startedAt, false);
    persist();
    renderRecentHistory();
    if (state.activeView === 'history') renderHistoryGrid();
    if (!cancelled) toast(`${api.name} 生成失败：${history.error}`, 'error');
  }
}

async function convertOutput(blob, format) {
  const mimeType = format === 'jpg' ? 'image/jpeg' : format === 'png' ? 'image/png' : '';
  if (!mimeType || blob.type === mimeType || typeof createImageBitmap !== 'function') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (format === 'jpg') {
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('图片格式转换失败。')), mimeType, 0.94));
  } finally { bitmap.close(); }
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

function resultDetails(job, api, assetId, format) {
  return {
    assetId, prompt: job.prompt, negativePrompt: job.negativePrompt,
    referenceAssetIds: job.referenceAssetIds || [], apiId: api.id, apiName: api.name, model: api.selectedModel,
    createdAt: new Date().toISOString(), size: job.size, quality: job.quality, format,
  };
}

function addCanvasResult({ job, api, assetId, format }) {
  const canvas = findCanvas(state, job.canvasId);
  if (!canvas) return;
  const item = {
    id: createLocalId('item'),
    type: 'image',
    label: '生成图片',
    ...resultDetails(job, api, assetId, format),
    parentItemId: job.referenceItemId,
    ...placeCanvasNode(canvas, job.origin, job.referenceItemId),
  };
  addCanvasNode(canvas, item);
}

function canvasCenterInWorld({ viewport }) {
  const width = canvasBoard.clientWidth || $('#canvas-view').parentElement.clientWidth || 500;
  const height = canvasBoard.clientHeight || 400;
  return { x: (width / 2 - viewport.x) / viewport.scale, y: (height / 2 - viewport.y) / viewport.scale };
}

function placeCanvasNode({ items, links }, origin, parentId) {
  const parent = items.find((item) => item.id === parentId);
  const siblings = parent ? new Set([
    ...items.filter((item) => item.parentItemId === parent.id).map((item) => item.id),
    ...links.filter(({ from }) => from === parent.id).map(({ to }) => to),
  ]).size : 0;
  const offset = (items.length % 5) * 28;
  return {
    x: parent ? parent.x + 310 * (Math.floor(siblings / 4) + 1) : origin.x - 126 + offset,
    y: parent ? parent.y + (siblings % 4) * 390 : origin.y - 135 + offset,
  };
}

function recordApiMetric(api, durationMs, succeeded) {
  if (!api) return;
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
    updateNodeJob(job, 'cancel');
  }
  for (const { controller } of activeControllers.values()) controller.abort();
  persist();
  render();
}

function setView(view) {
  if (view !== 'canvas') {
    finishBoardDrag();
    connecting = null;
    $('#node-menu').classList.add('hidden');
  }
  state.activeView = view;
  historyRenderLimit = HISTORY_RENDER_LIMIT;
  updateView();
  if (view === 'canvas') { renderMinimap(); renderSelection(); renderCanvasLinks(); }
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
  if (removeNodes(activeCanvas(), new Set([itemId]))) graphChanged();
}

function restoreHistory(entryId) {
  const entry = state.history.find((item) => item.id === entryId);
  if (!entry?.assetId) return;
  setView('canvas');
  const canvas = activeCanvas();
  const parentId = !entry.canvasId || entry.canvasId === canvas.id ? entry.referenceItemId || '' : '';
  const item = {
    id: createLocalId('item'), type: 'image', assetId: entry.assetId, prompt: entry.prompt, negativePrompt: entry.negativePrompt || '',
    parentItemId: parentId, referenceAssetId: entry.referenceAssetId || '',
    referenceAssetIds: entry.referenceAssetIds, size: entry.size, quality: entry.quality, format: entry.format,
    apiId: entry.apiId || '', apiName: entry.apiName || '历史结果', model: entry.model || '', createdAt: entry.createdAt,
    ...placeCanvasNode(canvas, canvasCenterInWorld(canvas), parentId),
  };
  addCanvasNode(canvas, item);
  toast('图片已放到画布。');
}

function retryHistory(entryId) {
  const entry = state.history.find((item) => item.id === entryId);
  if (!entry) return;
  $('#prompt-input').value = entry.prompt;
  $('#negative-input').value = entry.negativePrompt || '';
  const canvas = activeCanvas();
  const referenceParent = !entry.canvasId || entry.canvasId === canvas.id ? canvas.items.find((item) => item.id === entry.referenceItemId) : null;
  composerSourceItemId = referenceParent?.id || '';
  const references = entry.referenceAssetIds?.length ? entry.referenceAssetIds : entry.referenceAssetId ? [entry.referenceAssetId] : [];
  composerReference = references.length
    ? { assetId: references[0], assetIds: references, label: referenceParent?.prompt || `历史参考图 · ${references.length} 张` }
    : null;
  $('#reference-thumb').removeAttribute('src');
  renderComposerReference();
  if ($('#quality-input')) $('#quality-input').value = entry.quality || 'standard';
  if ($('#size-input')) $('#size-input').value = entry.size || '1024x1024';
  $('#composer-format').value = ['jpg', 'png'].includes(entry.format) ? entry.format : '';
  if (entry.apiId && entry.model && !importingWorkspace) {
    const api = state.apis.find(({ id, enabled, models }) => id === entry.apiId && enabled && models.some(({ id: model }) => model === entry.model));
    if (api) {
      const pinned = { ...api, selectedModel: entry.model };
      setView('canvas');
      enqueueGeneration(canvas, { prompt: entry.prompt, negativePrompt: entry.negativePrompt, size: entry.size, quality: entry.quality,
        format: $('#composer-format').value, referenceAssetIds: references, referenceItemId: composerSourceItemId }, [pinned], [pinned]);
      return;
    }
  }
  setView('canvas');
  toast('历史使用的服务或模型已不可用，参数已填入底部面板。', 'error');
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
  const { items, viewport } = activeCanvas();
  if (!items.length) {
    Object.assign(viewport, { x: 0, y: 0, scale: 1 });
  } else {
    const { left, top, right, bottom } = nodeBounds(items);
    viewport.scale = clamp(Math.min((canvasBoard.clientWidth - 68) / (right - left), (canvasBoard.clientHeight - 60) / (bottom - top)), 0.25, 1);
    const midX = (left + right) / 2;
    const midY = (top + bottom) / 2;
    viewport.x = canvasBoard.clientWidth / 2 - midX * viewport.scale;
    viewport.y = canvasBoard.clientHeight / 2 - midY * viewport.scale;
  }
  persist();
  renderCanvas();
}

function zoomAt(factor, clientX, clientY) {
  if (dragState) return;
  const { viewport } = activeCanvas();
  const bounds = canvasBoard.getBoundingClientRect();
  const px = clientX === undefined ? bounds.width / 2 : clientX - bounds.left;
  const py = clientY === undefined ? bounds.height / 2 : clientY - bounds.top;
  const oldScale = viewport.scale;
  const newScale = clamp(oldScale * factor, 0.25, 2.2);
  const ratio = newScale / oldScale;
  viewport.x = px - (px - viewport.x) * ratio;
  viewport.y = py - (py - viewport.y) * ratio;
  viewport.scale = newScale;
  canvasWorld.style.transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${newScale})`;
  $('#zoom-label').textContent = `${Math.round(newScale * 100)}%`;
  renderMinimap();
  persist();
}

function handleBoardPointerDown(event) {
  if (event.button !== 0 || dragState) return;
  const { items, viewport } = activeCanvas();
  const card = event.target.closest('.canvas-card');
  const port = event.target.closest('[data-port]');
  $('#node-menu').classList.add('hidden');
  if (port && card && !spaceHeld) {
    if (port.dataset.port !== 'output') return;
    connecting = { from: card.dataset.itemId, point: worldPoint(event.clientX, event.clientY) };
    dragState = { type: 'wire', pointerId: event.pointerId };
    canvasBoard.setPointerCapture(event.pointerId);
    renderSelection();
    event.preventDefault();
    return;
  }
  const interactive = event.target.closest('button, input, textarea, select, a');
  if (interactive && !spaceHeld) return;
  canvasBoard.focus({ preventScroll: true });
  if (connecting) { connecting = null; renderCanvasLinks(); }
  if (card && !spaceHeld) {
    const item = items.find((entry) => entry.id === card.dataset.itemId);
    if (!item) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      if (selectedNodes.has(item.id)) selectedNodes.delete(item.id);
      else selectedNodes.add(item.id);
      renderSelection();
      return;
    }
    if (!selectedNodes.has(item.id)) {
      selectedNodes.clear();
      for (const entry of items) if (entry === item || (item.groupId && item.groupId === entry.groupId)) selectedNodes.add(entry.id);
    }
    renderSelection();
    const before = new Map(items.filter(({ id }) => selectedNodes.has(id)).map(({ id, x, y }) => [id, { x, y }]));
    dragState = { type: 'item', pointerId: event.pointerId, before, startX: event.clientX, startY: event.clientY };
    canvasBoard.setPointerCapture(event.pointerId);
    event.preventDefault();
    return;
  }
  if (!spaceHeld && event.shiftKey) {
    dragState = { type: 'box', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, previous: new Set(selectedNodes) };
    canvasBoard.setPointerCapture(event.pointerId);
    return;
  }
  if (!spaceHeld) { selectedNodes.clear(); renderSelection(); }
  dragState = { type: 'pan', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, before: { x: viewport.x, y: viewport.y } };
  canvasBoard.classList.add('is-panning');
  canvasBoard.setPointerCapture(event.pointerId);
}

function handleBoardPointerMove(event) {
  if (!dragState) {
    if (connecting) { connecting.point = worldPoint(event.clientX, event.clientY); renderCanvasLinks(); }
    return;
  }
  if (dragState.pointerId !== event.pointerId) return;
  const { viewport } = activeCanvas();
  const dx = event.clientX - dragState.startX;
  const dy = event.clientY - dragState.startY;
  if (dragState.type === 'pan') {
    viewport.x = dragState.before.x + dx;
    viewport.y = dragState.before.y + dy;
    canvasWorld.style.transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`;
    renderMinimap();
  } else if (dragState.type === 'wire') {
    connecting.point = worldPoint(event.clientX, event.clientY);
    renderCanvasLinks();
  } else if (dragState.type === 'box') {
    const rect = canvasBoard.getBoundingClientRect();
    const left = Math.min(dragState.startX, event.clientX);
    const top = Math.min(dragState.startY, event.clientY);
    const right = left + Math.abs(dx);
    const bottom = top + Math.abs(dy);
    const box = $('#selection-box');
    box.classList.remove('hidden');
    Object.assign(box.style, { left: `${left - rect.left}px`, top: `${top - rect.top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    selectedNodes.clear();
    for (const id of dragState.previous) selectedNodes.add(id);
    for (const card of canvasItems.children) {
      const bounds = card.getBoundingClientRect();
      if (bounds.left < right && bounds.right > left && bounds.top < bottom && bounds.bottom > top) selectedNodes.add(card.dataset.itemId);
    }
    renderSelection();
  } else {
    if (!dragState.positions && Math.hypot(dx, dy) < 4) return;
    dragState.positions = new Map([...dragState.before].map(([id, point]) => [id, { x: point.x + dx / viewport.scale, y: point.y + dy / viewport.scale }]));
    for (const card of canvasItems.children) {
      const point = dragState.positions.get(card.dataset.itemId);
      if (point) { card.style.left = `${point.x}px`; card.style.top = `${point.y}px`; }
    }
    renderCanvasLinks();
    renderGroupFrames();
    renderMinimap();
  }
}

function finishBoardDrag(cancel = false, event) {
  if (!dragState) return;
  const { type, before, positions, pointerId, previous } = dragState;
  dragState = null;
  canvasBoard.classList.remove('is-panning');
  if (canvasBoard.hasPointerCapture(pointerId)) canvasBoard.releasePointerCapture(pointerId);
  const canvas = activeCanvas();
  $('#selection-box').classList.add('hidden');
  if (type === 'wire') {
    const port = event && document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-port]');
    if (!cancel && port?.dataset.port === 'input') { completeConnection(port.closest('[data-item-id]').dataset.itemId); return; }
    if (cancel || port?.dataset.port !== 'output') connecting = null;
  } else if (type === 'pan' && cancel) {
    Object.assign(canvas.viewport, before);
  } else if (type === 'box' && cancel) {
    selectedNodes.clear();
    for (const id of previous) selectedNodes.add(id);
  } else if (type === 'item' && !cancel && positions) {
    updateNodes(canvas, positions);
  }
  graphChanged(canvas);
}

function completeConnection(targetId) {
  if (!connecting) return;
  const from = connecting.from;
  connecting = null;
  const error = connectNodes(activeCanvas(), from, targetId);
  if (error) toast(error, 'error');
  graphChanged();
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
  const apis = state.apis.map(({ id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix }) => ({
    id, name, baseUrl, adapter, enabled, selected, concurrency, models, selectedModel, routePrefix,
  }));
  const payload = JSON.parse(JSON.stringify({ format: 'infinite-canvas', version: 3, exportedAt: new Date().toISOString(), ...serializeCanvases(state), apis, history: state.history }));
  const references = (item) => [item.assetId, item.referenceAssetId, ...(item.referenceAssetIds || [])];
  const ids = [...new Set([
    ...payload.canvases.flatMap(({ items }) => items.flatMap((item) => [...references(item), ...(item.versions || []).flatMap(references)])),
    ...payload.history.flatMap(references),
  ].filter(Boolean))];
  const assets = Object.create(null);
  for (const id of ids) {
    const blob = await readAsset(id);
    if (blob) assets[id] = await blobToDataUrl(blob);
  }
  payload.assets = assets;
  downloadBlob(new Blob([JSON.stringify(payload)], { type: 'application/json' }), `infinite-canvas-${new Date().toISOString().slice(0, 10)}.json`);
  toast('画布和历史图片已导出，文件中不含 API 凭据。');
}

async function importWorkspace(file) {
  if (!file || importingWorkspace) return;
  if (pendingJobs.length || activeControllers.size) {
    toast('请等待生成任务结束后再导入工作区。');
    return;
  }
  importingWorkspace = true;
  $('#generate-button').disabled = true;
  try {
    const payload = JSON.parse(await file.text());
    if (payload?.format !== 'infinite-canvas' || ![1, 2, 3].includes(payload.version)) throw new Error('文件格式不受支持。');
    if (!window.confirm('导入会替换当前工作区中的所有画布和生成记录。继续导入？')) return;
    const nextState = readWorkspace(payload);
    const assets = [];
    for (const [id, dataUrl] of Object.entries(payload.assets || {}).slice(0, 5000)) {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;
      const response = await fetch(dataUrl);
      assets.push([id, await response.blob()]);
    }
    await persistAssets(assets);
    for (const [id, blob] of assets) {
      memoryAssets.set(id, blob);
      if (objectUrls.has(id)) URL.revokeObjectURL(objectUrls.get(id));
      objectUrls.delete(id);
    }
    finishBoardDrag();
    state = nextState;
    canvasDrafts.clear();
    selectedNodes.clear();
    nodeFailures.clear();
    connecting = null;
    $('#node-menu').classList.add('hidden');
    $('#prompt-input').value = '';
    $('#negative-input').value = '';
    clearComposerReference();
    imageDetailSource = null;
    if ($('#image-detail-modal').open) $('#image-detail-modal').close();
    historyRenderLimit = HISTORY_RENDER_LIMIT;
    credentialStatus.clear();
    render();
    saveWorkspace();
    await bootstrap();
    toast('工作区已导入。');
  } catch (error) {
    toast(`导入失败：${safeErrorMessage(error)}`, 'error');
  } finally {
    importingWorkspace = false;
    $('#generate-button').disabled = false;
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
  const port = event.target.closest('[data-port]');
  if (port) {
    const id = port.closest('[data-item-id]').dataset.itemId;
    if (port.dataset.port === 'input') completeConnection(id);
    else if (!connecting) {
      const item = activeCanvas().items.find((entry) => entry.id === id);
      connecting = { from: id, point: { x: item.x + NODE_WIDTH + 32, y: item.y + PORT_Y } };
      renderSelection();
      renderCanvasLinks();
    }
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const item = activeCanvas().items.find((entry) => entry.id === button.dataset.id);
  if (!item) return;
  if (button.dataset.action === 'remove-item') removeCanvasItem(item.id);
  if (button.dataset.action === 'download-item') downloadAsset(item.assetId);
  if (button.dataset.action === 'show-details') void openImageDetails(item.id);
  if (button.dataset.action === 'use-prompt') applyItemToComposer(displayNode(item));
  if (button.dataset.action === 'edit-node') openNodeEditor(item);
  if (button.dataset.action === 'run-node') runGenerator(item);
  if (button.dataset.action === 'branch-node') branchNode(item);
  if (button.dataset.action === 'remove-version') {
    const versions = item.versions.filter(({ assetId }) => assetId !== item.assetId);
    if (updateNodes(activeCanvas(), new Map([[item.id, { versions, assetId: versions.at(-1)?.assetId || '' }]]))) graphChanged();
  }
});

canvasItems.addEventListener('change', (event) => {
  if (!event.target.matches('[data-version]')) return;
  const canvas = activeCanvas();
  const item = canvas.items.find(({ id }) => id === event.target.closest('[data-item-id]').dataset.itemId);
  const version = item?.versions?.[Number(event.target.value)];
  if (version && updateNodes(canvas, new Map([[item.id, { assetId: version.assetId }]]))) graphChanged(canvas);
});

canvasItems.addEventListener('dblclick', (event) => {
  if (event.target.closest('button, select')) return;
  const item = activeCanvas().items.find(({ id }) => id === event.target.closest('[data-item-id]')?.dataset.itemId);
  if (item && ['text', 'settings', 'generator'].includes(item.type)) openNodeEditor(item);
});

$('#image-detail-modal').addEventListener('click', (event) => {
  const button = event.target.closest('[data-image-detail-action]');
  if (!button) return;
  const item = imageDetailSource?.fromHistory
    ? state.history.find((entry) => entry.id === imageDetailSource.id && entry.assetId)
    : activeCanvas().items.find((entry) => entry.id === imageDetailSource?.id);
  if (!item) return;
  $('#image-detail-modal').close();
  applyItemToComposer(displayNode(item), button.dataset.imageDetailAction === 'use-reference', imageDetailSource.fromHistory);
});

$('#close-image-detail').addEventListener('click', () => $('#image-detail-modal').close());
$('#remove-reference-button').addEventListener('click', clearComposerReference);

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
  if (button.dataset.action === 'show-history-details') {
    void openImageDetails(entry.id, true);
    return;
  }
  if (button.dataset.action === 'restore-history') restoreHistory(entry.id);
  if (button.dataset.action === 'retry-history') retryHistory(entry.id);
  if (button.dataset.action === 'download-history' && entry.assetId) downloadAsset(entry.assetId, 'canvas-history');
});

$('#recent-history').addEventListener('click', (event) => {
  const item = event.target.closest('[data-action="open-history"]');
  if (!item) return;
  const entry = state.history.find((entry) => entry.id === item.dataset.id);
  if (entry?.assetId) void openImageDetails(entry.id, true);
  else if (entry) viewHistoryEntry(entry.id);
});

canvasBoard.addEventListener('pointerdown', handleBoardPointerDown);
canvasBoard.addEventListener('pointermove', handleBoardPointerMove);
canvasBoard.addEventListener('pointerup', (event) => {
  if (dragState?.pointerId === event.pointerId) finishBoardDrag(false, event);
});
for (const eventName of ['pointercancel', 'lostpointercapture']) {
  canvasBoard.addEventListener(eventName, (event) => {
    if (dragState?.pointerId === event.pointerId) finishBoardDrag(true);
  });
}
canvasBoard.addEventListener('wheel', (event) => {
  event.preventDefault();
  zoomAt(Math.exp(-event.deltaY * 0.001), event.clientX, event.clientY);
}, { passive: false });

$('#node-menu-button').addEventListener('click', (event) => {
  if (!$('#node-menu').classList.contains('hidden')) return $('#node-menu').classList.add('hidden');
  const bounds = event.currentTarget.getBoundingClientRect();
  showNodeMenu(placeCanvasNode(activeCanvas(), canvasCenterInWorld(activeCanvas())), bounds.left, bounds.bottom + 5);
});
canvasBoard.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  showNodeMenu(worldPoint(event.clientX, event.clientY), event.clientX, event.clientY);
});
$('#node-menu').addEventListener('click', (event) => {
  const type = event.target.closest('[data-create]')?.dataset.create;
  if (!type) return;
  $('#node-menu').classList.add('hidden');
  if (type === 'image' || type === 'reference') { chooseMaterial(type, menuPoint); return; }
  const item = createNode(type, menuPoint);
  selectedNodes.clear();
  selectedNodes.add(item.id);
  addCanvasNode(activeCanvas(), item);
  openNodeEditor(item);
});
$('#selection-actions').addEventListener('click', (event) => {
  const action = event.target.closest('[data-select-action]')?.dataset.selectAction;
  if (action) selectionAction(action);
});
$('#layout-button').addEventListener('click', () => {
  if (!dragState && layoutNodes(activeCanvas())) graphChanged();
  canvasCenter();
});
$('#zoom-label').addEventListener('click', () => zoomAt(1 / activeCanvas().viewport.scale));
$('#minimap').addEventListener('click', (event) => {
  if (!minimapTransform) return;
  const { tx, ty, ratio } = minimapTransform;
  const rect = event.currentTarget.getBoundingClientRect();
  const { viewport } = activeCanvas();
  viewport.x = canvasBoard.clientWidth / 2 - ((event.clientX - rect.left) / rect.width * 160 - tx) / ratio * viewport.scale;
  viewport.y = canvasBoard.clientHeight / 2 - ((event.clientY - rect.top) / rect.height * 96 - ty) / ratio * viewport.scale;
  graphChanged();
});
$('#minimap').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); canvasCenter(); }
});
if (typeof ResizeObserver === 'function') new ResizeObserver(renderMinimap).observe(canvasBoard);
$('#rename-canvas-button').addEventListener('click', () => {
  const canvas = activeCanvas();
  const name = window.prompt('画布名称', canvas.name)?.trim().slice(0, 48);
  if (!name) return;
  canvas.name = name;
  renderCanvasPicker();
  persist();
});
$('#node-form').addEventListener('submit', saveNode);
for (const id of ['close-node-modal', 'cancel-node-modal']) {
  $(`#${id}`).addEventListener('click', () => $('#node-modal').close());
}
$('#node-mention').addEventListener('change', (event) => {
  if (!event.target.value) return;
  const input = $('#node-prompt');
  const token = ` @${event.target.value} `;
  input.setRangeText(token, input.selectionStart, input.selectionEnd, 'end');
  event.target.value = '';
  input.focus();
});
$('#node-inputs').addEventListener('click', (event) => {
  const id = event.target.closest('[data-disconnect]')?.dataset.disconnect;
  const canvas = activeCanvas();
  if (!id || !disconnectNodes(canvas, id, editingNodeId)) return;
  const prompt = $('#node-prompt').value;
  const negative = $('#node-negative').value;
  const name = $('#node-name').value;
  graphChanged(canvas);
  openNodeEditor(canvas.items.find((item) => item.id === editingNodeId));
  $('#node-prompt').value = prompt;
  $('#node-negative').value = negative;
  $('#node-name').value = name;
});
$('#upload-material').addEventListener('click', () => chooseMaterial('image'));
$('#material-file').addEventListener('change', (event) => {
  void addMaterials([...event.target.files], materialType, materialPoint);
  event.target.value = '';
});
canvasBoard.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
canvasBoard.addEventListener('drop', (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  void addMaterials([...event.dataTransfer.files], 'image', worldPoint(event.clientX, event.clientY));
});
$('#composer-reference-select').addEventListener('change', (event) => {
  const item = activeCanvas().items.find(({ id }) => id === event.target.value);
  if (!item?.assetId) return;
  const ids = [...new Set([...(composerReference?.assetIds || (composerReference?.assetId ? [composerReference.assetId] : [])), item.assetId])];
  if (ids.length > MAX_REFERENCES) toast(`最多添加 ${MAX_REFERENCES} 张参考图。`, 'error');
  else {
    composerSourceItemId = item.id;
    composerReference = { assetId: item.assetId, assetIds: ids, label: ids.length > 1 ? `已选择 ${ids.length} 张参考图` : nodeLabel(item) };
    renderComposerReference();
  }
  event.target.value = '';
});

$('#add-api-button').addEventListener('click', () => openApiModal());
$('#add-api-row').addEventListener('click', () => openApiModal());
$('#api-form').addEventListener('submit', saveApiFromForm);
$('#close-api-modal').addEventListener('click', closeApiModal);
$('#cancel-api-modal').addEventListener('click', closeApiModal);
$('#canvas-tab').addEventListener('click', () => setView('canvas'));
$('#history-tab').addEventListener('click', () => setView('history'));
$('#canvas-select').addEventListener('change', (event) => switchCanvas(event.target.value));
$('#new-canvas-button').addEventListener('click', addCanvas);
$('#undo-button').addEventListener('click', () => editNodes('undo'));
$('#redo-button').addEventListener('click', () => editNodes('redo'));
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
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    submitGeneration();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if ($('#api-modal').open) closeApiModal();
    else if (dragState) finishBoardDrag(true);
    else if (!document.querySelector('dialog[open]')) {
      connecting = null;
      selectedNodes.clear();
      $('#node-menu').classList.add('hidden');
      renderSelection();
      renderCanvasLinks();
    }
    return;
  }
  if (event.defaultPrevented || event.isComposing || event.altKey || state.activeView !== 'canvas') return;
  if (document.querySelector('dialog[open]') || event.target.closest?.('input, textarea, select') || event.target.isContentEditable) return;
  if (event.key === ' ' && !event.target.closest?.('button')) {
    spaceHeld = true; canvasBoard.classList.add('space-held'); event.preventDefault(); return;
  }
  if (event.key === 'Delete' && !dragState && selectedNodes.size) {
    event.preventDefault(); selectionAction('remove'); return;
  }
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (!dragState && key === 'c' && copySelected()) { event.preventDefault(); return; }
  if (!dragState && key === 'v' && pasteGraph()) { event.preventDefault(); return; }
  if (!dragState && key === 'a' && event.target === canvasBoard) {
    for (const { id } of activeCanvas().items) selectedNodes.add(id);
    renderSelection(); event.preventDefault(); return;
  }
  const direction = key === 'z' ? (event.shiftKey ? 'redo' : 'undo') : key === 'y' && !event.shiftKey ? 'redo' : '';
  if (direction && editNodes(direction)) event.preventDefault();
});

function releaseSpace() {
  spaceHeld = false;
  canvasBoard.classList.remove('space-held');
}
document.addEventListener('keyup', (event) => { if (event.key === ' ') releaseSpace(); });
window.addEventListener('blur', releaseSpace);
window.addEventListener('pagehide', () => {
  if (dragState) finishBoardDrag(true);
  if (saveTimer) saveWorkspace();
});

render();
bootstrap();

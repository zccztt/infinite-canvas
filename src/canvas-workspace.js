const MAX_NODE_EDITS = 100;
export const MAX_REFERENCES = 8;
export const NODE_WIDTH = 252;
export const PORT_Y = 19;
export const NODE_TYPES = ['image', 'text', 'reference', 'settings', 'generator'];

function finite(value, fallback = 0) {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeItem(item) {
  if (!item || typeof item.id !== 'string' || !item.id) return null;
  const { id } = item;
  const type = NODE_TYPES.includes(item.type) ? item.type : 'image';
  if (type === 'image' && (typeof item.assetId !== 'string' || typeof item.prompt !== 'string')) return null;
  const normalized = { id, type, assetId: typeof item.assetId === 'string' ? item.assetId : '', prompt: typeof item.prompt === 'string' ? item.prompt.slice(0, 32000) : '', x: finite(item.x), y: finite(item.y) };
  for (const field of ['label', 'negativePrompt', 'parentItemId', 'referenceAssetId', 'apiId', 'apiName', 'model', 'createdAt', 'size', 'quality', 'format', 'groupId']) {
    if (typeof item[field] === 'string') normalized[field] = item[field];
  }
  if (type === 'settings') normalized.count = Math.min(8, Math.max(1, Math.floor(finite(item.count, 1))));
  if (Array.isArray(item.referenceAssetIds)) normalized.referenceAssetIds = item.referenceAssetIds.filter((id) => typeof id === 'string').slice(0, MAX_REFERENCES);
  if (type === 'generator' && Array.isArray(item.versions)) {
    normalized.versions = item.versions.slice(-30).filter((entry) => typeof entry?.assetId === 'string' && entry.assetId).map((entry) => {
      const version = {};
      for (const field of ['assetId', 'prompt', 'negativePrompt', 'apiId', 'apiName', 'model', 'createdAt', 'size', 'quality', 'format']) {
        if (typeof entry[field] === 'string') version[field] = entry[field];
      }
      if (Array.isArray(entry.referenceAssetIds)) version.referenceAssetIds = entry.referenceAssetIds.filter((id) => typeof id === 'string').slice(0, MAX_REFERENCES);
      return version;
    });
  }
  return normalized;
}

export function createCanvas(id, name, data) {
  const items = [];
  const ids = new Set();
  if (Array.isArray(data?.items)) {
    for (const raw of data.items) {
      const item = normalizeItem(raw);
      if (!item || ids.has(item.id)) continue;
      ids.add(item.id);
      items.push(item);
      if (items.length === 4000) break;
    }
  }
  const canvas = {
    id, name, items,
    links: [],
    groups: Array.isArray(data?.groups) ? data.groups.filter((group) => typeof group?.id === 'string' && typeof group?.name === 'string').map(({ id, name }) => ({ id, name: name.slice(0, 48) })) : [],
    viewport: {
      x: finite(data?.viewport?.x),
      y: finite(data?.viewport?.y),
      scale: Math.min(2.2, Math.max(0.25, finite(data?.viewport?.scale, 1))),
    },
    undo: [],
    redo: [],
  };
  const byId = new Map(items.map((item) => [item.id, item]));
  if (Array.isArray(data?.links)) {
    for (const link of data.links) {
      if (link && !connectionError(canvas, link.from, link.to, byId)) canvas.links.push({ from: link.from, to: link.to });
    }
  }
  return canvas;
}

export function loadCanvases(data) {
  const canvases = [];
  const ids = new Set();
  if (Array.isArray(data?.canvases)) {
    for (const entry of data.canvases) {
      if (typeof entry?.id !== 'string' || !entry.id || ids.has(entry.id)) continue;
      const name = (typeof entry.name === 'string' ? entry.name.trim().slice(0, 48) : '') || `画布 ${canvases.length + 1}`;
      ids.add(entry.id);
      canvases.push(createCanvas(entry.id, name, entry));
    }
  }
  if (!canvases.length) canvases.push(createCanvas('canvas-default', '画布 1', data));
  return { canvases, activeCanvasId: ids.has(data?.activeCanvasId) ? data.activeCanvasId : canvases[0].id };
}

export function serializeCanvases({ canvases, activeCanvasId }) {
  return {
    canvases: canvases.map(({ id, name, items, viewport, links, groups }) => ({ id, name, items, viewport, links, groups })),
    activeCanvasId,
  };
}

export function findCanvas(workspace, id = workspace.activeCanvasId) {
  return workspace.canvases.find((canvas) => canvas.id === id);
}

function recordEdit(canvas, edit) {
  canvas.undo.push(edit);
  if (canvas.undo.length > MAX_NODE_EDITS) canvas.undo.shift();
  canvas.redo.length = 0;
}

export function insertNode(canvas, item) {
  if (canvas.items.some((entry) => entry.id === item.id)) return false;
  recordEdit(canvas, { type: 'add', index: canvas.items.length, item });
  canvas.items.push(item);
  return true;
}

export function removeNode(canvas, id) {
  const index = canvas.items.findIndex((item) => item.id === id);
  if (index < 0) return false;
  return removeNodes(canvas, new Set([id]));
}

export function recordNodeMove(canvas, id, before) {
  const item = canvas.items.find((entry) => entry.id === id);
  if (!item || (item.x === before.x && item.y === before.y)) return false;
  recordEdit(canvas, { type: 'move', id, before, after: { x: item.x, y: item.y } });
  return true;
}

export function replayNodeEdit(canvas, direction) {
  const undoing = direction === 'undo';
  const edit = (undoing ? canvas.undo : canvas.redo).pop();
  if (!edit) return false;
  if (edit.type === 'graph') {
    applyGraphEdit(canvas, undoing ? edit.before : edit.after);
  } else if (edit.type === 'move') {
    const item = canvas.items.find((entry) => entry.id === edit.id);
    if (item) Object.assign(item, undoing ? edit.before : edit.after);
  } else if ((edit.type === 'add') !== undoing) {
    canvas.items.splice(edit.index, 0, edit.item);
  } else {
    const index = canvas.items.findIndex((item) => item.id === edit.item.id);
    if (index >= 0) canvas.items.splice(index, 1);
  }
  (undoing ? canvas.redo : canvas.undo).push(edit);
  return true;
}

function applyGraphEdit(canvas, { nodes, links, groups }) {
  for (const { id, item, index } of nodes || []) {
    const current = canvas.items.findIndex((entry) => entry.id === id);
    if (!item && current >= 0) canvas.items.splice(current, 1);
    else if (item && current >= 0) canvas.items[current] = item;
    else if (item) canvas.items.splice(index, 0, item);
  }
  if (links) canvas.links = links;
  if (groups) canvas.groups = groups;
}

function graphEdit(canvas, before, after) {
  applyGraphEdit(canvas, after);
  recordEdit(canvas, { type: 'graph', before, after });
}

export function updateNodes(canvas, updates) {
  const before = [];
  const after = [];
  canvas.items.forEach((item, index) => {
    const patch = updates.get(item.id);
    if (!patch || !Object.keys(patch).some((field) => item[field] !== patch[field])) return;
    before.push({ id: item.id, item, index });
    after.push({ id: item.id, item: { ...item, ...patch }, index });
  });
  if (!before.length) return false;
  graphEdit(canvas, { nodes: before }, { nodes: after });
  return true;
}

export function removeNodes(canvas, ids) {
  const nodes = canvas.items.flatMap((item, index) => ids.has(item.id) ? [{ id: item.id, item, index }] : []);
  if (!nodes.length) return false;
  const links = canvas.links.filter(({ from, to }) => !ids.has(from) && !ids.has(to));
  const groupIds = new Set(canvas.items.filter((item) => !ids.has(item.id)).map((item) => item.groupId));
  graphEdit(canvas, { nodes, links: canvas.links, groups: canvas.groups }, {
    nodes: nodes.map(({ id }) => ({ id })), links, groups: canvas.groups.filter(({ id }) => groupIds.has(id)),
  });
  return true;
}

export function insertGraph(canvas, items, links = [], groups = []) {
  if (!items.length) return;
  const nodes = items.map((item, index) => ({ id: item.id, item, index: canvas.items.length + index }));
  graphEdit(canvas, { nodes: nodes.map(({ id }) => ({ id })), links: canvas.links, groups: canvas.groups }, {
    nodes, links: [...canvas.links, ...links], groups: [...canvas.groups, ...groups],
  });
}

export function assignGroup(canvas, ids, group) {
  const nodes = canvas.items.flatMap((item, index) => ids.has(item.id) ? [{ id: item.id, item, index }] : []);
  if (!nodes.length) return;
  const used = new Set(canvas.items.filter((item) => !ids.has(item.id)).map((item) => item.groupId));
  const groups = canvas.groups.filter(({ id }) => used.has(id));
  if (group) groups.push(group);
  graphEdit(canvas, { nodes, groups: canvas.groups }, {
    nodes: nodes.map((entry) => ({ ...entry, item: { ...entry.item, groupId: group?.id || '' } })), groups,
  });
}

export function connectionError(canvas, from, to, byId = new Map(canvas.items.map((item) => [item.id, item]))) {
  const source = byId.get(from);
  const target = byId.get(to);
  if (!source || target?.type !== 'generator') return '请把输出端口连接到生成节点的输入端口。';
  if (from === to) return '节点不能连接到自身。';
  if (canvas.links.some((link) => link.from === from && link.to === to)) return '这些节点已经连接。';
  if (source.type === 'settings' && canvas.links.some((link) => link.to === to && byId.get(link.from)?.type === 'settings')) return '每个生成节点只接受一个参数节点。';
  if (canvas.links.filter((link) => link.to === to).length >= 24) return '生成节点最多接入 24 个输入。';
  const visited = new Set();
  const pending = [to];
  while (pending.length) {
    const id = pending.pop();
    if (id === from) return '此连接会形成循环。';
    if (visited.has(id)) continue;
    visited.add(id);
    for (const link of canvas.links) if (link.from === id) pending.push(link.to);
  }
  return '';
}

export function connectNodes(canvas, from, to) {
  const error = connectionError(canvas, from, to);
  if (error) return error;
  graphEdit(canvas, { links: canvas.links }, { links: [...canvas.links, { from, to }] });
  return '';
}

export function disconnectNodes(canvas, from, to) {
  const links = canvas.links.filter((link) => link.from !== from || link.to !== to);
  if (links.length === canvas.links.length) return false;
  graphEdit(canvas, { links: canvas.links }, { links });
  return true;
}

export function incomingNodes(canvas, id) {
  const byId = new Map(canvas.items.map((item) => [item.id, item]));
  return canvas.links.flatMap(({ from, to }) => to === id && byId.has(from) ? [byId.get(from)] : []);
}

export function displayNode(item) {
  const version = item.versions?.find((entry) => entry.assetId === item.assetId);
  return version ? { ...item, ...version } : item;
}

export function resolveGenerator(canvas, item) {
  const inputs = incomingNodes(canvas, item.id);
  const references = [];
  const texts = [];
  let settings;
  for (const input of inputs) {
    if (input.type === 'text') texts.push(input.prompt);
    else if (input.type === 'settings') settings = input;
    else {
      if (!input.assetId) throw new Error(`请先生成「${input.label || '上游节点'}」的图片。`);
      references.push(input);
    }
  }
  const referenceAssetIds = [...new Set(references.map((input) => input.assetId))];
  if (referenceAssetIds.length > MAX_REFERENCES) throw new Error(`最多使用 ${MAX_REFERENCES} 张不同的参考图。`);
  const prompt = [...texts, item.prompt].filter((value) => value?.trim()).join('\n\n').replace(/(^|\s)@(\d+)\b/g, (full, space, index) => {
    const assetId = references[Number(index) - 1]?.assetId;
    if (!assetId) throw new Error(`找不到参考图 @${index}。请检查当前节点的输入连线。`);
    return `${space}参考图 ${referenceAssetIds.indexOf(assetId) + 1}`;
  });
  if (prompt.length > 32000) throw new Error('合并后的提示词超过 32000 字。');
  return { prompt, negativePrompt: item.negativePrompt || '', referenceAssetIds, settings };
}

export function nodeHeight(item) {
  if (item.type === 'text' || item.type === 'settings') return 142;
  if (item.type === 'generator') return item.assetId ? 356 : 196;
  return 340;
}

export function nodeBounds(items) {
  if (!items.length) return null;
  return items.reduce((bounds, item) => ({
    left: Math.min(bounds.left, item.x), top: Math.min(bounds.top, item.y),
    right: Math.max(bounds.right, item.x + NODE_WIDTH), bottom: Math.max(bounds.bottom, item.y + nodeHeight(item)),
  }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
}

export function layoutNodes(canvas) {
  const incoming = new Map(canvas.items.map(({ id }) => [id, 0]));
  const outgoing = new Map();
  const ranks = new Map();
  for (const { from, to } of canvas.links) {
    incoming.set(to, incoming.get(to) + 1);
    if (!outgoing.has(from)) outgoing.set(from, []);
    outgoing.get(from).push(to);
  }
  const queue = canvas.items.map(({ id }) => id).filter((id) => !incoming.get(id));
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index];
    for (const to of outgoing.get(id) || []) {
      ranks.set(to, Math.max(ranks.get(to) || 0, (ranks.get(id) || 0) + 1));
      incoming.set(to, incoming.get(to) - 1);
      if (!incoming.get(to)) queue.push(to);
    }
  }
  const rows = new Map();
  const updates = new Map();
  const columns = Math.max(1, Math.ceil(Math.sqrt(canvas.items.length)));
  const hasLinks = canvas.links.length > 0;
  canvas.items.forEach((item, index) => {
    const col = hasLinks ? ranks.get(item.id) || 0 : index % columns;
    const y = rows.get(col) || 40;
    updates.set(item.id, { x: 40 + 350 * col, y });
    rows.set(col, y + nodeHeight(item) + 44);
  });
  return updateNodes(canvas, updates);
}

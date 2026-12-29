const MAX_NODE_EDITS = 100;

function finite(value, fallback = 0) {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeItem(item) {
  if (!item || typeof item.id !== 'string' || typeof item.assetId !== 'string' || typeof item.prompt !== 'string') return null;
  const { id, assetId, prompt } = item;
  const normalized = { id, assetId, prompt, x: finite(item.x), y: finite(item.y) };
  for (const field of ['negativePrompt', 'parentItemId', 'referenceAssetId', 'apiId', 'apiName', 'model', 'createdAt']) {
    if (typeof item[field] === 'string') normalized[field] = item[field];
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
  return {
    id, name, items,
    viewport: {
      x: finite(data?.viewport?.x),
      y: finite(data?.viewport?.y),
      scale: Math.min(2.2, Math.max(0.25, finite(data?.viewport?.scale, 1))),
    },
    undo: [],
    redo: [],
  };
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
    canvases: canvases.map(({ id, name, items, viewport }) => ({ id, name, items, viewport })),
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
  const [item] = canvas.items.splice(index, 1);
  recordEdit(canvas, { type: 'remove', index, item });
  return true;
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
  if (edit.type === 'move') {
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

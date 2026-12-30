import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCanvas,
  connectNodes,
  connectionError,
  disconnectNodes,
  findCanvas,
  insertGraph,
  insertNode,
  layoutNodes,
  loadCanvases,
  recordNodeMove,
  removeNode,
  removeNodes,
  resolveGenerator,
  replayNodeEdit,
  serializeCanvases,
} from '../src/canvas-workspace.js';

function node(id, extra = {}) {
  return { id, assetId: `asset-${id}`, prompt: `提示词 ${id}`, x: 10, y: 20, ...extra };
}

test('migrates the legacy canvas with its nodes, links and viewport', () => {
  const viewport = { x: -120, y: 35, scale: 1.5 };
  const old = { items: [node('a'), node('b', { parentItemId: 'a', referenceAssetId: 'asset-a' })], viewport };
  const workspace = loadCanvases(old);
  const canvas = findCanvas(workspace);
  assert.equal(workspace.canvases.length, 1);
  assert.equal(canvas.name, '画布 1');
  assert.deepEqual(canvas.viewport, viewport);
  assert.equal(canvas.items[1].prompt, '提示词 b');
  assert.equal(canvas.items[1].parentItemId, 'a');
  assert.equal(canvas.items[1].referenceAssetId, 'asset-a');
});

test('stores every canvas and the active selection without saving edit stacks', () => {
  const initial = loadCanvases();
  const first = findCanvas(initial);
  insertNode(first, node('a'));
  first.viewport = { x: 31, y: -12, scale: 0.8 };
  const second = createCanvas('b', '画布 2');
  insertNode(second, node('b'));
  initial.canvases.push(second);
  initial.activeCanvasId = second.id;

  const reloaded = loadCanvases(JSON.parse(JSON.stringify(serializeCanvases(initial))));
  assert.equal(findCanvas(reloaded).id, second.id);
  assert.equal(findCanvas(reloaded).items[0].assetId, 'asset-b');
  assert.equal(findCanvas(reloaded, first.id).items[0].assetId, 'asset-a');
  assert.deepEqual(findCanvas(reloaded, first.id).viewport, first.viewport);
  assert.deepEqual(findCanvas(reloaded, second.id).viewport, { x: 0, y: 0, scale: 1 });
  assert.deepEqual(findCanvas(reloaded).undo, []);
  assert.deepEqual(findCanvas(reloaded, first.id).undo, []);
});

test('undoes and redoes additions, moves and removals while keeping node links and order', () => {
  const canvas = createCanvas('first', '画布 1', { items: [node('a'), node('b', { parentItemId: 'a' })] });
  const added = node('c');
  assert.equal(insertNode(canvas, added), true);
  Object.assign(added, { x: 54, y: 77 });
  assert.equal(recordNodeMove(canvas, 'c', { x: 10, y: 20 }), true);
  assert.equal(removeNode(canvas, 'a'), true);
  assert.deepEqual(canvas.items.map(({ id }) => id), ['b', 'c']);

  assert.equal(replayNodeEdit(canvas, 'undo'), true);
  assert.equal(canvas.items[1].parentItemId, canvas.items[0].id);
  replayNodeEdit(canvas, 'undo');
  assert.deepEqual([added.x, added.y], [10, 20]);
  replayNodeEdit(canvas, 'undo');
  assert.deepEqual(canvas.items.map(({ id }) => id), ['a', 'b']);
  assert.equal(replayNodeEdit(canvas, 'undo'), false);

  replayNodeEdit(canvas, 'redo');
  replayNodeEdit(canvas, 'redo');
  replayNodeEdit(canvas, 'redo');
  assert.deepEqual(canvas.items.map(({ id }) => id), ['b', 'c']);
  assert.deepEqual([added.x, added.y], [54, 77]);
  assert.equal(replayNodeEdit(canvas, 'redo'), false);
});

test('keeps pending results and undo and redo isolated when switching canvases', () => {
  const workspace = loadCanvases();
  const first = findCanvas(workspace);
  const job = { canvasId: first.id };
  const second = createCanvas('second', '画布 2');
  workspace.canvases.push(second);
  workspace.activeCanvasId = second.id;

  insertNode(second, node('b'));
  replayNodeEdit(second, 'undo');
  insertNode(findCanvas(workspace, job.canvasId), node('a'));
  assert.deepEqual(second.items, []);
  assert.equal(replayNodeEdit(second, 'redo'), true);
  assert.equal(replayNodeEdit(first, 'undo'), true);
  assert.deepEqual(second.items.map(({ id }) => id), ['b']);
  assert.deepEqual(first.items, []);
});

test('a new edit invalidates redo but a click without a move does not', () => {
  const canvas = createCanvas('first', '画布 1', { items: [node('a')] });
  insertNode(canvas, node('b'));
  replayNodeEdit(canvas, 'undo');
  assert.equal(recordNodeMove(canvas, 'a', { x: 10, y: 20 }), false);
  assert.equal(canvas.redo.length, 1);
  removeNode(canvas, 'a');
  assert.equal(canvas.redo.length, 0);
});

test('keeps undo available for the most recent 100 node operations', () => {
  const canvas = createCanvas('first', '画布 1');
  for (let i = 0; i < 101; i += 1) insertNode(canvas, node(`node-${i}`));
  assert.equal(canvas.undo.length, 100);
  for (let i = 0; i < 100; i += 1) replayNodeEdit(canvas, 'undo');
  assert.deepEqual(canvas.items.map(({ id }) => id), ['node-0']);
  assert.equal(replayNodeEdit(canvas, 'undo'), false);
});

test('ignores duplicated or invalid canvases and falls back to a valid active canvas', () => {
  const workspace = loadCanvases({ activeCanvasId: 'missing', canvases: [
    null, { id: 'first', items: [node('a'), node('a'), { id: 'invalid' }], viewport: { scale: 200 } }, { id: 'first' },
  ] });
  assert.equal(workspace.canvases.length, 1);
  assert.equal(workspace.activeCanvasId, 'first');
  assert.equal(workspace.canvases[0].items.length, 1);
  assert.equal(workspace.canvases[0].viewport.scale, 2.2);
});

test('validates typed connections and resolves text, settings and image inputs', () => {
  const canvas = createCanvas('first', '画布 1');
  const text = { id: 'text', type: 'text', prompt: '一个红色斗篷女孩', x: 0, y: 0 };
  const image = node('image');
  const settings = { id: 'settings', type: 'settings', model: 'image-model', size: '1536x1024', quality: 'hd', count: 2, x: 0, y: 300 };
  const generator = { id: 'generator', type: 'generator', prompt: '站在森林里', x: 400, y: 0 };
  insertGraph(canvas, [text, image, settings, generator]);
  assert.equal(connectNodes(canvas, text.id, generator.id), '');
  assert.equal(connectNodes(canvas, image.id, generator.id), '');
  assert.equal(connectNodes(canvas, settings.id, generator.id), '');
  assert.match(connectionError(canvas, generator.id, text.id), /生成节点/);
  assert.match(connectionError(canvas, generator.id, generator.id), /自身/);
  const resolved = resolveGenerator(canvas, generator);
  assert.equal(resolved.prompt, '一个红色斗篷女孩\n\n站在森林里');
  assert.deepEqual(resolved.referenceAssetIds, ['asset-image']);
  assert.equal(resolved.settings.model, 'image-model');
  assert.equal(disconnectNodes(canvas, image.id, generator.id), true);
  assert.deepEqual(resolveGenerator(canvas, generator).referenceAssetIds, []);
});

test('removing a group of nodes also removes dangling links and is undoable', () => {
  const canvas = createCanvas('first', '画布 1');
  const a = node('a');
  const b = { id: 'b', type: 'generator', prompt: '生成', x: 300, y: 0 };
  const c = { id: 'c', type: 'generator', prompt: '第二个生成', x: 300, y: 400 };
  insertGraph(canvas, [a, b, c], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }]);
  assert.equal(removeNodes(canvas, new Set(['a', 'b'])), true);
  assert.deepEqual(canvas.items.map(({ id }) => id), ['c']);
  assert.deepEqual(canvas.links, []);
  assert.equal(replayNodeEdit(canvas, 'undo'), true);
  assert.deepEqual(canvas.items.map(({ id }) => id), ['a', 'b', 'c']);
  assert.equal(canvas.links.length, 2);
});

test('automatic layout places linked nodes in increasing topological columns', () => {
  const canvas = createCanvas('first', '画布 1');
  insertGraph(canvas, [node('a'), { id: 'b', type: 'generator', prompt: 'b', x: 100, y: 500 }, { id: 'c', type: 'generator', prompt: 'c', x: 100, y: 900 }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }]);
  assert.equal(layoutNodes(canvas), true);
  assert.ok(canvas.items.find(({ id }) => id === 'a').x < canvas.items.find(({ id }) => id === 'b').x);
  assert.ok(canvas.items.find(({ id }) => id === 'b').x < canvas.items.find(({ id }) => id === 'c').x);
  assert.equal(canvas.undo.length, 2);
});

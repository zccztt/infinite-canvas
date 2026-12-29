import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCanvas,
  findCanvas,
  insertNode,
  loadCanvases,
  recordNodeMove,
  removeNode,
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

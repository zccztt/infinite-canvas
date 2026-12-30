import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiBaseCandidates,
  chooseApiForJob,
  normalizeBaseUrl,
  normalizeImageResults,
  parseModelList,
  safeErrorMessage,
} from '../src/core.js';
import { configureProvider, generateWithProvider, removeProvider } from '../server/api-providers.mjs';

test('normalizes a root API address and discovers common OpenAI path candidates', () => {
  assert.equal(normalizeBaseUrl('https://images.example.test/v1/'), 'https://images.example.test');
  assert.deepEqual(apiBaseCandidates('https://images.example.test'), [
    'https://images.example.test/v1',
    'https://images.example.test/openai/v1',
    'https://images.example.test/api/v1',
    'https://images.example.test',
  ]);
});

test('rejects credentials and query parameters in API root addresses', () => {
  assert.throws(() => normalizeBaseUrl('https://user:pass@images.example.test'), /用户名或密码/);
  assert.throws(() => normalizeBaseUrl('https://images.example.test?key=value'), /查询参数/);
});

test('parses common model list response shapes and removes duplicates', () => {
  assert.deepEqual(parseModelList({ data: [{ id: 'image-model' }, { id: 'image-model' }, { name: 'other' }] }), [
    { id: 'image-model', label: 'image-model' },
    { id: 'other', label: 'other' },
  ]);
});

test('normalizes Base64 and URL image response variants', () => {
  assert.deepEqual(normalizeImageResults({ output: { images: [{ base64: 'YWJj', mime_type: 'image/webp' }] } }), [
    { base64: 'YWJj', mimeType: 'image/webp' },
  ]);
  assert.deepEqual(normalizeImageResults({ result: { data: [{ url: 'https://images.example.test/result.png' }] } }), [
    { url: 'https://images.example.test/result.png', mimeType: 'image/png' },
  ]);
});

test('schedules a full preferred API onto another available API', () => {
  const apis = [
    { id: 'api-a', enabled: true, selectedModel: 'model-a', concurrency: 1 },
    { id: 'api-b', enabled: true, selectedModel: 'model-b', concurrency: 2 },
  ];
  const selected = chooseApiForJob({ apiIds: ['api-a', 'api-b'], preferredApiId: 'api-a' }, apis, new Map([['api-a', 1]]));
  assert.equal(selected.id, 'api-b');
});

test('leaves a job queued when every selected API is at its limit', () => {
  const apis = [{ id: 'api-a', enabled: true, selectedModel: 'model-a', concurrency: 1 }];
  const selected = chooseApiForJob({ apiIds: ['api-a'], preferredApiId: 'api-a' }, apis, new Map([['api-a', 1]]));
  assert.equal(selected, null);
});

test('uses observed provider latency when choosing between equally available APIs', () => {
  const apis = [
    { id: 'slow-api', enabled: true, selectedModel: 'model-a', concurrency: 2, metrics: { completed: 2, failed: 0, avgDurationMs: 90000 } },
    { id: 'fast-api', enabled: true, selectedModel: 'model-b', concurrency: 2, metrics: { completed: 2, failed: 0, avgDurationMs: 8000 } },
  ];
  const selected = chooseApiForJob({ apiIds: ['slow-api', 'fast-api'], preferredApiId: 'slow-api' }, apis, new Map());
  assert.equal(selected.id, 'fast-api');
});

test('redacts credentials from errors', () => {
  assert.equal(safeErrorMessage(new Error('bad credential secret-value'), 'secret-value'), 'bad credential [已隐藏]');
});

test('server-side provider slots enforce each provider concurrency limit', async () => {
  const previousFetch = globalThis.fetch;
  let active = 0;
  let maximum = 0;
  globalThis.fetch = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return new Response(JSON.stringify({ data: [{ b64_json: 'YWJj' }] }), { headers: { 'Content-Type': 'application/json' } });
  };

  try {
    configureProvider({ id: 'test-provider-limit', name: 'Test', baseUrl: 'https://images.example.test', adapter: 'openai', enabled: true, concurrency: 1 });
    await Promise.all([1, 2, 3].map(() => generateWithProvider({ apiId: 'test-provider-limit', model: 'test-model', prompt: 'synthetic test' }, new AbortController().signal)));
    assert.equal(maximum, 1);
  } finally {
    globalThis.fetch = previousFetch;
    removeProvider('test-provider-limit');
  }
});

test('sends the fast quality mode to OpenAI-compatible image APIs', async () => {
  const previousFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ data: [{ b64_json: 'YWJj' }] }), { headers: { 'Content-Type': 'application/json' } });
  };

  try {
    configureProvider({ id: 'test-provider-quality', name: 'Test', baseUrl: 'https://images.example.test', adapter: 'openai', enabled: true, concurrency: 1 });
    await generateWithProvider({ apiId: 'test-provider-quality', model: 'test-model', prompt: 'synthetic test', quality: 'fast' }, new AbortController().signal);
    assert.equal(requestBody.quality, 'low');
  } finally {
    globalThis.fetch = previousFetch;
    removeProvider('test-provider-quality');
  }
});

test('sends reference images through the OpenAI-compatible edits endpoint', async () => {
  const previousFetch = globalThis.fetch;
  let requestUrl;
  let requestBody;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ data: [{ b64_json: 'YWJj' }] }), { headers: { 'Content-Type': 'application/json' } });
  };

  try {
    configureProvider({ id: 'test-provider-reference', name: 'Test', baseUrl: 'https://images.example.test', adapter: 'openai', enabled: true, concurrency: 1 });
    await generateWithProvider({
      apiId: 'test-provider-reference',
      model: 'test-model',
      prompt: 'synthetic reference test',
      referenceImage: 'data:image/png;base64,YWJj',
    }, new AbortController().signal);
    assert.equal(requestUrl, 'https://images.example.test/v1/images/edits');
    assert.deepEqual(requestBody.images, [{ image_url: 'data:image/png;base64,YWJj' }]);
  } finally {
    globalThis.fetch = previousFetch;
    removeProvider('test-provider-reference');
  }
});

test('sends multiple reference images to OpenAI-compatible edits endpoints', async () => {
  const previousFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ data: [{ b64_json: 'YWJj' }] }), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    configureProvider({ id: 'test-multi-reference', name: 'Test', baseUrl: 'https://images.example.test', adapter: 'openai', enabled: true, concurrency: 1 });
    await generateWithProvider({ apiId: 'test-multi-reference', model: 'image-model', prompt: 'combine', referenceImages: [
      'data:image/png;base64,YWJj', 'data:image/jpeg;base64,YWJj',
    ] }, new AbortController().signal);
    assert.equal(requestBody.images.length, 2);
    assert.match(requestBody.images[0].image_url, /^data:image\/png/);
    assert.match(requestBody.images[1].image_url, /^data:image\/jpeg/);
  } finally {
    removeProvider('test-multi-reference');
    globalThis.fetch = previousFetch;
  }
});

test('sends reference images as image input to Gemini interactions', async () => {
  const previousFetch = globalThis.fetch;
  let requestUrl;
  let requestBody;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ output_image: { data: 'YWJj', mime_type: 'image/png' } }), { headers: { 'Content-Type': 'application/json' } });
  };

  try {
    configureProvider({ id: 'test-provider-gemini-reference', name: 'Test', baseUrl: 'https://images.example.test', adapter: 'gemini', enabled: true, concurrency: 1 }, 'synthetic-test-value');
    await generateWithProvider({
      apiId: 'test-provider-gemini-reference',
      model: 'test-image-model',
      prompt: 'synthetic reference test',
      referenceImage: 'data:image/webp;base64,YWJj',
    }, new AbortController().signal);
    assert.equal(requestUrl, 'https://images.example.test/v1beta/interactions');
    assert.deepEqual(requestBody.input[1], { type: 'image', data: 'YWJj', mime_type: 'image/webp' });
  } finally {
    globalThis.fetch = previousFetch;
    removeProvider('test-provider-gemini-reference');
  }
});

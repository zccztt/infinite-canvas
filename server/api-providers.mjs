import {
  apiBaseCandidates,
  normalizeBaseUrl,
  normalizeImageResults,
  parseModelList,
  safeErrorMessage,
} from '../src/core.js';

const providers = new Map();
const providerCredentials = new Map();
const activeRequests = new Map();
const waiters = new Map();

function safeProvider(input) {
  if (!input || typeof input !== 'object' || typeof input.id !== 'string' || !input.id) throw new Error('API 服务信息无效。');
  const adapter = input.adapter === 'gemini' ? 'gemini' : input.adapter === 'openai' ? 'openai' : null;
  if (!adapter) throw new Error('不支持该 API 调用格式。');
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  return {
    id: input.id.slice(0, 100),
    name: String(input.name || 'API 服务').slice(0, 48),
    baseUrl,
    adapter,
    enabled: input.enabled !== false,
    concurrency: Math.min(8, Math.max(1, Number(input.concurrency) || 1)),
    routePrefix: safeRoutePrefix(baseUrl, input.routePrefix, adapter),
  };
}

function safeRoutePrefix(baseUrl, routePrefix, adapter) {
  if (!['openai', 'gemini'].includes(adapter) || typeof routePrefix !== 'string') return null;
  try {
    const base = new URL(baseUrl);
    const candidate = new URL(routePrefix);
    const basePath = base.pathname.replace(/\/$/, '');
    if (candidate.origin !== base.origin || (basePath && !candidate.pathname.startsWith(basePath))) return null;
    return candidate.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function getProvider(id) {
  const provider = providers.get(id);
  if (!provider) throw new Error('API 服务不存在，请刷新页面后重试。');
  return provider;
}

function authorization(provider, credential) {
  return provider.adapter === 'gemini'
    ? (credential ? { 'x-goog-api-key': credential } : {})
    : (credential ? { Authorization: `Bearer ${credential}` } : {});
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function responseError(response, credential) {
  let message = `上游服务返回 HTTP ${response.status}`;
  try {
    const body = (await response.text()).slice(0, 4000);
    if (body) {
      try {
        const payload = JSON.parse(body);
        message = payload?.error?.message ?? payload?.message ?? payload?.errors?.join?.('，') ?? message;
      } catch {
        message = body;
      }
    }
  } catch {
    // Preserve the HTTP status when an upstream error body cannot be read.
  }
  throw new Error(safeErrorMessage(message, credential));
}

async function listOpenAiModels(provider, credential) {
  let lastError = new Error('没有找到可用的模型列表接口。');
  for (const base of apiBaseCandidates(provider.baseUrl)) {
    try {
      const response = await fetch(`${base}/models`, {
        headers: authorization(provider, credential),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      if (!response.ok) await responseError(response, credential);
      const models = parseModelList(await response.json());
      if (!models.length) throw new Error('模型接口返回成功，但没有识别到模型列表。');
      provider.routePrefix = base;
      return { models, routePrefix: base };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(safeErrorMessage(lastError, credential));
}

async function listGeminiModels(provider, credential) {
  if (!credential) throw new Error('该服务需要 API 凭据，请编辑服务并填写凭据。');
  const root = normalizeBaseUrl(provider.baseUrl);
  const candidates = [...new Set([`${root}/v1beta`, `${root}/api/v1beta`, root])];
  let lastError = new Error('没有找到可用的模型列表接口。');
  for (const base of candidates) {
    try {
      const response = await fetch(`${base}/models`, {
        headers: authorization(provider, credential),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      if (!response.ok) await responseError(response, credential);
      const payload = await response.json();
      const rawModels = payload?.models ?? payload?.data ?? [];
      const models = (Array.isArray(rawModels) ? rawModels : []).map((model) => {
        const id = String(model?.baseModelId || model?.id || model?.name || '').replace(/^models\//, '');
        return id ? { id, label: String(model?.displayName || model?.display_name || id) } : null;
      }).filter(Boolean);
      const imageModels = models.filter((model) => /image|banana|imagen/i.test(`${model.id} ${model.label}`));
      const result = imageModels.length ? imageModels : models;
      if (!result.length) throw new Error('模型接口返回成功，但没有识别到模型列表。');
      provider.routePrefix = base;
      return { models: result, routePrefix: base };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(safeErrorMessage(lastError, credential));
}

async function listModels(provider) {
  const credential = providerCredentials.get(provider.id) || '';
  return provider.adapter === 'gemini'
    ? listGeminiModels(provider, credential)
    : listOpenAiModels(provider, credential);
}

function normalizeQuality(value) {
  return ['fast', 'standard', 'hd'].includes(value) ? value : 'standard';
}

function normalizeReferenceImage(value) {
  if (!value) return null;
  if (typeof value !== 'string' || value.length > 18_000_000) throw new Error('参考图片太大或格式无效。');
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new Error('参考图片仅支持 PNG、JPEG 或 WebP 格式。');
  return { dataUrl: value, mimeType: match[1], data: match[2] };
}

async function generateOpenAi(provider, model, prompt, negativePrompt, size, quality, signal, credential, referenceImages) {
  const root = provider.routePrefix || `${provider.baseUrl}/v1`;
  const finalPrompt = negativePrompt ? `${prompt}\n\nAvoid: ${negativePrompt}` : prompt;
  const body = { model, prompt: finalPrompt, n: 1, size: size || '1024x1024' };
  if (referenceImages.length) body.images = referenceImages.map(({ dataUrl }) => ({ image_url: dataUrl }));
  const endpoint = referenceImages.length ? 'edits' : 'generations';
  const qualityMap = /dall[-_ ]?e[-_ ]?3/i.test(model)
    ? { fast: 'standard', standard: null, hd: 'hd' }
    : { fast: 'low', standard: 'medium', hd: 'high' };
  // The standard mode uses the API's medium quality when supported. A single
  // compatibility retry below keeps older gateways on their legacy defaults.
  const normalizedQuality = normalizeQuality(quality);
  if (qualityMap[normalizedQuality]) body.quality = qualityMap[normalizedQuality];
  const requestOptions = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authorization(provider, credential) },
    signal: requestSignal(signal, 180000),
    redirect: 'error',
  };
  let response = await fetch(`${root}/images/${endpoint}`, { ...requestOptions, body: JSON.stringify(body) });
  if (!response.ok && body.quality && [400, 422].includes(response.status)) {
    // Some older compatible gateways reject the optional quality field. Retry
    // once with the legacy request shape instead of failing the whole job.
    await response.arrayBuffer().catch(() => {});
    delete body.quality;
    response = await fetch(`${root}/images/${endpoint}`, { ...requestOptions, body: JSON.stringify(body) });
  }
  if (!response.ok) await responseError(response, credential);
  const images = normalizeImageResults(await response.json());
  if (!images.length) throw new Error('生图接口返回成功，但没有识别到图片数据。');
  return resolveImages(images, signal);
}

async function generateGemini(provider, model, prompt, negativePrompt, size, quality, signal, credential, referenceImages) {
  if (!credential) throw new Error('该服务需要 API 凭据，请编辑服务并填写凭据。');
  const ratio = size === '1536x1024' ? '3:2 landscape' : size === '1024x1536' ? '2:3 portrait' : '1:1 square';
  const finalPrompt = [prompt, negativePrompt ? `Avoid these elements: ${negativePrompt}` : '', `Use a ${ratio} composition.`].filter(Boolean).join('\n\n');
  quality = normalizeQuality(quality);
  const aspectRatio = size === '1536x1024' ? '3:2' : size === '1024x1536' ? '2:3' : '1:1';
  const imageSize = quality === 'hd' ? '2K' : '1K';
  const input = [{ type: 'text', text: finalPrompt }];
  input.push(...referenceImages.map(({ data, mimeType }) => ({ type: 'image', data, mime_type: mimeType })));
  const response = await fetch(`${provider.routePrefix || `${normalizeBaseUrl(provider.baseUrl)}/v1beta`}/interactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authorization(provider, credential), 'Api-Revision': '2026-05-20' },
    body: JSON.stringify({
      model,
       input,
      response_format: { type: 'image', aspect_ratio: aspectRatio, image_size: imageSize },
    }),
    signal: requestSignal(signal, 180000),
    redirect: 'error',
  });
  if (!response.ok) await responseError(response, credential);
  const payload = await response.json();
  const image = payload?.output_image ?? payload?.interaction?.output_image;
  if (typeof image?.data !== 'string') throw new Error('生图接口返回成功，但没有识别到图片数据。');
  return [{ base64: image.data, mimeType: image.mime_type || 'image/png' }];
}

async function resolveImages(images, signal) {
  return Promise.all(images.map(async (image) => {
    if (image.base64) {
      return { base64: image.base64, mimeType: image.mimeType || 'image/png' };
    }
    if (!image.url) return null;
    let url;
    try {
      url = new URL(image.url);
    } catch {
      return null;
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('API 返回了带访问参数的图片地址。请改用 Base64 图片响应格式。');
    }
    const response = await fetch(url, { signal: requestSignal(signal, 30000), redirect: 'error', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error('API 返回的图片地址无法读取。');
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) throw new Error('API 返回的图片地址不是图片内容。');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 50 * 1024 * 1024) throw new Error('生成图片超过 50 MB，已停止保存。');
    return { base64: bytes.toString('base64'), mimeType: contentType.split(';')[0] };
  })).then((images) => images.filter(Boolean));
}

function releaseProviderSlot(providerId) {
  const active = Math.max(0, (activeRequests.get(providerId) || 1) - 1);
  activeRequests.set(providerId, active);
  const queue = waiters.get(providerId) || [];
  const provider = providers.get(providerId);
  while (provider && activeRequests.get(providerId) < provider.concurrency && queue.length) {
    const waiter = queue.shift();
    if (waiter.signal.aborted) continue;
    activeRequests.set(providerId, (activeRequests.get(providerId) || 0) + 1);
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(() => releaseProviderSlot(providerId));
  }
  if (!queue.length) waiters.delete(providerId);
}

function acquireProviderSlot(provider, signal) {
  if (signal.aborted) return Promise.reject(new DOMException('任务已取消。', 'AbortError'));
  if ((activeRequests.get(provider.id) || 0) < provider.concurrency) {
    activeRequests.set(provider.id, (activeRequests.get(provider.id) || 0) + 1);
    return Promise.resolve(() => releaseProviderSlot(provider.id));
  }
  return new Promise((resolve, reject) => {
    const queue = waiters.get(provider.id) || [];
    const waiter = { resolve, reject, signal, onAbort: null };
    waiter.onAbort = () => {
      const current = waiters.get(provider.id) || [];
      const index = current.indexOf(waiter);
      if (index >= 0) current.splice(index, 1);
      reject(new DOMException('任务已取消。', 'AbortError'));
    };
    waiters.set(provider.id, queue);
    queue.push(waiter);
    signal.addEventListener('abort', waiter.onAbort, { once: true });
  });
}

export async function syncProviders(inputs) {
  if (!Array.isArray(inputs)) throw new Error('API 服务列表无效。');
  const next = inputs.slice(0, 100).map(safeProvider);
  const ids = new Set(next.map((provider) => provider.id));
  for (const id of providers.keys()) {
    if (!ids.has(id)) {
      providers.delete(id);
      providerCredentials.delete(id);
      activeRequests.delete(id);
      waiters.delete(id);
    }
  }
  for (const provider of next) {
    const previous = providers.get(provider.id);
    if (previous && (previous.baseUrl !== provider.baseUrl || previous.adapter !== provider.adapter)) providerCredentials.delete(provider.id);
    providers.set(provider.id, { ...previous, ...provider });
  }
  return providerStatus();
}

export function providerStatus() {
  return [...providers.values()].map((provider) => ({ id: provider.id, credentialSet: providerCredentials.has(provider.id) }));
}

export function configureProvider(input, credential) {
  const provider = safeProvider(input);
  const previous = providers.get(provider.id);
  if (previous && (previous.baseUrl !== provider.baseUrl || previous.adapter !== provider.adapter)) providerCredentials.delete(provider.id);
  providers.set(provider.id, { ...previous, ...provider });
  if (typeof credential === 'string' && credential) providerCredentials.set(provider.id, credential);
  return { id: provider.id, credentialSet: providerCredentials.has(provider.id) };
}

export function removeProvider(id) {
  providers.delete(id);
  providerCredentials.delete(id);
  activeRequests.delete(id);
  waiters.delete(id);
}

export async function getProviderModels(id) {
  const provider = getProvider(id);
  if (!provider.enabled) throw new Error('该 API 已禁用。');
  return listModels(provider);
}

export async function generateWithProvider(input, signal) {
  const provider = getProvider(input.apiId);
  if (!provider.enabled) throw new Error('该 API 已禁用。');
  const model = String(input.model || '').slice(0, 180);
  const prompt = String(input.prompt || '').slice(0, 32000);
  const negativePrompt = String(input.negativePrompt || '').slice(0, 4000);
  const supplied = input.referenceImages ?? (input.referenceImage ? [input.referenceImage] : []);
  if (!Array.isArray(supplied) || supplied.length > 8) throw new Error('最多支持 8 张参考图。');
  const referenceImages = supplied.map(normalizeReferenceImage).filter(Boolean);
  if (referenceImages.reduce((sum, image) => sum + image.dataUrl.length, 0) > 20_000_000) throw new Error('参考图总大小超限，请缩小图片后重试。');
  if (!model || !prompt.trim()) throw new Error('模型和提示词不能为空。');
  const release = await acquireProviderSlot(provider, signal);
  try {
    const credential = providerCredentials.get(provider.id) || '';
    return provider.adapter === 'gemini'
      ? await generateGemini(provider, model, prompt, negativePrompt, input.size, input.quality, signal, credential, referenceImages)
      : await generateOpenAi(provider, model, prompt, negativePrompt, input.size, input.quality, signal, credential, referenceImages);
  } finally {
    release();
  }
}

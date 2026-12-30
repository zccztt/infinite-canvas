async function postLocal(path, payload, signal) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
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

export async function listModels(api) {
  return postLocal('/api/providers/models', { id: api.id });
}

export async function generateImage(api, job) {
  const result = await postLocal('/api/providers/generate', {
    apiId: api.id,
    model: api.selectedModel,
    prompt: job.prompt,
    negativePrompt: job.negativePrompt || '',
    size: job.size || '1024x1024',
    quality: job.quality || 'standard',
    referenceImages: job.referenceImages || [],
  }, job.signal);
  if (!Array.isArray(result.images) || !result.images.length) throw new Error('本地服务没有收到图片结果。');
  return result.images;
}

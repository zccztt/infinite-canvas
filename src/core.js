export function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('请填写 API 根地址。');

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('API 地址格式无效，请填写完整的 http:// 或 https:// 地址。');
  }

  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API 地址必须使用 HTTP 或 HTTPS。');
  if (url.username || url.password) throw new Error('请勿将用户名或密码写入 API 地址。');
  if (url.search || url.hash) throw new Error('API 根地址不能包含查询参数或片段。');

  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(?:v\d+(?:beta\d*)?|openai\/v\d+(?:beta\d*)?)$/i, '');
  url.pathname = path;
  return url.toString().replace(/\/$/, '');
}

export function apiBaseCandidates(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
  const paths = [
    `${normalized}/v1`,
    `${normalized}/openai/v1`,
    `${normalized}/api/v1`,
    normalized,
  ];
  return [...new Set(paths)];
}

export function parseModelList(payload) {
  const candidates = Array.isArray(payload)
    ? payload
    : payload?.data ?? payload?.models ?? payload?.result?.data ?? payload?.result?.models ?? payload?.items ?? [];

  if (!Array.isArray(candidates)) return [];
  const models = candidates
    .map((model) => {
      if (typeof model === 'string') return { id: model, label: model };
      const id = model?.id ?? model?.name ?? model?.model;
      if (typeof id !== 'string' || !id.trim()) return null;
      return { id: id.trim(), label: String(model.display_name ?? model.displayName ?? model.name ?? id).replace(/^models\//, '') };
    })
    .filter(Boolean);
  return [...new Map(models.map((model) => [model.id, model])).values()];
}

export function normalizeImageResults(payload) {
  const candidate = Array.isArray(payload)
    ? payload
    : payload?.data ?? payload?.images ?? payload?.output?.images ?? payload?.result?.images ?? payload?.result?.data ?? payload?.output;
  const entries = Array.isArray(candidate) ? candidate : candidate ? [candidate] : [];
  if (!Array.isArray(entries)) return [];

  return entries.map((entry) => {
    if (typeof entry === 'string') return { base64: entry };
    const base64 = entry?.b64_json ?? entry?.base64 ?? entry?.image_base64 ?? entry?.data;
    const url = entry?.url ?? entry?.image_url ?? entry?.imageUrl;
    if (typeof base64 === 'string') return { base64, mimeType: entry.mime_type ?? entry.mimeType ?? 'image/png' };
    if (typeof url === 'string') return { url, mimeType: entry.mime_type ?? entry.mimeType ?? 'image/png' };
    return null;
  }).filter(Boolean);
}

export function chooseApiForJob(job, apis, activeCounts) {
  const eligible = apis.filter((api) =>
    job.apiIds.includes(api.id) && api.enabled && api.selectedModel &&
    (activeCounts.get(api.id) || 0) < Math.max(1, Number(api.concurrency) || 1)
  );
  if (!eligible.length) return null;

  const score = (api) => {
    const concurrency = Math.max(1, Number(api.concurrency) || 1);
    const loadRatio = (activeCounts.get(api.id) || 0) / concurrency;
    const metrics = api.metrics || {};
    const averageDuration = Number(metrics.avgDurationMs);
    const failureCount = Number(metrics.failed) || 0;
    const completedCount = Number(metrics.completed) || 0;
    const failureRate = failureCount / Math.max(1, failureCount + completedCount);
    // Keep load as the primary signal, then prefer providers that have been
    // faster and more reliable in this workspace. Unknown providers remain tied.
    const latencyPenalty = Number.isFinite(averageDuration) ? Math.min(averageDuration / 1000, 120) * 0.12 : 0;
    return loadRatio * 100 + latencyPenalty + failureRate * 30;
  };

  eligible.sort((a, b) => {
    const scoreDelta = score(a) - score(b);
    if (Math.abs(scoreDelta) > 0.001) return scoreDelta;
    if (a.id === job.preferredApiId) return -1;
    if (b.id === job.preferredApiId) return 1;
    return 0;
  });
  return eligible[0];
}

export function safeErrorMessage(error, credential = '') {
  const raw = error instanceof Error ? error.message : String(error || '未知错误');
  const sanitized = credential ? raw.split(credential).join('[已隐藏]') : raw;
  return sanitized.replace(/https?:\/\/[^\s"']+/g, (urlText) => {
    try {
      const url = new URL(urlText);
      url.search = '';
      url.username = '';
      url.password = '';
      return url.toString();
    } catch {
      return '[请求地址]';
    }
  }).slice(0, 360);
}

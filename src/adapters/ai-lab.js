import { redactString } from '../redact.js';
import { probeTcp } from '../utils.js';

const LOCAL_AI_CANDIDATES = [
  { id: 'ollama', name: 'Ollama', port: 11434, modelsPath: '/v1/models', healthPath: '/api/tags' },
  { id: 'lmstudio', name: 'LM Studio', port: 1234, modelsPath: '/v1/models' },
  { id: 'vllm', name: 'vLLM', port: 8000, modelsPath: '/v1/models' },
  { id: 'loomgate', name: 'LoomGate', port: 8787, modelsPath: '/v1/models', healthPath: '/health' },
  { id: 'antigravity', name: 'Antigravity Tools', port: 8045, modelsPath: '/v1/models' },
];

export function buildClientSnippets(baseUrl, model = '<MODEL_ID>') {
  const sanitizeSnippetVal = (v) => String(v || '').split(/[\r\n\0]/)[0].replace(/["`$\\]/g, '');
  const clean = sanitizeSnippetVal(baseUrl).trim().replace(/\/+$/, '');
  model = sanitizeSnippetVal(model) || '<MODEL_ID>';
  const openaiBase = clean.endsWith('/v1') ? clean : `${clean}/v1`;
  const rootBase = clean.replace(/\/v1$/, '');
  return {
    openaiEnv: `export OPENAI_BASE_URL="${openaiBase}"\nexport OPENAI_API_KEY="<YOUR_API_KEY>"`,
    claudeEnv: `export ANTHROPIC_BASE_URL="${rootBase}"\nexport ANTHROPIC_AUTH_TOKEN="<YOUR_API_KEY>"`,
    codexToml: `openai_base_url = "${openaiBase}"\nmodel = "${model}"`,
    geminiEnv: `export GEMINI_API_BASE_URL="${rootBase}"\nexport GEMINI_API_KEY="<YOUR_API_KEY>"`,
    curl: `curl "${openaiBase}/models" -H "Authorization: Bearer <YOUR_API_KEY>"`,
  };
}

export async function discoverLocalAiEndpoints() {
  const results = await Promise.all(
    LOCAL_AI_CANDIDATES.map(async (c) => {
      const tcp = await probeTcp('127.0.0.1', c.port, 500);
      return {
        ...c,
        running: tcp.ok,
        latencyMs: tcp.ok ? tcp.latencyMs : null,
        baseUrl: `http://127.0.0.1:${c.port}/v1`,
      };
    })
  );
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    endpoints: results,
    runningCount: results.filter((r) => r.running).length,
  };
}

export async function probeAiEndpoint({ baseUrl, apiKey = '' } = {}) {
  let cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!cleanBase) return { ok: false, error: 'baseUrl is required' };
  if (!/^https?:\/\//i.test(cleanBase)) cleanBase = `http://${cleanBase}`;

  const modelsUrl = cleanBase.endsWith('/models')
    ? cleanBase
    : cleanBase.endsWith('/v1')
      ? `${cleanBase}/models`
      : `${cleanBase}/v1/models`;

  const headers = { Accept: 'application/json' };
  if (apiKey && String(apiKey).trim()) {
    headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  }

  const started = Date.now();
  try {
    const resp = await fetch(modelsUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });
    const latencyMs = Date.now() - started;
    const rawText = await resp.text();
    let models = [];
    try {
      const json = JSON.parse(rawText);
      const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
      models = list
        .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || null))
        .filter(Boolean)
        .slice(0, 60);
    } catch {
      // Non-JSON response
    }

    return {
      ok: resp.ok,
      url: modelsUrl,
      status: resp.status,
      latencyMs,
      modelCount: models.length,
      models,
      preview: resp.ok ? null : redactString(rawText.slice(0, 220)),
      snippets: buildClientSnippets(cleanBase, models[0] || '<MODEL_ID>'),
    };
  } catch (err) {
    return {
      ok: false,
      url: modelsUrl,
      status: null,
      latencyMs: Date.now() - started,
      modelCount: 0,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function benchmarkAiEndpoint({ baseUrl, model, apiKey = '', timeoutMs = 12000 } = {}) {
  let cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const cleanModel = String(model ?? '').trim();
  if (!cleanBase) return { ok: false, error: 'baseUrl is required' };
  if (!cleanModel) return { ok: false, error: 'model is required for streaming benchmark' };
  if (!/^https?:\/\//i.test(cleanBase)) cleanBase = `http://${cleanBase}`;

  const chatUrl = cleanBase.endsWith('/chat/completions')
    ? cleanBase
    : cleanBase.endsWith('/v1')
      ? `${cleanBase}/chat/completions`
      : `${cleanBase}/v1/chat/completions`;

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (apiKey && String(apiKey).trim()) {
    headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  }

  const started = Date.now();
  let ttftMs = null;
  let actualModel = cleanModel;
  let chunkCount = 0;
  let outputChars = 0;
  let usageCompletionTokens = null;

  try {
    const resp = await fetch(chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cleanModel,
        stream: true,
        max_tokens: 32,
        temperature: 0,
        messages: [{ role: 'user', content: 'Reply with a short 8-word greeting.' }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        url: chatUrl,
        model: cleanModel,
        status: resp.status,
        totalMs: Date.now() - started,
        error: `HTTP ${resp.status}`,
        preview: redactString(errText.slice(0, 220)),
      };
    }

    const contentType = String(resp.headers.get('content-type') || '');
    if (contentType.includes('application/json')) {
      const json = await resp.json();
      const totalMs = Date.now() - started;
      actualModel = json?.model || cleanModel;
      const content = json?.choices?.[0]?.message?.content || '';
      outputChars = content.length;
      usageCompletionTokens = json?.usage?.completion_tokens ?? null;
      const estTokens = usageCompletionTokens || Math.max(1, Math.round(outputChars / 4));
      return {
        ok: true,
        url: chatUrl,
        streaming: false,
        requestedModel: cleanModel,
        actualModel,
        status: resp.status,
        ttftMs: totalMs,
        totalMs,
        estimatedTokens: estTokens,
        tokensPerSec: Number(((estTokens / Math.max(1, totalMs)) * 1000).toFixed(1)),
      };
    }

    const reader = resp.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    if (reader) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const obj = JSON.parse(dataStr);
            if (obj.model) actualModel = obj.model;
            if (obj.usage?.completion_tokens) usageCompletionTokens = obj.usage.completion_tokens;
            const delta = obj.choices?.[0]?.delta;
            const piece = String(delta?.content || delta?.reasoning_content || '');
            if (piece) {
              if (ttftMs === null) ttftMs = Date.now() - started;
              chunkCount += 1;
              outputChars += piece.length;
            }
          } catch {
            // Ignore malformed SSE frame
          }
        }
      }
    }

    const totalMs = Date.now() - started;
    if (ttftMs === null) ttftMs = totalMs;
    const estTokens = usageCompletionTokens || Math.max(chunkCount, Math.round(outputChars / 4), 1);
    const genMs = Math.max(50, totalMs - ttftMs);
    const tokensPerSec = Number(((estTokens / genMs) * 1000).toFixed(1));

    return {
      ok: true,
      url: chatUrl,
      streaming: true,
      requestedModel: cleanModel,
      actualModel,
      status: resp.status,
      ttftMs,
      totalMs,
      chunkCount,
      estimatedTokens: estTokens,
      tokensPerSec,
    };
  } catch (err) {
    return {
      ok: false,
      url: chatUrl,
      model: cleanModel,
      totalMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Server-only pluggable LLM provider. Every model call in the app goes through
// generateContentWithFallback(); when the console selects a non-Gemini provider, the Gemini-style
// request (contents, systemInstruction, function declarations) is translated to the OpenAI
// chat-completions format and the reply translated back, so agents and tools work unchanged.
import { GoogleGenAI } from '@google/genai';
import { getAppSettings, type AppSettings } from './appSettings';
import { getSecret } from './secretStore';

let geminiOverride: { key: string; client: GoogleGenAI } | null = null;

/** Gemini client using the console-stored API key when one is set, otherwise the default client. */
export function geminiClient(defaultClient: GoogleGenAI): GoogleGenAI {
  const key = getAppSettings().ai.provider === 'gemini' ? getSecret('ai.apiKey') : undefined;
  if (!key) return defaultClient;
  if (geminiOverride?.key !== key) geminiOverride = { key, client: new GoogleGenAI({ apiKey: key }) };
  return geminiOverride.client;
}

export const preferredModel = () => getAppSettings().ai.model || '';
export const usesExternalLlm = () => getAppSettings().ai.provider !== 'gemini';

const lowerTypes = (schema: any): any => {
  if (Array.isArray(schema)) return schema.map(lowerTypes);
  if (!schema || typeof schema !== 'object') return schema;
  const out: any = {};
  for (const [k, v] of Object.entries(schema)) out[k] = k === 'type' && typeof v === 'string' ? v.toLowerCase() : lowerTypes(v);
  return out;
};

const textOf = (parts: any[]) => parts.filter(p => typeof p.text === 'string').map(p => p.text).join('\n');

function toOpenAiMessages(params: any): any[] {
  const messages: any[] = [];
  const sys = params.config?.systemInstruction;
  const sysText = typeof sys === 'string' ? sys : Array.isArray(sys?.parts) ? textOf(sys.parts) : '';
  if (sysText) messages.push({ role: 'system', content: sysText });
  const contents = typeof params.contents === 'string' ? [{ role: 'user', parts: [{ text: params.contents }] }] : (params.contents || []);
  let callSeq = 0;
  const pendingIds: Record<string, string[]> = {};
  for (const c of contents) {
    const parts = c.parts || [];
    const calls = parts.filter((p: any) => p.functionCall);
    const responses = parts.filter((p: any) => p.functionResponse);
    if (c.role === 'model') {
      const tool_calls = calls.map((p: any) => {
        const id = `call_${++callSeq}`;
        (pendingIds[p.functionCall.name] ||= []).push(id);
        return { id, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) } };
      });
      messages.push({ role: 'assistant', content: textOf(parts) || null, ...(tool_calls.length ? { tool_calls } : {}) });
    } else if (responses.length) {
      for (const p of responses) {
        const id = pendingIds[p.functionResponse.name]?.shift() || `call_${++callSeq}`;
        messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(p.functionResponse.response ?? {}) });
      }
    } else {
      const images = parts.filter((p: any) => p.inlineData);
      const text = textOf(parts);
      messages.push({ role: 'user', content: images.length ? [{ type: 'text', text }, ...images.map((p: any) => ({ type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` } }))] : text });
    }
  }
  return messages;
}

function endpointFor(ai: AppSettings['ai']): { url: string; headers: Record<string, string> } {
  const key = getSecret('ai.apiKey') || '';
  const base = ai.endpoint.replace(/\/+$/, '');
  if (ai.provider === 'azure-openai') {
    return { url: `${base}/openai/deployments/${encodeURIComponent(ai.deployment || ai.model)}/chat/completions?api-version=${ai.apiVersion || '2024-10-21'}`, headers: { 'api-key': key } };
  }
  return { url: `${base}/chat/completions`, headers: key ? { Authorization: `Bearer ${key}` } : {} };
}

/** Calls the configured OpenAI-compatible provider and returns a Gemini-shaped response. */
export async function generateWithExternalLlm(params: any): Promise<any> {
  const ai = getAppSettings().ai;
  if (!ai.endpoint) throw new Error('AI Model: no endpoint configured for the selected provider.');
  const tools = (params.config?.tools || []).flatMap((t: any) => t.functionDeclarations || [])
    .map((f: any) => ({ type: 'function', function: { name: f.name, description: f.description, parameters: lowerTypes(f.parameters || { type: 'object', properties: {} }) } }));
  const { url, headers } = endpointFor(ai);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      ...(ai.provider === 'azure-openai' ? {} : { model: ai.model }),
      messages: toOpenAiMessages(params),
      ...(tools.length ? { tools } : {}),
      ...(params.config?.temperature !== undefined ? { temperature: params.config.temperature } : {}),
      ...(params.config?.maxOutputTokens ? { max_tokens: params.config.maxOutputTokens } : {})
    }),
    signal: AbortSignal.timeout(Number(process.env.LLM_TIMEOUT_MS) || 120_000)
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AI provider returned HTTP ${res.status}: ${json?.error?.message || JSON.stringify(json).slice(0, 300)}`);
  const msg = json.choices?.[0]?.message || {};
  const functionCalls = (msg.tool_calls || []).map((c: any) => {
    let args: any = {};
    try { args = JSON.parse(c.function?.arguments || '{}'); } catch { /* model returned non-JSON arguments */ }
    return { name: c.function?.name, args };
  });
  const parts = [...(msg.content ? [{ text: msg.content }] : []), ...functionCalls.map((fc: any) => ({ functionCall: fc }))];
  return { text: msg.content || '', functionCalls: functionCalls.length ? functionCalls : undefined, candidates: [{ content: { role: 'model', parts } }] };
}

/** Short round-trip used by the console's Test button. */
export async function testLlm(defaultClient: GoogleGenAI): Promise<{ ok: boolean; message: string }> {
  const ai = getAppSettings().ai;
  const started = Date.now();
  try {
    const prompt = { contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }] };
    const r = ai.provider === 'gemini'
      ? await geminiClient(defaultClient).models.generateContent({ model: ai.model || 'gemini-3.1-flash-lite', ...prompt })
      : await generateWithExternalLlm(prompt);
    return { ok: !!(r.text || '').trim(), message: `${ai.provider} / ${ai.model || ai.deployment || 'default model'} answered in ${Date.now() - started} ms: "${String(r.text || '').trim().slice(0, 40)}"` };
  } catch (err: any) {
    return { ok: false, message: err?.message || String(err) };
  }
}

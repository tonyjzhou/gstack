/**
 * outside-voice-api — the `api` runner's transport (plan B3): one direct
 * model call with OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY (Google's
 * generateContent API), chosen by the model's family. It is a supplied-input review: the model sees the prompt bytes and
 * nothing else (no repository, no tools), and the runner labels the record so
 * it is never silently equal to a repo-reading review. Every send writes an
 * egress receipt first (lib/egress-receipt.ts). Base URLs honor the providers'
 * own environment variables (OPENAI_BASE_URL, ANTHROPIC_BASE_URL, GEMINI_BASE_URL)
 * so a test can point them at a local server. GEMINI_BASE_URL is the API root
 * (default https://generativelanguage.googleapis.com), not an OpenAI-compatible path.
 */
import { sha256Hex, writeReceipt } from './egress-receipt';
import { API_KEY_NAMES, modelFamily, type ModelFamily } from './outside-voice-runner';

/** Who sends and on whose consent: replaces the outside-voice receipt for a caller with its own sink (lib/autoplan-shadow.ts). */
export interface ApiReceipt { sink: string; consent: string; payloadClass?: string }
export interface ApiCallRequest { model: string; prompt: string; timeoutMs: number; env?: Record<string, string | undefined>; signal?: AbortSignal; maxTokens?: number; receipt?: ApiReceipt }
export interface ApiUsage { input_tokens?: number; output_tokens?: number }
export type ApiProvider = 'openai' | 'anthropic' | 'google';
/** `truncated`: the provider stopped at the output token limit (Anthropic `max_tokens`, OpenAI `length`, Google `MAX_TOKENS`), so the text is cut off; `stop_reason`: the provider's stop or finish reason when it sent one. */
export interface ApiCallResult { text: string; model: string; usage: ApiUsage; provider: ApiProvider; status: number; truncated: boolean; stop_reason?: string }

/** Anthropic requires max_tokens; a full review needs more than 8192. `run` sends this to OpenAI too, where reasoning tokens count toward it. */
export const DEFAULT_MAX_TOKENS = 16_384;
/** The api runner's default time limit: five minutes, or about 40 ms per output token the call may write. */
export const apiTimeoutMs = (maxTokens?: number): number => Math.max(300_000, (maxTokens ?? DEFAULT_MAX_TOKENS) * 40);

export const API_FAMILIES: readonly ModelFamily[] = ['openai', 'anthropic', 'google'];


export function apiKeyFor(family: ModelFamily, env: Record<string, string | undefined> = process.env): { key: string; provider: ApiProvider } | undefined {
  const name = API_KEY_NAMES[family];
  const key = name ? env[name] : undefined;
  return key ? { key, provider: family as ApiProvider } : undefined;
}

function receipted(url: string, body: string, provider: string, req: ApiCallRequest): void {
  const receipt = req.receipt;
  try {
    writeReceipt({
      env: req.env,
      sink: receipt?.sink ?? 'outside-voice-api', host: new URL(url).host, payloadClass: receipt?.payloadClass ?? 'review-prompt', bytes: Buffer.byteLength(body), sha256: sha256Hex(body),
      consent: receipt?.consent ?? `user ran gstack-outside-voice --runner api (${API_KEY_NAMES[provider] ?? 'API key'} configured)`,
    });
  } catch (err) {
    process.stderr.write(`[outside-voice] egress receipt could not be written (${(err as Error).message}); proceeding (fail-open)\n`);
  }
}

async function post(url: string, headers: Record<string, string>, body: string, req: ApiCallRequest, provider: string): Promise<{ status: number; json: any }> {
  receipted(url, body, provider, req);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${req.timeoutMs} ms`)), req.timeoutMs);
  req.signal?.addEventListener('abort', () => controller.abort(req.signal!.reason), { once: true });
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, signal: controller.signal });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, json };
  } finally { clearTimeout(timer); }
}

/** One call; throws with the provider's error text on a non-2xx status. */
export async function callModel(req: ApiCallRequest): Promise<ApiCallResult> {
  const env = req.env ?? process.env;
  const family = modelFamily(req.model);
  const auth = apiKeyFor(family, env);
  if (!auth) throw new Error(`no API key for model family ${family} (set ${API_KEY_NAMES[family] ?? 'OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY and name a model from that family'})`);
  const model = req.model.includes('/') ? req.model.slice(req.model.indexOf('/') + 1) : req.model;
  if (auth.provider === 'anthropic') {
    const base = (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/$/, '');
    const body = JSON.stringify({ model, max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS, messages: [{ role: 'user', content: req.prompt }] });
    const { status, json } = await post(`${base}/v1/messages`, { 'x-api-key': auth.key, 'anthropic-version': '2023-06-01' }, body, req, 'anthropic');
    if (status < 200 || status >= 300) throw new Error(`anthropic ${status}: ${json?.error?.message ?? json?.raw ?? JSON.stringify(json)}`);
    const text = Array.isArray(json?.content) ? json.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n') : '';
    const stop = typeof json?.stop_reason === 'string' ? json.stop_reason : undefined;
    return { text, model: typeof json?.model === 'string' ? json.model : model, usage: { input_tokens: json?.usage?.input_tokens, output_tokens: json?.usage?.output_tokens }, provider: 'anthropic', status, truncated: stop === 'max_tokens', ...(stop ? { stop_reason: stop } : {}) };
  }
  if (auth.provider === 'google') return callGoogle(req, model, auth.key, env);
  const base = (env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: req.prompt }], ...(req.maxTokens ? { max_completion_tokens: req.maxTokens } : {}) });
  const { status, json } = await post(`${base}/chat/completions`, { authorization: `Bearer ${auth.key}` }, body, req, 'openai');
  if (status < 200 || status >= 300) throw new Error(`openai ${status}: ${json?.error?.message ?? json?.raw ?? JSON.stringify(json)}`);
  const content = json?.choices?.[0]?.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: any) => c?.text ?? '').join('\n') : '';
  const finish = json?.choices?.[0]?.finish_reason;
  return { text, model: typeof json?.model === 'string' ? json.model : model, usage: { input_tokens: json?.usage?.prompt_tokens, output_tokens: json?.usage?.completion_tokens }, provider: 'openai', status, truncated: finish === 'length', ...(typeof finish === 'string' ? { stop_reason: finish } : {}) };
}

/**
 * Google's generateContent: the key goes in the x-goog-api-key header, never the URL. Thought parts
 * (`thought: true`) are dropped from the text; thinking tokens are counted as output, as Google bills them.
 * A prompt the provider blocks (promptFeedback.blockReason), a reply it stopped (any finishReason but STOP or
 * MAX_TOKENS) or a reply with no candidate throws.
 */
async function callGoogle(req: ApiCallRequest, model: string, key: string, env: Record<string, string | undefined>): Promise<ApiCallResult> {
  const base = (env.GEMINI_BASE_URL?.trim() || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: req.prompt }] }], ...(req.maxTokens ? { generationConfig: { maxOutputTokens: req.maxTokens } } : {}) });
  const { status, json } = await post(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': key }, body, req, 'google');
  if (status < 200 || status >= 300) throw new Error(`google ${status}: ${String(json?.error?.message ?? json?.raw ?? JSON.stringify(json)).slice(0, 500)}`);
  const blocked = json?.promptFeedback?.blockReason;
  if (typeof blocked === 'string' && blocked !== '' && blocked !== 'BLOCK_REASON_UNSPECIFIED') throw new Error(`google blocked the prompt: ${blocked}`);
  const candidate = json?.candidates?.[0];
  if (!candidate) throw new Error('google returned no candidate');
  const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const text = parts.filter(p => p?.thought !== true && typeof p?.text === 'string').map(p => p.text).join('');
  const finish = typeof candidate.finishReason === 'string' ? candidate.finishReason : undefined;
  // SAFETY, RECITATION, PROHIBITED_CONTENT, OTHER, ...: the reply was stopped, so even its partial text is not a review.
  if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS') throw new Error(`google stopped the reply: ${finish}`);
  const meta = json?.usageMetadata ?? {};
  const output = typeof meta.candidatesTokenCount === 'number' || typeof meta.thoughtsTokenCount === 'number' ? (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0) : undefined;
  return { text, model: typeof json?.modelVersion === 'string' ? json.modelVersion : model, usage: { input_tokens: meta.promptTokenCount, output_tokens: output }, provider: 'google', status, truncated: finish === 'MAX_TOKENS', ...(finish ? { stop_reason: finish } : {}) };
}

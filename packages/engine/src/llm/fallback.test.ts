import { test, expect } from "bun:test";
import { createLlmClient } from "./client";
import { loadLlmConfig } from "./config";
const primary = { baseUrl: "https://primary.invalid/v1", apiKey: "test-primary", model: "primary", fallback: { baseUrl: "https://fallback.invalid/v1", apiKey: "test-fallback", model: "secondary" } };
const request = { role: "hunt" as const, messages: [{ role: "user" as const, content: "test" }] };
const ok = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
for (const status of [429, 500, 503]) test(`exhausts primary ${status} before fallback with provenance`, async () => {
  const calls: string[] = [];
  const client = createLlmClient(primary, { maxAttempts: 2, retryBaseMs: 0, fetch: (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => { calls.push(JSON.parse(init!.body as string).model); return String(url).includes('primary') ? new Response('busy', { status }) : ok(); }) as unknown as typeof fetch });
  const result = await client.chat(request);
  expect(calls).toEqual(['primary', 'primary', 'secondary']);
  expect(result.provenance).toEqual({ model: 'secondary', baseUrl: primary.fallback.baseUrl, fallback: true });
});
for (const [status, body] of [[402,'payment required'],[429,'insufficient_quota'],[500,'billing exhausted'],[503,'content_policy_violation'],[403,'refused'],[409,'conflict']] as const) test(`never fallback ${status} ${body}`, async () => {
  const calls: string[] = [];
  const client = createLlmClient(primary, { maxAttempts: 1, fetch: (async (url: Parameters<typeof fetch>[0]) => { calls.push(String(url)); return new Response(body, { status }); }) as unknown as typeof fetch });
  await expect(client.chat(request)).rejects.toThrow(); expect(calls).toHaveLength(1);
});
test('partial delta never replays', async () => {
  let calls = 0; const deltas: unknown[] = [];
  const client = createLlmClient(primary, { maxAttempts: 1, fetch: (async () => { calls++; return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'); }) as unknown as typeof fetch });
  await expect(client.chat(request, d => deltas.push(d))).rejects.toThrow(); expect(calls).toBe(1); expect(deltas).toHaveLength(1);
});
test('cancelled request never fallback', async () => {
  const abort = new AbortController(); let calls = 0;
  const client = createLlmClient(primary, { maxAttempts: 1, fetch: (async () => { calls++; abort.abort(new Error('cancelled')); throw abort.signal.reason; }) as unknown as typeof fetch });
  await expect(client.chat({ ...request, signal: abort.signal })).rejects.toThrow('cancelled'); expect(calls).toBe(1);
});
test('timeout exhausts then fallback', async () => {
  let calls = 0;
  const client = createLlmClient(primary, { maxAttempts: 2, retryBaseMs: 0, idleTimeoutMs: 5, fetch: (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => { calls++; if (calls === 3) return ok(); return await new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })); }) as unknown as typeof fetch });
  expect((await client.chat(request)).content).toBe('ok'); expect(calls).toBe(3);
});
test('loads opt-in complete fallback configuration', () => {
 const config = loadLlmConfig({ LLM_BASE_URL: primary.baseUrl, LLM_API_KEY: 'test', LLM_MODEL: 'primary', LLM_FALLBACK_BASE_URL: primary.fallback.baseUrl, LLM_FALLBACK_API_KEY: 'test', LLM_FALLBACK_MODEL: 'secondary' });
 expect(config.fallback?.model).toBe('secondary');
 expect(() => loadLlmConfig({ LLM_BASE_URL: primary.baseUrl, LLM_API_KEY: 'test', LLM_MODEL: 'primary', LLM_FALLBACK_MODEL: 'secondary' })).toThrow();
});

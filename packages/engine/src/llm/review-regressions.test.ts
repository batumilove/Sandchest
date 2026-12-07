import { test, expect } from "bun:test";
import { createLlmClient } from "./client";
import { errorFromResponse, LlmError, LlmQuotaError } from "./errors";
const config = { baseUrl: "https://primary.invalid/v1", apiKey: "test", model: "primary", fallback: { baseUrl: "https://fallback.invalid/v1", apiKey: "test", model: "secondary" } };
const request = { role: "hunt" as const, messages: [{ role: "user" as const, content: "test" }] };
const ok = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
for (const status of [403, 402, 503]) for (const timeout of ['idle', 'overall']) test(`incomplete HTTP ${status} body fails closed on ${timeout} timeout`, async () => {
  const calls: string[] = [];
  const client = createLlmClient(config, { maxAttempts: 1, idleTimeoutMs: timeout === 'idle' ? 5 : 1000, requestTimeoutMs: timeout === 'overall' ? 5 : 1000,
    fetch: (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push(String(url));
      if (calls.length > 1) return ok();
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":{"code":"content_policy_violation"'));
        init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true });
      } }), { status });
    }) as typeof fetch });
  let failure: unknown;
  try { await client.chat(request); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(LlmError);
  expect((failure as LlmError).status).toBe(status);
  expect(calls).toHaveLength(1);
});
test('renewable structured request quota remains retryable and eligible', async () => {
  const error = await errorFromResponse(new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Request quota exceeded; retry in 1 second' } }), { status: 429 }));
  expect(error).not.toBeInstanceOf(LlmQuotaError);
  expect(error.retryable).toBe(true);
  expect(error.options.fallbackEligible).toBe(true);
});
test('explicit billing code is terminal even with renewable wording', async () => {
  const error = await errorFromResponse(new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'retry later' } }), { status: 429 }));
  expect(error).toBeInstanceOf(LlmQuotaError);
  expect(error.retryable).toBe(false);
});
for (const fallback of [false, true]) test(`provenance strips credentials query and fragment (${fallback})`, async () => {
  const endpoint = 'https://user:password@provider.invalid/v1?token=private#secret';
  const local = fallback ? { ...config, fallback: { ...config.fallback, baseUrl: endpoint } } : { ...config, baseUrl: endpoint };
  let calls = 0;
  const client = createLlmClient(local, { maxAttempts: 1, fetch: (async () => ++calls === 1 && fallback ? new Response('busy', { status: 503 }) : ok()) as unknown as typeof fetch });
  expect((await client.chat(request)).provenance?.baseUrl).toBe('https://provider.invalid/v1');
});

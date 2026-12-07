export class LlmError extends Error {
  override readonly name: string = "LlmError";

  constructor(
    message: string,
    readonly options: {
      status?: number;
      /** Safe to repeat the request unchanged. */
      retryable: boolean;
      /** Explicit allowlist for cross-provider routing, separate from retries. */
      fallbackEligible?: boolean;
      /** Server-requested delay before retrying. */
      retryAfterMs?: number;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
  }

  get status(): number | undefined {
    return this.options.status;
  }

  get retryable(): boolean {
    return this.options.retryable;
  }
}

/**
 * The endpoint refused the request for billing or quota reasons.
 * Retrying will not help: the scan should pause and the org owner be notified.
 */
export class LlmQuotaError extends LlmError {
  override readonly name = "LlmQuotaError";
}

const MAX_ERROR_BODY = 2_000;

/** Builds the error for a non-2xx response. */
export async function errorFromResponse(response: Response): Promise<LlmError> {
  const status = response.status;
  let body: string;
  try {
    body = await response.text();
  } catch (cause) {
    const ErrorType = status === 402 ? LlmQuotaError : LlmError;
    return new ErrorType(`Model request failed with ${status}: incomplete error body`, { status, retryable: false, cause });
  }
  if (body.length > MAX_ERROR_BODY) {
    return new LlmError(`Model request failed with ${status}: oversized error body`, { status, retryable: false });
  }
  const message = `Model request failed with ${status}: ${extractMessage(body)}`;

  // Structured billing codes are terminal; a renewable request/token quota is not billing.
  let codes: string[] = [];
  try {
    const parsed = JSON.parse(body);
    codes = [parsed?.error?.code, parsed?.error?.type, parsed?.code].filter((value): value is string => typeof value === "string");
  } catch { /* Plain-text provider errors remain supported conservatively. */ }
  const billingCode = codes.some(code => /^(insufficient_quota|billing_hard_limit_reached|billing_not_active|credit_balance_exhausted|payment_required)$/.test(code));
  if (status === 402 || billingCode || /insufficient[_ ]quota|billing|credit|payment|balance/i.test(body)) {
    return new LlmQuotaError(message, { status, retryable: false });
  }

  if (/quota/i.test(body) && !codes.some(code => code === "rate_limit_exceeded" || code === "rate_limit_error")) {
    return new LlmError(message, { status, retryable: false });
  }
  if (/policy|refus|safety|moderation|content_filter|blocked|not.allowed/i.test(body)) {
    return new LlmError(message, { status, retryable: false });
  }
  const retryable = status === 408 || status === 409 || status === 429 || status >= 500;
  const fallbackEligible = status === 408 || status === 429 || (status >= 500 && status <= 599);
  return new LlmError(message, { status, retryable, fallbackEligible, retryAfterMs: parseRetryAfter(response.headers) });
}

function extractMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    const error = parsed.error;
    const message = typeof error === "string" ? error : (error?.message ?? parsed.message);
    if (typeof message === "string" && message) return message;
  } catch {
    // Not JSON; fall through to the raw body.
  }
  return body || "(empty body)";
}

/** Reads `retry-after-ms` or `retry-after` (delta-seconds or HTTP date). */
export function parseRetryAfter(headers: Headers, now = Date.now()): number | undefined {
  const ms = Number(headers.get("retry-after-ms"));
  if (ms > 0) return ms;

  const value = headers.get("retry-after");
  if (!value) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

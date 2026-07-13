export const DEFAULT_OVERLOADED_RETRY_DELAY_MS = 60_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isProviderOverloadedError(error) {
  const message = String(error?.message || error?.error || error || "");
  return /servers are currently overloaded|currently overloaded/i.test(message);
}

export async function generateTextWithOverloadedRetry(
  provider,
  request,
  { retryDelayMs = DEFAULT_OVERLOADED_RETRY_DELAY_MS, onRetry = null } = {},
) {
  let firstError = null;
  try {
    const result = await provider.generateText(request);
    if (result?.ok !== false || !isProviderOverloadedError(result?.error)) return result;
    firstError = new Error(result.error || "provider overloaded");
  } catch (error) {
    if (!isProviderOverloadedError(error)) throw error;
    firstError = error;
  }

  await onRetry?.({
    retryDelayMs,
    error: String(firstError?.message || firstError),
  });
  await sleep(Math.max(0, Number(retryDelayMs) || 0));
  const retried = await provider.generateText(request);
  return {
    ...retried,
    overloadedRetry: {
      retryDelayMs,
      firstError: String(firstError?.message || firstError),
    },
  };
}

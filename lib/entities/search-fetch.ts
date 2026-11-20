// Measure the Data API round trip to response headers. Query terms, filters,
// request bodies and response bodies must never enter the timing log.
export const entitySearchFetch: typeof fetch = async (input, init) => {
  const start = performance.now();
  try {
    return await fetch(input, init);
  } finally {
    const elapsedMs = Math.round(performance.now() - start);
    if (elapsedMs >= 250) {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      const operation = path.match(/\/rest\/v1\/(?:rpc\/)?([a-z_]+)$/)?.[1] ?? 'unknown';
      console.info('[entities/search] slow Data API request', { operation, elapsedMs, aborted: Boolean(init?.signal?.aborted) });
    }
  }
};

/** Only a disconnected caller gets 499. Server deadlines retain their diagnostics. */
export async function searchResponse(signal: AbortSignal, read: () => Promise<Response>): Promise<Response> {
  try {
    signal.throwIfAborted();
    const response = await read();
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
}

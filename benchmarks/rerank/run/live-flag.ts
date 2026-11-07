/** Whether the live, paid stage was requested. Kept outside the spec file so
 *  validation can test it without registering the live suite. */
export const liveRequested = (env: NodeJS.ProcessEnv = process.env): boolean => env.RERANK_LIVE === '1';

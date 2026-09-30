import { BedrockAgentRuntimeClient } from '@aws-sdk/client-bedrock-agent-runtime';
import { bedrockAuth } from './provider.mjs';

/** Rerank uses signed requests, not the Runtime bearer token. Both clients
 * obtain their temporary credentials from the same renewable identity. */
export function createCohereClient({
  auth = bedrockAuth,
  region = 'us-east-1',
  requestHandler,
} = {}) {
  return new BedrockAgentRuntimeClient({
    region,
    credentials: auth.provideCredentials,
    maxAttempts: 1,
    ...(requestHandler ? { requestHandler } : {}),
  });
}

# Temporary Bedrock authentication

Install the locked helper with `npm ci --prefix tools/bedrock-auth`. The named
AWS CLI profile `openpulse-bedrock` must assume `OpenPulseBedrockRuntime`.
The helper verifies that identity before exporting credentials; it rejects root
and unrelated roles. Set `BEDROCK_AWS_PROFILE` to use a different profile name
that assumes the same runtime role.

Refresh the local environment snapshot with
`npm run refresh --prefix tools/bedrock-auth`. The command preserves unrelated
variables and never prints a credential. Replacing an existing manually saved
key requires `npm run refresh --prefix tools/bedrock-auth -- --replace-snapshot`.
Subsequent snapshots carry their renewable profile marker and can refresh normally.
If a manually created key is saved as `AWS_BEARER_TOKEN_BEDROCK` in `.env`, the
refresh command refuses to introduce a conflicting token in `.env.local`.
Keep one environment-file source for bearer authentication.

For a long-running client, import `bedrockAuth` from `provider.mjs` and call
`await bedrockAuth.provideToken()` before every supported model request. Use
`bedrockAuth.provideCredentials` as the credential provider for signed APIs,
including Cohere Rerank. Do not pass a bearer token to Agents Runtime.

`createCohereClient()` from `cohere.mjs` returns the official Rerank SDK client
configured with that exact credential provider. Both Sonnet bearer requests and
the existing reranking evaluation use `us-east-1`.
Pass a `RerankCommand` to its `send()` method. Retries are disabled so callers
can enforce their existing request and billing bounds.

The helper obtains temporary credentials from the current AWS CLI login and
renews them while that login session remains refreshable. When the underlying
interactive login expires, reauthentication is required. Unattended production
requires a renewable IAM workload identity; a local login cannot supply that
guarantee. Writing `.env.local` does not refresh a running process's environment.

Analysis: `us.anthropic.claude-sonnet-4-6` through Bedrock Runtime.
The scoped role permits this profile and its three US destination regions,
plus `cohere.rerank-v3-5:0`. This helper does not change application model routing.
Classification and ordinary answers retain their existing hosted provider.

The repository currently contains Cohere in the separate reranking evaluation,
not in the production answer path. This helper prepares and verifies access; it
does not enable production reranking or change retrieval policy.

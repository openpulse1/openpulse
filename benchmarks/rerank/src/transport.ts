import { BedrockAgentRuntimeClient, RerankCommand, type RerankCommandInput, type RerankCommandOutput } from '@aws-sdk/client-bedrock-agent-runtime';
import { BedrockClient, GetFoundationModelAvailabilityCommand } from '@aws-sdk/client-bedrock';
import { LIVE_GATE_ENV, MODEL_ID, REGION, SPEND } from './config';

/** The only surface the benchmark calls through. Offline validation supplies
 *  one backed by a local handler; the live run supplies one backed by AWS. */
export interface RerankTransport {
  readonly mode: 'offline' | 'live';
  send(input: RerankCommandInput, abortSignal: AbortSignal): Promise<RerankCommandOutput>;
}

/** Minimal structural type for a Smithy request handler, so tests can inject
 *  one without importing transitive @smithy packages. */
export type OfflineHandler = {
  handle(request: { method: string; hostname: string; path: string; headers: Record<string, string>; body?: unknown },
    options?: { abortSignal?: AbortSignal }): Promise<{ response: { statusCode: number; headers: Record<string, string>; body: unknown } }>;
};

/**
 * Offline transport: the REAL SDK client — serializer, signer, deserializer and
 * error mapping — with static placeholder credentials and a request handler
 * that never opens a socket. No credential provider chain, profile file or
 * instance metadata endpoint is consulted.
 */
export function offlineTransport(requestHandler: OfflineHandler): RerankTransport {
  const client = new BedrockAgentRuntimeClient({
    region: REGION,
    credentials: { accessKeyId: 'OFFLINE_PLACEHOLDER', secretAccessKey: 'OFFLINE_PLACEHOLDER' },
    maxAttempts: 1,
    requestHandler: requestHandler as never,
  });
  return {
    mode: 'offline',
    send: (input, abortSignal) => client.send(new RerankCommand(input), { abortSignal }),
  };
}

export type LiveGate = { capUnits: number };

/**
 * Reads and checks the live-run gate. Throws unless every flag is present and
 * consistent. Reading the gate performs no network access.
 */
export function readLiveGate(env: NodeJS.ProcessEnv = process.env): LiveGate {
  if (env[LIVE_GATE_ENV.live] !== '1') throw new Error(`LIVE_GATE_CLOSED: ${LIVE_GATE_ENV.live}=1 is not set`);
  if (env[LIVE_GATE_ENV.agreementConfirmed] !== MODEL_ID) {
    throw new Error(`LIVE_GATE_CLOSED: ${LIVE_GATE_ENV.agreementConfirmed} must equal ${MODEL_ID} after the Marketplace agreement is accepted`);
  }
  const cap = Number(env[LIVE_GATE_ENV.capUnits]);
  if (!Number.isInteger(cap) || cap <= 0 || cap > SPEND.hardMaxUnits) {
    throw new Error(`LIVE_GATE_CLOSED: ${LIVE_GATE_ENV.capUnits} must be an integer in 1..${SPEND.hardMaxUnits}`);
  }
  return { capUnits: cap };
}

export type Availability = {
  agreementStatus: string | undefined;
  authorizationStatus: string | undefined;
  entitlementAvailability: string | undefined;
  regionAvailability: string | undefined;
};

/** Anything that can answer GetFoundationModelAvailability. */
export type AvailabilityReader = { read(): Promise<Availability> };

export function awsAvailabilityReader(): AvailabilityReader {
  const client = new BedrockClient({ region: REGION, maxAttempts: 1 });
  return {
    async read() {
      const out = await client.send(new GetFoundationModelAvailabilityCommand({ modelId: MODEL_ID }));
      return {
        agreementStatus: out.agreementAvailability?.status,
        authorizationStatus: out.authorizationStatus,
        entitlementAvailability: out.entitlementAvailability,
        regionAvailability: out.regionAvailability,
      };
    },
  };
}

/**
 * Preflight. Invoking a third-party model for the first time starts the
 * Marketplace subscription automatically and counts as accepting its EULA
 * (Bedrock "Request access to models"). The harness must never be the thing
 * that does that, so it refuses unless the agreement ALREADY exists.
 */
export async function assertAgreementInPlace(reader: AvailabilityReader): Promise<Availability> {
  const a = await reader.read();
  const problems = [
    a.agreementStatus !== 'AVAILABLE' && `agreement ${a.agreementStatus ?? 'unknown'}`,
    a.authorizationStatus !== 'AUTHORIZED' && `authorization ${a.authorizationStatus ?? 'unknown'}`,
    a.entitlementAvailability !== 'AVAILABLE' && `entitlement ${a.entitlementAvailability ?? 'unknown'}`,
    a.regionAvailability !== 'AVAILABLE' && `region ${a.regionAvailability ?? 'unknown'}`,
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(`PREFLIGHT_REFUSED: ${problems.join(', ')} — no Rerank call will be made`);
  return a;
}

/**
 * Live transport. Only constructed after the gate and the preflight both pass.
 * SDK retries are disabled: every attempt is reserved against the ledger, and
 * a hidden retry would be an unreserved, billable request.
 */
export function liveTransport(gate: LiveGate, availability: Availability): RerankTransport {
  if (!gate || availability.agreementStatus !== 'AVAILABLE') throw new Error('LIVE_TRANSPORT_REFUSED');
  const client = new BedrockAgentRuntimeClient({ region: REGION, maxAttempts: 1 });
  return {
    mode: 'live',
    send: (input, abortSignal) => client.send(new RerankCommand(input), { abortSignal }),
  };
}

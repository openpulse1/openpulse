import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { awsAvailabilityReader } from '../src/transport';

describe('offline guard', () => {
  it('refuses any TCP connection in validation runs', () => {
    expect(() => net.connect({ host: '127.0.0.1', port: 9 })).toThrow(/OFFLINE_VIOLATION/);
  });

  it('refuses fetch in validation runs', () => {
    expect(() => fetch('https://bedrock-agent-runtime.us-east-1.amazonaws.com/rerank')).toThrow(/OFFLINE_VIOLATION/);
  });

  it('turns an accidental real AWS call into a local failure, not a request', async () => {
    // Even if a live client were constructed by mistake, nothing leaves the
    // process: the connection is refused before a byte is written.
    await expect(awsAvailabilityReader().read()).rejects.toThrow();
  });
});

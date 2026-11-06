/* eslint-disable sonarjs/no-hardcoded-ip -- synthetic addresses for the public/private address rules */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { postWebhook, validateWebhookUrl } from '@/lib/http/safe-webhook';

// Offline only: a fake resolver and a fake https transport. Nothing is contacted.
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

function fakeTransport(status: number, onRequest?: (options: Record<string, unknown>, body: string) => void) {
  return vi.fn((_url: URL, options: Record<string, unknown>, callback: (res: EventEmitter & { statusCode: number; resume: () => void; destroy: () => void }) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: (b: Buffer) => void; destroy: () => void };
    request.destroy = () => undefined;
    request.end = (body: Buffer) => {
      onRequest?.(options, body.toString('utf8'));
      const response = Object.assign(new EventEmitter(), { statusCode: status, resume: () => undefined, destroy: () => undefined });
      callback(response);
      setImmediate(() => { response.emit('data', Buffer.from('ok')); response.emit('end'); });
    };
    return request;
  });
}

describe('webhook URL rules', () => {
  it.each([
    ['http://example.org/hook', 'WEBHOOK_HTTPS_REQUIRED'],
    ['https://169.254.169.254/latest', 'REMOTE_ADDRESS_BLOCKED'],
    ['https://127.0.0.1/x', 'REMOTE_ADDRESS_BLOCKED'],
    ['https://[::1]/x', 'REMOTE_ADDRESS_BLOCKED'],
    ['https://10.0.0.5/x', 'REMOTE_ADDRESS_BLOCKED'],
    ['https://localhost/x', 'REMOTE_HOST_BLOCKED'],
    ['https://svc.internal/x', 'REMOTE_HOST_BLOCKED'],
    ['https://user:pw@example.org/x', 'REMOTE_URL_CREDENTIALS_BLOCKED'],
    ['https://example.org:8443/x', 'REMOTE_URL_PORT_BLOCKED'],
    ['file:///etc/passwd', 'REMOTE_URL_SCHEME_BLOCKED'],
  ])('refuses %s', (url, code) => {
    expect(() => validateWebhookUrl(url)).toThrow(code);
  });

  it('accepts a public https URL', () => {
    expect(validateWebhookUrl('https://hooks.example.org/a?b=1').hostname).toBe('hooks.example.org');
  });
});

describe('postWebhook', () => {
  it('refuses a hostname that resolves to any private address, before connecting', async () => {
    const transport = fakeTransport(200);
    const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }];
    await expect(postWebhook('https://hooks.example.org/x', {}, { resolver: mixed, transport: transport as never }))
      .rejects.toThrow('REMOTE_ADDRESS_BLOCKED');
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses a link-local URL without resolving or connecting', async () => {
    const resolver = vi.fn(publicDns);
    const transport = fakeTransport(200);
    await expect(postWebhook('http://169.254.169.254/latest', {}, { resolver, transport: transport as never })).rejects.toThrow();
    expect(resolver).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('POSTs the JSON payload over a pinned lookup and returns the status', async () => {
    let seen: { options: Record<string, unknown>; body: string } | undefined;
    const transport = fakeTransport(204, (options, body) => { seen = { options, body }; });
    await expect(postWebhook('https://hooks.example.org/x', { a: 1 }, { resolver: publicDns, transport: transport as never }))
      .resolves.toEqual({ status: 204 });
    expect(seen?.options.method).toBe('POST');
    expect(seen?.body).toBe('{"a":1}');
    // The pinned lookup hands back only the validated address.
    const lookup = seen?.options.lookup as (h: string, o: unknown, cb: (e: null, a: unknown) => void) => void;
    let pinned: unknown;
    lookup('hooks.example.org', { all: true }, (_e, a) => { pinned = a; });
    expect(pinned).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('treats a redirect as a failed delivery and never follows it', async () => {
    const transport = fakeTransport(302);
    await expect(postWebhook('https://hooks.example.org/x', {}, { resolver: publicDns, transport: transport as never }))
      .rejects.toThrow('WEBHOOK_REDIRECT_REFUSED');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

import { X509Certificate, createHash } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { REMOTE_INTERMEDIATES } from '@/lib/http/remote-intermediates';

describe('supplied feed-host intermediates', () => {
  it('each parses, is a CA certificate and is signed by a root in Node\'s store', () => {
    const roots = rootCertificates.map(pem => new X509Certificate(pem));
    for (const [host, pem] of Object.entries(REMOTE_INTERMEDIATES)) {
      const cert = new X509Certificate(pem);
      expect(cert.ca, host).toBe(true);
      expect(new Date(cert.validTo).getTime(), host).toBeGreaterThan(Date.now());
      expect(roots.some(root => cert.checkIssued(root) && cert.verify(root.publicKey)), host).toBe(true);
    }
  });
  it('pins the SABC intermediate by its published fingerprint', () => {
    const der = new X509Certificate(REMOTE_INTERMEDIATES['www.sabcnews.com']).raw;
    expect(createHash('sha256').update(der).digest('hex').toUpperCase())
      .toBe('0030C68C53FC05237FCC7AB6017D81FEBBA06315526C57F7E72907C87B982B61');
  });
});

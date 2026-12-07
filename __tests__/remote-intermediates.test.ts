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
  it.each([
    ['www.saps.gov.za', '6542D176BED50F193C0CE297AE44ECD8A0A86BEC2EDE682769344059B4E78530'],
    ['www.npa.gov.za', '6542D176BED50F193C0CE297AE44ECD8A0A86BEC2EDE682769344059B4E78530'],
    ['www.ipid.gov.za', '6542D176BED50F193C0CE297AE44ECD8A0A86BEC2EDE682769344059B4E78530'],
    ['www.siu.org.za', '8C54C334B66BA4E426772AF4A3F9136C19A1AEC729FDB28C535C07A5A4EF22E0'],
    ['www.bma.gov.za', 'EC9D6BCAB9818B7DD59ED61DA23A658A96A9C4E950EDEE0D2DA93E7CF2174780'],
  ])('pins the %s intermediate by its published fingerprint', (host, fingerprint) => {
    const der = new X509Certificate(REMOTE_INTERMEDIATES[host]).raw;
    expect(createHash('sha256').update(der).digest('hex').toUpperCase()).toBe(fingerprint);
  });
});

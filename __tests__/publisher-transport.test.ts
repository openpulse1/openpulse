import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { expect, it } from 'vitest';
import { publisherUrl, fetchPublisher } from '@/lib/scrapers/publisher-fetch';
import { PUBLISHER_INTERMEDIATES } from '@/lib/scrapers/publisher-certificates';
const insecurePublisher = new URL('https://www.saps.gov.za');
insecurePublisher.protocol = 'http:';
it.each([insecurePublisher.href, 'https://127.0.0.1', 'https://169.254.169.254', 'https://www.saps.gov.za.evil.test', 'https://user:secret@www.saps.gov.za', 'https://www.saps.gov.za:444'])('refuses non-publisher or unsafe URLs', url => {
  expect(() => publisherUrl(url)).toThrow();
});
it('supplied intermediates chain cryptographically to existing trusted roots', () => {
  const roots = rootCertificates.map(c => new X509Certificate(c));
  for (const pem of Object.values(PUBLISHER_INTERMEDIATES)) {
    const cert = new X509Certificate(pem);
    expect(roots.some(root => cert.verify(root.publicKey))).toBe(true);
    expect(cert.ca).toBe(true);
  }
});
it('does not start DNS or sockets after the shared deadline', async () => {
  await expect(fetchPublisher('https://www.saps.gov.za/newsroom/selnewslist.php', Date.now() - 1)).rejects.toThrow('SCRAPER_DEADLINE');
});

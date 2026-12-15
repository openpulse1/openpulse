import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { expect, it } from 'vitest';
import { publisherUrl, publisherRequestCapMs, fetchPublisher, PUBLIC_PROTECTOR_ARCHIVE_URL } from '@/lib/scrapers/publisher-fetch';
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
it('allows only the Public Protector public archive and its specific PDF bucket', () => {
  expect(publisherUrl(PUBLIC_PROTECTOR_ARCHIVE_URL).hostname).toBe('ppsa-backend-1001460680037.africa-south1.run.app');
  expect(publisherUrl('https://ppsa-backend-1001460680037.africa-south1.run.app/api/v1/content/archive/media?slug=statement-2026').searchParams.get('slug')).toBe('statement-2026');
  expect(publisherUrl('https://storage.googleapis.com/sagov-ppsa-prod-cms-media/uploads/media/statement.pdf').pathname).toContain('/uploads/');
});
it.each([
  'https://ppsa-backend-1001460680037.africa-south1.run.app/admin',
  'https://ppsa-backend-1001460680037.africa-south1.run.app/api/v1/content/archive/media?slug=statement&status=draft',
  'https://ppsa-backend-1001460680037.africa-south1.run.app/api/v1/content/archive/media?category=Media+Statement&pageSize=20&page=1&preview=true',
  'https://ppsa-backend-1001460680037.africa-south1.run.app/api/v1/content/archive/media?slug=../admin',
  'https://ppsa-backend-1001460680037.africa-south1.run.app:80/api/v1/content/archive/media?slug=statement',
  'https://other-service.africa-south1.run.app/api/v1/content/archive/media?slug=statement',
  'https://storage.googleapis.com/other-bucket/uploads/statement.pdf',
  'https://storage.googleapis.com/sagov-ppsa-prod-cms-media/uploads/../private/statement.pdf',
  'https://storage.googleapis.com/sagov-ppsa-prod-cms-media/uploads/%2e%2e%2fprivate/statement.pdf',
  'https://storage.googleapis.com/sagov-ppsa-prod-cms-media/uploads/statement.pdf?token=secret',
  'https://storage.googleapis.com:80/sagov-ppsa-prod-cms-media/uploads/statement.pdf',
])('refuses broad hosting exceptions or private content paths: %s', url => {
  expect(() => publisherUrl(url)).toThrow('PUBLISHER_HOST_BLOCKED');
});

it('gives the slow IEC listing a longer request ceiling than other publishers', () => {
  expect(publisherRequestCapMs(new URL('https://www.elections.org.za/pw/News-And-Media/News-List/IECNews'))).toBe(45_000);
  expect(publisherRequestCapMs(new URL('https://www.saps.gov.za/newsroom/selnewslist.php'))).toBe(15_000);
  expect(publisherRequestCapMs(new URL('https://www.siu.org.za/media-statements/'))).toBe(15_000);
});

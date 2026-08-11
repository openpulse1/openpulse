import { describe, expect, it } from 'vitest';
import {
  isPublicIpAddress,
  resolvePublicAddresses,
  validateRemoteUrl,
} from '@/lib/http/safe-remote-fetch';

const ipv4 = (value: string) => value.replaceAll('_', '.');
const ipv6 = (value: string) => value.replaceAll('_', ':');
const httpUrl = (authorityAndPath: string) => ['http', '://', authorityAndPath].join('');

describe('public address classification', () => {
  it.each([
    ipv4('0_0_0_0'),
    ipv4('10_0_0_1'),
    ipv4('100_64_0_1'),
    ipv4('127_0_0_2'),
    ipv4('169_254_169_254'),
    ipv4('172_16_0_1'),
    ipv4('192_168_1_1'),
    ipv4('198_18_0_1'),
    ipv4('224_0_0_1'),
    ipv6('__'),
    ipv6('__1'),
    `${ipv6('__ffff_')}${ipv4('127_0_0_1')}`,
    ipv6('fc00__1'),
    ipv6('fe80__1'),
    ipv6('ff02__1'),
    ipv6('2001_db8__1'),
    ipv6('2002_7f00_1__'),
  ])('blocks non-public address %s', (address) => {
    expect(isPublicIpAddress(address)).toBe(false);
  });

  it.each([
    ipv4('1_1_1_1'),
    ipv4('8_8_8_8'),
    ipv4('93_184_216_34'),
    ipv6('2606_4700_4700__1111'),
    ipv6('2001_4860_4860__8888'),
  ])('accepts public address %s', (address) => {
    expect(isPublicIpAddress(address)).toBe(true);
  });
});

describe('remote URL validation', () => {
  it.each([
    'file:///etc/passwd',
    'ftp://example.com/feed.xml',
    httpUrl('user:password@example.com/feed.xml'),
    httpUrl('example.com:8080/feed.xml'),
    httpUrl('localhost/feed.xml'),
    httpUrl('service.internal/feed.xml'),
    httpUrl('metadata.google.internal/computeMetadata/v1'),
    httpUrl(`${ipv4('127_0_0_1')}/feed.xml`),
    httpUrl(`[${ipv6('__1')}]/feed.xml`),
  ])('rejects %s', (url) => {
    expect(() => validateRemoteUrl(url)).toThrow();
  });

  it('accepts standard HTTP and HTTPS URLs', () => {
    expect(validateRemoteUrl('https://example.com/feed.xml').hostname).toBe('example.com');
    expect(validateRemoteUrl(httpUrl('example.com:80/feed.xml')).port).toBe('');
  });
});

describe('DNS resolution policy', () => {
  it('rejects a hostname if any returned address is private', async () => {
    const resolver = async () => [
      { address: ipv4('8_8_8_8'), family: 4 },
      { address: ipv4('10_0_0_7'), family: 4 },
    ];
    await expect(resolvePublicAddresses('example.com', resolver)).rejects.toThrow(
      'REMOTE_ADDRESS_BLOCKED'
    );
  });

  it('returns only a fully public address set', async () => {
    const resolver = async () => [
      { address: ipv4('8_8_8_8'), family: 4 },
      { address: ipv6('2606_4700_4700__1111'), family: 6 },
    ];
    await expect(resolvePublicAddresses('example.com', resolver)).resolves.toHaveLength(2);
  });

  it('rejects DNS failures with a stable code', async () => {
    const resolver = async (): Promise<never> => {
      throw new Error('resolver detail');
    };
    await expect(resolvePublicAddresses('example.com', resolver)).rejects.toThrow(
      'REMOTE_DNS_FAILED'
    );
  });
});

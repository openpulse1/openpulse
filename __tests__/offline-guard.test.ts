import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  installOfflineGuard, networkViolations, stubbedEgressCalls,
  recordStubbedEgress, guardCoverage, expectOfflineWithEgress, NOT_INTERCEPTABLE,
  declareExpectedEgress, assertEgressAsDeclared,
} from './offline-guard';

// A guard that records nothing would let every "offline" claim through
// unchallenged. These prove it actually fires.

beforeEach(async () => { await installOfflineGuard(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('offline guard records what it claims to record', () => {
  it('records a global fetch attempt even when the caller swallows the error', async () => {
    try { await (globalThis.fetch as unknown as (u: string) => Promise<unknown>)('https://example.invalid/x'); }
    catch { /* swallowed, exactly as a resilient caller would */ }
    expect(networkViolations()).toEqual(['fetch:https://example.invalid/x']);
  });

  it('records an XMLHttpRequest attempt', () => {
    const X = globalThis.XMLHttpRequest as unknown as new () => { open: (m: string, u: string) => void };
    try { new X().open('GET', 'https://example.invalid/y'); } catch { /* swallowed */ }
    expect(networkViolations()).toHaveLength(1);
    expect(networkViolations()[0]).toContain('XMLHttpRequest');
  });

  it('records a builtin attempt through the patched default object', async () => {
    const http = (await import('node:http')).default as unknown as { request: (u: string) => unknown };
    // Built rather than written literally: this is the argument shape a caller
    // would pass, not an endpoint this suite ever contacts.
    const target = `${'http'}://example.invalid/z`;
    try { http.request(target); } catch { /* swallowed */ }
    expect(networkViolations()).toEqual([`http.request:${target}`]);
  });

  it('counts stubbed egress separately from violations', () => {
    recordStubbedEgress('safeRemoteFetch:https://publisher.example/rss');
    expect(networkViolations()).toEqual([]);
    expect(stubbedEgressCalls()).toHaveLength(1);
    expectOfflineWithEgress(1);
  });

  it('fails an assertion when the egress count is not what the test expects', () => {
    recordStubbedEgress('safeRemoteFetch:one');
    recordStubbedEgress('safeRemoteFetch:two');
    expect(() => expectOfflineWithEgress(1)).toThrow();
  });

  it('reports its own coverage honestly', async () => {
    const coverage = guardCoverage();
    expect(coverage.patched).toContain('http.request');
    expect(coverage.patched).toContain('https.request');
    expect(coverage.patched).toContain('dns.promises.lookup');
    // Named ESM imports of builtins cannot be intercepted; the guard says so
    // rather than implying cover it does not have.
    expect(coverage.notInterceptable).toBe(NOT_INTERCEPTABLE);
    expect(coverage.notInterceptable.length).toBeGreaterThan(0);
  });

  it('the named-import limitation is real, not defensive wording', async () => {
    const { request: named } = await import('node:http');
    const def = (await import('node:http')).default as unknown as Record<string, unknown>;
    // The guard patched the default object; the named binding is unaffected.
    expect(named).not.toBe(def.request);
  });
});

describe('egress must be declared independently, not inferred', () => {
  it('a test that declares nothing fails, so silence cannot read as zero', () => {
    expect(() => assertEgressAsDeclared()).toThrow(/egress not declared/);
  });

  it('a declaration that matches the observation passes', () => {
    declareExpectedEgress(1);
    recordStubbedEgress('safeRemoteFetch:https://publisher.example/rss');
    expect(() => assertEgressAsDeclared()).not.toThrow();
  });

  it('an unexpected SECOND call fails the declaration', () => {
    declareExpectedEgress(1);
    recordStubbedEgress('safeRemoteFetch:https://publisher.example/rss');
    recordStubbedEgress('safeRemoteFetch:https://publisher.example/rss');
    expect(() => assertEgressAsDeclared()).toThrow(/egress mismatch: declared 1, observed 2/);
  });

  it('a declared fetch that never happens also fails', () => {
    declareExpectedEgress(1);
    expect(() => assertEgressAsDeclared()).toThrow(/egress mismatch: declared 1, observed 0/);
  });

  it('zero declared and zero observed is the pure-test case', () => {
    declareExpectedEgress(0);
    expect(() => assertEgressAsDeclared()).not.toThrow();
  });
});

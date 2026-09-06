import { vi, expect } from 'vitest';

// ---------------------------------------------------------------------------
// Offline guard with attempt ACCOUNTING.
//
// The agent harness traps `fetch` and `XMLHttpRequest`. That alone cannot prove
// an ingestion test is offline: safeRemoteFetch reaches the network through
// node's `http`/`https` request functions and a custom DNS lookup, so a test
// could hit the network without ever touching `fetch`.
//
// What this guard can and cannot intercept was measured, not assumed:
//   - global `fetch` and `XMLHttpRequest`  — interceptable (stubGlobal).
//   - node builtins' DEFAULT export object — writable, so patchable.
//   - node builtins' NAMED imports         — NOT interceptable. An ESM named
//     import of a node builtin is bound at load time; patching the module
//     object afterwards leaves the caller's binding untouched. Verified:
//     `namedRequest === http.request` is false after a spy is installed.
//
// safeRemoteFetch uses named imports, so it falls in that last category. It is
// therefore accounted for at the point that matters instead: it is the single
// network egress on the ingestion path, tests stub it, and the stub records
// every call here. Recording happens BEFORE the throw or return, so an attempt
// whose error is swallowed still appears in the ledger.
// ---------------------------------------------------------------------------

/** Attempts that reached a real network entry point. Must stay empty. */
const violations: string[] = [];
/** Calls to a stubbed egress point. Expected, but counted and asserted. */
const stubbedEgress: string[] = [];
/** Builtin entry points this guard actually patched in this run. */
const patched: string[] = [];

/**
 * Entry points that cannot be intercepted by patching, and are covered by
 * stubbing the caller instead. Documented so coverage is never overstated.
 */
export const NOT_INTERCEPTABLE = [
  'node:http request (ESM named import)',
  'node:https request (ESM named import)',
  'node:dns/promises lookup (ESM named import)',
] as const;

function describeTarget(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'hostname' in value) {
    return String((value as { hostname?: unknown }).hostname);
  }
  return String(value);
}

/** Records, then throws. Order matters: the record must survive a `catch`. */
function trap(api: string): (...args: unknown[]) => never {
  return (...args: unknown[]) => {
    violations.push(`${api}:${describeTarget(args[0]).slice(0, 120)}`);
    throw new Error(`OFFLINE_VIOLATION: ${api} attempted a network call`);
  };
}

/**
 * Called by a test's stub for a production egress function. The call is
 * legitimate — the stub returns fixture bytes — but it is counted so a test
 * can assert exactly how many fetches its subject attempted.
 */
export function recordStubbedEgress(label: string): void {
  stubbedEgress.push(label);
}

/** Installs the guard. Call in `beforeEach`; undone by `vi.restoreAllMocks()`
 *  and `vi.unstubAllGlobals()` in `afterEach`. */
export async function installOfflineGuard(): Promise<void> {
  violations.length = 0;
  stubbedEgress.length = 0;
  patched.length = 0;
  resetEgressDeclaration();

  vi.stubGlobal('fetch', trap('fetch'));
  vi.stubGlobal('XMLHttpRequest', class {
    open(...args: unknown[]) { trap('XMLHttpRequest')(...args); }
  });

  // Best-effort net for any caller that reaches a builtin through its default
  // (CJS-shaped) object rather than a named import.
  const [http, https, net, dns, dnsPromises] = await Promise.all([
    import('node:http'), import('node:https'), import('node:net'),
    import('node:dns'), import('node:dns/promises'),
  ]);
  const targets: Array<[object, string, string]> = [
    [http.default, 'request', 'http.request'], [http.default, 'get', 'http.get'],
    [https.default, 'request', 'https.request'], [https.default, 'get', 'https.get'],
    [net.default, 'connect', 'net.connect'],
    [net.default, 'createConnection', 'net.createConnection'],
    [dns.default, 'lookup', 'dns.lookup'],
    [dnsPromises.default, 'lookup', 'dns.promises.lookup'],
    [dnsPromises.default, 'resolve4', 'dns.promises.resolve4'],
  ];
  for (const [mod, name, api] of targets) {
    const holder = mod as unknown as Record<string, (...args: unknown[]) => unknown>;
    if (typeof holder[name] !== 'function') continue;
    try {
      vi.spyOn(holder, name).mockImplementation(trap(api));
      patched.push(api);
    } catch {
      // Left out of `patched`, so coverage reporting stays truthful.
    }
  }
}

export function networkViolations(): string[] { return [...violations]; }
export function stubbedEgressCalls(): string[] { return [...stubbedEgress]; }
export function guardCoverage(): { patched: string[]; notInterceptable: readonly string[] } {
  return { patched: [...patched], notInterceptable: NOT_INTERCEPTABLE };
}

/**
 * Asserts no real network entry point was reached, and that the number of
 * stubbed egress calls is exactly what the test expects. Pass the expected
 * count so an unexpected extra fetch fails rather than passing unnoticed.
 */
export function expectOfflineWithEgress(expectedEgressCalls: number): void {
  expect(networkViolations(), 'test reached a real network entry point').toEqual([]);
  expect(
    stubbedEgressCalls().length,
    `expected ${expectedEgressCalls} stubbed egress call(s), got ${stubbedEgressCalls().join(', ') || 'none'}`,
  ).toBe(expectedEgressCalls);
}

// ---------------------------------------------------------------------------
// Independent declaration.
//
// Comparing the observed count to itself — `expectOfflineWithEgress(observed)`
// — can never fail, so it proved nothing. A test must state the number of
// fetches it expects BEFORE running, and teardown compares the observation to
// that stated number. A test that forgets to declare is a failure too:
// silence must not read as "zero".
// ---------------------------------------------------------------------------

let declared: number | null = null;

/** States how many stubbed egress calls this test should make. */
export function declareExpectedEgress(count: number): void {
  declared = count;
}

/** Clears the declaration. Call when installing the guard. */
export function resetEgressDeclaration(): void {
  declared = null;
}

/** Teardown check: a declaration exists, matches, and nothing escaped. */
export function assertEgressAsDeclared(): void {
  expect(networkViolations(), 'test reached a real network entry point').toEqual([]);
  if (declared === null) {
    throw new Error(
      'egress not declared: call declareExpectedEgress(n) — 0 for a pure test, '
      + '1 for a single feed fetch',
    );
  }
  const actual = stubbedEgressCalls().length;
  if (actual !== declared) {
    const detail = actual ? ` (${stubbedEgressCalls().join(', ')})` : '';
    throw new Error(`egress mismatch: declared ${declared}, observed ${actual}${detail}`);
  }
}

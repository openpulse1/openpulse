export interface BoundFile { path: string; sha256: string }
export interface BaselineBinding {
  schemaVersion: 'task1-baseline-binding-v1';
  baselineVersion: 'v1' | 'v2';
  workspace: string;
  approvedHead: string;
  migration: BoundFile;
  imageId: string;
  frozen: { root: string; dump: BoundFile; records: BoundFile; outputs: BoundFile;
    freezeReceipt: { path: string; capturedAtUtc: string }; dumpHeaderTimestamp: string };
  freshness: { deadlineUtc: string; latestSafeStartUtc: { head: string; candidate: string };
    minimumSequenceSeconds: { head: 21600; candidate: 18000 }; minimumMarginSeconds: 3600 };
  sqlCoverage: { manifest: BoundFile; coverageManifest: BoundFile; v1Manifest: BoundFile; v1CoverageManifest: BoundFile;
    versions: { institutions: string; organisations: string }; v1Versions: { institutions: string; organisations: string };
    totals: { distinct: 192; required: 19; exempt: 173 } };
  runs: { reviewRoot: string; comparatorRoot: string; comparatorHashes: { capture: string; transport: string; launcher: string };
    targets: { head: { container: string; database: string }; candidate: { container: string; database: string } };
    approvedA: { outputRoot: string; runnerRoot: string; container: string; database: string; node: string;
      verifier: string; comparatorRoot: string; commandLedger: string } };
}
export function validateBaselineBinding(value: unknown): BaselineBinding;
export function loadBaselineBinding(path: string): BaselineBinding;
export function requireBaselineBindingArgument(argv: readonly string[]): string;

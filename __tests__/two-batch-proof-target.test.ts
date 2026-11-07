import { describe, expect, it } from 'vitest';
import { options } from '../scripts/entities/two-batch-proof';

const OUT = '/home/lunga/openpulse-evidence/two-batch-20261105/target-test.json';

describe('two-batch proof target selection', () => {
  it('refuses a container or manifest for the rehearsal target before reading the Azure sign-in', () => {
    expect(() => options(['plan', '--target', 'rehearsal', '--container', 'openpulse-two-batch-x', '--out', OUT]))
      .toThrow('REHEARSAL_TAKES_NO_CONTAINER_OR_MANIFEST');
    expect(() => options(['plan', '--target', 'rehearsal', '--manifest', OUT, '--out', OUT]))
      .toThrow('REHEARSAL_TAKES_NO_CONTAINER_OR_MANIFEST');
  });
  it('accepts no other target, so production cannot be named', () => {
    expect(() => options(['plan', '--target', 'production', '--out', OUT])).toThrow('INVALID_PROOF_TARGET');
    expect(() => options(['plan', '--target', 'openpulse', '--out', OUT])).toThrow('INVALID_PROOF_TARGET');
  });
  it('keeps the local replica requirements', () => {
    expect(() => options(['plan', '--out', OUT])).toThrow('LOCAL_REPLICA_NAME_REQUIRED');
    expect(() => options(['plan', '--container', 'openpulse-two-batch-x', '--out', OUT])).toThrow('PROOF_PATHS_REQUIRED');
    expect(options(['plan', '--container', 'openpulse-two-batch-x', '--manifest', OUT, '--out', OUT]).target)
      .toEqual({ kind: 'local', container: 'openpulse-two-batch-x' });
  });
  it('requires an output path inside the evidence folder', () => {
    expect(() => options(['plan', '--target', 'rehearsal'])).toThrow('PROOF_PATHS_REQUIRED');
    expect(() => options(['plan', '--target', 'rehearsal', '--out', '/home/lunga/outside-evidence.json'])).toThrow('EVIDENCE_PATH_REQUIRED');
  });
});

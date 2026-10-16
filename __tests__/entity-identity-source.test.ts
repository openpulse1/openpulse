import { describe, expect, it } from 'vitest';
import { appointmentHarness, appointmentNow } from './fixtures/entity-appointment-proof/harness';
import { immutableIdentitySource, projectIdentitySource } from '@/lib/entities/identity-source';

describe('immutable request-local identity verification', () => {
  it('retains canonical proof while preventing mutation of issued inputs and profiles', () => {
    const h = appointmentHarness('godongwana'); const source = immutableIdentitySource(h.identity, appointmentNow);
    expect(projectIdentitySource(source, appointmentNow)).toEqual(h.profile);
    expect(Object.isFrozen(source)).toBe(true); expect(Object.isFrozen(source.existing)).toBe(true);
    expect(Object.isFrozen(projectIdentitySource(source, appointmentNow))).toBe(true);
  });
  it('does not trust a copied, revoked source or caller flags', () => {
    const h = appointmentHarness('godongwana'); const source = immutableIdentitySource(h.identity, appointmentNow);
    const changed = structuredClone(source); changed.receipt.revoked = true;
    expect(projectIdentitySource(changed, appointmentNow)).toBeNull();
  });
  it('does not reuse proof outside its verified clock window', () => {
    const h = appointmentHarness('godongwana'); const source = immutableIdentitySource(h.identity, appointmentNow);
    expect(projectIdentitySource(source, appointmentNow + 8 * 86400000)).toBeNull();
    expect(projectIdentitySource(source, Date.parse(source.receipt.retrievedAt) - 1)).toBeNull();
  });
  it('will not issue a canonical profile for a name-only existing entity', () => {
    const h = appointmentHarness('godongwana'); h.identity.existing[0].authorityKeys = [];
    expect(projectIdentitySource(immutableIdentitySource(h.identity, appointmentNow), appointmentNow)).toBeNull();
  });
});

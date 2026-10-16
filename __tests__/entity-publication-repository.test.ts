import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { createPublicationPublisher } from '@/lib/entities/publication-repository';
import { publicationFixture, receiptFor } from './fixtures/entity-publication-publisher/cases';

describe('publication repository through the real HTTP adapter', () => {
  it('sends the complete proven request and returns an exact durable receipt', async () => {
    const f = publicationFixture(); const receipt = receiptFor(f);
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toContain('/rpc/publish_entity_publication');
      expect(JSON.parse(String(init?.body))).toEqual({ p_request: f.request });
      return Response.json(receipt);
    });
    const publisher = createPublicationPublisher(createClient('https://database.test', 'fixture', { global: { fetch: fetcher }, auth: { persistSession: false } }));
    expect(publisher.verify(f.proof, f.input.implementationSha256, f.now)).toEqual(f.result);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await publisher.execute(f.proof, f.input.implementationSha256, f.now)).toEqual(receipt);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('recovers the full original manifest and commit time through the real adapter', async () => {
    const f = publicationFixture(); const receipt = receiptFor(f, true);
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toContain('/rpc/get_publication_receipt');
      expect(JSON.parse(String(init?.body))).toEqual({ p_publication_hash: f.request.publicationHash });
      return Response.json(receipt);
    });
    const publisher = createPublicationPublisher(createClient('https://database.test', 'fixture', { global: { fetch: fetcher }, auth: { persistSession: false } }));
    expect(await publisher.recover(f.request.publicationHash)).toEqual(receipt);
  });
  it('surfaces failed recovery instead of claiming that no receipt exists', async () => {
    const f = publicationFixture();
    const fetcher = vi.fn(async () => Response.json({ message: 'access denied' }, { status: 403 }));
    const publisher = createPublicationPublisher(createClient('https://database.test', 'fixture', { global: { fetch: fetcher }, auth: { persistSession: false } }));
    await expect(publisher.recover(f.request.publicationHash)).rejects.toThrow('PUBLICATION_RECOVERY_FAILED');
  });
});

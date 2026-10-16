import { loadVerifiedEntityEvidence, type EntityEvidenceBundle, type EntityEvidenceRepository } from './evidence';

export interface EntityRetrievalResult<T> {
  content: T;
  entityEvidence: EntityEvidenceBundle[];
  enrichmentStatus: 'available' | 'unavailable' | 'timed_out' | 'not_requested';
}

/** Call only after authorization. Both callbacks must use the same server-derived access scope. */
export async function retrieveWithEntityEvidence<T>(options: {
  searchContent: () => Promise<T>;
  repository: EntityEvidenceRepository;
  identityKeys: readonly string[];
  now: number;
  timeoutMs?: number;
  includePartyStatements?: boolean;
}): Promise<EntityRetrievalResult<T>> {
  const timeoutMs = options.timeoutMs ?? 250;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2000 || !Number.isFinite(options.now)) {
    throw new Error('INVALID_ENTITY_RETRIEVAL_OPTIONS');
  }
  // Bound fan-out before any repository work. Keys are hints, never content filters.
  const keys = [...new Set(options.identityKeys.filter(key => /^[a-f0-9]{64}$/.test(key)))].slice(0, 4);
  const contentPromise = Promise.resolve().then(() => options.searchContent());
  if (!keys.length) return { content: await contentPromise, entityEvidence: [], enrichmentStatus: 'not_requested' };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  type Enrichment = Pick<EntityRetrievalResult<T>, 'entityEvidence' | 'enrichmentStatus'>;
  const enrichment = Promise.all(keys.map(key => loadVerifiedEntityEvidence(
    options.repository, key, options.now, 5, { includePartyStatements: options.includePartyStatements, signal: controller.signal },
  ))).then((bundles): Enrichment => ({
    entityEvidence: bundles.filter((bundle): bundle is EntityEvidenceBundle => bundle !== null),
    enrichmentStatus: 'available',
  })).catch((): Enrichment => ({ entityEvidence: [], enrichmentStatus: 'unavailable' }));
  const deadline = new Promise<Enrichment>(resolve => {
    timer = setTimeout(() => {
      resolve({ entityEvidence: [], enrichmentStatus: 'timed_out' });
      controller.abort();
    }, timeoutMs);
  });
  try {
    const [content, supplement] = await Promise.all([contentPromise, Promise.race([enrichment, deadline])]);
    return { content, ...supplement };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

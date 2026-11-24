import { load } from 'cheerio';
import { z } from 'zod';
import { safeRemoteFetch } from '@/lib/http/safe-remote-fetch';
import { sha256, stableJson, type RegistryRecord, type RegistrySnapshot, type RegisterPolicy, type CollectionReceipt } from '../discovery';

export const PARLIAMENT_MEMBERS_URL = 'https://www.parliament.gov.za/group-details';
export const PARLIAMENT_POLICY: RegisterPolicy = {
  registerId: 'za-parliament-members', origin: 'https://www.parliament.gov.za', pathPrefix: '/group-details',
  parserVersion: 'parliament-directory-v1', maxAgeDays: 7, allowedTypes: ['person'], enabled: true,
};
const memberSchema = z.object({
  id: z.number().int().positive(), full_name: z.string().trim().min(3).max(256),
  party: z.string().max(100), province: z.string().max(100), national: z.union([z.literal(0), z.literal(1)]),
});
export type ParliamentDirectoryMember = z.infer<typeof memberSchema>;

export interface RegisterCollection {
  raw: string;
  snapshot: RegistrySnapshot;
  receipt: CollectionReceipt;
}

function evidence(text: string, value: string) {
  const offset = text.indexOf(value);
  if (offset < 0) throw new Error('REGISTER_SPAN_MISSING');
  const start = Array.from(text.slice(0, offset)).length;
  return { start, end: start + Array.from(value).length, text: value };
}

/** Read the official directory fields without treating the national-list flag as a house. */
export function parseParliamentDirectory(raw: string): ParliamentDirectoryMember[] {
  if (Buffer.byteLength(raw) > 2_000_000) throw new Error('INVALID_REGISTER_INPUT');
  const $ = load(raw);
  if ($('h1').text().trim() !== 'All Members' || $('group-details').length !== 1) throw new Error('REGISTER_LAYOUT_CHANGED');
  const node = $('group-details');
  const groups = z.record(z.string(), z.array(memberSchema)).parse(JSON.parse(node.attr('members') ?? 'null'));
  const members = Object.values(groups).flat();
  const count = Number(node.attr('member-count'));
  if (!Number.isInteger(count) || count < 1 || count > 1000 || members.length !== count || new Set(members.map(m => m.id)).size !== count) {
    throw new Error('REGISTER_COUNT_MISMATCH');
  }
  return members;
}

/** Parse the embedded official member data; do not infer role dates from collection time. */
export function parseParliamentMembers(raw: string, retrievedAt: string): RegisterCollection {
  if (!z.string().datetime({ offset: true }).safeParse(retrievedAt).success) throw new Error('INVALID_REGISTER_INPUT');
  const records: RegistryRecord[] = parseParliamentDirectory(raw).map(member => {
    const id = String(member.id);
    // Source fields only. No personal contact details or inferred affiliations.
    const recordText = `${id}\n${member.full_name}\nparty: ${member.party}\nprovince: ${member.province}\nnational: ${member.national}`;
    return { recordId: id, authorityId: id, name: member.full_name, type: 'person', recordText,
      nameEvidence: evidence(recordText, member.full_name), authorityIdEvidence: evidence(recordText, id), role: null };
  });
  const snapshot: RegistrySnapshot = { registerId: PARLIAMENT_POLICY.registerId, sourceUrl: PARLIAMENT_MEMBERS_URL,
    sourceSha256: sha256(raw), retrievedAt, asOf: retrievedAt, parserVersion: PARLIAMENT_POLICY.parserVersion, records };
  return { raw, snapshot, receipt: { registerId: snapshot.registerId, sourceUrl: snapshot.sourceUrl,
    sourceSha256: snapshot.sourceSha256, snapshotSha256: sha256(stableJson(snapshot)), retrievedAt, asOf: retrievedAt, revoked: false } };
}

/** Fixed allowlist, no redirects, strict size and wall-clock bounds. Never called during chat. */
export async function collectParliamentMembers(fetcher = safeRemoteFetch, clock = Date.now): Promise<RegisterCollection> {
  const result = await fetcher(PARLIAMENT_MEMBERS_URL, { maxBytes: 2_000_000, totalTimeoutMs: 15_000, timeoutMs: 15_000, maxRedirects: 0 });
  if (result.status !== 200 || result.finalUrl !== PARLIAMENT_MEMBERS_URL || !result.contentType.includes('text/html')) {
    throw new Error('REGISTER_FETCH_REJECTED');
  }
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(result.body);
  return parseParliamentMembers(raw, new Date(clock()).toISOString());
}

export function validateCollection(input: RegisterCollection): RegisterCollection {
  const parsed = parseParliamentMembers(input.raw, input.snapshot.retrievedAt);
  if (stableJson(parsed) !== stableJson(input)) throw new Error('REGISTER_ARCHIVE_MISMATCH');
  return parsed;
}

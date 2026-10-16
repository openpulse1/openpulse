import { load } from 'cheerio';
import { z } from 'zod';
import { authorityKey, sha256, stableJson } from './discovery';
import { parseParliamentMembers, PARLIAMENT_POLICY } from './connectors/parliament';

const captureSchema = z.object({
  raw: z.string().min(1).max(2_000_000),
  sourceUrl: z.string().url(), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedAt: z.string().datetime({ offset: true }),
}).strict();
export type AppointmentCapture = z.infer<typeof captureSchema>;
export interface AppointmentSources {
  biography: AppointmentCapture;
  ministers: AppointmentCapture;
  members: AppointmentCapture;
  profile: AppointmentCapture;
  parties?: AppointmentCapture;
}

// Public immutable source parsing only. Canonical bindings and revocation are always read again.
const parsedSources = new Map<string, { proof: AppointmentEvidencePackage; bytes: number; evaluatedAt: number }>();
let parsedSourceBytes = 0;
const MAX_PARSED_SOURCE_BYTES = 8_000_000;

const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
const withoutTitle = (text: string) => normalize(text).replace(/^(?:Ms|Mr|Mrs|Dr|Prof|Adv)\.? /u, '');

function checkedCapture(input: AppointmentCapture, origin: string, path: RegExp, now: number) {
  const capture = captureSchema.parse(input);
  const url = new URL(capture.sourceUrl);
  if (url.origin !== origin || !path.test(url.pathname) || url.search || url.hash || url.username || url.password) {
    throw new Error('APPOINTMENT_SOURCE_NOT_APPROVED');
  }
  if (sha256(capture.raw) !== capture.sourceSha256) throw new Error('APPOINTMENT_SOURCE_HASH_MISMATCH');
  const retrieved = Date.parse(capture.retrievedAt);
  if (!Number.isFinite(now) || retrieved > now || now - retrieved >= 7 * 86400000) throw new Error('APPOINTMENT_CAPTURE_STALE');
  return capture;
}

/** Preserve day precision. Do not manufacture an appointment time or continuing tenure. */
function explicitDate(text: string): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const match = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(text);
  if (!match) throw new Error('INVALID_APPOINTMENT_DATE');
  const day = Number(match[1]); const month = months.indexOf(match[2]); const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day));
  if (month < 0 || year < 1900 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
    throw new Error('INVALID_APPOINTMENT_DATE');
  }
  return date.toISOString().slice(0, 10);
}

function biographyClaim(capture: AppointmentCapture) {
  const $ = load(capture.raw);
  const heading = withoutTitle(normalize($('h1').text()).replace(/,\s*(Ms|Mr|Mrs|Dr)$/, ''));
  const claims = $('p').toArray().map(node => normalize($(node).text()))
    .filter(text => /appointed as Minister/.test(text));
  if (claims.length !== 1) throw new Error('APPOINTMENT_CLAIM_AMBIGUOUS');
  const match = /^(?:Ms|Mr|Mrs|Dr) (.+?) (?:has been|was) appointed as (Minister of .+?) from (\d{1,2} [A-Za-z]+ \d{4})\.(?: |$)/.exec(claims[0]);
  if (!match) throw new Error('APPOINTMENT_CLAIM_UNSUPPORTED');
  const sourceNames = normalize($('.field-name-field-names .field__item').text());
  const sourceSurname = normalize($('.field-name-field-surname .field__item').text());
  const shortForm = `${sourceNames.split(' ')[0]} ${sourceSurname}`;
  if (heading !== match[1] && (heading !== `${sourceNames} ${sourceSurname}` || match[1] !== shortForm)) {
    throw new Error('APPOINTMENT_CLAIM_UNSUPPORTED');
  }
  const date = explicitDate(match[3]);
  if (date > capture.retrievedAt.slice(0, 10)) throw new Error('APPOINTMENT_DATE_IN_FUTURE');
  return { name: heading, sourceName: match[1], role: match[2], date, dateText: match[3], sourceText: claims[0] };
}

function ministerIdentity(capture: AppointmentCapture, name: string, role: string) {
  const $ = load(capture.raw);
  if (normalize($('h1').text()) !== 'Ministers') throw new Error('APPOINTMENT_MINISTERS_LAYOUT_CHANGED');
  const matches = $('#content table tbody tr').toArray().map(node => {
    const row = $(node); const cells = row.find('td'); const links = cells.eq(1).find('a');
    return { name: withoutTitle(links.text()), portfolio: normalize(cells.eq(0).text()),
      url: links.length === 1 ? links.attr('href') : undefined, sourceText: normalize(row.text()) };
  }).filter(row => row.name === name || `Minister of ${row.portfolio}` === role);
  if (matches.length !== 1 || matches[0].name !== name || `Minister of ${matches[0].portfolio}` !== role) {
    throw new Error('APPOINTMENT_IDENTITY_CONFLICT');
  }
  const match = /^https:\/\/www\.parliament\.gov\.za\/person-details\/([1-9]\d*)$/.exec(matches[0].url ?? '');
  if (!match) throw new Error('APPOINTMENT_AUTHORITY_LINK_MISSING');
  return { id: match[1], sourceText: matches[0].sourceText, profileUrl: matches[0].url! };
}

/** Offline corroborated proposal. Publication must separately approve the cross-register proof contract. */
export function prepareAppointmentEvidence(input: AppointmentSources, now: number): AppointmentEvidencePackage {
  const biography = checkedCapture(input.biography, 'https://www.gov.za', /^\/about-government\/contact-directory\/[^/]+\/[^/]+$/, now);
  const ministers = checkedCapture(input.ministers, 'https://www.parliament.gov.za', /^\/ministers$/, now);
  const members = checkedCapture(input.members, 'https://www.parliament.gov.za', /^\/group-details$/, now);
  const profile = checkedCapture(input.profile, 'https://www.parliament.gov.za', /^\/person-details\/[1-9]\d*$/, now);
  const partyCapture = input.parties ? checkedCapture(input.parties, 'https://www.parliament.gov.za', /^\/political-party-list$/, now) : biography;
  // Hash and receipt checks above run on every access, including cache hits.
  const key = sha256(stableJson(input));
  const retained = parsedSources.get(key);
  if (retained && now >= retained.evaluatedAt && now - retained.evaluatedAt < 300_000) {
    parsedSources.delete(key); parsedSources.set(key, retained);
    return structuredClone(retained.proof);
  }
  const claim = biographyClaim(biography);
  const identity = ministerIdentity(ministers, claim.name, claim.role);
  if (profile.sourceUrl !== identity.profileUrl) throw new Error('APPOINTMENT_PROFILE_ID_MISMATCH');
  const $ = load(profile.raw);
  const profileName = withoutTitle($('#member-details h2').text());
  const fields = $('#member-details .member-info > span.green').toArray().map(node => normalize($(node).text()));
  if (profileName !== claim.name || !fields.includes(claim.role)) throw new Error('APPOINTMENT_PROFILE_CONFLICT');
  const collection = parseParliamentMembers(members.raw, members.retrievedAt);
  const matches = collection.snapshot.records.filter(record => record.authorityId === identity.id || withoutTitle(record.name) === claim.name);
  if (matches.length !== 1 || matches[0].authorityId !== identity.id || withoutTitle(matches[0].name) !== claim.name) {
    throw new Error('APPOINTMENT_REGISTER_CONFLICT');
  }
  const party = /^party: (.+)$/m.exec(matches[0].recordText)?.[1];
  const partyText = normalize(load(partyCapture.raw)('p, td').text());
  const partyEvidence = fields.find(field => partyText.includes(`${field} (${party})`));
  if (!party || !partyEvidence) throw new Error('APPOINTMENT_PARTY_CONFLICT');
  const evidence: Omit<AppointmentEvidencePackage, 'packageSha256'> = {
    version: 'appointment-evidence-package-v2', state: 'corroborated_candidate' as const, clientVisible: false as const,
    identityKey: authorityKey(PARLIAMENT_POLICY.registerId, identity.id), authorityId: identity.id, name: claim.name,
    appointment: { title: claim.role, effectiveDate: claim.date, datePrecision: 'day' as const,
      effectiveDateSourceText: claim.dateText, departureDate: null, ongoingTenureEstablished: false },
    evidence: [
      { kind: 'explicit_appointment', sourceUrl: biography.sourceUrl, sourceSha256: biography.sourceSha256, sourceText: claim.sourceText },
      { kind: 'authority_link', sourceUrl: ministers.sourceUrl, sourceSha256: ministers.sourceSha256,
        sourceText: identity.sourceText, linkedProfileUrl: identity.profileUrl },
      { kind: 'profile_correspondence', sourceUrl: profile.sourceUrl, sourceSha256: profile.sourceSha256,
        sourceText: [profileName, ...fields].join('\n') },
      { kind: 'party_correspondence', sourceUrl: partyCapture.sourceUrl, sourceSha256: partyCapture.sourceSha256,
        sourceText: `${partyEvidence} (${party})` },
      { kind: 'register_identity', sourceUrl: members.sourceUrl, sourceSha256: members.sourceSha256, sourceText: matches[0].recordText },
    ],
    sources: input,
  };
  const proof = { ...evidence, packageSha256: sha256(stableJson(evidence)) };
  retainParsedSources(key, proof, now);
  return proof;
}

export type AppointmentEvidencePackage = {
  version: 'appointment-evidence-package-v2'; state: 'corroborated_candidate'; clientVisible: false; identityKey: string; authorityId: string; name: string;
  appointment: { title: string; effectiveDate: string; datePrecision: 'day'; effectiveDateSourceText: string; departureDate: null; ongoingTenureEstablished: false };
  evidence: Array<{ kind: 'explicit_appointment' | 'authority_link' | 'profile_correspondence' | 'party_correspondence' | 'register_identity';
    sourceUrl: string; sourceSha256: string; sourceText: string; linkedProfileUrl?: string }>;
  sources: AppointmentSources; packageSha256: string;
};

function retainParsedSources(key: string, proof: AppointmentEvidencePackage, now: number) {
  const bytes = Buffer.byteLength(stableJson(proof));
  if (bytes > MAX_PARSED_SOURCE_BYTES) return;
  const previous = parsedSources.get(key);
  if (previous) { parsedSourceBytes -= previous.bytes; parsedSources.delete(key); }
  parsedSources.set(key, { proof: structuredClone(proof), bytes, evaluatedAt: now }); parsedSourceBytes += bytes;
  while (parsedSources.size > 16 || parsedSourceBytes > MAX_PARSED_SOURCE_BYTES) {
    const oldest = parsedSources.keys().next().value!;
    parsedSourceBytes -= parsedSources.get(oldest)!.bytes; parsedSources.delete(oldest);
  }
}

export function verifyAppointmentEvidence(input: ReturnType<typeof prepareAppointmentEvidence>, now: number) {
  const rebuilt = prepareAppointmentEvidence(input.sources, now);
  if (stableJson(rebuilt) !== stableJson(input)) throw new Error('APPOINTMENT_PACKAGE_MISMATCH');
  return rebuilt;
}

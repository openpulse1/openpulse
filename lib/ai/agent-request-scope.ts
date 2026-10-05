import { getManifestoPartyNamesForQuery, getManifestoSourceTitlesForQuery } from '@/lib/knowledge/search';

export type AgentRequestScope = {
  domain: 'manifesto' | 'document' | null;
  years: string[];
  electionType: string | null;
  edition: string | null;
  parties: string[];
  comparison: boolean;
  correction: boolean;
  inherited: boolean;
  includeNews: boolean;
  includePmg: boolean;
  retrievalQuery: string;
  /** Source identity stays separate from topical and prior-answer search terms. */
  identityQuery: string;
};

type Turn = { role: string; content: string };
const MANIFESTO = /\bmanifestos?\b/i;
const DOCUMENT = /\b(?:constitution|popia|zondo|government gazette|statement of intent|canonical documents?)\b|\b(?:according to|in|from|stored) (?:the )?(?:report|document|act)\b/i;
const CORRECTIONS = [
  /\bi(?:['’]?m| am) talking about\b/i,
  /\bi (?:meant|mean|said)\b/i,
  /\b(?:not|no|without) (?:news|articles|pmg|parliamentary|manifestos?)\b/i,
  /\binstead of (?:news|articles|pmg)\b/i,
];
const NEWS = [
  /\b(?:articles?|media coverage|being reported|current reporting|reporting now)\b/i,
  /\bnews\s+(?:coverage|reports)\b/i,
];
const NEWS_REQUEST = /\b(?:with|and|versus|vs|latest|recent|current|include|find|search|from)\s+(?:the\s+)?news\b(.*)/i;
const PMG = /\b(?:pmg|parliamentary|parliament|committee records?)\b/i;

function withoutExcludedEvidence(text: string): string {
  return text.replace(/\b(?:not|no|without|instead of)\s+(?:news|articles?|pmg|parliamentary(?: records?)?)/gi, '');
}
function requested(text: string, domain: RegExp): boolean {
  // Negative corrections are exclusion instructions, not requests for that leg.
  return domain.test(withoutExcludedEvidence(text));
}

function newsRequested(text: string): boolean {
  const cleaned = withoutExcludedEvidence(text);
  const tail = cleaned.match(NEWS_REQUEST)?.[1];
  return NEWS.some(pattern => pattern.test(cleaned))
    || (tail !== undefined && /^\s*(?:$|[.,?!;]|\b(?:and|about|on)\b)/i.test(tail));
}

function advance(message: string, prior: AgentRequestScope | null): AgentRequestScope {
  const text = message.trim();
  const correction = CORRECTIONS.some(pattern => pattern.test(text));
  const parties = getManifestoPartyNamesForQuery(text);
  const fundingReport = /\b(?:public|private|political party|party)\s+funding\b/i.test(text)
    && /\b(?:represented parties|(?:19|20)\d{2}\s*[/-]\s*\d{2,4})\b/i.test(text)
    && (!newsRequested(text) || /\b(?:how much|received?|compared?|amounts?|totals?)\b/i.test(text));
  const namedAnalysis = /\baccording to my vote counts\b/i.test(text);
  const explicitDomain = MANIFESTO.test(text) ? 'manifesto'
    : DOCUMENT.test(text) || fundingReport || namedAnalysis ? 'document' : null;
  const explicitYears = [...new Set(text.match(/\b(?:19|20)\d{2}\b/g) ?? [])];
  const versions = text.match(/\b(?:version\s*\d+|v\d+)\b/i);
  const month = '(?:january|february|march|april|may|june|july|august|september|october|november|december)';
  const dateEdition = text.match(new RegExp(`\\b\\d{1,2}\\s+${month}\\s+\\d{4}(?:\\s+edition)?\\b`, 'i'));
  const languageEdition = text.match(/\b(?:afrikaans|setswana|isizulu|isixhosa|sesotho)\s+edition\b/i);
  const edition = versions?.[0] ?? dateEdition?.[0] ?? languageEdition?.[0]
    ?? (/\bedition\b/i.test(text) ? 'requested edition' : null);
  const comparison = /\b(?:compare|comparison|versus|vs|differences?|both)\b/i.test(text);
  const allParties = prior?.domain === 'manifesto' && prior.comparison
    && /^all(?: of (?:them|the (?:parties|manifestos)))?[.!?]?$/i.test(text);
  const partyOnly = parties.length > 0 && !/\b(?:what|who|when|why|latest|news|today|said|allegations?|charged|arrested)\b/i.test(text);
  const followUp = /^(?:and |also |what about |how about |what more |tell me more|more on |those |these |that |their |its |they |it |why\??$)/i.test(text)
    || allParties || partyOnly || (/^(?:on |about |in )/i.test(text) && text.length < 160);
  const canInherit = Boolean(prior?.domain && (correction || followUp)
    && (!explicitDomain || explicitDomain === prior.domain));
  const domain = explicitDomain ?? (canInherit ? prior!.domain : null);
  const years = explicitYears.length ? explicitYears : canInherit ? prior!.years : [];
  const electionRequest = domain === 'manifesto' || /\b(?:elections?|electoral|lge)\b/i.test(text);
  const type = electionRequest && /\b(?:local government|municipal|lge)\b/i.test(text) ? 'local government elections'
    : electionRequest && /\b(?:national|provincial) elections?\b/i.test(text) ? 'national elections' : null;
  const cycleChanged = explicitYears.length > 0 && prior?.years.some(year => !explicitYears.includes(year));
  const priorTitles = canInherit && domain === 'manifesto' ? getManifestoSourceTitlesForQuery(prior!.identityQuery) : [];
  const spansElectionTypes = priorTitles.some(title => title.includes('Local Government Elections'))
    && priorTitles.some(title => !title.includes('Local Government Elections'));
  const electionType = type ?? (canInherit && !cycleChanged && !spansElectionTypes ? prior!.electionType : null);
  const selectedParties = allParties ? [] : parties.length ? parties : canInherit ? prior!.parties : [];
  const selectedEdition = edition ?? (canInherit && !explicitYears.length && !allParties ? prior!.edition : null);
  const includeNews = !domain || newsRequested(text);
  const includePmg = !domain || requested(text, PMG);
  let retrievalQuery = text;
  if (canInherit) {
    // Corrections with no replacement subject retain the question the user is
    // correcting. Prior assistant prose supplies neither scope nor evidence.
    if (correction && !parties.length && !explicitYears.length && !type && !edition) {
      retrievalQuery = prior!.retrievalQuery;
    } else {
      const additions = [
        !explicitYears.length ? years.join(' ') : '',
        !type ? electionType : '',
        !edition && selectedEdition ? selectedEdition : '',
        !explicitDomain ? (domain === 'manifesto' ? 'manifestos' : 'canonical documents') : '',
        !parties.length ? selectedParties.join(' and ') : '',
        !comparison && prior!.comparison ? 'compare' : '',
      ].filter(Boolean);
      retrievalQuery = [text, ...additions].join(' ');
    }
  }
  // Reserve room for inherited qualifiers instead of slicing them off the end
  // of a maximum-size follow-up. The original current request is still delivered.
  if (retrievalQuery.length > 4000 && retrievalQuery.startsWith(text)) {
    const qualifiers = retrievalQuery.slice(text.length);
    retrievalQuery = text.slice(0, Math.max(0, 4000 - qualifiers.length)) + qualifiers;
  }
  let identityQuery = retrievalQuery.slice(0, 4000);
  const keepComparisonIdentity = !allParties && priorTitles.length && prior!.comparison && prior!.years.length > 1
    && !explicitYears.length && !type && !edition
    && (!parties.length || !prior!.parties.length || parties.every(party => prior!.parties.includes(party)));
  if (keepComparisonIdentity) {
    const retained = priorTitles.filter(title => !parties.length
      || getManifestoPartyNamesForQuery(title).some(party => parties.includes(party)));
    if (retained.length) identityQuery = retained.join(' versus ');
  }
  return { domain, years, electionType, edition: selectedEdition, parties: selectedParties,
    comparison: comparison || (canInherit && prior!.comparison), correction, inherited: canInherit,
    includeNews, includePmg, retrievalQuery: retrievalQuery.slice(0, 4000), identityQuery };
}

/** Reconstruct bounded request qualifiers from user turns in this tenant's
 * session. Qualifiers are search instructions; conversation is never evidence.
 * A self-contained topic change resets the scope instead of keeping it sticky. */
export function resolveAgentRequestScope(message: string, conversation: ReadonlyArray<Turn> = []): AgentRequestScope {
  let prior: AgentRequestScope | null = null;
  for (const turn of conversation.slice(-16)) {
    if (turn.role === 'user') prior = advance(turn.content, prior);
  }
  return advance(message, prior);
}

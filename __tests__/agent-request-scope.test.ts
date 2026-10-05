import { getManifestoSourceTitlesForQuery } from '@/lib/knowledge/search';
import { expect, it } from 'vitest';
import { resolveAgentRequestScope } from '@/lib/ai/agent-request-scope';

const conversation = [
  { role: 'user', content: 'compare 2026 local government manifestos' },
  { role: 'assistant', content: 'The 2024 document claims something unsupported.' },
  { role: 'user', content: 'BOSA and action SA' },
];
it.each(["im talking about the manifestos , not news", "I'm talking about manifestos, not news", 'I meant manifestos, not news', 'not news', 'without news'])('keeps user qualifiers and excludes news for a correction: %s', message => {
  const scope = resolveAgentRequestScope(message, conversation);
  expect(scope.domain).toBe('manifesto'); expect(scope.years).toEqual(['2026']);
  expect(new Set(scope.parties)).toEqual(new Set(['ActionSA', 'BOSA']));
  expect(scope.includeNews).toBe(false); expect(scope.includePmg).toBe(false);
  expect(scope.retrievalQuery).not.toContain('unsupported');
});
it.each(['What is inflation?', 'What is a point of order?', 'What is the First Amendment?', 'Latest news about BOSA', 'Why was the ANC criticised today?'])('resets qualifiers for a self-contained topic: %s', message => {
  const scope = resolveAgentRequestScope(message, conversation);
  expect(scope.domain).toBeNull(); expect(scope.years).toEqual([]);
  expect(scope.retrievalQuery).toBe(message); expect(scope.includeNews).toBe(true);
});
it('overrides the inherited cycle and drops the old edition', () => {
  const scope = resolveAgentRequestScope('and IFP 2024', [{ role: 'user', content: 'IFP 2026 manifesto V6' }]);
  expect(scope.years).toEqual(['2024']); expect(scope.edition).toBeNull();
  expect(scope.retrievalQuery).not.toContain('V6'); expect(scope.retrievalQuery).not.toContain('2026');
});
it('preserves explicit per-party comparison clauses without recomposing them', () => {
  const message = 'Compare ANC 2024 manifesto with ANC 2026 local government manifesto';
  expect(resolveAgentRequestScope(message, conversation).retrievalQuery).toBe(message);
});
it('a different document resets party and election qualifiers', () => {
  const scope = resolveAgentRequestScope('List the objectives in Constitution section 152', conversation);
  expect(scope.domain).toBe('document'); expect(scope.parties).toEqual([]); expect(scope.years).toEqual([]);
});
it('allows explicitly requested news and parliamentary comparisons', () => {
  const scope = resolveAgentRequestScope('Compare ANC 2026 manifesto with news and parliamentary records');
  expect(scope.domain).toBe('manifesto'); expect(scope.includeNews).toBe(true); expect(scope.includePmg).toBe(true);
});
it('does not mistake a named manifesto commitment for a request for news', () => {
  const scope = resolveAgentRequestScope('What is happening with the News Update commitment in the DA manifesto?');
  expect(scope.domain).toBe('manifesto'); expect(scope.includeNews).toBe(false);
});
it('assistant assertions cannot create a document scope', () => {
  const scope = resolveAgentRequestScope('BOSA and action SA', [{ role: 'assistant', content: 'Compare their 2026 manifestos V6.' }]);
  expect(scope.domain).toBeNull(); expect(scope.years).toEqual([]);
});
it('uses only the bounded current thread', () => {
  const history = [{ role: 'user', content: 'compare 2026 manifestos' }, ...Array.from({ length: 16 }, () => ({ role: 'user', content: 'What is inflation?' }))];
  expect(resolveAgentRequestScope('BOSA and action SA', history).domain).toBeNull();
});

it.each(['all', 'all of them', 'all of the manifestos'])('expands the immediate manifesto comparison within its election cycle: %s', message => {
  const scope = resolveAgentRequestScope(message, [
    { role: 'user', content: "How has LGE 2026's sentiment shifted in the last 7 days?" },
    { role: 'assistant', content: 'There are two threads and an unsupported 2024 claim.' },
    { role: 'user', content: 'compare the 2026 manifestos' },
    { role: 'assistant', content: 'Which parties would you like compared?' },
  ]);
  expect(scope.domain).toBe('manifesto'); expect(scope.years).toEqual(['2026']);
  expect(scope.comparison).toBe(true); expect(scope.inherited).toBe(true);
  expect(scope.includeNews).toBe(false); expect(scope.includePmg).toBe(false);
  expect(scope.retrievalQuery).not.toMatch(/sentiment|unsupported|two threads|2024/i);
  expect(getManifestoSourceTitlesForQuery(scope.identityQuery)).toHaveLength(9);
});
it('all expands the party selection rather than repeating the previous pair', () => {
  const scope = resolveAgentRequestScope('all', [{ role: 'user', content: 'Compare BOSA and DA 2026 manifestos' }]);
  expect(scope.parties).toEqual([]);
  expect(getManifestoSourceTitlesForQuery(scope.identityQuery)).toHaveLength(9);
});
it.each([
  [],
  [{ role: 'assistant', content: 'Compare all 2026 manifestos.' }],
  [{ role: 'user', content: 'Compare the 2026 manifestos' }, { role: 'user', content: 'What is inflation?' }],
  [{ role: 'user', content: 'Compare public and private funding in 2023/24' }],
].map(history => ({ history })))('does not create a manifesto scope for all without a current user comparison', ({ history }) => {
  const scope = resolveAgentRequestScope('all', history);
  expect(scope.domain).toBeNull(); expect(scope.inherited).toBe(false);
});
it('all issues is not a manifesto-party selection', () => {
  const scope = resolveAgentRequestScope('all issues', [{ role: 'user', content: 'Compare 2026 manifestos' }]);
  expect(scope.domain).toBeNull(); expect(scope.inherited).toBe(false);
});


it.each([
  'According to My Vote Counts, how much funding did political parties receive in 2023/24?',
  'How much public funding did represented parties receive in 2023/24, compared with private funding?',
])('routes official funding-accounting questions to document evidence: %s', message => {
  const scope = resolveAgentRequestScope(message);
  expect(scope.domain).toBe('document');
  expect(scope.includeNews).toBe(false); expect(scope.includePmg).toBe(false);
});
it('does not relabel a local-government constitutional provision as an election', () => {
  const scope = resolveAgentRequestScope('List every object of local government under section 152 of the Constitution.');
  expect(scope.domain).toBe('document'); expect(scope.electionType).toBeNull();
});
it('keeps explicit party-funding news requests on the news path', () => {
  const scope = resolveAgentRequestScope('Find the latest news about public funding in 2023/24');
  expect(scope.domain).toBeNull(); expect(scope.includeNews).toBe(true);
});


it('a mixed funding request keeps the document priority as well as requested news', () => {
  const scope = resolveAgentRequestScope('How much public funding did represented parties receive in 2023/24? Include the news.');
  expect(scope.domain).toBe('document'); expect(scope.includeNews).toBe(true);
});
it('retains the inherited cycle at the maximum follow-up size', () => {
  const message = ('BOSA and action SA ' + 'water '.repeat(700)).slice(0, 4000);
  const scope = resolveAgentRequestScope(message, [{ role: 'user', content: 'compare 2026 manifestos' }]);
  expect(scope.retrievalQuery.length).toBeLessThanOrEqual(4000);
  expect(scope.retrievalQuery).toMatch(/\b2026\b/);
  expect(getManifestoSourceTitlesForQuery(scope.identityQuery).sort()).toEqual([
    'ActionSA 2026 Local Government Elections Manifesto', 'BOSA 2026 Local Government Elections Manifesto',
  ]);
});
it.each([
  ['Compare ANC 2024 manifesto with ANC 2026 local government manifesto', ['ANC 2024 Election Manifesto', 'ANC 2026 Local Government Elections Manifesto']],
  ['Compare ANC 2024 national manifesto with DA 2026 local government manifesto', ['ANC 2024 Election Manifesto', 'DA 2026 Local Government Elections Manifesto']],
])('preserves per-party cross-cycle identity on a topical follow-up: %s', (message, titles) => {
  const scope = resolveAgentRequestScope('What about water?', [{ role: 'user', content: message as string }]);
  expect(getManifestoSourceTitlesForQuery(scope.identityQuery).sort()).toEqual([...titles].sort());
  expect(scope.electionType).toBeNull();
});

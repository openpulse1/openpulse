/**
 * Scores discovery v2 against the founder-approved golden cases on their real evidence articles.
 *
 * Each check names the mention under test and the outcome the case requires. Every occurrence of
 * that surface in the case's articles is scored; a check passes only when all occurrences do. The
 * report carries surfaces and outcomes only, never article text.
 */
import { resolveRecord, type Registry } from './resolve';

export type GoldenExpectation =
  | { person: string } | { self: true } | { newCandidate: true }
  | { kind: 'organisation' | 'place' | 'event' | 'protected_witness' | 'photo_credit' };
export type GoldenCheck = Readonly<{ case: string; surface: string; expect: GoldenExpectation }>;
export type GoldenArticle = Readonly<{ id: string; date: string; text: string }>;
export type GoldenCase = Readonly<{ id: string; evidence?: readonly { article_id?: string }[] }>;

export type Outcome = 'OK' | 'OK_ABSTAINED' | 'WRONG_PERSON' | 'MISSED' | 'NOT_REGISTERED' | 'NOT_NEW' | 'WRONG_KIND';
export type CheckResult = Readonly<{
  case: string; surface: string; result: 'PASS' | 'FAIL' | 'NOT_IN_EVIDENCE' | 'NO_ARTICLE'; outcomes: Outcome[];
}>;

const tokens = (value: string) => value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/[^\p{L}\s-]/gu, ' ').split(/[\s-]+/u).filter(Boolean);

/** True when every word of the wanted name appears in the person's name or one alias. */
export function personIs(registry: Registry, personId: string, wanted: string) {
  const person = registry.people.find(candidate => candidate.id === personId);
  if (!person) return false;
  return [person.name, ...(person.aliases ?? [])].some(name => {
    const have = new Set(tokens(name));
    return tokens(wanted).every(word => have.has(word));
  });
}

function scoreMention(registry: Registry, expect: GoldenExpectation, surface: string,
  kind: string, resolution: ReturnType<typeof resolveRecord>[number]['resolution']): Outcome {
  if ('kind' in expect) return kind === expect.kind ? 'OK' : 'WRONG_KIND';
  if (kind !== 'person') return 'WRONG_KIND';
  const resolved = resolution.level === 'resolved' ? resolution.personId : null;
  if ('person' in expect) {
    if (resolved) return personIs(registry, resolved, expect.person) ? 'OK' : 'WRONG_PERSON';
    return registry.people.some(person => personIs(registry, person.id, expect.person)) ? 'MISSED' : 'NOT_REGISTERED';
  }
  if ('self' in expect) return resolved ? (personIs(registry, resolved, surface) ? 'OK' : 'WRONG_PERSON') : 'OK_ABSTAINED';
  if (resolved) return 'WRONG_PERSON';
  return resolution.level === 'new_candidate' ? 'OK' : 'NOT_NEW';
}

export function scoreGolden(input: {
  registry: Registry; checks: readonly GoldenCheck[]; cases: readonly GoldenCase[]; articles: ReadonlyMap<string, GoldenArticle>;
}) {
  const resolvedCache = new Map<string, ReturnType<typeof resolveRecord>>();
  const resolveArticle = (article: GoldenArticle) => {
    const cached = resolvedCache.get(article.id);
    if (cached) return cached;
    const resolved = resolveRecord({ text: article.text, date: article.date }, input.registry);
    resolvedCache.set(article.id, resolved);
    return resolved;
  };
  const results: CheckResult[] = input.checks.map(check => {
    const goldenCase = input.cases.find(candidate => candidate.id === check.case);
    if (!goldenCase) throw new Error(`GOLDEN_CASE_UNKNOWN:${check.case}`);
    const articles = (goldenCase.evidence ?? []).flatMap(item => {
      const article = item.article_id ? input.articles.get(item.article_id) : undefined;
      return article ? [article] : [];
    });
    if (!articles.length) return { case: check.case, surface: check.surface, result: 'NO_ARTICLE', outcomes: [] };
    const wanted = check.surface.toLowerCase();
    const outcomes = articles.flatMap(article => resolveArticle(article)
      .filter(({ mention }) => mention.name.toLowerCase() === wanted || mention.surface.toLowerCase() === wanted)
      .map(({ mention, resolution }) => scoreMention(input.registry, check.expect, check.surface, mention.kind, resolution)));
    const result = !outcomes.length ? 'NOT_IN_EVIDENCE' : outcomes.every(outcome => outcome.startsWith('OK')) ? 'PASS' : 'FAIL';
    return { case: check.case, surface: check.surface, result, outcomes };
  });
  const all = results.flatMap(result => result.outcomes);
  const count = (outcome: Outcome) => all.filter(value => value === outcome).length;
  const personResolutions = results.flatMap(result => {
    const check = input.checks.find(item => item.case === result.case && item.surface === result.surface)!;
    return 'kind' in check.expect ? [] : result.outcomes.filter(outcome => outcome === 'OK' || outcome === 'WRONG_PERSON')
      .filter(outcome => !('newCandidate' in check.expect) || outcome === 'WRONG_PERSON');
  });
  const correct = personResolutions.filter(outcome => outcome === 'OK').length;
  // Missed rate: of the mentions that should resolve to a registered identity, how many did not.
  const expectedResolutions = results.flatMap(result => {
    const check = input.checks.find(item => item.case === result.case && item.surface === result.surface)!;
    return 'person' in check.expect ? result.outcomes.filter(outcome => outcome === 'OK' || outcome === 'MISSED' || outcome === 'WRONG_PERSON') : [];
  }).length;
  return {
    results,
    metrics: {
      checks: results.length,
      scored: results.filter(result => result.result === 'PASS' || result.result === 'FAIL').length,
      passed: results.filter(result => result.result === 'PASS').length,
      mentions: all.length,
      resolutions: personResolutions.length,
      identityPrecision: personResolutions.length ? correct / personResolutions.length : null,
      falseMerges: count('WRONG_PERSON'),
      missed: count('MISSED'),
      missedRate: expectedResolutions ? count('MISSED') / expectedResolutions : null,
      notRegistered: count('NOT_REGISTERED'),
      wrongKind: count('WRONG_KIND'),
      notNew: count('NOT_NEW'),
    },
  };
}

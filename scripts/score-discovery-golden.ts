/**
 * Scores discovery v2 on the golden cases' evidence articles, against two registers: the admitted
 * Milestone 2 records alone, and those plus the golden fixture identities.
 *
 * Usage: tsx scripts/score-discovery-golden.ts <articles.jsonl> <publication-package.json> <abs 0700 out dir>
 * articles.jsonl holds {id, date, text} per line, exported privately; the report holds no article text.
 */
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRegistry } from '../lib/entities/discovery-v2/registry';
import { scoreGolden, type GoldenArticle, type GoldenCheck } from '../lib/entities/discovery-v2/golden-score';
import type { Registry } from '../lib/entities/discovery-v2/resolve';

const GOLDEN = resolve(import.meta.dirname, '../docs/phase-3/entity-intelligence/golden-set');

// Reviewed institution heads (8 Dec 2026 reviewed facts); undated, so they count from the review day.
const HEADS = [
  ['npa', 'National Prosecuting Authority', 'Andy Mothibi', 'National Director of Public Prosecutions', 'substantive'],
  ['agsa', 'Auditor-General of South Africa', 'Tsakani Maluleke', 'Auditor-General', 'substantive'],
  ['sars', 'South African Revenue Service', 'Johnstone Makhubu', 'Commissioner', 'substantive'],
  ['saps', 'South African Police Service', 'Fannie Masemola', 'National Commissioner', 'substantive'],
  ['idac', 'Investigating Directorate Against Corruption', 'Ntuthuzelo Vanara', 'Head', 'acting'],
  ['bma', 'Border Management Authority', 'Mike Masiapato', 'Commissioner', 'substantive'],
  ['sahrc', 'South African Human Rights Commission', 'Chris Nissen', 'Chairperson', 'substantive'],
] as const;

export function registers(payload: {
  parliament: { linked: Parameters<typeof buildRegistry>[0]['members'] };
  cabinet: { entries: Parameters<typeof buildRegistry>[0]['cabinet'] };
  police: { facts: Parameters<typeof buildRegistry>[0]['police'] };
}, fixture: { people: { name: string; context: string[] }[] }) {
  const production = buildRegistry({
    policeVerifiedOn: '2026-11-25', cabinetCapturedOn: '2026-12-08', headsVerifiedOn: '2026-12-08',
    members: payload.parliament.linked, cabinet: payload.cabinet.entries,
    police: payload.police.facts.map(fact => ({ ...fact, effectiveDate: null, departureDate: null })),
    heads: HEADS.map(([body, bodyName, personName, headTitle, status]) => ({
      body, bodyName, personName, headTitle, status, effectiveDate: null, departureDate: null })),
  });
  const known = new Set(production.people.flatMap(person => [person.name, ...(person.aliases ?? [])].map(name => name.toLowerCase())));
  const withFixture: Registry = {
    offices: production.offices,
    people: [...production.people, ...fixture.people.filter(person => !known.has(person.name.toLowerCase()))
      .map(person => ({ id: `golden:${person.name}`, name: person.name, context: person.context }))],
  };
  return { production, withFixture };
}

function main([articlesPath, packagePath, out, ...extra]: string[]) {
  if (!articlesPath || !packagePath || !out || !isAbsolute(out) || extra.length) throw new Error('GOLDEN_SCORE_USAGE');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  if ((statSync(out).mode & 0o077) !== 0) throw new Error('GOLDEN_SCORE_OUT_DIR_NOT_PRIVATE');
  const articles = new Map(readFileSync(articlesPath, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as GoldenArticle).map(article => [article.id, article]));
  const { cases } = JSON.parse(readFileSync(join(GOLDEN, 'cases-v1.json'), 'utf8'));
  const { checks } = JSON.parse(readFileSync(join(GOLDEN, 'discovery-checks-v1.json'), 'utf8')) as { checks: GoldenCheck[] };
  const fixture = JSON.parse(readFileSync(join(GOLDEN, 'fixture-identities-v1.json'), 'utf8'));
  const { payload } = JSON.parse(readFileSync(packagePath, 'utf8'));
  const { production, withFixture } = registers(payload, fixture);
  const report = Object.fromEntries(Object.entries({ production, withFixture })
    .map(([name, registry]) => [name, scoreGolden({ registry, checks, cases, articles })]));
  const file = join(out, 'golden-score.json');
  writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  for (const [name, { metrics, results }] of Object.entries(report)) {
    console.log(name, JSON.stringify(metrics));
    for (const result of results) if (result.result !== 'PASS') console.log(`  ${result.case} ${result.surface}: ${result.result} ${[...new Set(result.outcomes)].join(',')}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));

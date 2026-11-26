import { describe, expect, it } from 'vitest';
import { gazetteRelevance } from '@/lib/official-documents/gazette-relevance';

// Real Government Gazette notice titles from the govza-notices catalogue (Sept to Nov 2026).
const cases: Array<[string, string, string]> = [
  ["Commission’s Act: Judicial Commission of Inquiry: Amendment of term", 'political', 'commissions_of_inquiry'],
  ['Electoral Commission Act: Registration of Political Parties', 'political', 'elections'],
  ['Local Government: Municipal Electoral Act: Election Timetable for Revote in Voting District', 'political', 'elections'],
  ['Remuneration of Public Office-bearers: Determination of upper limits of Salaries, Allowances and benefits', 'political', 'office_bearers'],
  ["National Prosecuting Authority Amendment Bill, 2026: Notice of intention to introduce a Private Member’s Bill", 'political', 'chapter_9_and_justice'],
  ['Special Investigating Units and Special Tribunals Act: Referral of matters to existing Special Investigating Unit', 'political', 'investigations'],
  ["Notice of withdrawal of proposed legislation: Speaker’s notice in terms of National Assembly Rule 277", 'political', 'parliament'],
  ['Stock Theft Act: Draft Stock Theft Amendment Bill, 2026: Comments invited', 'political', 'bills'],
  ['National Energy Act: Draft National Energy Efficiency Strategy (NEES) 2025-35: Comments invited', 'policy', 'policy_documents'],
  ['Health Professions Act: Regulations defining the Scope of the Profession of Physiotherapy: Comments invited', 'routine', 'professions'],
  ['Customs and Excise Act: Amendment to Part 5A of Schedule No. 1 (No. 1/5A/187) (English/ Afrikaans)', 'routine', 'customs_schedules'],
  ['Land Reform (Labour Tenants) Act: Portion 3 of the farm Florence 78 IT - Comments invited', 'routine', 'land_claims'],
  ['Restitution of Land Rights Act: (Remaining Extent) Farm Martin “A” No. 27 and Farm Bloemhoek No. 330: Comments', 'routine', 'land_claims'],
  ['Labour Relations: Registration of a Trade Union: Inyakanyaka Union (LR 2/6/2/3883)', 'routine', 'labour_registrations'],
  ['Labour Relations Act: National Transport Security and Allied Workers (NATSAWU) (LR 2/6/2/3878)', 'routine', 'labour_registrations'],
  ['Air Service Licensing Act: Application for the grant or amendment of domestic air service licence', 'routine', 'licences'],
  ['Competition Act (89/1998), as amended: Competition Tribunal: Notification of complaint referral', 'routine', 'competition_cases'],
  ['Administration of Estates Act (66/1965), as amended: Guardian’s Fund: Master of the Free State High Court', 'routine', 'estates_and_unclaimed'],
  ['Banks Act: Change of name: Capitec Bank Holdings Limited', 'routine', 'financial_licensing'],
  ['Standards Act: Withdrawal of Ministerial Directive on Pre-Export Verification for Certain Chinese Imports', 'policy', 'policy_documents'],
];

describe('gazetteRelevance', () => {
  it.each(cases)('%s', (title, tier, rule) => {
    expect(gazetteRelevance(title)).toEqual({ tier, rule });
  });

  it('keeps school governing body elections and professional board constitutions out of the political tier', () => {
    expect(gazetteRelevance('South African Schools Act: Announcing 2027 School Governing Bodies (SGB) Elections').tier).not.toBe('political');
    expect(gazetteRelevance('Health Professions: Regulations relating to the Constitution of the Professional Board for Radiography').tier)
      .toBe('routine');
  });

  it('sends a title that matches no rule to review instead of deciding', () => {
    expect(gazetteRelevance('Merchandise Marks Act: Final notice on the permission to use the national flag'))
      .toEqual({ tier: 'unclassified', rule: 'none' });
  });

  it('normalises spacing and compatibility characters before matching', () => {
    expect(gazetteRelevance('  Electoral Commission   Act:  Registration of Political Parties ').rule).toBe('elections');
  });
});

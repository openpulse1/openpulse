/**
 * Sorts Government Gazette notices by their relevance to political intelligence, from the title
 * alone. Titles take the form "<Act>: <subject>". Routine administration (customs schedules,
 * individual land claims, bargaining-council extensions, licences, standards) is kept out of
 * PULSE; political and policy notices are candidates for review. A title matching no rule is
 * "unclassified" and goes to review, never silently in or out.
 */
export type GazetteTier = 'political' | 'policy' | 'routine' | 'unclassified';
export interface GazetteRelevance { tier: GazetteTier; rule: string }

type Rule = readonly [name: string, pattern: RegExp];

// Checked first: notices about office-bearers, elections, state institutions and new law.
const POLITICAL: readonly Rule[] = [
  ['elections', /^(?!.*school governing).*\b(electoral|elections?|municipal (structures|systems)|demarcation)\b/i],
  ['office_bearers', /\b(public office[- ]bearers?|remuneration of (public )?office|members of parliament|members of the executive)\b/i],
  ['party_funding', /\bpolitical part(y|ies)\b/i],
  ['commissions_of_inquiry', /\b(commissions? act|commission of inquiry|judicial commission)\b/i],
  ['constitution', /\bconstitution of the republic\b|\bconstitution(al)? amendment\b|\bconstitutional court\b/i],
  ['chapter_9_and_justice', /\b(public protector|auditor-general|human rights commission|prosecuting authority|police service|independent police investigative|intelligence|state security|prevention (and combating )?of corrupt)/i],
  ['governance', /\b(intergovernmental|traditional (and khoi-san )?leadership|public administration management|public service act|national unity and reconciliation|expropriation|disaster management act: declaration)\b/i],
  ['investigations', /\bspecial investigating units?\b|\bspecial tribunals?\b/i],
  ['parliament', /\b(national assembly|national council of provinces|speaker'?s notice|private member'?s bill)\b/i],
  ['bills', /\bbill\b(?!board)/i],
];

// Routine administration: individual applications, schedules, registrations and licences.
const ROUTINE: readonly Rule[] = [
  ['customs_schedules', /^customs and excise\b/i],
  ['trade_remedies', /\binternational trade (administration )?commission\b|\banti-dumping\b|\btariff (structure|amendment)\b/i],
  ['estates_and_unclaimed', /\b(administration of estates|guardian'?s fund|unclaimed monies)\b/i],
  ['agriculture_registers', /\b(plant breeders|production area|produksiegebied|marketing of agricultural products|animal improvement|agricultural produce agents)\b/i],
  ['financial_licensing', /(?:^(?:the )?banks act|\bexchange control regulations|\bfinancial markets act|\bauthori[sz]ed dealer)\b/i],
  ['institution_registrations', /\bhigher education act: (amendment: )?(notice: )?(intent to cancel|cancellation)\b|\bwater user association\b|\birrigation board\b/i],
  ['property_and_names', /\b(upgrading of land tenure|deeds registries|geographical names|protected areas act: declaration|national roads act: declaration)\b/i],
  ['court_and_peace_officers', /\b(superior courts act: court order|declaration of peace officers)\b/i],
  // No \b after ")": a word boundary never follows a closing parenthesis and a space.
  ['land_claims', /^(restitution of land rights\b|land reform \(labour tenants\))/i],
  ['labour_registrations', /(?:\(LR ?2\/6\/2\/)|(?:^labour relations( act)?\b.*\b(bargaining council|trade union|employers'? organi[sz]ation|registration|extension|variation of scope))/i],
  ['licences', /\b(air services? licensing|international air service act|foreign operator'?s permit|petroleum products act|electronic communications act: .*licen[cs]e|licen[cs]e (application|amendment))/i],
  ['standards', /^(?!.*\bministerial directive\b).*\b(compulsory specifications?|standards act|regulator for compulsory)\b/i],
  ['appointments_to_boards', /\b(call for (nominations|applications)|(invitation for )?nominations? (of|for) (candidates|persons|members)|appeal board|council members for)\b/i],
  ['professions', /\b(health professions( act)?|auditing profession|audit profession act|\w+ profession act|(construction|project) management profession|architectural profession|planning profession|pharmacy act|veterinary)\b/i],
  ['schedules_and_forms', /\b(medicines and related substances: schedules|regulations relating to forms|extension of (the )?date to request|consumer price index adjusted tariffs)\b/i],
  ['qualifications', /\bnational qualifications framework\b/i],
  ['exchange_control', /\bcurrency and exchanges\b/i],
  ['bbbee_marks', /\bb-bbee\b.*\bapplication\b/i],
  ['competition_cases', /\bcompetition (tribunal|commission|act)\b.*\b(complaint referral|notification of (revocation|conditional))/i],
  ['register_removals', /\bremov(ed|al) (of contractors|from the register)\b/i],
];

// Policy: strategy, white papers, and regulations opened for public comment.
const POLICY: readonly Rule[] = [
  ['policy_documents', /\b(white paper|green paper|policy|strategy|framework|master ?plan|guidelines|guidance|ministerial directive|discussion document|inquiry|transparency report|determination)\b/i],
  ['regulations_for_comment', /\b(draft )?regulations?\b.*\bcomments? invited\b|\bcomments? invited\b/i],
  ['budget_and_finance', /\b(public finance management|money bills|appropriation|division of revenue|municipal finance management)\b/i],
];

const first = (rules: readonly Rule[], title: string) => rules.find(([, pattern]) => pattern.test(title))?.[0];

export function gazetteRelevance(title: string): GazetteRelevance {
  const text = title.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const political = first(POLITICAL, text);
  if (political) return { tier: 'political', rule: political };
  const routine = first(ROUTINE, text);
  if (routine) return { tier: 'routine', rule: routine };
  const policy = first(POLICY, text);
  if (policy) return { tier: 'policy', rule: policy };
  return { tier: 'unclassified', rule: 'none' };
}

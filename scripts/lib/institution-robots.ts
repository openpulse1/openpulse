const crawlers = [
  '*', 'openpulse', 'gptbot', 'oai-searchbot', 'chatgpt-user', 'claudebot', 'claude-searchbot',
  'claude-user', 'anthropic-ai', 'claude-web', 'google-extended', 'perplexitybot',
  'perplexity-user', 'ccbot', 'bytespider', 'amazonbot', 'applebot-extended',
  'meta-externalagent', 'meta-externalfetcher', 'cohere-ai', 'diffbot', 'mistralai-user',
  'duckassistbot', 'youbot',
];

type Rule = { allow: boolean; pattern: string; specificity: number };
type Group = { agents: string[]; rules: Rule[]; hasRules: boolean };

function normalisePath(value: string) {
  return value.replace(/%[0-9a-f]{2}/giu, octet => {
    const decoded = String.fromCharCode(Number.parseInt(octet.slice(1), 16));
    return /^[A-Za-z0-9._~-]$/u.test(decoded) ? decoded : octet.toUpperCase();
  }).replace(/[^\x00-\x7F]/gu, character => encodeURIComponent(character));
}

function* directives(raw: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (/<(?:!doctype|html|head|body)\b/iu.test(text)) throw new Error('ROBOTS_UNREADABLE');
  for (const line of text.split(/\r\n|\r|\n/u)) {
    const directive = line.split('#', 1)[0]!.trim();
    if (!directive) continue;
    const colon = directive.indexOf(':');
    if (colon < 1) throw new Error('ROBOTS_UNREADABLE');
    const name = directive.slice(0, colon).trim().toLowerCase();
    if (!/^[\w-]+$/u.test(name)) throw new Error('ROBOTS_UNREADABLE');
    yield { name, value: directive.slice(colon + 1).trim() };
  }
}

function addRule(group: Group | undefined, value: string, allow: boolean) {
  if (!group) throw new Error('ROBOTS_UNREADABLE');
  group.hasRules = true;
  if (!value) return;
  // RFC 9309 paths start with '/'; a leading '*' wildcard is a common, unambiguous extension.
  if (!value.startsWith('/') && !value.startsWith('*')) throw new Error('ROBOTS_UNREADABLE');
  const pattern = normalisePath(value);
  group.rules.push({ pattern, allow, specificity: pattern.replace(/\*/gu, '').replace(/\$$/u, '').length });
}

function parseGroups(raw: Buffer): Group[] {
  const groups: Group[] = [];
  let group: Group | undefined;
  for (const { name, value } of directives(raw)) {
    if (name === 'user-agent') {
      if (!value) throw new Error('ROBOTS_UNREADABLE');
      if (!group || group.hasRules) {
        group = { agents: [], rules: [], hasRules: false };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase().split(/[/\s]/u, 1)[0]!);
    } else if (name === 'allow' || name === 'disallow') {
      addRule(group, value, name === 'allow');
    }
  }
  return groups;
}

function matchesPath(pattern: string, path: string) {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const prefix = parts.shift()!;
  if (!path.startsWith(prefix)) return false;
  if (!parts.length) return !anchored || path === prefix;

  let offset = prefix.length;
  const suffix = anchored ? parts.pop()! : '';
  if (!path.endsWith(suffix)) return false;
  const limit = path.length - suffix.length;
  if (offset > limit) return false;
  for (const part of parts) {
    const start = path.indexOf(part, offset);
    if (start < 0 || start + part.length > limit) return false;
    offset = start + part.length;
  }
  return true;
}

function rulesFor(groups: Group[], crawler: string) {
  const exact = groups.filter(group => group.agents.includes(crawler));
  return (exact.length ? exact : groups.filter(group => group.agents.includes('*')))
    .flatMap(group => group.rules);
}

/** A policy that blocks any checked crawler from any planned page blocks the host. */
export function robotsAllowsCapture(raw: Buffer, urls: readonly string[]) {
  const groups = parseGroups(raw);
  const paths = urls.map(url => {
    const target = new URL(url);
    return normalisePath(target.pathname + target.search);
  });
  return crawlers.every(crawler => {
    const rules = rulesFor(groups, crawler);
    return paths.every(path => {
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!matchesPath(rule.pattern, path)) continue;
        if (!best || rule.specificity > best.specificity || (rule.specificity === best.specificity && rule.allow)) {
          best = rule;
        }
      }
      return best?.allow ?? true;
    });
  });
}

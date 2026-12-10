import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';

const surnameParticles = new Set(['van', 'von', 'der', 'den', 'de', 'du', 'le', 'la', 'del', 'da', 'di']);
const professionalSuffixes = new Set(['sc', 'kc', 'qc']);

function nameParts(name: string) {
  const words = normalizeEntityName(name).split(' ');
  if (words.length > 2 && professionalSuffixes.has(words.at(-1)!)) words.pop();
  let surnameStart = words.length - 1;
  while (surnameStart > 1 && surnameParticles.has(words[surnameStart - 1])) surnameStart--;
  return { surname: words.slice(surnameStart).join(' '), givenNames: words.slice(0, surnameStart) };
}

function oneEditApart(left: string[], right: string[]) {
  if (Math.abs(left.length - right.length) > 1) return false;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  const mismatch = shorter.findIndex((letter, index) => letter !== longer[index]);
  if (mismatch < 0) return longer.length === shorter.length + 1;
  const skip = shorter.length === longer.length ? 1 : 0;
  return shorter.slice(mismatch + skip).every((letter, index) => letter === longer[mismatch + 1 + index]);
}

/** A candidate blocks a new person and can support reuse only with a separate founder decision. */
export function m2PersonNameCandidate(name: string, other: string) {
  const left = nameParts(name);
  const right = nameParts(other);
  if (left.surname !== right.surname) return false;
  return left.givenNames.some(given => right.givenNames.some(candidate => {
    if (given === candidate) return true;
    const a = Array.from(given);
    const b = Array.from(candidate);
    return (a.length >= 4 && b.length >= 4 && a.slice(0, 4).every((letter, i) => letter === b[i]))
      || oneEditApart(a, b);
  }));
}

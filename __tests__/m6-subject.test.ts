import { it, expect } from 'vitest';
import fixture from '../docs/phase-3/entity-intelligence/golden-set/fixture-identities-v1.json';
import golden from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import { classify, resolveSubjects, sameMatter } from '../lib/entities/m6/subject';

const people = fixture.people.map((p,i) => ({ ...p, id:String(i) }));
const date = '2026-12-17';
const registry = { people, offices:[] };
it('keeps the three golden surname pairs distinct even when one identity is pending', () => {
  const pending = golden.cases.find(c => c.id === 'A9')!;
  const all = [...people,{ name:String(pending.expected.resolve),id:'pending',context:[] }];
  for (const i of [0,2,5]) {
    const surname = all[i].name.split(' ').at(-1)!;
    const matches = all.filter(p => p.name.endsWith(' '+surname));
    expect(matches.length).toBeGreaterThan(1);
    expect(resolveSubjects(surname,{people:all,offices:[]},date).blocked).toBe(true);
    for (const p of matches) expect(resolveSubjects(p.name,{people:all,offices:[]},date).people.map(x=>x.id)).toEqual([p.id]);
  }
});
it('keeps the golden mayor as one identity and resolves the second person from answer order', () => {
  const mayor = people[11];
  expect(resolveSubjects('Mayor '+mayor.name,{people:[mayor,mayor],offices:[]},date).people).toHaveLength(1);
  expect(resolveSubjects('the second person',registry,date,people[3].name+' and '+mayor.name).people).toEqual([mayor]);
  expect(resolveSubjects('the second person',registry,date).blocked).toBe(true);
  expect(resolveSubjects('Who is Unlisted Example?',registry,date).unknown).toBe('Unlisted Example');
});
it('distinguishes suspended and acting holders and respects dates', () => {
  const office='minister-of-police';
  const r = { offices:[{ key:office,phrases:['police minister'] }],
    people: (['suspended','acting'] as const).map((status,i) => ({
      id:status,name:['Senzo Mchunu','Firoz Cachalia'][i],context:[],
      offices:[{ office, status, from:'2026-12-01', to:'2026-12-17' }],
    })) };
  for (const p of r.people) expect(resolveSubjects(p.offices[0].status+' police minister',r,date).people).toEqual([p]);
  expect(resolveSubjects('police minister',r,'2025-01-01').people).toEqual([]);
});
it('requires both issuer and reference for a matter match', () => {
  const a = {issuer:'one',reference:'file-1'};
  expect(sameMatter(a,{...a,reference:'file-2'})).toBe(false);
  expect(sameMatter(a,{...a,issuer:'two'})).toBe(false);
  expect(sameMatter(a,a)).toBe(true);
});
it('chooses the evidence class before ranking', () => {
  expect(['what happened','promises','Parliament','testimony','role','relationship','how many','what is it','explain']
    .map(classify)).toEqual(['events','promises','parliament','testimony','office','relationship','results','definition','general']);
});

it('requires distinguishing dated context when full names coincide', () => {
  const people = ['one','two'].map((id,i)=>({ id,name:'Shared Example',context:[id],
    offices:[{ office:'chair',status:'acting' as const,from:'2025-01-01',to:i ? '2027-01-01' : '2025-12-31' }] }));
  const shared = {people,offices:[{key:'chair',phrases:['chairperson']}]};
  expect(resolveSubjects('Shared Example',shared,date).blocked).toBe(true);
  expect(resolveSubjects('Chairperson Shared Example',shared,date).people).toEqual([people[1]]);
  expect(resolveSubjects('Chairperson Shared Example one',shared,date).blocked).toBe(true);
});

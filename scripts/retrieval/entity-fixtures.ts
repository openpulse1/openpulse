import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { resolveSubjects } from '../../lib/entities/m6/subject';
import { assemble } from '../../lib/entities/m6/runtime';
import { refusal } from '../../lib/entities/m6/evidence';

const matter = z.object({ issuer:z.string(),reference:z.string() });
const pack = z.object({
  version:z.literal('m6-fixture-v1'), day:z.iso.date(), sha256:z.string(),
  people:z.array(z.object({id:z.string(),name:z.string(),context:z.array(z.string())})),
  cases:z.array(z.object({
    key:z.string(), question:z.string(), previous:z.string().optional(), matter:matter.optional(),
    ids:z.array(z.string()), expected:z.array(z.string()), outcome:z.enum(['sufficient','partial','insufficient']),
    pool:z.array(z.object({
      id:z.string().optional(),date:z.string().optional(),text:z.string(),citation:z.string(),status:z.string().optional(),
      type:z.enum(['office','news','commission','pmg','manifesto','results','document']),
      tier:z.enum(['headline','full','medium']).optional(),matter:matter.optional(),
    })),
  })).nonempty(),
});

export function runEntityFixtures(path:string, output:string, seal:(v:Record<string,unknown>)=>string) {
  const input = JSON.parse(readFileSync(path,'utf8'));
  if (input.sha256 !== seal(input)) throw Error('ENTITY_SEAL_MISMATCH');
  const set = pack.parse(input);
  const rows = set.cases.map(c => {
    const r = resolveSubjects(c.question,{ people:set.people,offices:[] },set.day,c.previous);
    const { selection:s,reply } = assemble(r,c.pool,c.matter);
    const citations = s.delivered.map(p => p.citation);
    // An extractive fixture answer tests which evidence reached the answer boundary.
    const answer = reply ?? s.delivered.map(p=>[p.date,p.status,p.text,'['+p.citation+']'].filter(Boolean).join(' ')).join('\n');
    const pass = JSON.stringify(s.ids)===JSON.stringify(c.ids) && s.outcome===c.outcome &&
      JSON.stringify(citations)===JSON.stringify(c.expected) && (c.expected.length>0 || answer===refusal) &&
      s.delivered.every(p=>!p.id || c.ids.includes(p.id));
    return { key:c.key,question:c.question,subjects:s.ids,topics:r.subjects,kind:s.kind,sufficiency:s.outcome,
      gaps:s.missing,passages:s.delivered,answer,pass };
  });
  const result = { fixtureOnly:true,pack:set.sha256,rows };
  writeFileSync(output,JSON.stringify({...result,sha256:seal(result)},null,2)+'\n',{mode:0o600,flag:'wx'});
  return { cases:rows.length, failures:rows.filter(row=>!row.pass).length };
}

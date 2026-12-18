import { createHash } from 'node:crypto';
import { expect,it,vi } from 'vitest';
import type { AgentContext } from '@/types';
import { resolveSubjects } from '../lib/entities/m6/subject';
import { articleTier, refusal, type Passage } from '../lib/entities/m6/evidence';
import { assemble, articlePassage, entityFirst, mode, unknownArticleIds } from '../lib/entities/m6/runtime';

const registry = { people:[{ name:'Member Example',id:'one',context:[] }],offices:[] };
const subject = resolveSubjects('Member Example news',registry,'2026-12-17');
const item: Passage = { id:'one',text:'Reported event',date:'2026-12-14',type:'news',citation:'report' };

it('restricts delivery to proven subjects, source, place and period', () => {
  expect(assemble(subject,[{...item,id:'two'}, {...item,level:'unresolved'}, {...item,date:'2027-01-01'},
    {...item,type:'manifesto'},item]).selection.delivered).toEqual([item]);
  expect(assemble(resolveSubjects('Member Example in Knysna',registry,'2026-12-17'),[item]).reply).toBe(refusal);
  expect(assemble(subject,[{...item,tier:'headline'}]).reply).toBe(refusal);
  expect(articleTier('<p>word</p>'.repeat(59))).toBe('headline');
  expect(articleTier('word '.repeat(60))).toBe('medium');
  expect(articleTier('word '.repeat(700))).toBe('full');
  expect(articleTier('word '.repeat(700),'headline')).toBe('headline');
});
it('does not use a stale article or an adjacent sentence', () => {
  const a = { id:'a',title:'First. Second.',published_at:'2026-01-01',length_tier:null,content:null,source_name:'p',url:null };
  const link = {record_id:'a',day:a.published_at,digest:createHash('sha256').update(a.title).digest('hex'),
    start_char:0,end_char:5,source:'articles',tier:null,document_ref:[],page_offset:0};
  expect(articlePassage(a,link,'one')?.text).toBe('First');
  expect(articlePassage({...a,title:'Changed'},link,'one')).toBeNull();
});
it('discloses contradictory offices and weak coverage', () => {
  const office = {...item,type:'office' as const};
  expect(assemble({...subject,kind:'office'},[office,{...office,status:'suspended'}]).selection.missing)
    .toContain('contradictory_roles');
  expect(assemble({...subject,window:{...subject.window,from:'2026-01-01'}},[item]).selection.outcome).toBe('partial');
});
it('keeps off and shadow out of the answer and logs no text even on errors', async () => {
  const spy = vi.spyOn(console,'info').mockImplementation(()=>{});
  try {
    expect(mode(undefined)).toBe('off');
    expect(await entityFirst('off',null,'private question','',{} as AgentContext)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(await entityFirst('shadow',null,'private question','',{} as AgentContext)).toBeNull();
    expect(JSON.stringify(spy.mock.calls)).not.toContain('private question');
    expect((await entityFirst('on',null,'private question','',{} as AgentContext))?.reply)
      .toBe('Insufficient OpenPulse context to answer this question.');
  } finally { spy.mockRestore(); }
});

it('cannot use another subject to promote an unsupported headline', () => {
  const pair = {...subject,people:[...subject.people,{ name:'Other Member',id:'two',context:[] }]};
  const result = assemble(pair,[item,{...item,id:'two',tier:'headline'}]).selection;
  expect(result.delivered).toEqual([item]);
  expect(result.outcome).toBe('partial');
});

it('limits unknown searches to ten recent titles within 180 days',async () => {
  const chain = () => vi.fn().mockReturnThis();
  const db = {from:chain(),select:chain(),gte:chain(),lte:chain(),ilike:chain(),order:chain(),limit:chain(),
    abortSignal:vi.fn().mockResolvedValue({data:[{id:'one'}]})};
  const now = Date.UTC(2026,11,18);
  expect(await unknownArticleIds(db as never,'Fixture',new AbortController().signal,now)).toEqual(['one']);
  expect(db.gte).toHaveBeenCalledWith('published_at',new Date(now-180*86400000).toISOString());
  expect(db.lte).toHaveBeenCalledWith('published_at',new Date(now).toISOString());
  expect(db.ilike.mock.calls).toEqual([['title','%Fixture%']]);
  expect(db.limit).toHaveBeenCalledWith(10);
});

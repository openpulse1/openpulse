import { queueResearch } from './research';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentContext } from '@/types';
import { loadPublishedRegistry } from '../../../azure/scheduler/src/discovery/worker';
import { contains, resolveSubjects, type Topic, type Matter, type Resolution } from './subject';
import { articleTier, evidenceInstructions, refusal, selectEvidence, type Passage } from './evidence';

type Article = { id: string; title: string; content: string|null; source_name: string; url: string|null;
  length_tier: Passage['tier']|null; published_at:string|null };
type Link = { record_id:string; source:string; day:string; digest:string; start_char:number; end_char:number;
  tier:Passage['tier']|null; document_ref:string[]; page_offset:number };
type Bundle = { id:string; records:Link[]; offices:{ office:string; title:string; portfolio:string;
  effective_date:string; departure_date:string; office_status:string; publication_hash:string; review_until:string }[] };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export function articlePassage(a: Article, link: Link, id: string): Passage | null {
  const raw = a.title + (a.content === null ? '' : '\n\n'+a.content);
  if (link.record_id !== a.id || hash(raw) !== link.digest || a.published_at?.slice(0,10) !== link.day ||
    !Number.isInteger(link.start_char) || !Number.isInteger(link.end_char) || link.start_char < 0 ||
    link.end_char <= link.start_char || link.end_char > raw.length) return null;
  // Never deliver a whole multi-person story for a single corrected occurrence.
  const left = raw.slice(0,link.start_char).split(/[.!?\n]/u).at(-1)!.slice(-240);
  const right = raw.slice(link.end_char).split(/[.!?\n]/u)[0].slice(0,500);
  return { id, date:link.day, text:left + raw.slice(link.start_char,link.end_char) + right,
    type:'news', tier:articleTier(a.content,a.length_tier ?? link.tier),
    citation:[a.source_name,link.day,a.url ?? a.id].join(' ') };
}

function corpus(c: AgentContext): Passage[] {
  const passages: Passage[] = [];
  for (const k of c.knowledge_chunks ?? []) {
    const title = k.document_name;
    const type = /manifesto/i.test(title) ? 'manifesto' : /commission|inquiry/i.test(title) ? 'commission'
      : /election results/i.test(title) ? 'results' : 'document';
    passages.push({ type, citation:[title,k.section].filter(Boolean).join(' '),text:k.chunk_text.slice(0,1400) });
  }
  for (const p of c.pmg_records ?? []) passages.push({ type:'pmg', date:p.published_at?.slice(0,10),
    text:p.chunk_text.slice(0,1400),citation:p.source_url ?? p.document_name });
  return passages;
}

export async function unknownArticleIds(db: SupabaseClient, name: string, signal: AbortSignal, now = Date.now()) {
  if (!/^[\p{L} '-]{3,90}$/u.test(name)) return [];
  const {data,error} = await db.from('articles').select('id')
    .gte('published_at',new Date(now-180*86400000).toISOString())
    .lte('published_at',new Date(now).toISOString())
    .ilike('title','%'+name+'%').order('published_at',{ascending:false}).limit(10).abortSignal(signal);
  if (error) throw Error('ARTICLE_READ');
  return (data ?? []).map(row => row.id);
}

async function read(db: SupabaseClient, r: Resolution, c: AgentContext, signal: AbortSignal) {
  if (r.blocked) return [];
  const pool: Passage[] = [];
  const docs = corpus(c);
  if (!r.people.length) {
    const ids = r.unknown ? await unknownArticleIds(db,r.unknown,signal)
      : [...c.top_articles,...c.relevant_historical_articles ?? []].map(a=>a.id).filter(Boolean).slice(0,30);
    if (ids.length) {
      const { data,error } = await db.from('articles').select('id,title,content,source_name,url,published_at,length_tier')
        .in('id',ids).abortSignal(signal);
      if (error) throw Error('ARTICLE_READ');
      for (const a of data as Article[]) {
        const offset = r.unknown ? Math.max(0,(a.content ?? '').toLowerCase().indexOf(r.unknown.toLowerCase())-240) : 0;
        const text = a.title+'\n'+(a.content ?? '').slice(offset,offset+900);
        if (r.unknown && !contains(text,r.unknown)) continue;
        pool.push({ type:'news',tier:articleTier(a.content,a.length_tier),
        date:a.published_at?.slice(0,10),text,
        citation:a.url ?? a.source_name });
      }
    }
    return pool.concat(docs);
  }
  const result = await db.rpc('m6_entity_evidence',{ p_ids:r.people.map(p=>p.id),p_from:r.window.from,
    p_to:r.window.to,p_limit:40 }).abortSignal(signal);
  if (result.error) throw Error('EVIDENCE_READ');
  const bundles = result.data as Bundle[];
  const ids = bundles.flatMap(b=>b.records.filter(l=>l.source==='articles').map(l=>l.record_id));
  const articles = new Map<string,Article>();
  if (ids.length) {
    const { data,error } = await db.from('articles').select('id,title,content,source_name,url,published_at,length_tier')
      .in('id',ids).abortSignal(signal);
    if (error) throw Error('ARTICLE_READ');
    for (const a of data as Article[]) articles.set(a.id,a);
  }
  for (const b of bundles) {
    for (const o of b.offices) {
      const text = [o.office,o.title,o.portfolio].filter(Boolean).join(' ');
      if (text) pool.push({ id:b.id, type:'office',date:o.effective_date ?? undefined, until:o.departure_date ?? undefined,
        status:o.office_status, reviewUntil:o.review_until, text,citation:'Publication '+o.publication_hash });
    }
    for (const l of b.records) {
      const a = articles.get(l.record_id);
      if (l.source==='articles' && a) {
        const passage = articlePassage(a,l,b.id);
        if (passage) pool.push(passage);
      } else if (l.source==='official_document_versions') {
        // Only already released passages, never raw review pages.
        for (const d of docs) if (hash(d.text) === l.digest) pool.push({ ...d,id:b.id,date:l.day });
      }
    }
  }
  return pool;
}

export type Mode = 'off'|'shadow'|'on';
export function mode(value: string|undefined): Mode {
  return value==='shadow' || value==='on' ? value : 'off';
}
export function assemble(r: Resolution, pool: Passage[], matter?: Matter) {
  const selection = selectEvidence(r,pool,matter);
  const reply = r.ambiguous.length ? 'Which person do you mean? '+r.ambiguous.slice(0,10)
    .map(p=>[p.name,...p.context.slice(0,2)].join(' · ')).join(' or ')+'?' :
    selection.outcome === 'insufficient' ? refusal : null;
  return { selection, reply, scoped:!!(r.people.length || r.subjects.length || r.unknown || r.blocked),
    instructions:evidenceInstructions(selection),
    material:JSON.stringify({ subjects:r.people.map(({id,name})=>({id,name})), passages:selection.delivered }) };
}

export async function entityFirst(setting: Mode, db: SupabaseClient|null, question: string,
  previous: string, context: AgentContext, scope = '') {
  if (setting === 'off') return null;
  const signal = AbortSignal.timeout(1800);
  try {
    if (!db) throw Error('NO_DB');
    const registryRow = await db.from('entity_discovery_v2_registry')
      .select('revision,input,canonicalIds:canonical_ids,policeReviewUntil:police_review_until')
      .lte('published_at',new Date().toISOString()).order('published_at',{ascending:false})
      .limit(1).abortSignal(signal).single();
    const { registry } = loadPublishedRegistry(registryRow.data);
    const topics: Topic[] = [];
    for (const match of context.entity_registry_matches ?? []) {
      if (match.type === 'person') continue;
      const kind = /party/.test(match.type) ? 'party' : /place|province|municipal/.test(match.type) ? 'place'
        : match.type === 'matter' ? 'matter' : 'institution';
      topics.push({kind,name:match.name,aliases:match.aliases});
    }
    const r = resolveSubjects(question,registry,context.context_window_date_sast ?? context.context_window_date,previous,topics);
    const pool = await read(db,r,context,signal);
    const output = assemble(r,pool);
    const s = output.selection;
    const queued = setting === 'on' && await queueResearch(db, process.env.ENTITY_RESEARCH_ENABLED === 'true',
      scope,question,r,s,signal);
    console.info('[entity-first]', { mode:setting,queued,ids:s.ids,kind:s.kind,subjects:r.subjects.length,
      candidates:r.ambiguous.length,read:pool.length,delivered:s.delivered.length,outcome:s.outcome,gaps:s.missing });
    return setting === 'on' ? output : null;
  } catch {
    console.info('[entity-first]', { mode:setting,outcome:'insufficient',code:signal.aborted?'timeout':'unavailable' });
    return setting === 'on' ? { reply:refusal,scoped:true,instructions:'',material:'' } : null;
  }
}

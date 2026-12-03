import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({ discover: vi.fn(), downloads: vi.fn(), fetch: vi.fn(), extract: vi.fn() }));
vi.mock('@/lib/official-documents/catalogues', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/official-documents/catalogues')>(),
  discoverOfficial: mocks.discover, officialDownloads: mocks.downloads,
}));
vi.mock('@/lib/official-documents/http', () => ({ publisherFetch: mocks.fetch }));
vi.mock('@/lib/official-documents/paged-pdf', () => ({ extractPhysicalPages: mocks.extract, PHYSICAL_PARSER_VERSION:'fixture-v2' }));
import { collectOfficialSource } from '@/lib/official-documents/collect';
import { sha256, type OfficialRecord } from '@/lib/official-documents/catalogues';

function fixture() {
  const sources: Array<Record<string, unknown>> = [];
  const versions: Array<Record<string, unknown>> = [];
  const objects = new Map<string, Buffer>();
  let uncertainUpload = false;
  let rejectVersion = false;
  const matches = (row: Record<string, unknown>, filter: Record<string, unknown>) => Object.entries(filter).every(([k,v]) => row[k] === v);
  const client = {
    rpc: async (_name: string, { p_records }: { p_records: OfficialRecord[] }) => {
      for (const record of p_records) {
        const old = sources.find(row => row.native_id === record.native_id);
        if (old) {
          if (old.metadata_sha256 !== record.metadata_sha256) old.next_check_at = new Date(0).toISOString();
          Object.assign(old,record);
        } else sources.push({...record,consecutive_failures:0,next_check_at:new Date(0).toISOString()});
      }
      return {error:null};
    },
    from: (table: string) => {
      const rows = table === 'official_document_sources' ? sources : versions;
      let filter: Record<string, unknown> = {}; let due: string | undefined; let limit = Infinity; let failuresBelow = Infinity;
      let update: Record<string, unknown> | undefined;
      const result = () => {
        let selected = rows.filter(row => matches(row,filter));
        if (due) selected = selected.filter(row => String(row.next_check_at) <= due!);
        if (failuresBelow !== Infinity) selected = selected.filter(row => Number(row.consecutive_failures) < failuresBelow);
        if (due) selected.sort((a,b) => String(a.next_check_at).localeCompare(String(b.next_check_at)));
        if (update) selected.forEach(row => Object.assign(row, update));
        return {data:selected.slice(0,limit),count:selected.length,error:null};
      };
      const query = {
        select: () => query, eq: (key: string,value: unknown) => {filter[key]=value;return query;},
        lt: (_key: string,value: number) => {failuresBelow=value;return query;},
        lte: (_key: string,value: string) => {due=value;return query;},
        order: () => query,
        limit: (value: number) => {limit=value;return query;},
        update: (value: Record<string, unknown>) => {update=value;return query;},
        match: (value: Record<string, unknown>) => {filter=value;return query;},
        single: async () => ({...result(),data:result().data[0]??null}),
        maybeSingle: async () => ({...result(),data:result().data[0]??null}),
        upsert: async (value: Record<string, unknown>) => {
          if (rejectVersion) return {error:{code:'fixture'}};
          versions.push({...value});return {error:null};
        },
        then: (resolve: (value: ReturnType<typeof result>)=>unknown) => Promise.resolve(result()).then(resolve),
      };
      return query;
    },
    storage: {from: () => ({
      upload: async (path: string,bytes: Buffer,options: {upsert:boolean}) => {
        expect(options.upsert).toBe(false);
        if (objects.has(path)) return {error:{code:'exists'}};
        objects.set(path,bytes);return {error:uncertainUpload?{code:'transport'}:null};
      },
      download: async (path: string) => ({error:null,data:new Blob([new Uint8Array(objects.get(path)!)])}),
    })},
  };
  return {db:client as unknown as SupabaseClient,sources,versions,objects,
    uncertain: () => {uncertainUpload=true;}, reject: (value: boolean) => {rejectVersion=value;},
    due: () => sources.forEach(row => {row.next_check_at=new Date(0).toISOString();}),
  };
}

describe('official collection resumption and retained versions', () => {
  let records: OfficialRecord[];
  beforeEach(() => {
    vi.clearAllMocks();
    records = [1,2].map(i => ({source_key:'govza-notices',native_id:String(i),
      metadata:{title:'Notice '+i,source_url:`https://www.gov.za/documents/notices/${i}`,listing_url:'https://www.gov.za/documents/notices',
        publication_date:'2026-10-09',date_basis:'publisher_index'},metadata_sha256:String(i).repeat(64)}));
    mocks.discover.mockImplementation(async () => ({records}));
    mocks.downloads.mockImplementation(async (row: OfficialRecord) => [{download:row.metadata.source_url,reference:row.metadata.source_url}]);
    mocks.fetch.mockResolvedValue(Buffer.from('%PDF-1.7 original complete bytes'));
    mocks.extract.mockResolvedValue({page_count:1,pages:[{physical_page:1,text:'Complete physical page'}],
      parser_version:'fixture',status:'ready_for_review'});
  });
  it('reconciles an uncertain upload and records no duplicate versions on a repeated check', async () => {
    const f=fixture();f.uncertain();
    const first=await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000);
    expect(first.versions_saved).toBe(2);expect(f.objects.size).toBe(1);
    f.due();const replay=await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000);
    expect(replay.versions_unchanged).toBe(2);expect(replay.versions_saved).toBe(0);expect(f.versions).toHaveLength(2);
  });
  it('stores the original locally with the same version metadata and replays without a cloud upload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'official-collection-'));
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'local-disk');
    vi.stubEnv('OPENPULSE_LOCAL_STORAGE_ROOT', root);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
    try {
      const f = fixture();
      const run = () => collectOfficialSource(f.db, 'govza-notices', Date.now() + 200_000);
      expect(await run()).toMatchObject({ versions_saved: 2 });
      expect(f.objects.size).toBe(0);
      const bytes = Buffer.from('%PDF-1.7 original complete bytes');
      const hash = sha256(bytes);
      expect(f.versions[0]).toMatchObject({
        raw_sha256: hash, storage_bucket: 'official-source-archive', storage_path: 'sha256/' + hash + '.pdf',
        size_bytes: bytes.length, metadata_sha256: records[0].metadata_sha256, extraction_status: 'ready_for_review',
      });
      expect(await readFile(join(root, 'official-source-archive', 'sha256', hash + '.pdf'))).toEqual(bytes);
      f.due();
      expect(await run()).toMatchObject({ versions_unchanged: 2, versions_saved: 0 });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves an older version when publisher metadata changes', async () => {
    const f=fixture();await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000);
    const original=JSON.stringify(f.versions);
    records=[{...records[0],metadata:{...records[0].metadata,title:'Corrected title'},metadata_sha256:'a'.repeat(64)}];
    const changed=await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000);
    expect(changed.versions_saved).toBe(1);expect(f.versions).toHaveLength(3);
    expect(JSON.stringify(f.versions.slice(0,2))).toBe(original);
  });
  it('retains the original and makes failed extraction explicit for review', async () => {
    const f=fixture();mocks.extract.mockRejectedValue(new Error('unreadable'));
    const result=await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000);
    expect(result.review_required).toBe(2);expect(result.failed).toBe(0);
    expect(f.versions[0].extraction_status).toBe('extraction_failed');expect(f.versions[0].pages).toEqual([]);
    expect(f.versions[0].raw_sha256).toBe(sha256(Buffer.from('%PDF-1.7 original complete bytes')));
  });
  it('retries a database receipt failure without overwriting an archived original', async () => {
    const f=fixture();f.reject(true);
    await expect(collectOfficialSource(f.db,'govza-notices',Date.now()+200_000)).rejects.toThrow('OFFICIAL_DATABASE_FAILED');
    expect(f.versions).toHaveLength(0);expect(f.objects.size).toBe(1);
    f.reject(false);f.due();
    expect((await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000)).versions_saved).toBe(2);
    expect(f.objects.size).toBe(1);
  });
  it('parks a document after three failures and retries after 24 hours', async () => {
    const f=fixture(); mocks.fetch.mockResolvedValue(Buffer.from('invalid'));
    for (const n of [1,2,3]) {
      f.due(); const before=Date.now();
      const r=await collectOfficialSource(f.db,'govza-notices',before+200_000);
      if (n < 3) expect(r.codes).toContain('OFFICIAL_PDF_INVALID');
      expect(r.failed).toBe(n===3 ? 0 : 2);
      if(n===3) {
        expect(r.parked).toBe(2);
        expect(Date.parse(String(f.sources[0].next_check_at))).toBeGreaterThanOrEqual(before+86400000);
      }
    }
    expect((await collectOfficialSource(f.db,'govza-notices',Date.now()+200_000)).records_checked).toBe(0);
  });
  it('checks forty due rows at most and stops a batch at the 50 s guard', async () => {
    const f = fixture();
    records = Array.from({length: 45}, (_, i) => ({ ...records[0], native_id: String(i) }));
    expect(await collectOfficialSource(f.db, 'govza-notices', Date.now()+200_000)).toMatchObject({records_checked:40,pending:5});
    f.due();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      mocks.downloads.mockImplementationOnce(() => {
        clock.mockReturnValue(now + 151_000);
        return [{ download:'fixture',reference:'fixture' }];
      });
      expect(await collectOfficialSource(f.db, 'govza-notices', now+200_000)).toMatchObject({records_checked:1,pending:44});
    } finally { clock.mockRestore(); }
  });
  it('measures the oldest remaining non-parked row, including rows outside the first batch', async () => {
    const f = fixture();
    const now = Date.now();
    const hoursDue = [...Array<number>(40).fill(80), 25, 2];
    for (const [i, hours] of hoursDue.entries()) {
      f.sources.push({...records[0], native_id:'retained-' + i, consecutive_failures:i < 40 ? 3 : 0,
        next_check_at:new Date(now-hours*3600000).toISOString()});
    }
    mocks.discover.mockResolvedValue({records:[]});
    const run = () => collectOfficialSource(f.db, 'govza-notices', now+20_000);
    expect((await run()).oldest_due_age_hours).toBeCloseTo(25);
    f.sources.forEach(row => { row.consecutive_failures=3; });
    expect((await run()).oldest_due_age_hours).toBeNull();
  });
  it('retains queued work when no useful download budget remains', async () => {
    const f=fixture();const result=await collectOfficialSource(f.db,'govza-notices',Date.now()+20_000);
    expect(result.pending).toBe(2);expect(result.records_checked).toBe(0);expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

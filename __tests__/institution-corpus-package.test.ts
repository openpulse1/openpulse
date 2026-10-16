import { mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { beforeAll,afterAll,describe,it,expect } from 'vitest';
import { prepareInstitutionCorpus,verifyInstitutionCorpus } from '@/lib/entities/institution-corpus-package';
import { prepareReconciliation,writeReconciliationPackage } from '@/lib/entities/non-parliament-evidence';
import { loadInstitutionRegisterCollection } from '@/lib/entities/connectors/institutions';
import { parseStoredObservation } from '@/lib/entities/connections';
import { corpusSourceFor } from '@/lib/entities/corpus-discovery';
import { sha256 } from '@/lib/entities/discovery';
const now=Date.parse('2026-10-16T00:00:00Z');
const dir=mkdtempSync(join(tmpdir(),'corpus-review-'));
const register=join(dir,'register.json');
const original=resolve('__tests__/fixtures/institution-corpus/synthetic.jsonl');
const readRows=(path:string)=>readFileSync(path,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
let serial=0;
const options=(inputPaths=[original])=>({registerPath:register,inputPaths,outputDir:join(dir,'output-'+serial++),now});
beforeAll(()=>{
  const base=resolve('__tests__/fixtures/non-parliament-v2');
  const census=join(base,'canonical-entities.json'),manifest=join(base,'captures.json'),pkg=join(dir,'package.json');
  writeReconciliationPackage(prepareReconciliation(census,manifest,now),pkg);
  writeFileSync(register,JSON.stringify(loadInstitutionRegisterCollection(pkg,census,manifest,now)));
});
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
describe('source-reconstructed institution corpus packages',()=>{
  it('rebuilds observations and reconciles Unicode spans against original sources',async()=>{
    const opt=options(),result=await prepareInstitutionCorpus(opt);
    const sourceRows=readRows(original);
    for(const raw of readRows(result.observationsPath)) {
      const observation=parseStoredObservation(raw);
      const [id,offset]=observation.sourceRecordId.split(':');
      const sourceRow=sourceRows.find(item=>item.table===observation.sourceIdentity&&item.row.id===id);
      const source=corpusSourceFor(sourceRow.table,sourceRow.row)!;
      expect(Array.from(source.text).slice(Number(offset),Number(offset)+Array.from(observation.text).length).join('')).toBe(observation.text);
      expect(observation.sourceSha256).toBe(source.sourceSha256);
    }
    expect(result.manifest.recordsRead).toBe(14);
    expect(result.manifest.recordsSkipped).toBe(1);
    expect(Object.values(result.manifest.coverageByInstitution).every(count=>count>0)).toBe(true);
    expect(Object.values(result.manifest.coverageBySource).every(count=>count.connections>0)).toBe(true);
    expect(result.manifest.connectionsAccepted+result.manifest.connectionsDeferred).toBe(result.manifest.observationsExtracted);
    expect((await verifyInstitutionCorpus(opt)).valid).toBe(true);
  });
  it('retains literal Hawks, rejects birds and unrelated foundations',async()=>{
    const result=await prepareInstitutionCorpus(options());
    const accepted=readRows(result.connectionsPath),deferred=readRows(result.deferralsPath);
    expect(accepted.some(row=>row.name==='Hawks')).toBe(true);
    expect(accepted.some(row=>row.sourceRecordId.startsWith('40000000-0000-4000-8000-000000000004'))).toBe(false);
    expect(accepted.some(row=>row.sourceRecordId.startsWith('40000000-0000-4000-8000-000000000005'))).toBe(false);
    expect(deferred.some(row=>row.reason==='missing_published_date')).toBe(true);
    expect(deferred.some(row=>row.reason==='missing_source_url')).toBe(true);
  });
  it('detects changed claims even when counts and output hashes are repaired',async()=>{
    const opt=options(),result=await prepareInstitutionCorpus(opt);
    const rows=readRows(result.connectionsPath);rows[0].sourceUrl='https://forged.invalid';
    const bytes=rows.map(row=>JSON.stringify(row)).join('\n')+'\n';writeFileSync(result.connectionsPath,bytes);
    result.manifest.outputHashes['connections.jsonl']=sha256(bytes);
    writeFileSync(result.manifestPath,JSON.stringify(result.manifest));
    expect((await verifyInstitutionCorpus(opt)).valid).toBe(false);
  });
  it('detects forged coverage and changed register arguments',async()=>{
    const opt=options(),result=await prepareInstitutionCorpus(opt);
    result.manifest.coverageBySource.articles.connections=999;writeFileSync(result.manifestPath,JSON.stringify(result.manifest));
    expect((await verifyInstitutionCorpus(opt)).valid).toBe(false);
    expect((await verifyInstitutionCorpus({...opt,registerPath:join(dir,'missing')})).valid).toBe(false);
  });
  it('detects changed input arguments and bytes',async()=>{
    const input=join(dir,'change.jsonl');writeFileSync(input,readFileSync(original));
    const opt=options([input]);await prepareInstitutionCorpus(opt);
    writeFileSync(input,readFileSync(input,'utf8')+'\n');
    expect((await verifyInstitutionCorpus(opt)).valid).toBe(false);
    expect((await verifyInstitutionCorpus({...opt,inputPaths:[original]})).valid).toBe(false);
  });
  it('deduplicates identical records across files and rejects conflicting versions',async()=>{
    const copy=join(dir,'copy.jsonl');writeFileSync(copy,readFileSync(original));
    const result=await prepareInstitutionCorpus(options([original,copy]));expect(result.manifest.duplicateRecords).toBe(14);
    const row=readRows(original)[0];row.row.content='Changed content';writeFileSync(copy,JSON.stringify(row)+'\n');
    const opt=options([original,copy]);await expect(prepareInstitutionCorpus(opt)).rejects.toThrow('CONFLICTING_CORPUS_RECORD');expect(existsSync(opt.outputDir)).toBe(false);
  });
  it.each(['{broken','{"table":"unknown","row":{"id":"40000000-0000-4000-8000-000000000001"}}','{"table":"articles","row":{}}'])('rejects malformed input %s without a completed package',async text=>{
    const input=join(dir,'invalid-'+serial+'.jsonl');writeFileSync(input,text+'\n');const opt=options([input]);
    await expect(prepareInstitutionCorpus(opt)).rejects.toThrow();expect(existsSync(opt.outputDir)).toBe(false);
  });
  it('preserves every occurrence across source windows with emoji offsets',async()=>{
    const row=readRows(original)[6];row.row.content='🔥'+'x'.repeat(1197)+' National Prosecuting Authority. NPA said. '+'x'.repeat(1200)+' National Prosecuting Authority. NPA said.';
    const input=join(dir,'windows.jsonl');writeFileSync(input,JSON.stringify(row)+'\n');
    const result=await prepareInstitutionCorpus(options([input]));const observations=readRows(result.observationsPath);
    expect(observations).toHaveLength(4);expect(new Set(observations.map(row=>row.id)).size).toBe(4);
    for(const raw of observations)expect(()=>parseStoredObservation(raw)).not.toThrow();
  });
  it('never overwrites an existing output directory',async()=>{
    const opt=options();await prepareInstitutionCorpus(opt);await expect(prepareInstitutionCorpus(opt)).rejects.toThrow('OUTPUT_DIRECTORY_EXISTS');
  });
});

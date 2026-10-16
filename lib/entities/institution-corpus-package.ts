import { ORGANIZATION_REGISTER_ID, validateOrganizationCollection, organizationCollectionIdentities } from './connectors/organizations';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, openSync, closeSync, writeSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { validateInstitutionCollection, institutionCollectionIdentities } from './connectors/institutions';
import { allocateInstitutionMention } from './institution-adapter';
import { buildInstitutionEvidenceConnection } from './connections';
import { corpusSourceFor, CORPUS_SOURCES } from './corpus-discovery';
import { observeExtractedNames } from './surface-observations';
import { sha256, stableJson } from './discovery';

const files = ['observations.jsonl', 'connections.jsonl', 'deferrals.jsonl'] as const;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const implementation = ['institution-corpus-package.ts','connectors/institutions.ts','institution-adapter.ts',
  'non-parliament-evidence.ts','organization-source.ts','connectors/organizations.ts','connectors/parliament-parties.ts','general-entity-evidence.ts','connections.ts','corpus-discovery.ts','surface-observations.ts','observations.ts','discovery.ts'];
const recordSchema = z.object({ table: z.enum(CORPUS_SOURCES), row: z.object({ id: z.uuid() }).passthrough() }).strict();
const MAX_LINE = 8_000_000;
export interface CorpusOptions { registerPath: string; inputPaths: string[]; outputDir: string; now?: number }
const hash = () => createHash('sha256');
async function fileHash(path: string) {
  const digest = hash();
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest('hex');
}
function implementationHashes() {
  return Object.fromEntries(implementation.map(file => [file, sha256(readFileSync(join(root,'lib/entities',file),'utf8'))]));
}
/** Bound each JSONL record before decoding; reject invalid UTF-8 rather than replacing source bytes. */
async function* lines(path: string) {
  let pending = Buffer.alloc(0);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of createReadStream(path, { highWaterMark: 65536 })) {
    pending = Buffer.concat([pending, chunk]);
    let newline: number;
    while ((newline = pending.indexOf(10)) >= 0) {
      if (newline > MAX_LINE) throw new Error('CORPUS_LINE_TOO_LARGE');
      const line = decoder.decode(pending.subarray(0,newline));
      pending = pending.subarray(newline+1);
      if (line.trim()) yield line;
    }
    if (pending.length > MAX_LINE) throw new Error('CORPUS_LINE_TOO_LARGE');
  }
  if (pending.length) { const line = decoder.decode(pending); if (line.trim()) yield line; }
}
function loadRegister(path: string, now: number) {
  if (statSync(path).size > 8_000_000) throw new Error('REGISTER_TOO_LARGE');
  const input = JSON.parse(readFileSync(path,'utf8'));
  return input.snapshot?.registerId === ORGANIZATION_REGISTER_ID ? validateOrganizationCollection(input,now) : validateInstitutionCollection(input,now);
}

/** Offline candidates only. Source bytes and every output are bound; no database or model calls. */
export async function prepareInstitutionCorpus(options: CorpusOptions) {
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now) || !options.inputPaths.length) throw new Error('INVALID_CORPUS_OPTIONS');
  const collection = loadRegister(options.registerPath,now);
  const identities = collection.snapshot.registerId === ORGANIZATION_REGISTER_ID ? organizationCollectionIdentities(collection,now) : institutionCollectionIdentities(collection,now);
  const names = [...new Set(identities.flatMap(identity=>[identity.name,...identity.aliases]))];
  const output = resolve(options.outputDir);
  if (existsSync(output)) throw new Error('OUTPUT_DIRECTORY_EXISTS');
  const inputPaths = options.inputPaths.map(path=>resolve(path));
  if (new Set(inputPaths).size !== inputPaths.length) throw new Error('DUPLICATE_INPUT_PATH');
  const inputFiles = await Promise.all(inputPaths.map(async path=>({path,sha256:await fileHash(path)})));
  const registerSha256 = await fileHash(options.registerPath);
  mkdirSync(output);
  const scratch = mkdtempSync(join(tmpdir(),'institution-corpus-keys-'));
  const descriptors = new Map<string,number>();
  const stats = { recordsRead:0,recordsProcessed:0,recordsSkipped:0,duplicateRecords:0,observationsExtracted:0,connectionsAccepted:0,connectionsDeferred:0 };
  const coverageByInstitution: Record<string,number> = Object.fromEntries(identities.map(identity=>[identity.identityKey,0]));
  const coverageBySource = Object.fromEntries(CORPUS_SOURCES.map(table=>[table,{records:0,observations:0,connections:0}]));
  const deferralReasons: Record<string,number> = {};
  const emit = (file: typeof files[number], value: unknown) => writeSync(descriptors.get(file)!,stableJson(value)+'\n');
  try {
    for (const file of files) descriptors.set(file,openSync(join(output,file),'wx'));
    for (const path of inputPaths) for await (const line of lines(path)) {
      const {table,row} = recordSchema.parse(JSON.parse(line));
      stats.recordsRead++;
      const key = join(scratch,sha256(stableJson([table,row.id])));
      const fingerprint = sha256(stableJson(row));
      if (existsSync(key)) {
        if (readFileSync(key,'utf8') !== fingerprint) throw new Error('CONFLICTING_CORPUS_RECORD');
        stats.duplicateRecords++; continue;
      }
      writeFileSync(key,fingerprint,{flag:'wx'});
      stats.recordsProcessed++; coverageBySource[table].records++;
      const source = corpusSourceFor(table,row);
      if (!source) { stats.recordsSkipped++; continue; }
      if (source.text.length > 1_000_000) throw new Error('DISCOVERY_INPUT_TOO_LARGE');
      const chars = Array.from(source.text);
      // Overlapping windows retain matches crossing a boundary; ownership by start avoids duplicates.
      for (let start=0;start<chars.length;start+=1200) {
        const windowStart=Math.max(0,start-200);
        const text=chars.slice(windowStart,windowStart+1800).join('');
        for (const observation of observeExtractedNames({...source,text,sourceRecordId:`${row.id}:${windowStart}`},names)) {
          const absolute=windowStart+observation.start;
          if (absolute<start || absolute>=start+1200) continue;
          stats.observationsExtracted++; coverageBySource[table].observations++;
          emit('observations.jsonl',observation);
          let reason: string | null = null;
          if (!observation.sourceUrl) reason='missing_source_url';
          else if (!observation.publishedAt) reason='missing_published_date';
          const decision = reason ? null : allocateInstitutionMention(identities,{text:observation.text,contentSha256:observation.contentSha256,
            name:{text:observation.name,start:observation.start,end:observation.end},context:{start:0,end:Array.from(text).length},publishedAt:observation.publishedAt!},now);
          if (decision?.state==='allocated') {
            const connection=buildInstitutionEvidenceConnection(observation,decision.identityKey!,identities,collection.receipt.snapshotSha256,now);
            emit('connections.jsonl',connection);stats.connectionsAccepted++;
            coverageByInstitution[connection.identityKey]++; coverageBySource[table].connections++;
          } else {
            reason ??= decision!.reason;
            emit('deferrals.jsonl',{observationId:observation.id,sourceIdentity:table,sourceRecordId:observation.sourceRecordId,name:observation.name,reason});
            stats.connectionsDeferred++; deferralReasons[reason]=(deferralReasons[reason]??0)+1;
          }
        }
      }
    }
    for (const input of inputFiles) if (await fileHash(input.path)!==input.sha256) throw new Error('INPUT_CHANGED_DURING_PREPARATION');
    if (await fileHash(options.registerPath)!==registerSha256) throw new Error('REGISTER_CHANGED_DURING_PREPARATION');
    const outputHashes=Object.fromEntries(await Promise.all(files.map(async file=>[file,await fileHash(join(output,file))])));
    const manifest={packageVersion:'institution-corpus-package-v2',preparedAt:new Date(now).toISOString(),
      registerSnapshotSha256:collection.receipt.snapshotSha256,registerSha256,inputFiles,implementationHashes:implementationHashes(),
      ...stats,coverageByInstitution,coverageBySource,deferralReasons,outputHashes,publicationEligible:false,productionWrites:0};
    writeFileSync(join(output,'manifest.json'),stableJson(manifest)+'\n',{flag:'wx'});
    return {manifest,manifestPath:join(output,'manifest.json'),observationsPath:join(output,files[0]),connectionsPath:join(output,files[1]),deferralsPath:join(output,files[2])};
  } catch(error) { rmSync(output,{recursive:true,force:true});throw error; }
  finally { for(const fd of descriptors.values()) { closeSync(fd); } rmSync(scratch,{recursive:true,force:true}); }
}

/** Re-extract from supplied original inputs and compare every output byte and manifest field. */
export async function verifyInstitutionCorpus(options: CorpusOptions) {
  const temporary=mkdtempSync(join(tmpdir(),'institution-corpus-verify-'));
  try {
    const stored=JSON.parse(readFileSync(join(options.outputDir,'manifest.json'),'utf8'));
    const now=options.now??Date.now();
    const prepared=Date.parse(stored.preparedAt);
    if (!Number.isFinite(prepared)||prepared>now) throw new Error('INVALID_PREPARATION_DATE');
    loadRegister(options.registerPath,now);
    const rebuilt=await prepareInstitutionCorpus({...options,now:prepared,outputDir:join(temporary,'rebuilt')});
    if(stableJson(stored)!==stableJson(rebuilt.manifest))throw new Error('MANIFEST_RECONSTRUCTION_MISMATCH');
    for(const file of files) if(await fileHash(join(options.outputDir,file))!==rebuilt.manifest.outputHashes[file])throw new Error('OUTPUT_RECONSTRUCTION_MISMATCH');
    return {valid:true,errors:[],manifest:rebuilt.manifest};
  } catch(error) {return {valid:false,errors:[error instanceof Error?error.message:'VERIFICATION_FAILED']};}
  finally {rmSync(temporary,{recursive:true,force:true});}
}
export async function summarizeInstitutionCorpus(options: CorpusOptions) {
  const result=await verifyInstitutionCorpus(options);
  if(!result.valid)throw new Error(result.errors.join(','));
  return result.manifest!;
}

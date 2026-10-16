import { prepareInstitutionCorpus, verifyInstitutionCorpus, summarizeInstitutionCorpus } from '../lib/entities/institution-corpus-package';
async function main() {
  const [command,registerPath,...rest]=process.argv.slice(2);
  if(!['prepare','verify','summary'].includes(command)||!registerPath||rest.length<2)throw new Error('USAGE: prepare-institution-corpus <prepare|verify|summary> <register> <inputs...> <output-directory>');
  const outputDir=rest.pop()!;
  const options={registerPath,inputPaths:rest,outputDir};
  if(command==='prepare')console.log(JSON.stringify(await prepareInstitutionCorpus(options)));
  else if(command==='summary')console.log(JSON.stringify(await summarizeInstitutionCorpus(options)));
  else {const result=await verifyInstitutionCorpus(options);console.log(JSON.stringify(result));if(!result.valid)process.exitCode=1;}
}
main().catch(error=>{console.error(error instanceof Error?error.message:'CORPUS_PREPARATION_FAILED');process.exitCode=1;});

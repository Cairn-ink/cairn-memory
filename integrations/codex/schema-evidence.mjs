// Offline reproduction of embedded hook schemas and generated app-server types.
// This tool never discovers or reads sessions. Supply the installed native ELF.
import { spawn } from 'node:child_process';
import { readFile,mkdir,lstat,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve,join } from 'node:path';

// Limited type/tag evidence; native rollout probes qualify persistent records.
export const SERDE_MARKERS = Object.freeze([
  'internally tagged enum AgentMessageContent',
  'struct variant AgentMessageContent::Text with 1 element',
  'internally tagged enum RolloutItemWire',
  'hook_started',
  'hook_completed',
]);

export async function collectEvidence(binaryArg,outArg) {
if (!binaryArg || !outArg) throw new Error('invalid_probe');
const binary=resolve(binaryArg),out=resolve(outArg);
await mkdir(out,{mode:0o700}); // refuse reuse, symlinks and accidental adoption
const info=await lstat(out);
const windows=process.platform==='win32';
if (!info.isDirectory() || (!windows && ((info.mode&0o777)!==0o700 || info.uid!==process.getuid()))) throw new Error('unsafe_output');
const home=join(out,'home');await mkdir(home,{mode:0o700});
const {SystemRoot,TEMP}=process.env;
const env=windows ? {SystemRoot,TEMP,USERPROFILE:home,CODEX_HOME:home,PATH:join(SystemRoot,'System32')} : {HOME:home,CODEX_HOME:home,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const save=(name,value)=>writeFile(join(out,name),JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
async function run(args) {
  return new Promise((resolveResult,reject)=>{
    const child=spawn(binary,args,{cwd:home,env,windowsHide:true,stdio:['ignore','pipe','ignore']});
    let text='';const timer=setTimeout(()=>child.kill('SIGKILL'),30000);
    child.stdout.on('data',chunk=>{text+=chunk;if(text.length>65536)child.kill('SIGKILL');});
    child.on('error',reject);child.on('close',code=>{clearTimeout(timer);resolveResult({code,text});});
  });
}
const version=await run(['--version']);
const hostVersion=/^codex-cli (\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/.exec(version.text.trim())?.[1];
if(version.code!==0 || !hostVersion || hostVersion.length>100)throw new Error('unqualified_host');
let appServer;
try {
const schemaDir=join(out,'schema');await mkdir(schemaDir,{mode:0o700});
const generated=await run(['app-server','generate-json-schema','--out',schemaDir]);
if(generated.code!==0)throw new Error('schema_generation_failed');
const schemaBytes=await readFile(join(schemaDir,'codex_app_server_protocol.schemas.json'));
const schema=JSON.parse(schemaBytes)?.definitions?.v2;
if(!schema || typeof schema!=='object' || Array.isArray(schema))throw new Error('evidence_unavailable');
const selected={};
for(const name of ['HookEventName','HookMetadata','HookTrustStatus','HooksListParams','ThreadHistoryMode','ThreadItem','UserInput','AgentMessageInputContent']) {
  if(Object.hasOwn(schema,name))selected[name]=schema[name];
}
await save('app-server-selected.json',selected);
if(!schema.ThreadItem || !schema.UserInput || !schema.ThreadHistoryMode)throw new Error('schema_missing');
// Follow all referenced protocol definitions: delivery/trust/content types cannot
// drift behind an unchanged $ref. Preserve descriptions as evidence too.
const refs=new Set();
const visit=value=>{if(!value || typeof value!=='object')return;
  if(typeof value.$ref==='string')refs.add(value.$ref);
  for(const child of Object.values(value))visit(child);};
visit(selected);
for(const ref of refs) {
  const name=ref.replace(/^#\/definitions\/v2\//u,'');
  if(name===ref || !Object.hasOwn(schema,name))continue;
  if(!selected[name]){selected[name]=schema[name];visit(schema[name]);}
}
appServer=selected;
const bytes=await readFile(binary);
const markers={};
for(const marker of SERDE_MARKERS) {
  const offset=bytes.indexOf(Buffer.from(marker));
  if(offset<0)continue;
  markers[marker]={offset,excerpt:bytes.subarray(Math.max(0,offset-100),offset+500).toString('utf8')};
}
await save('serde-markers.json',markers);
const wanted=new Set(['session-start','user-prompt-submit','stop','pre-compact'].flatMap(event=>
  ['input','output'].map(direction=>event+'.command.'+direction)));
const optional=new Set(['stop.command.output','pre-compact.command.output']);
const conflicts=new Set();
const schemas={};let offset=0;
// The Windows programs hold the same texts with the line ends of Windows.
const start=['{\r\n  "$schema"','{\n  "$schema"'].map(text=>Buffer.from(text)).find(text=>bytes.includes(text))??'no schema';
while((offset=bytes.indexOf(start,offset))!==-1) {
  const begin=offset;let depth=0,string=false,escaped=false;
  for(;offset<Math.min(bytes.length,begin+262144);offset++) {
    const char=bytes[offset];
    if(string){if(escaped)escaped=false;else if(char===92)escaped=true;else if(char===34)string=false;continue;}
    if(char===34)string=true;else if(char===123)depth++;else if(char===125 && --depth===0)break;
  }
  let value;try{value=JSON.parse(bytes.subarray(begin,offset+1));}catch{/* unrelated binary string */}
  offset++;
  if(wanted.has(value?.title)) {
    if(conflicts.has(value.title))continue;
    if(schemas[value.title] && JSON.stringify(schemas[value.title])!==JSON.stringify(value)) {
      if(!optional.has(value.title))throw new Error('embedded_schema_conflict');
      conflicts.add(value.title);
      delete schemas[value.title];
      continue;
    }
    schemas[value.title]=value;
  }
}
if(!Object.keys(schemas).length && !conflicts.size)throw new Error('evidence_unavailable');
if([...wanted].some(title=>!optional.has(title) && !schemas[title]))throw new Error('embedded_schema_missing');
for(const [title,value]of Object.entries(schemas))await save(title+'.json',value);
await save('qualification.json',{version:hostVersion,binarySha256:sha(bytes),generatedSchemaSha256:sha(schemaBytes),
  versionExitCode:version.code,schemaExitCode:generated.code,embeddedHooks:Object.keys(schemas).sort(),network:false,
  note:'Type/schema evidence only; transcript serialization and native context placement need separate synthetic host evidence.'});
const evidence={hooks:schemas,appServer:selected,serdeMarkers:Object.keys(markers).sort()};
await save('format.json',evidence);
return {version:hostVersion,evidence,binarySha256:sha(bytes),generatedSchemaSha256:sha(schemaBytes),versionExitCode:version.code,schemaExitCode:generated.code};
} catch(error) {error.version=hostVersion;if(appServer)error.appServer=appServer;throw error;}
}

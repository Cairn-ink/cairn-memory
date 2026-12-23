// Conversations that were not saved because nobody could tell whether a person
// or a program had started Codex. Status says how many. The file holds a hash
// of each conversation's id and a time, nothing of what was typed.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { privateRead, privateWrite } from '../client/private-state.mjs';

const KEEP_MS=30*86400000, LIMIT=50;
const file = directory => join(directory,'unclear-runs.json');
async function recent(directory,now) {
  const value=JSON.parse(await privateRead(file(directory),{missing:true}) ?? '{"version":1,"runs":[]}');
  if(value?.version!==1 || !Array.isArray(value.runs))return [];
  // The clock can be set back, so a time that lies ahead counts too.
  return value.runs.filter(run=>/^[a-f0-9]{64}$/u.test(run?.id) && Number.isSafeInteger(run.at) && now-run.at<KEEP_MS && run.at-now<KEEP_MS);
}
export async function recordUnclearRun(directory,sessionId,{now=Date.now}={}) {
  try {
    const at=now(),id=createHash('sha256').update('cairn-unclear-run-v1\0'+sessionId).digest('hex');
    const runs=await recent(directory,at).catch(()=>[]);
    await privateWrite(file(directory),JSON.stringify({version:1,runs:[{id,at},...runs.filter(run=>run.id!==id)].slice(0,LIMIT)}));
  } catch {/* The count is a courtesy. The conversation stays unsaved either way. */}
}
export async function countUnclearRuns(directory,{now=Date.now}={}) {
  try {return (await recent(directory,now())).length;}
  catch {return 0;}
}

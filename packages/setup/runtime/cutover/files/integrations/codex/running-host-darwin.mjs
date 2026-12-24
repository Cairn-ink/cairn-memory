// Which Codex program runs this hook, on macOS. There is no /proc: ps lists all
// programs with their parents, start times and names, and then the arguments of
// every Codex above the hook. lsof names the file that runs. The arguments can
// hold what the person typed. They are compared here and never returned,
// recorded, printed or sent, and neither is any other line of this output.
// Whatever cannot be told gives no host, or no saving.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';

const PS='/bin/ps', LSOF='/usr/sbin/lsof';
// npm, Homebrew, the editor extension and Codex's own server name the file codex.
// In a release archive its name also has the platform. In brackets: it has just ended, and its name
// is cut to 16 characters.
const program = path => /^codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/u.test(basename(path)) || /^\(codex(?:-aarch64-ap|-x86_64-app)?\)$/u.test(path);
// File names in any language, dates in one format.
const run = (file,args) => new Promise((resolve,reject)=>{
  execFile(file,args,{cwd:'/',env:{LC_CTYPE:'en_US.UTF-8',LC_TIME:'C'},timeout:2000,killSignal:'SIGKILL',maxBuffer:4194304,encoding:'utf8'},
    (error,output)=>error?reject(new Error('process_list_unavailable')):resolve(output));
});
const START=String.raw`\w{3} +\w{3} +\d+ +[\d:]{8} +\d{4}`;
const ALL=new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(${START})\\s+(\\S.*)$`,'su'), NAMED=new RegExp(`^\\s*(\\d+)\\s+(${START})\\s+(.+)$`,'su');
// One row for each program. Its arguments can have several lines.
const ROWS=new RegExp(`\\n(?=\\s*\\d+\\s+(?:\\d+\\s+)?${START}(?:\\s|$))`,'u');
const rows = (output,pattern) => output?output.replace(/\n$/u,'').split(ROWS).map(row=>pattern.exec(row)):[];
// The name comes from whoever started the program. The file comes from the
// system: the first text entry is the program itself, the others are libraries.
async function programFile(list,id) {
  const lines=(await list(LSOF,['-b','-w','-n','-P','-a','-p',String(id),'-d','txt','-F','fDin'])).split('\n');
  const first=lines.indexOf('ftxt')+1,entry={};
  for(const line of first?lines.slice(first):[]){if(line.startsWith('f'))break;entry[line[0]]??=line.slice(1);}
  return entry;
}
// After an update of Codex, the path of a program that still runs holds another file, or none.
async function replaced(entry,file) {
  const info=await file(entry.n,{bigint:true}).catch(error=>{if(error.code!=='ENOENT')throw error;});
  return info?.dev!==BigInt(entry.D) || info.ino!==BigInt(entry.i);
}

// Options of codex and of codex exec whose value is the next word.
const VALUES=new Set(['-c','--config','--enable','--disable','-m','--model','-p','--profile','-C','--cd','-i','--image','-a','--ask-for-approval',
  '-s','--sandbox','--local-provider','--add-dir','--remote','--remote-auth-token-env','--env','--effort','--verbosity','--reasoning-summary',
  '--service-tier','--web-search','--approvals-reviewer','--thread-source','--cyber-access-program','--output-schema','--color','-o','--output-last-message']);
// Options of codex that never have a value. All others at the beginning hide the command.
const FLAGS=new Set(['--search','--no-daemon','--no-alt-screen','--oss','--yolo','--dangerously-bypass-approvals-and-sandbox','--approve-for-me']);
export const isExec = word => word==='exec' || word==='e';
// The position of the first word that is no option, or of the -- that ends them.
export const command = words => {
  let index=0;
  while(words[index]?.startsWith('-') && words[index]!=='--')index+=VALUES.has(words[index])?2:1;
  return index;
};
/**
 * How this Codex was started, in one fixed word and never in a word of the text.
 * Only the arguments show codex exec resume, a program that continues a person's conversation.
 * ps joins them with spaces, so it is never certain: a question can begin with the same words,
 * and behind an option with a value every later word can be the command, because a folder with
 * a space in its name looks like more words. All that can be codex exec resume is unclear. All
 * else that can be codex exec is new, or maybe where an option hides the command: the
 * conversation itself says whether a person began it.
 * Codex runs terminal conversations in a server of its own, own-server. Its manager keeps that one
 * up to date, and starter is any other command for it, which ends by itself. An editor or another
 * program started every other app-server.
 */
export function launchKind(text) {
  const words=text.split(' ').filter(Boolean),at=command(words),begin=words.find(word=>!FLAGS.has(word));
  const first=begin?.startsWith('-') && begin!=='--'?words.findIndex(isExec):isExec(words[at])?at:-1;
  if(first!==-1)return words.includes('resume',first+1)?'unclear':isExec(words[at])?'new':'maybe';
  if(words[at]!=='app-server')return 'other';
  if(words[at+1]==='daemon')return words[at+2]==='pid-update-loop'?'manager':'starter';
  return words.includes('--managed-daemon',at+1)?'own-server':'app-server';
}
// For each of these programs its word, and whether it was told to use no server of Codex's own; undefined
// for one that has ended, also while its name still stands in the list in brackets.
async function kindsOf(list,programs) {
  const found=rows(await list(PS,['-ww','-o','pid=,lstart=,args=','-p',programs.map(({id})=>id).join(',')]),NAMED);
  const now=new Map(found.map(row=>[Number(row?.[1]),row]));
  // A line of somebody's text can look like a row. Then nobody can tell where the arguments end.
  if(now.size!==found.length || [...now.keys()].some(id=>!programs.some(value=>value.id===id)))return programs.map(()=>({kind:'unclear'}));
  return programs.map(({id,start,name})=>{
    const [,,began,line]=now.get(id)??[],text=line?.slice(name.length),words=text?.split(' ').filter(Boolean);
    return began===start && !name.startsWith('(') && (line===name || line.startsWith(name+' '))?{kind:launchKind(text),alone:words.slice(0,command(words)).includes('--no-daemon')}:undefined;
  });
}

export async function detectDarwinHost({pid,identity,list=run,file=stat}) {
  try {
    // One list has the names, too: a program that ends a moment later is still known by its name.
    const found=rows(await list(PS,['-A','-ww','-o','pid=,ppid=,lstart=,comm=']),ALL).filter(Boolean);
    const all=new Map(found.map(([,number,above,start,name])=>{const id=Number(number);return [id,{id,parent:Number(above),start,name}];}));
    // A name can have a line that looks like a row. Then a number is there twice.
    if(all.size!==found.length)return undefined;
    const chain=[];
    let next=all.get(pid);
    for(;next?.id>1 && !chain.includes(next);next=all.get(next.parent))chain.push(next);
    const candidates=chain.filter(({name})=>program(name));
    if(next?.id!==1 || !candidates.length)return undefined;
    pid=candidates[0].id;
    const entry=await programFile(list,pid);
    if(!entry.n?.startsWith('/') || !program(entry.n))return undefined;
    const binaryPath=entry.n,key=await identity(binaryPath);
    if(await replaced(entry,file))return undefined;
    const kinds=(await kindsOf(list,candidates)).map(value=>value?.kind),[closest]=kinds;
    if(!closest)return undefined;
    // A terminal starts Codex's own server and the manager, both as its own children, and after an
    // update the manager starts the server. codex exec starts neither of them. So the Codex right
    // above one of these two is no run by a program, whatever its words look like.
    const started=index=>['own-server','manager'].includes(kinds[index-1]) && candidates[index-1].parent===candidates[index].id;
    // The conversation itself says who began the closest Codex. Further up, all that can be
    // codex exec is a program that started this one. What has ended since can have been anything.
    const servers=['app-server','own-server','manager','starter'];
    const unclear=kinds.some((kind,index)=>!started(index) && ![...servers,'other',...(index?[]:['new','maybe'])].includes(kind));
    return {identity:key,binaryPath,kind:servers.includes(closest)?'app-server':'cli',pid,
      ...(closest==='new'?{newRun:true}:{}),...(unclear?{execSession:true,unclear:true}:{})};
  } catch {return undefined;}
}

/**
 * How many open Codex programs have lost their file in an update of Codex. detectDarwinHost gives no
 * host for them, so nothing is saved. manager and starter run no conversation. While a server of Codex's own
 * is open, a terminal does not have to run its own either, unless it was told to use no server.
 * codex exec counts as well: a question can look like it, and nothing is saved in both. At most 32
 * are looked at, those that can be codex exec last.
 */
export async function countReplaced({list=run,file=stat}={}) {
  try {
    const open=rows(await list(PS,['-x','-ww','-o','pid=,lstart=,comm=']),NAMED).filter(Boolean)
      .map(([,number,start,name])=>{const id=Number(number);return {id,start,name};}).filter(({name})=>program(name));
    if(!open.length)return 0;
    const kinds=await kindsOf(list,open),own=kinds.some(value=>value?.kind==='own-server');
    const hosts=open.map(({id},index)=>({id,...kinds[index]})).filter(({kind,alone})=>['app-server','own-server'].includes(kind) || kind && !['manager','starter'].includes(kind) && (alone || !own));
    const run=({kind})=>['new','maybe','unclear'].includes(kind);
    const lost=await Promise.all([...hosts.filter(value=>!run(value)),...hosts.filter(run)].slice(0,32).map(async({id})=>{
      // One that ends meanwhile is not open any more.
      try {const entry=await programFile(list,id);return entry.i!==undefined && (entry.n===undefined || await replaced(entry,file));}
      catch {return false;}
    }));
    return lost.filter(Boolean).length;
  } catch {return 0;}
}

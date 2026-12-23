// Which Codex program runs this hook, on macOS. There is no /proc: ps lists the
// parents with their start times and arguments, and lsof names the file that
// runs. The arguments can hold what the person typed. They are compared here
// and never returned, recorded, printed or sent, and neither is any other line
// of this output. Whatever cannot be told gives no host, or no saving.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';

const PS='/bin/ps', LSOF='/usr/sbin/lsof';
// npm, Homebrew, the editor extension and Codex's own server name the file codex.
// In a release archive its name also has the platform.
const program = path => /^codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/u.test(basename(path));
// File names in any language, dates in one format.
const run = (file,args) => new Promise((resolve,reject)=>{
  execFile(file,args,{cwd:'/',env:{LC_CTYPE:'en_US.UTF-8',LC_TIME:'C'},timeout:2000,killSignal:'SIGKILL',maxBuffer:4194304,encoding:'utf8'},
    (error,output)=>error?reject(new Error('process_list_unavailable')):resolve(output));
});
const START=String.raw`(\w{3} +\w{3} +\d+ +[\d:]{8} +\d{4})`;
const rows = (output,pattern) => output.split('\n').map(line=>pattern.exec(line)).filter(Boolean);

// Options of codex and of codex exec whose value is the next word.
const VALUES=new Set(['-c','--config','--enable','--disable','-m','--model','-p','--profile','-C','--cd','-i','--image','-a','--ask-for-approval',
  '-s','--sandbox','--local-provider','--add-dir','--remote','--remote-auth-token-env','--env','--effort','--verbosity','--reasoning-summary',
  '--service-tier','--web-search','--approvals-reviewer','--thread-source','--cyber-access-program','--output-schema','--color','-o','--output-last-message']);
const isExec = word => word==='exec' || word==='e';
// The position of the first word that is no option.
const command = words => {
  for(let index=0;index<words.length && words[index]!=='--';index++) {
    if(!words[index].startsWith('-'))return index;
    if(VALUES.has(words[index]))index++;
  }
  return words.length;
};
/**
 * How this Codex was started, in one fixed word and never in a word of the text.
 * Only the arguments show codex exec resume, a program that continues a person's conversation.
 * ps joins them with spaces, so it is never certain: a question can begin with the same words,
 * and behind an option every later word can be the command, because a folder with a space in
 * its name looks like more words. All that can be codex exec resume is unclear. All else that
 * can be codex exec is new, or maybe where an option hides the command: the conversation
 * itself says whether a person began it.
 */
export function launchKind(text) {
  const words=text.split(' ').filter(Boolean),at=command(words);
  const first=words[0]?.startsWith('-') && words[0]!=='--'?words.findIndex(isExec):isExec(words[at])?at:-1;
  if(first===-1)return words[at]==='app-server'?'app-server':'other';
  if(words.includes('resume',first+1))return 'unclear';
  return isExec(words[at])?'new':'maybe';
}

export async function detectDarwinHost({pid,identity,list=run,file=stat}) {
  try {
    const parents=new Map(rows(await list(PS,['-A','-o','pid=,ppid=,lstart=']),new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+${START}\\s*$`,'u'))
      .map(row=>[Number(row[1]),{parent:Number(row[2]),start:row[3]}]));
    const chain=[];
    for(let next=pid;next>1 && chain.length<24 && !chain.includes(next);next=parents.get(next)?.parent??0)chain.push(next);
    if(!chain.length)return undefined;
    const names=new Map(rows(await list(PS,['-ww','-o','pid=,lstart=,comm=','-p',chain.join(',')]),new RegExp(`^\\s*(\\d+)\\s+${START}\\s+(.+)$`,'u'))
      .map(row=>[Number(row[1]),{start:row[2],name:row[3]}]));
    // Another program can get the number of one that ended. Every parent must still be the same one.
    if(chain.some(id=>names.get(id)?.start!==parents.get(id)?.start))return undefined;
    const candidates=chain.filter(id=>program(names.get(id).name));
    [pid]=candidates;
    if(pid===undefined)return undefined;
    // The name comes from whoever started the program. The file comes from the
    // system: the first text entry is the program itself, the others are libraries.
    const lines=(await list(LSOF,['-b','-w','-n','-P','-a','-p',String(pid),'-d','txt','-F','fDin'])).split('\n');
    const first=lines.indexOf('ftxt')+1,entry={};
    for(const line of first?lines.slice(first):[]){if(line.startsWith('f'))break;entry[line[0]]??=line.slice(1);}
    if(!entry.n?.startsWith('/') || !program(entry.n))return undefined;
    const binaryPath=entry.n,key=await identity(binaryPath),info=await file(binaryPath,{bigint:true});
    // Codex was updated while it runs: the path holds another file now.
    if(info.dev!==BigInt(entry.D) || info.ino!==BigInt(entry.i))return undefined;
    const after=new Map(rows(await list(PS,['-ww','-o','pid=,lstart=,args=','-p',candidates.join(',')]),new RegExp(`^\\s*(\\d+)\\s+${START}\\s+(.+)$`,'u'))
      .map(row=>[Number(row[1]),{start:row[2],line:row[3]}]));
    const kinds=candidates.map(id=>{
      const {start,name}=names.get(id),now=after.get(id);
      return now?.start===start && (now.line===name || now.line.startsWith(name+' ')) ? launchKind(now.line.slice(name.length)) : undefined;
    });
    const [closest]=kinds;
    if(!closest)return undefined;
    // Codex runs terminal conversations in servers of its own, below the program that was started.
    // Further up, all that can be codex exec is a program that started this Codex. What has ended
    // since can have been anything.
    const from=kinds.findIndex(kind=>kind!=='app-server'),started=from===-1?[]:kinds.slice(from);
    const unclear=started.some((kind,index)=>!(index?['app-server','other']:['new','maybe','other']).includes(kind));
    return {identity:key,binaryPath,kind:closest==='app-server'?'app-server':'cli',pid,
      ...(closest==='new'?{newRun:true}:{}),...(unclear?{execSession:true,unclear:true}:{})};
  } catch {return undefined;}
}

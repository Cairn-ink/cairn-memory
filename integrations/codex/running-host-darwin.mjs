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

// ps joins the arguments with spaces, so a value with a space in it looks like
// more words. Only a path or a setting can hold such a value, and of the
// settings those with one word, a number or a switch cannot.
const VALUES=new Set(['-c','--config','--enable','--disable','-m','--model','-p','--profile','-C','--cd','-i','--image',
  '-a','--ask-for-approval','-s','--sandbox','--local-provider','--add-dir','--remote','--remote-auth-token-env','--env']);
const LOOSE=/^(?:-[cCi]|--config|--cd|--add-dir|--image)(?:=|$)|^-[cCi]./u;
const SETTING=/^(?:-c|--config)=?/u;
const ONE_WORD=/^(?:(?:model|model_provider|model_reasoning_effort|model_reasoning_summary|model_verbosity|approval_policy|sandbox_mode|service_tier|web_search)=(?:"[^"]*"|'[^']*'|[^"'\s]+)|[\w.-]+=(?:true|false|\d+))$/u;
const automation = word => word==='exec' || word==='e';
/** The first word that is no option, and whether a run by a program can hide behind an unclear value. */
export function joinedCommand(text) {
  const words=text.split(' ').filter(Boolean);
  let loose=false;
  for(let index=0;index<words.length;index++) {
    const word=words[index];
    const unclear = () => loose && words.slice(index).some(automation);
    if(word==='--')return {command:undefined,unclear:unclear()};
    if(!word.startsWith('-'))return {command:word,unclear:!automation(word) && unclear()};
    const setting=SETTING.exec(word);
    loose ||= LOOSE.test(word) && !(setting && ONE_WORD.test(word.slice(setting[0].length) || (words[index+1] ?? '')));
    if(VALUES.has(word))index++;
  }
  return {command:undefined,unclear:false};
}

export async function detectDarwinHost({pid,identity,list=run,file=stat}) {
  try {
    const parents=new Map(rows(await list(PS,['-A','-o','pid=,ppid=']),/^\s*(\d+)\s+(\d+)\s*$/u).map(row=>[Number(row[1]),Number(row[2])]));
    const chain=[];
    for(let next=pid;next>1 && chain.length<24 && !chain.includes(next);next=parents.get(next)??0)chain.push(next);
    if(!chain.length)return undefined;
    const before=new Map(rows(await list(PS,['-ww','-o','pid=,lstart=,comm=','-p',chain.join(',')]),new RegExp(`^\\s*(\\d+)\\s+${START}\\s+(.+)$`,'u'))
      .map(row=>[Number(row[1]),{start:row[2],name:row[3]}]));
    const candidates=chain.filter(id=>before.has(id) && program(before.get(id).name));
    const [closest]=candidates;
    if(closest===undefined)return undefined;
    // The name comes from whoever started the program. The file comes from the
    // system: the first text entry is the program itself, the others are libraries.
    const entry=/^ftxt\n(?:[^n].*\n)*?D(0x[\da-f]+)\ni(\d+)\n(?:[^n].*\n)*?n(\/.+)$/mu
      .exec(await list(LSOF,['-b','-w','-n','-P','-a','-p',String(closest),'-d','txt','-F','fDin']));
    if(!entry || !program(entry[3]))return undefined;
    const binaryPath=entry[3],key=await identity(binaryPath),info=await file(binaryPath,{bigint:true});
    // Codex was updated while it runs: the path holds another file now.
    if(info.dev!==BigInt(entry[1]) || info.ino!==BigInt(entry[2]))return undefined;
    const after=new Map(rows(await list(PS,['-ww','-o','pid=,lstart=,args=','-p',candidates.join(',')]),new RegExp(`^\\s*(\\d+)\\s+${START}\\s+(.+)$`,'u'))
      .map(row=>[Number(row[1]),{start:row[2],line:row[3]}]));
    const invocations=candidates.map(id=>{
      const {start,name}=before.get(id),now=after.get(id);
      // Another program can get the number of one that ended.
      if(now?.start!==start || !(now.line===name || now.line.startsWith(name+' ')))return undefined;
      return joinedCommand(now.line.slice(name.length));
    });
    if(!invocations[0])return undefined;
    const execSession=invocations.some(value=>!value || value.unclear || automation(value.command));
    const unclear=execSession && !invocations.some(value=>value && automation(value.command));
    return {identity:key,binaryPath,kind:invocations[0].command==='app-server'?'app-server':'cli',pid:closest,
      ...(execSession?{execSession:true}:{}),...(unclear?{unclear:true}:{})};
  } catch {return undefined;}
}

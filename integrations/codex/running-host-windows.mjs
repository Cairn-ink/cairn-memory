// Which Codex program runs this hook, on Windows. There is no /proc: Windows
// PowerShell 5.1, a part of every Windows, asks for all programs with their
// parents, start times and files, and then for the command line of every Codex
// above the hook. That line can hold what the person typed. It is compared here
// and never returned, recorded, printed or sent, and neither is any other line
// of this output. Whatever cannot be told gives no host, or no saving.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';

// npm, winget and the editor extension name the file codex.exe. In a release archive its name also has the platform.
const PROGRAM=String.raw`^codex(-(x86_64|aarch64)-pc-windows-msvc)?\.exe$`, program=new RegExp(PROGRAM,'iu');
const DRIVE=/^[a-z]:\\/iu;
// Only classes that Windows PowerShell has loaded anyway. A single command from one of its modules
// makes it search all of them first, which took 18 seconds and more. No double quotes, so that the
// text arrives as it is written here. Names are in base64: they can have any character.
const HEAD=`$ErrorActionPreference='Stop';$PSModuleAutoLoadingPreference='None';$o=[Text.StringBuilder]::new();`+
  `$b={param($t) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$t))};`+
  `$get={param($what,$where) ([wmisearcher]::new('select ProcessId,'+$what+' from Win32_Process'+$where)).Get()};`+
  `$add={param($t) [void]$o.Append($t+[char]10)};`;
const TAIL=`& $add 'end';[Console]::Out.Write($o.ToString())`;
const ROW=`& $add ('row|'+$x.ProcessId+'|'+$x.ParentProcessId+'|'+$x.CreationDate+'|'+(& $b $x.Name)+'|'+(& $b $x.ExecutablePath))`;
const above = pid => HEAD+
  `$all=@{};foreach($x in (& $get 'ParentProcessId,Name,ExecutablePath,CreationDate' '')){$all[[int]$x.ProcessId]=$x};`+
  `$p=${pid};$ids=@();$codex=@();while($ids.Count -lt 32 -and $all.ContainsKey($p) -and $ids -notcontains $p){$x=$all[$p];${ROW};`+
  `$ids+=$p;if($x.Name -match '${PROGRAM}'){$codex+=$p};$p=[int]$x.ParentProcessId};`+
  `if($codex.Count){foreach($x in (& $get 'CommandLine' (' where ProcessId='+($codex -join ' or ProcessId=')))){& $add ('line|'+$x.ProcessId+'|'+(& $b $x.CommandLine))}};`+
  `if($ids.Count){foreach($x in (& $get 'CreationDate' (' where ProcessId='+($ids -join ' or ProcessId=')))){& $add ('again|'+$x.ProcessId+'|'+$x.CreationDate)}};`+TAIL;
const OPEN=HEAD+`foreach($x in (& $get 'ParentProcessId,Name,ExecutablePath,CreationDate' '')){if($x.Name -match '${PROGRAM}'){${ROW}}};`+TAIL;

// The full path, a folder that nobody else can write to, and nothing of this environment but where Windows is.
const run = script => new Promise((resolve,reject)=>{
  const windows=process.env.SystemRoot;
  if(!DRIVE.test(windows??''))throw new Error('process_list_unavailable');
  const system=win32.join(windows,'System32');
  execFile(win32.join(system,'WindowsPowerShell','v1.0','powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
    {cwd:system,env:{SystemRoot:windows},timeout:7000,killSignal:'SIGKILL',maxBuffer:4194304,encoding:'latin1',windowsHide:true},
    (error,output)=>error?reject(new Error('process_list_unavailable')):resolve(output));
});
// 20261223103136.513823+480, the last number in minutes from UTC, as microseconds.
const instant = text => {
  const found=/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{6})([+-]\d{3})$/u.exec(text)?.slice(1).map(Number);
  if(!found)return undefined;
  const [year,month,day,hour,minute,second,micro,zone]=found;
  return BigInt(Date.UTC(year,month-1,day,hour,minute-zone,second))*1000n+BigInt(micro);
};
const plain = text => Buffer.from(text,'base64').toString('utf8');
// What the script wrote, or an error: it always ends with the same line.
function read(output) {
  const lines=output.split('\n');
  if(lines.pop()!=='' || lines.pop()!=='end')throw new Error('process_list_unreadable');
  const rows=[],line=new Map(),again=new Map();
  for(const [kind,number,...rest] of lines.map(value=>value.split('|'))) {
    const id=Number(number);
    if(!Number.isSafeInteger(id))throw new Error('process_list_unreadable');
    if(kind==='row')rows.push({id,parent:Number(rest[0]),start:instant(rest[1]),name:plain(rest[2]),path:plain(rest[3]).replace(/^\\\\\?\\(?=[a-z]:)/iu,'')});
    else if(kind==='line')line.set(id,plain(rest[0]));
    else if(kind==='again')again.set(id,instant(rest[0]));
    else throw new Error('process_list_unreadable');
  }
  return {rows,line,again};
}
// A program that runs cannot be written over, only moved. A file that was made after the program had
// started is another one: Codex was updated meanwhile.
async function replaced({path,start},file) {
  const info=await file(path,{bigint:true}).catch(error=>{if(error.code!=='ENOENT')throw error;});
  return !info || info.birthtimeNs/1000n>start;
}

// The same as in running-host-darwin.mjs, and a test compares them. Neither file needs the other one: an engine can have just one of them.
// Options of codex and of codex exec whose value is the next word.
const VALUES=new Set(['-c','--config','--enable','--disable','-m','--model','-p','--profile','-C','--cd','-i','--image','-a','--ask-for-approval',
  '-s','--sandbox','--local-provider','--add-dir','--remote','--remote-auth-token-env','--env','--effort','--verbosity','--reasoning-summary',
  '--service-tier','--web-search','--approvals-reviewer','--thread-source','--cyber-access-program','--output-schema','--color','-o','--output-last-message']);
export const isExec = word => word==='exec' || word==='e';
// The position of the first word that is no option, or of the -- that ends them.
export const command = words => {
  let index=0;
  while(words[index]?.startsWith('-') && words[index]!=='--')index+=VALUES.has(words[index])?2:1;
  return index;
};
/**
 * The words of a command line, as a Rust program like Codex reads them. In the first one, the program,
 * a quote only opens or closes. In all others backslashes count when a quote follows them, and two
 * quotes inside of quotes are one.
 */
export function wordsOf(text) {
  const words=[],space=char=>char===' ' || char==='\t';
  let index=0,quoted=false,word='';
  const next=()=>{words.push(word);word='';while(space(text[index]))index++;};
  for(;index<text.length && (quoted || !space(text[index]));index++)if(text[index]==='"')quoted=!quoted;else word+=text[index];
  next();quoted=false;
  while(index<text.length) {
    const char=text[index++];
    if(!quoted && space(char))next();
    else if(char==='\\') {
      let count=1;
      for(;text[index]==='\\';index++)count++;
      const quote=text[index]==='"';
      word+='\\'.repeat(quote?count>>1:count);
      if(quote && count%2){word+='"';index++;}
    } else if(char!=='"')word+=char;
    else if(!quoted)quoted=true;
    else if(text[index]==='"'){word+='"';index++;}
    // Quotes that are open at the end make a word, even an empty one.
    else quoted=index===text.length;
  }
  if(word || quoted)next();
  return words;
}
// How this Codex was started, in one fixed word and never in a word of the text. Windows has the line
// as it was given, so nothing is guessed. It keeps the line of another account's program to itself.
function launchKind(text) {
  if(!text)return 'unclear';
  const words=wordsOf(text).slice(1),first=words[command(words)];
  return isExec(first)?'exec':first==='app-server'?'app-server':'other';
}

/**
 * pid is this program itself: its own start time stands at the bottom of the list. Windows never gives
 * a program another parent, so the number of a parent that has ended can belong to a new program. A
 * parent that started later than its child is no parent, and the list ends there.
 */
export async function detectWindowsHost({pid=process.pid,identity,list=run,file=stat}) {
  try {
    const {rows,line,again}=read(await list(above(pid))),chain=[];
    for(const row of rows) {
      const child=chain.at(-1);
      if(row.start===undefined || child && (child.parent!==row.id || row.start>child.start))break;
      chain.push(row);
    }
    if(chain[0]?.id!==pid || rows.length>=32)return undefined;
    const candidates=chain.filter(({name})=>program.test(name)),[closest]=candidates;
    if(!closest || !DRIVE.test(closest.path) || !program.test(win32.basename(closest.path)) || await replaced(closest,file))return undefined;
    // The same start time at the end of the look: the number still belonged to the same program.
    const kinds=candidates.map(({id,start})=>again.get(id)===start?launchKind(line.get(id)):undefined),[kind]=kinds;
    if(!kind)return undefined;
    const key=await identity(closest.path);
    pid=closest.id;
    // Further up, whatever has ended meanwhile can have been anything.
    const unclear=kinds.some(value=>value===undefined || value==='unclear');
    return {identity:key,binaryPath:closest.path,kind:kind==='app-server'?kind:'cli',pid,
      ...(unclear || kinds.includes('exec')?{execSession:true}:{}),...(unclear?{unclear:true}:{})};
  } catch {return undefined;}
}

// How many open Codex programs have lost their file in an update of Codex. detectWindowsHost gives no
// host for them, so nothing is saved. Other accounts' programs show no file and are not counted.
// undefined: this computer does not let Cairn read the list, as the rules of a company can say. Then no Codex is ever found.
export async function countReplacedOnWindows({list=run,file=stat}={}) {
  try {
    const open=read(await list(OPEN)).rows.filter(({start,path})=>start!==undefined && DRIVE.test(path)).slice(0,32);
    return (await Promise.all(open.map(value=>replaced(value,file).catch(()=>false)))).filter(Boolean).length;
  } catch {return undefined;}
}

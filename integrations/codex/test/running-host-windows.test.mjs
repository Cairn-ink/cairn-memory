// Which Codex runs a hook, on Windows. Most cases need no Windows: the list of programs is written
// here as the script writes it. The last ones run the script itself, on Windows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { binaryIdentity } from '../qualification.mjs';
import { countReplacedOnWindows, detectWindowsHost, wordsOf } from '../running-host-windows.mjs';
import * as rulesOfWindows from '../running-host-windows.mjs';
import * as rulesOfMac from '../running-host-darwin.mjs';

const HOME="C:\\Users\\王 O'Brien", CODEX=HOME+'\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe';
const identity=async path=>'identity of '+path;
const base64=text=>Buffer.from(text??'').toString('base64');
// Seconds after noon, as Windows writes them for a computer that is eight hours ahead.
const at=(seconds,zone=480)=>{
  const [day,time]=new Date(Date.UTC(2026,11,23,12,zone)+seconds*1000).toISOString().split('T');
  return day.replaceAll('-','')+time.slice(0,8).replaceAll(':','')+'.'+time.slice(9,12)+'000'+(zone<0?'-':'+')+String(Math.abs(zone)).padStart(3,'0');
};
const noon=BigInt(Date.UTC(2026,11,23,12))*1000000n;

// The hook, its shell, Codex and what started it: closest first. The next row is the parent, and the last one's has ended.
const usual=(line='"'+CODEX+'"',more={})=>[
  {pid:900,name:'node.exe',path:'C:\\Program Files\\nodejs\\node.exe',start:60},
  {pid:800,name:'powershell.exe',path:'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',start:59},
  {pid:700,name:'codex.exe',path:CODEX,line,start:10,...more},
  {pid:600,name:'node.exe',path:'C:\\Program Files\\nodejs\\node.exe',start:9},
  {pid:500,name:'explorer.exe',path:'C:\\Windows\\explorer.exe',start:-9000},
];
// after: the start times at the end of the look, null for a program that has ended meanwhile.
function windows(chain,{after={},made=0,file,output=text=>text,zone}={}) {
  const scripts=[],asked=[];
  const row=({pid,name,path,start},index)=>`row|${pid}|${chain[index].parent??chain[index+1]?.pid??44}|${start===null?'':at(start,zone)}|${base64(name)}|${base64(path)}\n`;
  const list=async script=>{
    scripts.push(script);
    return output(chain.map(row).join('')+chain.filter(({name,line})=>/^codex/iu.test(name) && line!==undefined).map(({pid,line})=>`line|${pid}|${base64(line)}\n`).join('')+
      chain.filter(({pid})=>after[pid]!==null).map(({pid,start})=>`again|${pid}|${start===null?'':at(after[pid]??start,zone)}\n`).join('')+'end\n');
  };
  const stat=async path=>{asked.push(path);return file?file(path):{birthtimeNs:noon+BigInt(made)*1000000000n};};
  return {scripts,asked,detect:()=>detectWindowsHost({pid:chain[0].pid,identity,list,file:stat}),count:()=>countReplacedOnWindows({list,file:stat})};
}
const found={identity:'identity of '+CODEX,binaryPath:CODEX,kind:'cli',pid:700};

test('the Codex above the hook is found, in every time zone',async()=>{
  for(const zone of [480,0,-210,60])assert.deepEqual(await windows(usual(),{zone}).detect(),found);
  const {scripts,detect}=windows(usual());
  await detect();
  assert.equal(scripts.length,1);
  assert.match(scripts[0],/\$p=900;/u);
  // It has to arrive as it is, and must not need a module of PowerShell.
  assert.ok(!scripts[0].includes('"') && !/\b(?:Get|New|ConvertTo|Select|Where|ForEach|Import)-\w/u.test(scripts[0]));
});

test('every name of the program counts, and the closest one is the host',async()=>{
  for(const name of ['codex.exe','Codex.exe','codex-x86_64-pc-windows-msvc.exe','codex-aarch64-pc-windows-msvc.exe']) {
    const path='D:\\Tools\\'+name;
    assert.deepEqual(await windows(usual('codex',{name,path})).detect(),{...found,identity:'identity of '+path,binaryPath:path},name);
  }
  assert.deepEqual(await windows(usual(undefined,{path:'\\\\?\\'+CODEX})).detect(),found);
  for(const name of ['codex','codex.exe.exe','mycodex.exe','codex-code-mode-host.exe','node.exe'])
    assert.equal(await windows(usual(undefined,{name,path:'C:\\x\\'+name})).detect(),undefined,name);
  const [hook,shell,codex,...rest]=usual();
  const outer={...codex,pid:650,path:'C:\\outer\\codex.exe',start:5,line:'codex.exe'};
  assert.deepEqual(await windows([hook,shell,codex,outer,...rest]).detect(),found);
});

test('without a file that can be named there is no host',async()=>{
  for(const path of ['','\\\\server\\share\\codex.exe','codex.exe','\\codex.exe','C:\\x\\other.exe'])
    assert.equal(await windows(usual(undefined,{path})).detect(),undefined,path);
  // The identity of a file that everybody can change is refused elsewhere, and then there is no host either.
  const {scripts}=windows(usual()),list=async()=>{throw new Error('process_list_unavailable');};
  assert.equal(await detectWindowsHost({pid:900,identity,list}),undefined);
  assert.equal(scripts.length,0);
  const refuse=async()=>{throw new Error('unsafe_binary');},rows=usual();
  assert.equal(await detectWindowsHost({pid:900,identity:refuse,list:async()=>{throw new Error('not asked');},file:async()=>rows}),undefined);
});

test('a parent that started later than its child is another program with its number',async()=>{
  const reused=(index,start)=>usual().map((row,position)=>position===index?{...row,start}:row);
  // The number of Codex, of the shell, and of what had started Codex.
  assert.equal(await windows(reused(2,59.001)).detect(),undefined);
  assert.equal(await windows(reused(1,60.001)).detect(),undefined);
  assert.deepEqual(await windows(reused(2,59)).detect(),found);
  const [hook,shell,codex]=usual(),later={pid:600,name:'codex.exe',path:'C:\\x\\codex.exe',line:'codex.exe exec resume',start:11};
  assert.deepEqual(await windows([hook,shell,codex,later]).detect(),found);
  assert.deepEqual(await windows([hook,shell,codex,{...later,start:null}]).detect(),found);
  assert.deepEqual(await windows([hook,shell,codex,{...later,start:9}]).detect(),{...found,execSession:true});
});

test('a program that ended during the look, or whose number was taken, is not trusted',async()=>{
  for(const start of [null,11])assert.equal(await windows(usual(),{after:{700:start}}).detect(),undefined);
  const [hook,shell,codex]=usual(),outer={pid:600,name:'codex.exe',path:'C:\\x\\codex.exe',line:'codex.exe',start:5};
  assert.deepEqual(await windows([hook,shell,codex,outer]).detect(),found);
  for(const start of [null,6])
    assert.deepEqual(await windows([hook,shell,codex,outer],{after:{600:start}}).detect(),{...found,execSession:true,unclear:true});
});

test('codex exec is told from a person\'s Codex by its first word that is no option',async()=>{
  const program='"'+CODEX+'" ';
  for(const line of ['exec','e','exec resume 0198 "go on"','exec "a question"','-m gpt-6 exec resume --last','--search -C "C:\\a folder" exec x','--config=a=b e',
    '-c "a = \\"b\\"" exec','"exec" x','--cd C:\\x\\ exec resume','ex"ec" y'])
    assert.deepEqual(await windows(usual(program+line)).detect(),{...found,execSession:true},line);
  for(const line of ['','resume --last','"exec all tests"','"exec resume the work"','-- exec','-C exec','-i exec "a picture"','"\\"exec\\" is a word"','fix exec','"" exec',
    '-m exec resume','login','--exec','"e "'])
    assert.deepEqual(await windows(usual(program+line)).detect(),found,line);
  assert.deepEqual(await windows(usual(program+'app-server --listen stdio://')).detect(),{...found,kind:'app-server'});
  assert.deepEqual(await windows(usual(program+'-c x=y app-server')).detect(),{...found,kind:'app-server'});
  assert.deepEqual(await windows(usual(program+'"app-server is a word"')).detect(),found);
});

test('a Codex that another codex exec started belongs to a program',async()=>{
  const [hook,shell,codex,...rest]=usual(),outer=line=>({...codex,pid:650,start:5,line});
  assert.deepEqual(await windows([hook,shell,codex,outer('codex.exe exec x'),...rest]).detect(),{...found,execSession:true});
  assert.deepEqual(await windows([hook,shell,{...codex,line:'codex.exe app-server'},outer('codex.exe exec x')]).detect(),{...found,kind:'app-server',execSession:true});
  assert.deepEqual(await windows([hook,shell,codex,outer('codex.exe "exec x"'),...rest]).detect(),found);
});

test('a command line that Windows keeps to itself is unclear',async()=>{
  const [hook,shell,codex,...rest]=usual();
  for(const line of [undefined,'']) {
    assert.deepEqual(await windows([hook,shell,{...codex,line}]).detect(),{...found,execSession:true,unclear:true});
    assert.deepEqual(await windows([hook,shell,codex,{...codex,pid:650,start:5,line},...rest]).detect(),{...found,execSession:true,unclear:true});
  }
});

test('a file that was made after Codex had started is another one',async()=>{
  assert.deepEqual(await windows(usual(),{made:10}).detect(),found);
  assert.equal(await windows(usual(),{made:11}).detect(),undefined);
  const missing=async()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},refused=async()=>{throw Object.assign(new Error('refused'),{code:'EPERM'});};
  assert.equal(await windows(usual(),{file:missing}).detect(),undefined);
  assert.equal(await windows(usual(),{file:refused}).detect(),undefined);
  // Status counts them: a program whose file cannot be looked at is not counted, and neither is another account's.
  const open=[...usual(),{pid:400,name:'codex.exe',path:'C:\\b\\codex.exe',start:20},{pid:300,name:'codex.exe',path:'',start:0}];
  const rows=open.filter(({name})=>name==='codex.exe');
  assert.equal(await windows(rows,{made:5}).count(),0);
  assert.equal(await windows(rows,{made:15}).count(),1);
  assert.equal(await windows(rows,{made:25}).count(),2);
  assert.equal(await windows(rows,{file:missing}).count(),2);
  assert.equal(await windows(rows,{file:refused}).count(),0);
  assert.equal(await windows(rows,{output:()=>''}).count(),undefined);
});

test('an answer that is cut or has anything else in it gives no host',async()=>{
  for(const output of [text=>text.slice(0,-4),text=>text.replace('end\n',''),text=>text+'end\n',text=>'WARNING\n'+text,text=>text.replace('row|900','row|x'),()=>'',()=>'end\n',
    text=>text.split('\n').slice(1).join('\n'),text=>text+'more'])
    assert.equal(await windows(usual(),{output}).detect(),undefined,String(output));
  // A chain that never ends, and one that leads back to itself.
  const long=Array.from({length:32},(_,index)=>({pid:900-index,name:index===2?'codex.exe':'x.exe',path:CODEX,line:'codex',start:60-index}));
  assert.equal(await windows(long).detect(),undefined);
  assert.deepEqual(await windows(long.slice(0,31)).detect(),{...found,pid:898});
});

test('nothing that the person typed is part of the answer',async()=>{
  for(const line of ['"'+CODEX+'" "my SECRET question"','"'+CODEX+'" exec "my SECRET question"','"'+CODEX+'" -C "C:\\SECRET" app-server']) {
    const {detect,asked}=windows(usual(line));
    assert.ok(!JSON.stringify(await detect()).includes('SECRET'));
    assert.ok(!asked.join().includes('SECRET'));
  }
});

// The line behind the program, and the words that Codex gets.
const LINES=[
  ['',[]],['one',['one']],['one  two\tthree ',['one','two','three']],['"one two" three',['one two','three']],
  ['o"ne t"wo',['one two']],['a\\"b c',['a"b','c']],['"a\\"b" c',['a"b','c']],['"a b\\\\" c',['a b\\','c']],['"a\\\\\\"b" c',['a\\"b','c']],
  ['a\\\\\\b c',['a\\\\\\b','c']],['"a\\\\\\b" c',['a\\\\\\b','c']],['C:\\a\\ b',['C:\\a\\','b']],['a\\\\"b c" d',['a\\b c','d']],
  ['""',['']],['"" a',['','a']],['a ""',['a','']],['"a b c""',['a b c"']],['"""a b""" c',['"a b"','c']],['""""a b"" c',['"a','b','c']],
  ['"a',['a']],['a "',['a','']],['"a b" "c"d',['a b','cd']],['a\u3000b "王 小明"',['a\u3000b','王 小明']],["'a b'",["'a","b'"]],['a\nb c',['a\nb','c']],['\\\\server\\x',['\\\\server\\x']],
];
test('a command line is read as Codex reads it',()=>{
  for(const [text,words] of LINES) {
    assert.deepEqual(wordsOf('codex '+text),['codex',...words],JSON.stringify(text));
    assert.deepEqual(wordsOf('"C:\\a b\\codex.exe"  '+text),['C:\\a b\\codex.exe',...words],JSON.stringify(text));
  }
  // In the first word a backslash is only a backslash.
  assert.deepEqual(wordsOf('"C:\\a b\\" exec'),['C:\\a b\\','exec']);
  assert.deepEqual(wordsOf('C:\\a" b"\\codex.exe exec'),['C:\\a b\\codex.exe','exec']);
  assert.deepEqual(wordsOf(''),['']);
});

const onWindows={skip:process.platform!=='win32' && 'needs Windows'};
test('Windows gives a program the same words',onWindows,async t=>{
  const {path}=createTestWorkspace(t),script=join(path,'words.cjs');
  assert.ok(!script.includes(' '));
  await writeFile(script,'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  // Every short line of the characters that matter, too.
  const signs=['"','\\',' ','a'];let short=[''];
  for(let length=0;length<4;length++)short=[...short,...short.flatMap(text=>signs.map(sign=>text+sign))];
  const lines=[...LINES.map(([text])=>text),...new Set(short.filter((_,index)=>index%9===0))];
  for(const text of lines) {
    const {stdout}=spawnSync(process.execPath,[script+' '+text],{windowsVerbatimArguments:true,encoding:'utf8',windowsHide:true});
    assert.deepEqual(JSON.parse(stdout),wordsOf('x '+text).slice(1),JSON.stringify(text));
  }
});

test('macOS and Windows find the command of Codex by the same rules',async()=>{
  const rules=async name=>/\n\/\/ Options of codex and of codex exec whose value[^]*?\]\);\n/u.exec(await readFile(new URL(`../running-host-${name}.mjs`,import.meta.url),'utf8'))[0];
  assert.equal(await rules('windows'),await rules('darwin'));
  assert.equal(String(rulesOfWindows.command),String(rulesOfMac.command));
  assert.equal(String(rulesOfWindows.isExec),String(rulesOfMac.isExec));
});

test('the real list: a program called codex.exe above a hook, in a folder with any name',onWindows,async t=>{
  const {path}=createTestWorkspace(t),folder=join(path,"王 O'Brien"),codex=join(folder,'codex.exe'),hook=join(folder,'hook.mjs');
  await mkdir(folder);await copyFile(process.execPath,codex);
  await writeFile(hook,`import { detectRunningHost } from ${JSON.stringify(new URL('../qualification.mjs',import.meta.url).href)};
const began=performance.now(),host=await detectRunningHost();
process.stdout.write(JSON.stringify({host,took:Math.round(performance.now()-began)}));`);
  // Node runs a file with the name of the first word: this codex.exe starts its hook as Codex does.
  const start=`const quoted=text=>"'"+text.replaceAll("'","''")+"'";
process.stdout.write(require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-Command','& '+quoted(${JSON.stringify(process.execPath)})+' '+quoted(${JSON.stringify(hook)})],{encoding:'utf8',windowsHide:true}).stdout);`;
  for(const name of ['exec','app-server','question'])await writeFile(join(folder,name),start);
  const talk=(...args)=>JSON.parse(spawnSync(codex,args,{cwd:folder,encoding:'utf8',windowsHide:true}).stdout);
  for(const [args,rest] of [[['question','exec "SECRET" x'],{kind:'cli'}],[['exec','resume'],{kind:'cli',execSession:true}],[['app-server'],{kind:'app-server'}]]) {
    const {host,took}=talk(...args);
    t.diagnostic(`${args[0]}: ${took} ms`);
    assert.ok(Number.isSafeInteger(host?.pid));delete host.pid;
    assert.deepEqual(host,{identity:await binaryIdentity(codex),binaryPath:codex,...rest});
  }
  assert.equal(await countReplacedOnWindows(),0);
});

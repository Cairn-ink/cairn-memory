import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { countReplaced, detectDarwinHost, launchKind } from '../running-host-darwin.mjs';
import { binaryIdentity, resolveCLI, validHost } from '../qualification.mjs';

const NPM='/Users/someone/.nvm/versions/node/v24.24.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex';
const START='Wed Dec 23 00:56:07 2026',LATER='Wed Dec 23 00:56:09 2026';
const identity=async path=>createHash('sha256').update(path).digest('hex');
// What ps and lsof print on macOS, for a hook whose parents are given closest first.
// A parent that is not given has ended: the system is the parent then. After the list
// of all programs, those in after have ended (null), or something else has their number.
function mac(chain,{binary=chain.find(row=>/codex/u.test(row.name))?.binary,dev='0x1000004',ino='12888203672',disk={},after={},more='',text,fail}={}) {
  const calls=[],row=id=>chain.find(value=>value.pid===id);
  const listed=(ids,render)=>ids.map(Number).map(row).filter(Boolean).map(render).join('');
  const list=async(file,args)=>{
    calls.push([file,...args]);
    if(fail===calls.length)throw new Error('process_list_unavailable');
    const ids=args[args.indexOf('-p')+1]?.split(',');
    if(file==='/usr/sbin/lsof') {
      assert.deepEqual(ids,[String(chain.find(value=>/codex/u.test(value.name)).pid)]);
      return `p${ids[0]}\n${text??`ftxt\nD${dev}\ni${ino}\nn${binary}\n`}ftxt\nD0x1000004\ni1152921500312524246\nn/usr/lib/dyld\n`;
    }
    assert.equal(file,'/bin/ps');
    // Without the start times nobody can tell that a number was taken by another program.
    assert.equal(args[args.indexOf('-o')+1],args.includes('-A')?'pid=,ppid=,lstart=,comm=':'pid=,lstart=,args=');
    assert.ok(args.includes('-ww'));
    if(args.includes('-A'))return `    1     0 ${START}     /sbin/launchd\n${chain.map(value=>`${String(value.pid).padStart(5)} ${String(row(value.parent)?value.parent:1).padStart(5)} ${value.start??START}     ${value.name}\n`).join('')}${more}`;
    return listed(ids.filter(id=>after[id]!==null),value=>`${String(value.pid).padStart(5)} ${after[value.pid]??value.start??START}     ${value.name}${value.args?' '+value.args:''}\n`);
  };
  const file=async path=>{
    if(disk.missing)throw Object.assign(new Error('missing'),{code:'ENOENT'});
    assert.equal(path,binary);
    return {dev:BigInt(disk.dev??dev),ino:BigInt(disk.ino??ino)};
  };
  return {calls,detect:()=>detectDarwinHost({pid:chain[0].pid,identity,list,file})};
}
const hook={pid:500,parent:400,name:'/bin/zsh',args:'-c hook'};
const shell={pid:200,parent:1,name:'-zsh'};
const codex=(args,more={})=>({pid:400,parent:300,name:NPM,binary:NPM,args,...more});
const launcher={pid:300,parent:200,name:'node',args:'/usr/local/bin/codex'};
// A hook and the programs above it, closest first: the arguments of a Codex, or between for a shell.
const between=Symbol('shell');
const above=(...programs)=>[hook,...programs.map((value,index)=>({pid:400-index,parent:index===programs.length-1?200:399-index,
  ...(value===between?{name:'/bin/zsh',args:'-c codex'}:{name:NPM,binary:NPM,args:value})})),shell];

test('the Codex that runs the hook is found through its parents, with the file the system names',async()=>{
  const {detect,calls}=mac([hook,codex('please exec this question'),launcher,shell]);
  const host=await detect();
  assert.deepEqual(host,{identity:await identity(NPM),binaryPath:NPM,kind:'cli',pid:400});
  assert.ok(validHost(host));
  assert.deepEqual(calls.map(([file])=>file),['/bin/ps','/usr/sbin/lsof','/bin/ps']);
  // Only the arguments of a Codex are asked for.
  assert.equal(calls[2].at(-1),'400');
});
test('a program started by its name alone, and the names of Homebrew and of a release archive, are found too',async()=>{
  for(const binary of ['/usr/local/Caskroom/codex/0.177.4/bin/codex','/usr/local/bin/codex-x86_64-apple-darwin','/Users/someone/bin/codex-aarch64-apple-darwin',
    '/Users/some one/My Apps/codex']) {
    const host=await mac([hook,codex('',{name:'codex',binary}),shell]).detect();
    assert.equal(host.binaryPath,binary);assert.equal(host.identity,await identity(binary));
  }
});
test('a program that is not Codex, or no Codex at all, gives no host',async()=>{
  assert.equal(await mac([hook,shell]).detect(),undefined);
  assert.equal(await mac([hook,codex('a question'),shell],{binary:'/Users/someone/bin/other'}).detect(),undefined);
  assert.equal(await mac([hook,codex('a question',{name:'/Users/someone/bin/codex-helper'}),shell]).detect(),undefined);
});
test('a file that was replaced while Codex runs gives no host',async()=>{
  for(const disk of [{ino:'7'},{dev:'0x5'},{missing:true}])
    assert.equal(await mac([hook,codex('a question'),shell],{disk}).detect(),undefined,JSON.stringify(disk));
});
test('the Codex that runs the hook has to be the same one until the end',async()=>{
  for(const value of [LATER,null])
    assert.equal(await mac([hook,codex('a question'),launcher,shell],{after:{400:value}}).detect(),undefined);
  // What is no Codex further up has no part in it.
  for(const id of [300,200])
    assert.deepEqual(await mac([hook,codex('a question'),launcher,shell],{after:{[id]:null}}).detect(),await mac([hook,codex('a question'),launcher,shell]).detect());
  for(const name of ['(codex-helper)','(codexd)'])
    assert.deepEqual(await mac([hook,codex('a question'),{...launcher,name},shell]).detect(),await mac([hook,codex('a question'),launcher,shell]).detect());
});
test('a Codex further up can end at any moment of the look',async()=>{
  const seen=async(chain,options)=>{const host=await mac(chain,options).detect();return host && [host.execSession,host.unclear];};
  // It was a run by a program, or nobody can tell any more: the server that it started is still there.
  for(const tree of [[server,run],[server,between,run],[editor,'a question'],[server,between,'a question'],['resume 0199',between,run],
    ...owns.flatMap(own=>[[...own,between,run],[...own,'resume 0199',run],[...own,'resume 0199',between,run]])]) {
    const chain=above(...tree),last=chain.at(-2);
    for(const value of [LATER,null])assert.deepEqual(await seen(chain,{after:{[last.pid]:value}}),[true,true],JSON.stringify(tree.map(String)));
    // It ended while ps was reading its name. What is left of it can still stand in the second list.
    for(const name of ['(codex)','(codex-aarch64-ap)','(codex-x86_64-app)'])for(const after of [{[last.pid]:null},{}])
      assert.deepEqual(await seen(chain.map(value=>value===last?{...value,name,args:''}:value),{binary:NPM,after}),[true,true],name);
  }
  // The terminal that started Codex's own server means nothing, also when it is closed just then.
  for(const own of owns)for(const args of ['a question','resume 0199',run,again]) {
    const chain=above(...own,args),last=chain.at(-2);
    for(const value of [LATER,null])assert.deepEqual(await seen(chain,{after:{[last.pid]:value}}),[undefined,undefined],args);
    assert.deepEqual(await seen(chain.map(value=>value===last?{...value,name:'(codex)'}:value),{after:{[last.pid]:null}}),[undefined,undefined],args);
  }
});
test('a list that does not lead to the first program, or names one twice, gives no host',async()=>{
  const chain=[hook,codex('a question'),shell];
  assert.ok(await mac(chain,{more:`  900 1 ${START}     /Applications/One\nmore line of a name\n`}).detect());
  for(const more of [`  200 1 ${START}     -zsh\n`,`  900 1 ${START}     /Applications/One\n  400 200 ${START}     codex\n`,`    1 0 ${START}     codex\n`])
    assert.equal(await mac(chain,{more}).detect(),undefined,more);
  assert.equal(await mac([hook,codex('a question',{parent:200}),{...shell,name:''}]).detect(),undefined);
});
test('only the first text entry names the program',async()=>{
  const entry=(...lines)=>['ftxt',...lines,''].join('\n'),run=text=>mac([hook,codex('a question'),shell],{text}).detect();
  assert.equal((await run(entry('D0x1000004','i12888203672','n'+NPM))).binaryPath,NPM);
  const second=entry('D0x1000004','i12888203672','n'+NPM);
  for(const first of [entry('D0x1000004','n'+NPM),entry('i12888203672','n'+NPM),entry('D0x1000004','i12888203672'),entry('D0x1000004','i12888203672','n/usr/lib/other')])
    assert.equal(await run(first+second),undefined,first);
  assert.equal(await run('fcwd\nn/\n'),undefined);
});
test('how Codex was started is told from its joined arguments',()=>{
  for(const [kind,...lines] of [
    // A program that continues a person's conversation, or a question that begins with these words.
    ['unclear','exec resume --last a question','e resume --last','exec --json -m test resume 0199','exec --effort high resume --last',
      '-m test exec resume --last','--model=test exec resume --last','exec resume --last fails in CI. Why?','exec format error, then resume'],
    // A new run by codex exec, or a question that begins with this word. The conversation says which.
    ['new','exec','exec a question','exec vs spawn in Node','exec format error, what is wrong?','exec -it into the container','e poi?',
      '-m test exec a question','-m test exec -- a question'],
    // A value with a space in it hides the command. So does an option that is not known here.
    ['unclear','-C /Users/someone/Project -m exec resume --last a question','-p Work Mac e resume --last','--profile=Work Mac exec resume --last',
      '-C /Users/someone/Research e sviluppo resume --last','-c instructions=be brief exec resume --last','-c instructions=be -- brief exec resume',
      '-i a picture.png exec resume --last','-vm test exec resume --last','--not-known value exec resume --last'],
    // Without resume, the conversation says who began it here, too.
    ['maybe','-C /Users/some one/work exec a question','-C /Users/some one/work spiega questo e quello','-c instructions=be brief why does exec fail','-m test please exec this'],
    ['other','','a question','resume --last','-m test resume --last','please exec this and resume that','why does app-server exec twice and resume','-- exec resume --last'],
    ['app-server','app-server','app-server --listen stdio://','-c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled'],
    ['own-server','app-server --listen unix:// --analytics-default-enabled -c features.x=true --managed-daemon'],
    ['manager','app-server daemon pid-update-loop'],['starter','app-server daemon','app-server daemon start','app-server daemon stop'],
    // Some options have no value. Behind them the next word is certain.
    ['other','--search why did exec fail, and how do I resume it?','--no-daemon --yolo why did exec fail, and how do I resume it?','--no-daemon -- exec resume --last','--oss resume --last'],
    ['new','--search exec a question','--no-daemon e a question'],
    ['unclear','--no-daemon exec resume --last','--yolo -C /Users/some one/work exec resume --last','--search -C /Users/My app-server exec resume --last','--unknown why did exec fail, and how do I resume it?'],
    ['app-server','--strict-config app-server','--search app-server'],
    // An argument can have several lines.
    ['unclear','exec -c note=one\ntwo resume --last','-c note=one\ntwo exec resume --last'],
    ['other','a question\nexec resume --last','a question\n  400 '+START+'     exec'],
  ])for(const line of lines)assert.equal(launchKind(line&&' '+line),kind,line);
});
// Every known way in which Codex is started. What is fine here is still left to the first line of the conversation.
const run='exec run the smoke test',hidden='-C /Users/some one/work exec run the smoke test',again='exec resume --last go on';
const own='app-server --listen unix:// --managed-daemon',manager='app-server daemon pid-update-loop',server='app-server --listen stdio://';
// A terminal starts the server and the manager side by side. After an update the manager starts the server.
const owns=[[own],[own,manager]];
const editor='-c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled';
for(const [name,refused,...trees] of [
  ['a person in a terminal',false,['a question'],['resume 0199'],['fork 0199'],['-m test'],['']],
  ['a question that begins with exec, or has that word behind an option',false,['exec format error, what is wrong?'],['-C /Users/some one/work why does exec fail']],
  ['a question that reads like exec resume',true,['exec resume --last fails in CI. Why?'],['-C /Users/some one/work exec and resume']],
  ["Codex's own server, whatever the terminal that started it was asked",false,
    ...owns.flatMap(own=>['','a question',run,hidden,again,'exec resume --last fails in CI. Why?'].flatMap(args=>[[...own,args],['a question',between,...own,args]]))],
  ["Codex's own server, after that terminal was closed",false,...owns],
  ['the editor extension, and any other program that is no Codex',false,[editor],[server],[server,between]],
  ['codex exec, codex review and codex mcp-server, which their own conversations tell',false,[run],[hidden],['review --uncommitted'],['mcp-server'],[run,between,'a question'],[run,'a question']],
  ['codex exec resume',true,[again],['-m test '+again]],
  ['a terminal that a run by a program started',true,...[run,hidden,again].flatMap(args=>[['resume 0199',between,args],['resume 0199',args]])],
  ["the same with Codex's own server",true,...owns.flatMap(own=>[run,hidden,again].flatMap(args=>[[...own,'resume 0199',between,args],[...own,'resume 0199',args]]))],
  ['a server that a run by a program started',true,...[run,hidden,again].flatMap(args=>[[server,between,args],[server,args],[editor,args]])],
  ["Codex's own server, when a run by a program had it started",true,
    ...owns.flatMap(own=>[run,hidden,again].flatMap(args=>[[...own,between,args],[...own,'app-server daemon start',args],[...own,'app-server daemon start',between,args]]))],
])test(name+(refused?' cannot be told from a run by a program':' is not refused'),async()=>{
  for(const tree of trees) {
    const host=await mac(above(...tree)).detect(),label=JSON.stringify(tree.map(String));
    assert.deepEqual([host.execSession,host.unclear],refused?[true,true]:[undefined,undefined],label);
    assert.equal(host.newRun,launchKind(' '+tree[0])==='new'?true:undefined,label);
    assert.equal(host.kind,/(?:^| )app-server/u.test(tree[0])?'app-server':'cli',label);
    assert.deepEqual([host.pid,host.binaryPath],[400,NPM],label);assert.ok(validHost(host));
  }
});
test('a line of a question that looks like a row leaves it open where the arguments end',async()=>{
  const line=pid=>`why?\n  ${pid} ${START}     ${NPM} a question`;
  // A program that was not asked for, the same one twice, and a line without a name.
  for(const text of [line(77),line(400),line(398),`why?\n  77 ${START}`]) {
    assert.deepEqual(await mac(above(text)).detect(),{...await mac(above('exec resume --last')).detect()},text);
    assert.equal((await mac(above(server,between,text)).detect()).unclear,true,text);
  }
  // Other text with several lines stays the text of its program.
  assert.equal((await mac(above('why?\n 77 is a number\nexec resume --last')).detect()).unclear,undefined);
});
test('nothing from the arguments is returned, also when a list fails',async()=>{
  const host=await mac([hook,codex('-c instructions=private words please exec this, then resume it'),shell]).detect();
  assert.deepEqual(Object.keys(host).sort(),['binaryPath','execSession','identity','kind','pid','unclear']);
  assert.doesNotMatch(JSON.stringify(host),/private|please|instructions/u);
  for(const line of ['private-first-word more','-c private exec resume','exec private','-m private','-c private words exec','app-server private','app-server daemon private'])
    assert.ok(['unclear','new','maybe','app-server','own-server','manager','starter','other'].includes(launchKind(' '+line)),line);
  for(const fail of [1,2,3])assert.equal(await mac([hook,codex('a question'),shell],{fail}).detect(),undefined);
});
test('a circle of parents ends the search, a very long line of them does not',async()=>{
  assert.equal(await mac([{...hook,parent:300},{...launcher,parent:500}]).detect(),undefined);
  assert.equal(await mac([hook,codex('a question'),{...launcher,parent:400}]).detect(),undefined);
  const shells=(first,above)=>Array.from({length:40},(_,index)=>({pid:first+index,parent:index===39?above:first+index+1,name:'/bin/sh'}));
  for(const chain of [[...shells(1000,400),codex('a question',{parent:1})],[hook,codex('a question',{parent:1000}),...shells(1000,1)]])
    assert.equal((await mac(chain).detect()).pid,400);
  assert.equal((await mac([hook,codex('a question',{parent:1000}),...shells(1000,2000),codex(run,{pid:2000,parent:1})]).detect()).unclear,true);
});

test('status counts the open programs whose file an update took away',async()=>{
  const GONE='/opt/homebrew/Caskroom/codex/0.178.0/bin/codex',HERE='/opt/homebrew/Caskroom/codex/0.179.0/bin/codex';
  // Each program: its arguments, the file that it runs, and what is at that place now.
  const count=async(programs,{fail}={})=>{
    const calls=[],rows=programs.map(([args,binary=GONE,now],index)=>({pid:700+index,args,binary,now}));
    const value=await countReplaced({list:async(file,args)=>{
      calls.push([file,...args].join(' '));
      if(fail===calls.length)throw new Error('process_list_unavailable');
      const ids=args[args.indexOf('-p')+1]?.split(',').map(Number);
      if(file==='/usr/sbin/lsof') {
        const row=rows.find(({pid})=>pid===ids[0]);
        if(row.now==='ended')throw new Error('process_list_unavailable');
        return `p${row.pid}\nftxt\nD0x1000004\ni77\n${row.now==='no name'?'':`n${row.binary}\n`}ftxt\nD0x1000004\ni9\nn/usr/lib/dyld\n`;
      }
      if(args.includes('-x'))return `  300 ${START}     -zsh\n${rows.map(({pid,binary})=>`  ${pid} ${START}     ${binary}\n`).join('')}  900 ${START}     /Applications/codex-helper\n`;
      assert.deepEqual(ids,rows.map(({pid})=>pid),'only the arguments of Codex are read');
      return rows.map(({pid,binary,args:text})=>`  ${pid} ${START}     ${binary} ${text}\n`).join('');
    },file:async path=>{
      const row=rows.find(({binary})=>binary===path);
      if(path===HERE)return {dev:0x1000004n,ino:77n};
      if(row.now==='another')return {dev:0x1000004n,ino:78n};
      throw Object.assign(new Error('missing'),{code:'ENOENT'});
    }});
    return value;
  };
  assert.equal(await count([]),0);
  assert.equal(await count([['a question',HERE],[server,HERE]]),0);
  assert.equal(await count([['a question'],[server],['a question',HERE]]),2);
  assert.equal(await count([['a question',GONE,'another']]),1);
  assert.equal(await count([['a question',GONE,'no name']]),1);
  assert.equal(await count([['a question',GONE,'ended']]),0);
  // A question can look like codex exec, and nothing is saved in both. The manager runs no conversation, and no other command for the server does.
  const questions=['exec format error, why?','--no-daemon exec format error, why?','--no-daemon -m test why does exec fail',again];
  for(const args of questions)assert.equal(await count([[args]]),1,args);
  for(const args of [manager,'app-server daemon start'])assert.equal(await count([[args]]),0,args);
  // The conversation of a terminal can run in Codex's own server, which has its file. Not with this option.
  for(const args of ['a question','-m test a question','exec format error, why?','what does --no-daemon do?','-- what does --no-daemon do?'])assert.equal(await count([[args],[own,HERE],[manager]]),0,args);
  for(const args of ['--no-daemon','--no-daemon why?','-m test --no-daemon a question',...questions.slice(1,3)])assert.equal(await count([[args],[own,HERE],[manager]]),1,args);
  assert.equal(await count([['a question'],[own]]),1);
  // At most 32 are looked at. Many runs at the same time do not hide a terminal.
  assert.equal(await count([...Array.from({length:40},()=>[run,HERE]),['a question']]),1);
  for(const fail of [1,2])assert.equal(await count([['a question']],{fail}),0);
});

for(const [arch,suffix,triple] of [['arm64','arm64','aarch64-apple-darwin'],['x64','x64','x86_64-apple-darwin']])
test(`on a Mac with ${arch}, setup finds the program behind npm's launcher and behind Homebrew's link`,async t=>{
  const root=await realpath(createTestWorkspace(t,{prefix:'cx-mac-cli-'}).path);
  for(const [name,value] of [['platform','darwin'],['arch',arch]]) {
    const descriptor=Object.getOwnPropertyDescriptor(process,name);
    Object.defineProperty(process,name,{...descriptor,value});
    t.after(()=>Object.defineProperty(process,name,descriptor));
  }
  const place=async(...parts)=>{
    const path=join(root,...parts);
    await mkdir(dirname(path),{recursive:true});await writeFile(path,'synthetic',{mode:0o755});
    return path;
  };
  const linked=async(name,target)=>{
    const directory=join(root,'bin '+name);
    await mkdir(directory);await symlink(target,join(directory,'codex'));
    return directory;
  };
  const found=async PATH=>{
    const host=await resolveCLI({PATH});
    if(host){assert.equal(host.kind,'cli');assert.equal(host.identity,await binaryIdentity(host.binaryPath));}
    return host?.binaryPath;
  };
  // npm puts the platform's package below the launcher's or beside it.
  for(const [name,below] of [['below',['codex','node_modules','@openai']],['beside',[]]]) {
    const scope=[name,'node_modules','@openai'],packaged=[...scope,...below,'codex-darwin-'+suffix];
    const launcher=await place(...scope,'codex','bin','codex.js');
    await writeFile(await place(...packaged,'package.json'),'{}');
    const binary=await place(...packaged,'vendor',triple,'bin','codex');
    assert.equal(await found(await linked(name,launcher)),binary);
  }
  for(const [name,...file] of [['homebrew','Caskroom','codex','0.177.4','bin','codex'],['archive','bin','codex-'+triple]]) {
    const binary=await place(...file);
    assert.equal(await found(await linked(name,binary)),binary);
  }
  // An npm install without this computer's package has no program to name.
  const empty=await place('empty','node_modules','@openai','codex','bin','codex.js');
  assert.equal(await found(await linked('empty',empty)),undefined);
});

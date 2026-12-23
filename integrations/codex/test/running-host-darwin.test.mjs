import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { detectDarwinHost, launchKind } from '../running-host-darwin.mjs';
import { binaryIdentity, resolveCLI, validHost } from '../qualification.mjs';

const NPM='/Users/someone/.nvm/versions/node/v24.24.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex';
const START='Wed Dec 23 00:56:07 2026',LATER='Wed Dec 23 00:56:09 2026';
const identity=async path=>createHash('sha256').update(path).digest('hex');
// What ps and lsof print on macOS, for a hook whose parents are given closest first.
// A parent that is not given has ended: the system is the parent then.
function mac(chain,{binary=chain.find(row=>/codex/u.test(row.name))?.binary,dev='0x1000004',ino='12888203672',disk={},before={},after={},text,fail}={}) {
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
    assert.match(args[args.indexOf('-o')+1],/^pid=,(?:ppid=,lstart=|lstart=,(?:comm|args)=)$/u);
    if(args.includes('-A'))return `    1     0 ${START}    \n${chain.map(value=>`${String(value.pid).padStart(5)} ${String(row(value.parent)?value.parent:1).padStart(5)} ${before[value.pid]??value.start??START}    \n`).join('')}`;
    if(args.some(value=>value.includes('comm=')))return listed(ids.filter(id=>before[id]!==null),value=>`${String(value.pid).padStart(5)} ${value.start??START}     ${value.name}\n`);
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

test('the Codex that runs the hook is found through its parents, with the file the system names',async()=>{
  const {detect,calls}=mac([hook,codex('please exec this question'),launcher,shell]);
  const host=await detect();
  assert.deepEqual(host,{identity:await identity(NPM),binaryPath:NPM,kind:'cli',pid:400});
  assert.ok(validHost(host));
  assert.deepEqual(calls.map(([file])=>file),['/bin/ps','/bin/ps','/usr/sbin/lsof','/bin/ps']);
});
test('a program started by its name alone, and the names of Homebrew and of a release archive, are found too',async()=>{
  for(const binary of ['/usr/local/Caskroom/codex/0.177.4/bin/codex','/usr/local/bin/codex-x86_64-apple-darwin','/Users/someone/bin/codex-aarch64-apple-darwin',
    '/Users/some one/My Apps/codex']) {
    const host=await mac([hook,codex('',{name:'codex',binary}),shell]).detect();
    assert.equal(host.binaryPath,binary);assert.equal(host.identity,await identity(binary));
  }
});
test('the closest Codex is the host, and a run by a program further up still counts',async()=>{
  const chain=args=>[hook,codex('app-server --listen stdio://'),{...launcher,parent:250},codex(args,{pid:250,parent:200,name:'codex'}),shell];
  assert.deepEqual(await mac(chain('exec resume --last a question')).detect(),{identity:await identity(NPM),binaryPath:NPM,kind:'app-server',pid:400,execSession:true,unclear:true});
  assert.equal((await mac(chain('a question')).detect()).execSession,undefined);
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
test('a number that another program took in between gives no host',async()=>{
  assert.equal(await mac([hook,codex('a question'),shell],{after:{400:LATER}}).detect(),undefined);
  assert.equal(await mac([hook,codex('a question'),shell],{after:{400:null}}).detect(),undefined);
  // Every parent counts: a Codex that has just ended further up could have been a run by a program.
  for(const id of [500,400,300,200])for(const value of [LATER,null])
    assert.equal(await mac([hook,codex('a question'),launcher,shell],{before:{[id]:value}}).detect(),undefined,`${id} ${value}`);
  // The Codex further up ended: whether a program had started this one is not known any more.
  const chain=[hook,codex('app-server'),codex('a question',{pid:250,parent:200,name:'codex'}),shell].map(row=>row.pid===400?{...row,parent:250}:row);
  const host=await mac(chain,{after:{250:LATER}}).detect();
  assert.equal(host.execSession,true);assert.equal(host.unclear,true);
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
    ['app-server','app-server --listen stdio://','-c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled'],
  ])for(const line of lines)assert.equal(launchKind(line&&' '+line),kind,line);
});
test('what cannot be told counts as a run by a program, and says so',async()=>{
  for(const args of ['exec resume --last a question','-C /Users/some one/work exec resume --last']) {
    const host=await mac([hook,codex(args),shell]).detect();
    assert.deepEqual([host.execSession,host.unclear,host.newRun],[true,true,undefined]);assert.ok(validHost(host));
  }
});
test('a new run is told by its own conversation, unless it started another Codex',async()=>{
  for(const [args,newRun] of [['exec a question',true],['exec format error, what is wrong?',true],['-C /Users/some one/work exec a question',undefined]]) {
    const host=await mac([hook,codex(args),shell]).detect();
    assert.deepEqual([host.execSession,host.unclear,host.newRun],[undefined,undefined,newRun],args);assert.ok(validHost(host));
    const below=await mac([hook,codex('resume 0199'),{...launcher,parent:250},codex(args,{pid:250,parent:200,name:'codex'}),shell]).detect();
    assert.deepEqual([below.execSession,below.unclear,below.newRun],[true,true,undefined],args);
  }
});
test("Codex's own servers belong to the program that was started",async()=>{
  // The terminal's Codex starts a manager, which starts the server that runs the hooks.
  const served=async(args,...outer)=>{
    const host=await mac([hook,codex('app-server --listen unix:// --managed-daemon'),codex('app-server daemon pid-update-loop',{pid:300,parent:250}),
      ...(args===undefined?[]:[codex(args,{pid:250,parent:outer.length?150:200,name:'codex'})]),...outer,shell]).detect();
    assert.equal(host.kind,'app-server');
    return [host.execSession,host.unclear,host.newRun];
  };
  for(const args of [undefined,'','a question','exec format error, what is wrong?','-m test please exec this'])
    assert.deepEqual(await served(args),[undefined,undefined,undefined],args);
  assert.deepEqual(await served('exec resume --last fails in CI. Why?'),[true,true,undefined]);
  // A program started the terminal's Codex.
  assert.deepEqual(await served('resume 0199',codex('exec a question',{pid:150,parent:200,name:'codex'})),[true,true,undefined]);
});
test('nothing from the arguments is returned, also when a list fails',async()=>{
  const host=await mac([hook,codex('-c instructions=private words please exec this, then resume it'),shell]).detect();
  assert.deepEqual(Object.keys(host).sort(),['binaryPath','execSession','identity','kind','pid','unclear']);
  assert.doesNotMatch(JSON.stringify(host),/private|please|instructions/u);
  for(const line of ['private-first-word more','-c private exec resume','exec private','-m private','-c private words exec'])
    assert.ok(['unclear','new','maybe','app-server','other'].includes(launchKind(' '+line)),line);
  for(const fail of [1,2,3,4])assert.equal(await mac([hook,codex('a question'),shell],{fail}).detect(),undefined);
});
test('a circle or a very long line of parents ends the search',async()=>{
  assert.equal(await mac([{...hook,parent:300},{...launcher,parent:500}]).detect(),undefined);
  const many=Array.from({length:40},(_,index)=>({pid:1000+index,parent:1001+index,name:'/bin/sh'}));
  const chain=[...many,codex('a question',{pid:1040,parent:1})];
  assert.equal(await mac(chain).detect(),undefined);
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

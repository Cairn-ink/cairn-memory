import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { detectDarwinHost, joinedCommand } from '../running-host-darwin.mjs';
import { binaryIdentity, resolveCLI, validHost } from '../qualification.mjs';

const NPM='/Users/someone/.nvm/versions/node/v24.24.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex';
const START='Wed Dec 23 00:56:07 2026',LATER='Wed Dec 23 00:56:09 2026';
const identity=async path=>createHash('sha256').update(path).digest('hex');
// What ps and lsof print on macOS, for a hook whose parents are given closest first.
function mac(chain,{binary=chain.find(row=>/codex/u.test(row.name))?.binary,dev='0x1000004',ino='12888203672',disk={},after={},extra='',fail}={}) {
  const calls=[],row=id=>chain.find(value=>value.pid===id);
  const listed=(ids,render)=>ids.map(Number).map(row).filter(Boolean).map(render).join('');
  const list=async(file,args)=>{
    calls.push([file,...args]);
    if(fail===calls.length)throw new Error('process_list_unavailable');
    const ids=args[args.indexOf('-p')+1]?.split(',');
    if(file==='/usr/sbin/lsof') {
      assert.deepEqual(ids,[String(chain.find(value=>/codex/u.test(value.name)).pid)]);
      return `p${ids[0]}\nftxt\nD${dev}\ni${ino}\nn${binary}\nftxt\nD0x1000004\ni1152921500312524246\nn/usr/lib/dyld\n`;
    }
    assert.equal(file,'/bin/ps');
    if(args.includes('-A'))return `    1     0\n${chain.map(value=>`${String(value.pid).padStart(5)} ${String(value.parent).padStart(5)}\n`).join('')}${extra}`;
    if(args.some(value=>value.includes('comm=')))return listed(ids,value=>`${String(value.pid).padStart(5)} ${value.start??START}     ${value.name}\n`);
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
  assert.deepEqual(await mac(chain('exec a question')).detect(),{identity:await identity(NPM),binaryPath:NPM,kind:'app-server',pid:400,execSession:true});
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
  // The Codex further up ended: whether a program had started this one is not known any more.
  const chain=[hook,codex('app-server'),codex('a question',{pid:250,parent:200,name:'codex'}),shell].map(row=>row.pid===400?{...row,parent:250}:row);
  const host=await mac(chain,{after:{250:LATER}}).detect();
  assert.equal(host.execSession,true);assert.equal(host.unclear,true);
});
test('runs by a program are told from questions that contain the same words',async()=>{
  for(const [args,command,unclear=false] of [
    ['exec a question','exec'],['e resume --last a question','e'],['-m test exec a question','exec'],['--model=test exec a question','exec'],
    ['-c model="test" exec resume','exec'],['','undefined'],['a question','a'],['resume --last','resume'],['please exec this and e that','please'],
    ['-m test please exec this','please'],['--dangerously-bypass-hook-trust exec','exec'],['-- exec','undefined'],
    // A value that may hold spaces hides where the question starts.
    ['-c instructions=be brief please exec this','brief',true],['-C /Users/some one/work exec a question','one/work',true],
    ['--config=instructions=be brief exec','brief',true],['-c instructions=be -- brief exec','undefined',true],['-i a picture.png exec this','picture.png',true],
    ['-c instructions=be brief please answer','brief'],['-C /Users/someone/work please answer','please'],
    ['-c a=1 -m exec hello','hello'],
    // One word, a number or a switch: the question starts right after it.
    ['-c model_reasoning_effort=high spiega questo e quello','spiega'],['-c model_reasoning_effort="high" explica isto e aquilo','explica'],
    ['--config=features.hooks=true please exec this','please'],['-cmodel=test please exec this','please'],['-c model_reasoning_effort=high exec resume','exec'],
    ['-c model_reasoning_effort=high -c instructions=be brief please exec this','brief',true],['-c model="a test" exec','test"',true],
    ['--remote ws://127.0.0.1:1 please exec this','please'],['app-server --listen stdio://','app-server'],['why does app-server exec twice','why']])
    assert.deepEqual(joinedCommand(' '+args),{command:command==='undefined'?undefined:command,unclear},args);
});
test('what cannot be told counts as a run by a program, and says so',async()=>{
  const clear=await mac([hook,codex('exec a question'),shell]).detect();
  assert.equal(clear.execSession,true);assert.equal(clear.unclear,undefined);
  const unclear=await mac([hook,codex('-c instructions=be brief please exec this'),shell]).detect();
  assert.equal(unclear.execSession,true);assert.equal(unclear.unclear,true);assert.ok(validHost(unclear));
});
test('nothing from the arguments is returned, also when a list fails',async()=>{
  const host=await mac([hook,codex('-c instructions=private words please exec this'),shell]).detect();
  assert.deepEqual(Object.keys(host).sort(),['binaryPath','execSession','identity','kind','pid','unclear']);
  assert.doesNotMatch(JSON.stringify(host),/private|please|instructions/u);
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

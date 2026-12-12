import assert from 'node:assert/strict';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { inspect, isDeepStrictEqual } from 'node:util';
import { isMainThread, Worker } from 'node:worker_threads';
import { refuse } from '../raw/bounds.mjs';
import { parseRecord } from '../raw/json-stream.mjs';
import { RECORD_LIMIT } from '../raw/local-worker-source.mjs';

// The reference is a byte-for-byte copy of the old parser. Resolve its sibling
// import against the production directory without editing the fixture.
const reference = new URL('./fixtures/json-stream-reference.mjs',import.meta.url);
const bounds = new URL('../raw/bounds.mjs',import.meta.url);
const hook = registerHooks({ resolve(specifier,context,next) {
  return next(context.parentURL===reference.href && specifier==='./bounds.mjs' ? bounds.href : specifier,context);
} });
const { parseRecord: parseReference } = await import(reference.href).finally(() => hook.deregister());

async function trace(parse,input,{ bufferBytes=3,maxDepth=6,metadataByteLimit=96,shortReads=false } = {}) {
  const bytes = Buffer.from(input), events = [], start = 11;
  const record = (event,...args) => { events.push([event,...args]); };
  const read = async (position,length) => {
    record('read',position,length);
    if (shortReads) length = Math.min(length,2);
    return bytes.subarray(position-start,position-start+length);
  };
  let charged = 0;
  const state = {
    limits: { bufferBytes,maxDepth,metadataByteLimit },
    metadata(length) {
      record('metadata',length);
      charged += length;
      if (charged>metadataByteLimit) refuse('raw_source_resource_limit');
    },
    check() { record('check'); },
  };
  const visitor = {
    async start(...args) { record('visitor.start',...args); },
    async end(...args) { record('visitor.end',...args); },
    async key(...args) { record('visitor.key',...args); },
    async scalar(...args) { record('visitor.scalar',...args); },
    async string(path) {
      record('visitor.string',path);
      if (path.at(-1)==='keep') return true;
      if (path.at(-1)==='sink') return {
        async write(chunk) { record('sink.write',typeof chunk,chunk.length,Buffer.from(chunk,'utf16le')); },
        async end() { record('sink.end'); },
      };
    },
  };
  try {
    const result = await parse(read,{ start,end:start+bytes.length },state,visitor,chunk => record('onBytes',Buffer.from(chunk)));
    record('result',result);
  } catch (error) {
    record('refusal',error.name,error.code,error.message);
  }
  return events;
}

async function compare(label,input,limits) {
  const expected = await trace(parseReference,input,limits);
  const actual = await trace(parseRecord,input,limits);
  for (let index=0;index<Math.max(actual.length,expected.length);index++) {
    if (isDeepStrictEqual(actual[index],expected[index])) continue;
    const describe = event => inspect(event,{ maxStringLength:40,maxArrayLength:12 });
    assert.fail(`${label}, event ${index}: expected ${describe(expected[index])}, got ${describe(actual[index])}`);
  }
}

async function compareNearLimit() {
  const prefix = '{"sink":"', beforePair = 'x'.repeat(8191), pair = '🙂', suffix = '","keep":"hé🙂"}\n';
  const target = RECORD_LIMIT-1000;
  const input = prefix+beforePair+pair+'y'.repeat(target-Buffer.byteLength(prefix+beforePair+pair+suffix))+suffix;
  assert.equal(Buffer.byteLength(input),target);
  await compare('near RECORD_LIMIT',input,{ bufferBytes:1021 });
}

if (isMainThread) {
  test('UTF-8 sequences split at every interior byte',async () => {
    const prefix = '{"sink":"';
    for (const character of ['¢','€','🙂']) for (let offset=1;offset<Buffer.byteLength(character);offset++) {
      await compare(`${character} after byte ${offset}`,`${prefix}${character}"}\n`,{ bufferBytes:prefix.length+offset });
    }
  });

  test('simple and Unicode escapes split at every interior byte',async () => {
    const prefix = '{"keep":"';
    for (const escape of ['\\"','\\\\','\\/','\\b','\\f','\\n','\\r','\\t','\\u00A2']) {
      for (let offset=1;offset<escape.length;offset++) {
        await compare(`${escape} after byte ${offset}`,`${prefix}${escape}"}\n`,{ bufferBytes:prefix.length+offset });
      }
    }
  });

  test('a near-limit record preserves every sink write and kept string',async () => {
    // Keep node:test's promise tracking out of the 32 MiB reference parse.
    const worker = new Worker(new URL(import.meta.url));
    const [code] = await once(worker,'exit');
    assert.equal(code,0);
  });

  test('escaped surrogate pairs and lone surrogates across chunks and visitor modes',async () => {
    for (const field of ['sink','keep','skip']) {
      for (const units of ['\\uD83D\\uDE42','\\uD83D','\\uDE42','\\uD83Dx','\\uD83D\\uD83D']) {
        await compare(`${field} ${units}`,`{"${field}":"${units}"}\n`,{ bufferBytes:1 });
      }
    }
  });

  test('malformed bytes, control characters, depth, and resource refusals',async () => {
    for (const bytes of [[0x80],[0xc0,0xaf],[0xe2,0x28,0xa1],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0xf0,0x9f]]) {
      const prefix = Buffer.from('{"sink":"');
      const ending = bytes.length===2 && bytes[0]===0xf0 ? '' : '"}\n';
      await compare(`invalid UTF-8 ${bytes}`,Buffer.concat([prefix,Buffer.from(bytes),Buffer.from(ending)]),{ bufferBytes:1 });
    }
    for (const code of [0,1,9,10,13,31]) {
      await compare(`raw control ${code}`,`{"keep":"a${String.fromCharCode(code)}z"}\n`,{ bufferBytes:1 });
    }
    await compare('escaped NUL in a sink','{"sink":"a\\u0000z"}\n',{ bufferBytes:1 });
    await compare('escaped NUL in a kept string','{"keep":"a\\u0000z"}\n',{ bufferBytes:1 });
    await compare('at maxDepth','[[{"keep":"x"}]]\n',{ maxDepth:4,bufferBytes:1 });
    await compare('over maxDepth','[[{"keep":"x"}]]\n',{ maxDepth:3,bufferBytes:1 });
    await compare('metadata charge exceeds budget','{"keep":"é🙂z"}\n',{ metadataByteLimit:6,bufferBytes:1 });
    await compare('token exceeds metadata budget','123456\n',{ metadataByteLimit:3,bufferBytes:1 });
  });

  test('truncation at every byte of a structured record',async () => {
    const input = Buffer.from(' \t{"a":[1.2e-3,true,null,{"sink":"é\\n\\uD83D\\uDE42"}],"keep":"end"}\r\n');
    for (let end=0;end<input.length;end++) {
      await compare(`EOF at byte ${end}`,input.subarray(0,end),{ bufferBytes:5,shortReads:true });
    }
  });

  test('2,048 fixed-seed generated records',async () => {
    let seed = 0x07510ca1;
    function random(limit) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0)%limit;
    }
    const strings = ['abc','¢€🙂','\\t\\r\\n','\\"\\\\\\/','\\uD83D\\uDE42',
      '\\uD800','\\uDC00','\\u00Q0','\\u0000','\x02',''];
    const scalars = ['true','false','null','01','-0','2.3e-9','1e400','-','0.','{}','[]'];
    const fields = ['sink','keep','skip'];
    for (let index=0;index<2048;index++) {
      const field = fields[random(fields.length)], contents = strings[random(strings.length)];
      const token = scalars[random(scalars.length)], padding = ' '.repeat(random(8));
      const depth = random(6);
      let bytes = Buffer.from(`${padding}${'['.repeat(depth)}{"${field}":"${contents}","a":${token}}${']'.repeat(depth)}\r\n`);
      if (index%7===0) bytes = bytes.subarray(0,random(bytes.length));
      if (index%11===0 && bytes.length) bytes[random(bytes.length)] = 0xff;
      await compare(`seeded case ${index}`,bytes,{
        bufferBytes:1+random(9),maxDepth:1+random(8),metadataByteLimit:3+random(94),shortReads:index%5===0,
      });
    }
  });
} else {
  await compareNearLimit();
}

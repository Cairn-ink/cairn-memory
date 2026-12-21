import { refuse } from './bounds.mjs';

// A SAX reader: only the current structural stack and bounded scalar metadata
// survive. Selected string chunks go directly to the adapter's scratch sink.
export async function parseRecord(read,range,state,visitor,onBytes = () => {}) {
  const decoder = new TextDecoder('utf-8',{ fatal:true });
  let position = range.start, text = '', offset = 0, ended = false, lastByte;
  const charge = value => state.metadata(Buffer.byteLength(value));
  function needsRead() {
    if (offset<text.length || ended) return false;
    if (position!==range.end) return true;
    ended = true;
    try { text = decoder.decode(); } catch { refuse(); }
    offset = 0;
    return false;
  }
  async function refill() {
    // A read may yield no text if it ends inside the first UTF-8 character.
    do {
      const bytes = await read(position,Math.min(state.limits.bufferBytes,range.end-position));
      position += bytes.length; lastByte = bytes.at(-1); onBytes(bytes);
      try { text = decoder.decode(bytes,{ stream:true }); } catch { refuse(); }
      offset = 0;
    } while (needsRead());
  }
  const peek = () => text[offset] ?? '';
  const next = () => { const unit = peek(); if (unit) offset++; return unit; };
  function skipWhitespace() {
    while (/^[\x20\t\r\n]$/.test(peek())) offset++;
    return needsRead();
  }
  async function string(path,key=false) {
    if (next()!=='"') refuse();
    const sink = !key && await visitor.string?.(path);
    const keep = key || sink===true;
    let value = '', chunk = '', high = '';
    while (true) {
      if (needsRead()) await refill();
      let unit = next(); if (!unit) refuse('raw_source_incomplete');
      if (unit==='"') break;
      if (unit==='\\') {
        if (needsRead()) await refill();
        unit = next();
        const escapes = { '"':'"','\\':'\\','/':'/','b':'\b','f':'\f','n':'\n','r':'\r','t':'\t' };
        if (unit==='u') {
          let hex = '';
          for (let index=0;index<4;index++) {
            if (needsRead()) await refill();
            hex += next();
          }
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) refuse(); unit = String.fromCharCode(parseInt(hex,16));
        } else if (Object.hasOwn(escapes,unit)) unit = escapes[unit]; else refuse();
      } else if (unit.charCodeAt(0)<32) refuse();
      if (high) {
        if (!/^[\uDC00-\uDFFF]$/.test(unit)) refuse();
        unit = high+unit; high = '';
      } else if (/^[\uD800-\uDBFF]$/.test(unit)) { high = unit; continue; }
      else if (/^[\uDC00-\uDFFF]$/.test(unit)) refuse();
      if (keep) { charge(unit); value += unit; }
      else if (sink) {
        if (unit.includes('\0')) refuse();
        chunk += unit;
        if (chunk.length>=8192) { await sink.write(chunk); chunk = ''; }
      }
    }
    if (high) refuse();
    if (sink && sink!==true) { if (chunk) await sink.write(chunk); await sink.end(); }
    return keep ? value : undefined;
  }
  async function value(path,depth) {
    if (depth>state.limits.maxDepth) refuse('raw_source_resource_limit', 'record');
    while (skipWhitespace()) await refill();
    const first = peek();
    if (first==='{' || first==='[') {
      offset++; const kind = first==='{' ? 'object':'array', end = first==='{' ? '}':']';
      await visitor.start?.(path,kind);
      const keys = new Set(); let index = 0;
      while (skipWhitespace()) await refill();
      if (peek()!==end) while (true) {
        let key = index++;
        if (kind==='object') {
          key = await string(path,true);
          if (keys.has(key)) refuse(); keys.add(key); await visitor.key?.(path,key);
          while (skipWhitespace()) await refill();
          if (next()!==':') refuse();
        }
        await value([...path,key],depth+1);
        while (skipWhitespace()) await refill();
        const delimiter = next();
        if (delimiter===end) { await visitor.end?.(path,kind,index); return; }
        if (delimiter!==',') refuse();
        while (skipWhitespace()) await refill();
      }
      offset++; await visitor.end?.(path,kind,index); return;
    }
    if (first==='"') { await visitor.scalar?.(path,await string(path),'string'); return; }
    let token = '';
    while (true) {
      if (needsRead()) await refill();
      const unit = peek();
      if (!unit || /^[\x20\t\r\n,\]}]$/.test(unit)) break;
      token += unit; offset++;
      if (token.length>state.limits.metadataByteLimit) refuse('raw_source_resource_limit', 'record');
    }
    let result;
    state.metadata(Buffer.byteLength(token));
    if (token==='null') result = null;
    else if (token==='true') result = true;
    else if (token==='false') result = false;
    else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) result = Number(token);
    else refuse();
    await visitor.scalar?.(path,result,token==='null' ? 'null':typeof result);
  }
  await value([],1);
  while (skipWhitespace()) await refill();
  if (peek()) refuse();
  if (lastByte!==10) refuse('raw_source_incomplete');
  state.check();
}

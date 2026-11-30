import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/ai.js';
import { validateGeneration, MAX_BODY_BYTES, MAX_TEXT_CHARS } from '../lib/ai-policy.js';

const valid = {model:'gemini-2.5-pro',contents:'Draft a brief update.'};
function fixture(overrides = {}) {
  const calls = [];
  const handler = createHandler({
    routerKey: '',
    authenticate: async token => { calls.push('auth'); if (token !== 'valid') throw new Error('bad token'); return 'test-user'; },
    limit: async () => { calls.push('limit'); },
    client: () => ({ models:{generateContent:async args => {calls.push(args);return {text:'Ready',candidates:[]};}}, authTokens:{create:async args => {calls.push(args);return {name:'auth_tokens/short-lived'};}} }),
    ...overrides,
  });
  return { calls, async run(change={}) {
    const req = {method:'POST',headers:{origin:'https://hub.rescuecharlotte.org','content-type':'application/json',authorization:'Bearer valid'},body:{action:'generate',request:valid},...change};
    const res = {code:0,headers:{},setHeader(k,v){this.headers[k]=v;},status(code){this.code=code;return this;},json(data){this.data=data;return this;}};
    await handler(req,res);return res;
  }};
}

test('generation authenticated and budgeted before upstream; output is capped',async()=>{
  const f=fixture();const r=await f.run();assert.equal(r.code,200);assert.deepEqual(f.calls.slice(0,2),['auth','limit']);assert.equal(f.calls[2].config.maxOutputTokens,8192);assert.equal(f.calls[2].model,process.env.GEMINI_MODEL || 'gemini-3.5-flash');assert.ok(f.calls[2].config.abortSignal);assert.equal(r.headers['Cache-Control'],'no-store');
});
test('missing and invalid authentication cannot reach billing',async()=>{
  for(const authorization of [undefined,'Bearer wrong']) {const f=fixture();const r=await f.run({headers:{origin:'https://hub.rescuecharlotte.org','content-type':'application/json',authorization}});assert.equal(r.code,401);assert.ok(!f.calls.includes('limit'));}
});
test('method, origin, media type, malformed input and oversized requests are rejected',async()=>{
  for(const [change,code] of [[{method:'PUT'},405],[{headers:{origin:'https://evil.example'}},403],[{headers:{origin:'https://hub.rescuecharlotte.org','content-type':'text/plain'}},415],[{body:'{'},400],[{body:{action:'generate',request:{...valid,contents:'a'.repeat(MAX_BODY_BYTES)}}},413]]) {const f=fixture();assert.equal((await f.run(change)).code,code);assert.ok(!f.calls.includes('limit'));}
});
test('models, remote files, arbitrary tools, output and thinking overrides cannot escape policy',()=>{
  const bad=[{...valid,model:'unlimited-expensive-model'}, {...valid,contents:[{fileData:{fileUri:'https://evil'}}]}, {...valid,config:{tools:[{codeExecution:{}}]}}, {...valid,config:{maxOutputTokens:999999}}, {...valid,config:{thinkingConfig:{thinkingBudget:-1}}}, {...valid,contents:'a'.repeat(MAX_TEXT_CHARS + 1)}];
  for(const req of bad)assert.throws(()=>validateGeneration(req));
});
test('document extraction, JSON schemas and search remain available',()=>{
  const r=validateGeneration({...valid,contents:[{inlineData:{mimeType:'application/pdf',data:'JVBERg=='}},{text:'Extract text'}],config:{responseMimeType:'application/json',responseSchema:{type:'OBJECT',properties:{summary:{type:'STRING'}},required:['summary']}}});assert.equal(r.contents[0].inlineData.mimeType,'application/pdf');
  assert.deepEqual(validateGeneration({...valid,config:{tools:[{googleSearch:{}}]}}).config.tools,[{googleSearch:{}}]);
});
test('limiter failures fail closed, upstream secrets are not returned',async()=>{
  for(const deps of [{limit:async()=>{throw new Error('limiter down');}},{client:()=>({models:{generateContent:async()=>{throw new Error('private-upstream-key');}}})}]) {const r=await fixture(deps).run();assert.equal(r.code,503);assert.ok(!JSON.stringify(r.data).includes('private'));}
});
test('voice credentials are single-use, expire quickly, and constrain model and modality',async()=>{
  const f=fixture();const r=await f.run({body:{action:'live-token'}});assert.equal(r.code,200);const cfg=f.calls[2].config;assert.equal(cfg.uses,1);assert.ok(Date.parse(cfg.expireTime)-Date.now()<=600000);assert.ok(Date.parse(cfg.newSessionExpireTime)-Date.now()<=60000);assert.deepEqual(cfg.liveConnectConstraints.config.responseModalities,['AUDIO']);assert.equal(r.data.token,'auth_tokens/short-lived');
});

test('a signed-out local guest can generate without Firebase, invalid supplied tokens still fail', async () => {
  const seen = [];
  const f = fixture({limit: async (req, uid) => seen.push(uid)});
  const run = authorization => f.run({socket:{remoteAddress:'127.0.0.1'}, headers:{
    origin:'https://hub.rescuecharlotte.org', 'content-type':'application/json',
    ...(authorization ? {authorization} : {}),
  }});
  assert.equal((await run()).code, 200);
  assert.equal((await run('Bearer invalid')).code, 401);
  assert.deepEqual(seen, ['guest:127.0.0.1']);
});

test('on Vercel guest limits use only the platform IP and reject malformed inputs', async () => {
  const before = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    const seen = [];
    const f = fixture({limit: async (req, uid) => seen.push(uid)});
    const headers = {origin:'https://hub.rescuecharlotte.org', 'content-type':'application/json', 'x-forwarded-for':'198.51.100.2'};
    assert.equal((await f.run({headers})).code, 401);
    assert.equal((await f.run({headers:{...headers, 'x-vercel-forwarded-for': 'invalid'}})).code, 401);
    assert.equal((await f.run({headers:{...headers, 'x-vercel-forwarded-for':'2001:db8::3'}})).code, 200);
    assert.deepEqual(seen, ['guest:2001:db8::3']);
  } finally {
    if (before === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = before;
  }
});

const documentRequest = {
  ...valid,
  contents: [{inlineData:{mimeType:'application/pdf', data:'JVBERg=='}}, {text:'Extract the reference.'}],
  config: {responseMimeType:'application/json', responseSchema:{
    type:'OBJECT', properties:{reference:{type:'STRING'}}, required:['reference'],
  }},
};

test('routed generation preserves the original PDF and schema', async () => {
  const f = fixture({
    client: () => ({models:{generateContent:async () => { throw Object.assign(new Error('Busy'), {status: 503}); }}}),
    routerKey: 'mock-router',
    fetcher: async (url, options) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.ok(options.signal);
      const data = JSON.parse(options.body);
      assert.equal(data.messages.at(-1).content[0].file.file_data, 'data:application/pdf;base64,JVBERg==');
      assert.equal(data.response_format.json_schema.schema.properties.reference.type, 'string');
      assert.equal(data.max_tokens, 8192);
      return Response.json({choices:[{message:{content:'{"reference":"sample"}'}}]});
    },
  });
  const result = await f.run({body:{action:'generate',request:documentRequest}});
  assert.equal(result.code, 200);
  assert.deepEqual(JSON.parse(result.data.text), {reference:'sample'});
});

test('malformed structured output uses the alternate model and preserves the original request', async () => {
  const models = [];
  const f = fixture({client: () => ({models:{generateContent: async params => {
    models.push(params.model);
    assert.deepEqual(params.contents, documentRequest.contents);
    return {text:models.length === 1 ? '{"wrongKey":true}' : '{"reference":"sample"}'};
  }}})});
  const result = await f.run({body:{action:'generate', request:documentRequest}});
  assert.equal(result.code, 200);
  assert.equal(models.length, 2);
  assert.notEqual(models[0], models[1]);
});

test('preserves search citations on router fallback and never routes around provider blocks', async () => {
  let calls = 0;
  const fetcher = async (_url, options) => {
    calls++;
    assert.equal(JSON.parse(options.body).plugins[0].id, 'web');
    return Response.json({choices:[{message:{content:'Source found.',annotations:[{
      type:'url_citation',url_citation:{url:'https://example.org/report',title:'Report'},
    }]}}]});
  };
  const f = fixture({client: () => ({models:{generateContent:async()=>{throw new Error('down');}}}),routerKey:'mock',fetcher});
  const response = await f.run({body:{action:'generate',request:{...valid,config:{tools:[{googleSearch:{}}]}}}});
  assert.deepEqual(response.data.candidates[0].groundingMetadata.groundingChunks[0].web, {uri:'https://example.org/report',title:'Report'});
  const blocked = fixture({client:()=>({models:{generateContent:async()=>({promptFeedback:{blockReason:'SAFETY'}})}}),fetcher});
  assert.equal((await blocked.run()).code,422);
  assert.equal(calls,1);
});

test('reports generation and voice configuration separately',async()=>{
  const keys = ['GEMINI_API_KEY','OPENROUTER_API_KEY','RATE_LIMIT_SECRET'];
  const before = Object.fromEntries(keys.map(k => [k,process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    const f=fixture({client:undefined,routerKey:undefined});
    assert.deepEqual((await f.run({method:'GET'})).data,{enabled:false,voice:false});
    process.env.RATE_LIMIT_SECRET = 'test-secret';
    process.env.OPENROUTER_API_KEY = 'mock-router';
    assert.deepEqual((await f.run({method:'GET'})).data,{enabled:true,voice:false});
    assert.equal((await f.run({body:{action:'live-token'}})).code,503);
  } finally {
    for (const k of keys) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
});

test('a transient router outage falls back to direct Gemini, checking the result before return', async () => {
  const calls = [];
  const f = fixture({
    routerKey:'mock', fetcher:async () => { calls.push('router'); return Response.json({error:{}},{status:503}); },
    client:()=>({models:{generateContent:async params => { calls.push(params.model); return {text:'{"reference":"sample"}'}; }}}),
  });
  assert.equal((await f.run({body:{action:'generate',request:documentRequest}})).code,200);
  assert.deepEqual(calls,['router',process.env.GEMINI_MODEL || 'gemini-3.5-flash']);
});

test('array-schema results round trip through object-only router backends', async () => {
  const f = fixture({routerKey:'mock', fetcher:async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.response_format.json_schema.schema.properties.items.type, 'array');
    return Response.json({choices:[{message:{content:'{"items":["First","Second"]}'}}]});
  }});
  const req = {...valid, config:{responseMimeType:'application/json',responseSchema:{type:'ARRAY',items:{type:'STRING'}}}};
  assert.deepEqual(JSON.parse((await f.run({body:{action:'generate',request:req}})).data.text), ['First','Second']);
});

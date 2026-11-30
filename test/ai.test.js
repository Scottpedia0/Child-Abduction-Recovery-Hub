import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/ai.js';
import { validateGeneration, MAX_BODY_BYTES } from '../lib/ai-policy.js';

const valid = {model:'gemini-2.5-pro',contents:'Draft a brief update.'};
function fixture(overrides = {}) {
  const calls = [];
  const handler = createHandler({
    authenticate: async token => { calls.push('auth'); if (token !== 'valid') throw new Error('bad token'); return 'test-user'; },
    limit: async () => { calls.push('limit'); },
    client: () => ({ models:{countTokens:async()=>({totalTokens:10}),generateContent:async args => {calls.push(args);return {text:'Ready',candidates:[]};}}, authTokens:{create:async args => {calls.push(args);return {name:'auth_tokens/short-lived'};}} }),
    ...overrides,
  });
  return { calls, async run(change={}) {
    const req = {method:'POST',headers:{origin:'https://hub.rescuecharlotte.org','content-type':'application/json',authorization:'Bearer valid'},body:{action:'generate',request:valid},...change};
    const res = {code:0,headers:{},setHeader(k,v){this.headers[k]=v;},status(code){this.code=code;return this;},json(data){this.data=data;return this;}};
    await handler(req,res);return res;
  }};
}

test('generation authenticated and budgeted before upstream; output is capped',async()=>{
  const f=fixture();const r=await f.run();assert.equal(r.code,200);assert.deepEqual(f.calls.slice(0,2),['auth','limit']);assert.equal(f.calls[2].config.maxOutputTokens,8192);assert.equal(f.calls[2].config.thinkingConfig.thinkingBudget,1024);assert.equal(r.headers['Cache-Control'],'no-store');
});
test('missing and invalid authentication cannot reach billing',async()=>{
  for(const authorization of [undefined,'Bearer wrong']) {const f=fixture();const r=await f.run({headers:{origin:'https://hub.rescuecharlotte.org','content-type':'application/json',authorization}});assert.equal(r.code,401);assert.ok(!f.calls.includes('limit'));}
});
test('method, origin, media type, malformed input and oversized requests are rejected',async()=>{
  for(const [change,code] of [[{method:'PUT'},405],[{headers:{origin:'https://evil.example'}},403],[{headers:{origin:'https://hub.rescuecharlotte.org','content-type':'text/plain'}},415],[{body:'{'},400],[{body:{action:'generate',request:{...valid,contents:'a'.repeat(MAX_BODY_BYTES)}}},413]]) {const f=fixture();assert.equal((await f.run(change)).code,code);assert.ok(!f.calls.includes('limit'));}
});
test('models, remote files, arbitrary tools, output and thinking overrides cannot escape policy',()=>{
  const bad=[{...valid,model:'unlimited-expensive-model'}, {...valid,contents:[{fileData:{fileUri:'https://evil'}}]}, {...valid,config:{tools:[{codeExecution:{}}]}}, {...valid,config:{maxOutputTokens:999999}}, {...valid,config:{thinkingConfig:{thinkingBudget:-1}}}, {...valid,contents:'a'.repeat(60001)}];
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

test('model-counted PDF and text limits stop generation even with small encoded files', async()=>{
  let generated=false;
  const f=fixture({client:()=>({models:{countTokens:async()=>({totalTokens:20001}),generateContent:async()=>{generated=true;}}})});
  assert.equal((await f.run()).code,413);assert.equal(generated,false);
});

test('public status reports disabled when no private credential is configured',async()=>{
  const before=process.env.GEMINI_API_KEY;delete process.env.GEMINI_API_KEY;
  try {const r=await fixture().run({method:'GET'});assert.equal(r.code,200);assert.deepEqual(r.data,{enabled:false});}
  finally {if(before!==undefined)process.env.GEMINI_API_KEY=before;}
});

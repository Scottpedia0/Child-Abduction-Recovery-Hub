import { isIP } from 'node:net';
import { generate } from '../lib/ai-generation.js';
import { GoogleGenAI } from '@google/genai';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { checkRateLimit } from '@vercel/firewall';
import { RequestError, MAX_BODY_BYTES, LIVE_MODEL, validateGeneration } from '../lib/ai-policy.js';

const project = 'recovery-hub-prod';
const keys = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));
async function authenticate(token) {
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ['RS256'], issuer: `https://securetoken.google.com/${project}`, audience: project,
    requiredClaims: ['sub','iat','exp','auth_time'],
  });
  if (!payload.sub || payload.sub.length > 128 || payload.iat > Date.now()/1000 || payload.auth_time > Date.now()/1000) throw new Error('Invalid identity');
  return payload.sub;
}
async function limit(req, uid, action) {
  // Fixed trusted host prevents Host-header SSRF and shares preview/production budgets.
  // A private stable salt prevents callers draining another user's shared counter directly.
  if (!process.env.RATE_LIMIT_SECRET) throw new RequestError(503, 'AI is temporarily unavailable.');
  const headers = { host:'hub.rescuecharlotte.org' };
  const checks = [
    ['hub-ai-user', `user:${uid}`],
    ['hub-ai-shared', 'all-users'],
    ...(action === 'live-token' ? [['hub-ai-voice', `voice:${uid}`]] : []),
  ];
  for (const [id,key] of checks) {
    const result = await checkRateLimit(id, { headers, rateLimitKey:key, timeout:5000, firewallHostForDevelopment:'hub.rescuecharlotte.org' });
    if (result.error) throw new RequestError(503, 'AI is temporarily unavailable.');
    if (result.rateLimited) throw new RequestError(429, 'AI usage limit reached. Please try again later.');
  }
}
export function createHandler(deps = {}) {
  const verify = deps.authenticate || authenticate;
  const rateLimit = deps.limit || limit;
  const client = deps.client || (() => new GoogleGenAI({apiKey:process.env.GEMINI_API_KEY}));
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const deadline = Date.now() + 84_000;
    const routerKey = deps.routerKey ?? process.env.OPENROUTER_API_KEY;
    const directAvailable = Boolean(process.env.GEMINI_API_KEY || deps.client);
    if (req.method === 'GET') {
      const ready = Boolean(process.env.RATE_LIMIT_SECRET);
      return res.status(200).json({enabled: ready && (directAvailable || Boolean(routerKey)), voice: ready && directAvailable});
    }
    if (req.method !== 'POST') { res.setHeader('Allow','GET, POST'); return res.status(405).json({error:'Method not allowed.'}); }
    try {
      const origins = new Set(['https://hub.rescuecharlotte.org', 'https://child-abduction-recovery-hub.vercel.app']);
      if (process.env.VERCEL_URL) origins.add(`https://${process.env.VERCEL_URL}`);
      if (!process.env.VERCEL) { origins.add('http://localhost:3000'); origins.add('http://localhost:5173'); }
      if (!origins.has(req.headers.origin)) throw new RequestError(403, 'Unrecognized origin.');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new RequestError(415, 'JSON required.');
      if (Number(req.headers['content-length'] || 0) > MAX_BODY_BYTES) throw new RequestError(413, 'Document too large. Please use a file under 3 MB.');
      let uid;
      if (req.headers.authorization !== undefined) {
        const bearer = req.headers.authorization?.match(/^Bearer ([^ ]+)$/)?.[1];
        if (!bearer || bearer.length > 10000) throw new RequestError(401, 'Please reconnect and try again.');
        try { uid = await verify(bearer); } catch { throw new RequestError(401, 'Please reconnect and try again.'); }
      } else {
        const ip = process.env.VERCEL === '1' ? req.headers['x-vercel-forwarded-for'] : req.socket?.remoteAddress;
        if (typeof ip !== 'string' || !isIP(ip)) throw new RequestError(401, 'Guest access is unavailable. Please reconnect.');
        uid = `guest:${ip}`;
      }
      const serialized = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      if (Buffer.byteLength(serialized) > MAX_BODY_BYTES) throw new RequestError(413, 'Document too large. Please use a file under 3 MB.');
      let body;
      try { body = JSON.parse(serialized); } catch { throw new RequestError(400, 'Invalid JSON.'); }
      if (!body || !['generate','live-token'].includes(body.action)) throw new RequestError(400, 'Unsupported AI action.');
      const params = body.action === 'generate' ? validateGeneration(body.request) : null;
      if (!directAvailable && (!routerKey || body.action === 'live-token')) {
        throw new RequestError(503, body.action === 'live-token' ? 'Voice is temporarily unavailable.' : 'AI is temporarily unavailable.');
      }
      await rateLimit(req, uid, body.action);
      const ai = directAvailable ? client() : null;
      if (body.action === 'live-token') {
        const token = await ai.authTokens.create({ config: {
          uses:1,
          expireTime:new Date(Date.now()+10*60*1000).toISOString(),
          newSessionExpireTime:new Date(Date.now()+60*1000).toISOString(),
          liveConnectConstraints:{model:process.env.GEMINI_LIVE_MODEL || LIVE_MODEL,config:{responseModalities:['AUDIO']}},
          httpOptions:{apiVersion:'v1alpha',timeout:15000},
        }});
        if (!token.name?.startsWith('auth_tokens/')) throw new Error('Invalid live token');
        return res.status(200).json({token:token.name,model:process.env.GEMINI_LIVE_MODEL || LIVE_MODEL});
      }
      const result = await generate(params, {ai, routerKey, fetcher: deps.fetcher || fetch, deadline});
      return res.status(200).json(result);
    } catch (error) {
      // Never log prompts, documents, tokens, or raw upstream errors (which can include credentials).
      const status = error instanceof RequestError ? error.status : 503;
      if (status === 429) res.setHeader('Retry-After','600');
      return res.status(status).json({error:error instanceof RequestError ? error.message : 'AI is temporarily unavailable. Please try again later.'});
    }
  };
}
export default createHandler();

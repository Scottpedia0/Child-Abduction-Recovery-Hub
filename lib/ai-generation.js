import { RequestError } from './ai-policy.js';

function jsonSchema(schema) {
  const result = { ...schema, type: schema.type.toLowerCase() };
  if (schema.items) result.items = jsonSchema(schema.items);
  if (schema.properties) {
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, jsonSchema(value)]));
  }
  return result;
}

function routerPart(part) {
  if (part.text !== undefined) return { type: 'text', text: part.text };
  const { mimeType, data } = part.inlineData;
  const url = `data:${mimeType};base64,${data}`;
  if (mimeType === 'application/pdf') return { type: 'file', file: { filename: 'document.pdf', file_data: url } };
  return { type: 'image_url', image_url: { url } };
}

async function useOpenRouter(params, model, signal, fetcher, routerKey) {
  const { contents, config } = params;
  const messages = [];
  if (config.responseMimeType === 'application/json') {
    messages.push({ role: 'system', content: 'Return only the requested JSON value. Preserve the requested object or array shape.' });
  }
  messages.push({ role: 'user', content: Array.isArray(contents) ? contents.map(routerPart) : contents });
  const body = { model, messages, max_tokens: config.maxOutputTokens };
  const wrapArray = config.responseSchema?.type === 'ARRAY';
  if (config.responseSchema) {
    let schema = jsonSchema(config.responseSchema);
    if (wrapArray) {
      // Some routing endpoints require an object as the root of a schema.
      schema = {type: 'object', properties: {items: schema}, required: ['items'], additionalProperties: false};
      messages[0].content = 'Return the requested array inside the items property of the response object.';
    }
    body.response_format = { type: 'json_schema', json_schema: {name: 'result', schema} };
    body.provider = { require_parameters: true };
  }
  if (config.tools) body.plugins = [{ id: 'web', max_results: 3 }];
  if (Array.isArray(contents) && contents.some(part => part.inlineData?.mimeType === 'application/pdf')) {
    body.plugins = [...(body.plugins || []), { id: 'file-parser', pdf: {engine: 'native'} }];
  }
  const response = await fetcher('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', signal,
    headers: {Authorization: `Bearer ${routerKey}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const upstream = await response.json().catch(() => ({}));
    if (upstream.error?.metadata?.reasons || upstream.error?.code === 'content_filter') {
      throw new RequestError(422, 'The model could not return an answer to this request.');
    }
    throw Object.assign(new Error('Router request failed'), {status: response.status});
  }
  const result = await response.json();
  const choice = result.choices?.[0];
  if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) {
    throw new RequestError(422, 'The model could not return an answer to this request.');
  }
  const citations = choice?.message?.annotations || [];
  const groundingChunks = citations.filter(c => c.type === 'url_citation' && c.url_citation?.url)
    .map(c => ({web: {uri: c.url_citation.url, title: c.url_citation.title || c.url_citation.url}}));
  let text = choice?.message?.content;
  if (wrapArray && text) {
    const parsed = JSON.parse(text);
    text = JSON.stringify(Array.isArray(parsed) ? parsed : parsed.items);
  }
  return {text, candidates: [{groundingMetadata: {groundingChunks}}]};
}

function matchesSchema(value, schema) {
  switch (schema.type) {
    case 'ARRAY': return Array.isArray(value) && (!schema.items || value.every(x => matchesSchema(x, schema.items)));
    case 'OBJECT':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        && (schema.required || []).every(key => Object.hasOwn(value, key))
        && Object.entries(schema.properties || {}).every(([key, field]) =>
          !Object.hasOwn(value, key) || matchesSchema(value[key], field));
    case 'INTEGER': return Number.isInteger(value);
    default: return typeof value === schema.type.toLowerCase() && (!schema.enum || schema.enum.includes(value));
  }
}

function normalize(result, config) {
  if (result.promptFeedback?.blockReason || ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'RECITATION', 'SPII', 'IMAGE_SAFETY'].includes(result.candidates?.[0]?.finishReason)) {
    throw new RequestError(422, 'The model could not return an answer to this request.');
  }
  let text = result.text?.trim();
  if (!text) throw new Error('Empty generation');
  if (config.tools) {
    const chunks = result.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    if (!chunks.some(chunk => chunk.web?.title && /^https?:\/\//i.test(chunk.web.uri))) {
      throw new Error('Search returned no usable sources');
    }
  }
  if (config.responseMimeType === 'application/json') {
    text = text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
    const value = JSON.parse(text);
    if (config.responseSchema && !matchesSchema(value, config.responseSchema)) throw new Error('Incomplete structured result');
  }
  return {text, candidates: result.candidates || []};
}

export async function generate(params, {ai, routerKey, fetcher, deadline}) {
  const primary = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
  const alternate = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite';
  const routes = [];
  const direct = model => async signal => ai.models.generateContent({
    ...params, model, config: {...params.config, abortSignal: signal, httpOptions: {retryOptions: {attempts: 1}}},
  });
  const routedModel = process.env.OPENROUTER_MODEL || 'google/gemini-3.8-flash';
  const routedBackup = process.env.OPENROUTER_FALLBACK_MODEL;
  const routed = model => signal => useOpenRouter(params, model, signal, fetcher, routerKey);
  if (routerKey) routes.push(routed(routedModel));
  if (ai) routes.push(direct(primary));
  if (routerKey && routedBackup && routedBackup !== routedModel) routes.push(routed(routedBackup));
  else if (ai && alternate !== primary) routes.push(direct(alternate));

  for (const [index, run] of routes.entries()) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) break;
    // Reserve time for one independent route if the first upstream stalls.
    const timeout = remaining / (routes.length - index);
    try {
      return normalize(await run(AbortSignal.timeout(Math.floor(timeout))), params.config);
    } catch (error) {
      if (error instanceof RequestError) throw error;
      // Do not echo upstream exceptions, which can contain prompts and credentials.
      console.warn('AI generation attempt failed', {attempt: index + 1, status: Number(error.status) || undefined});
    }
  }
  throw new RequestError(503, 'AI could not finish this request. Please try again.');
}

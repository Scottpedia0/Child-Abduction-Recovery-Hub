export const MAX_BODY_BYTES = 4_000_000;
export const MAX_TEXT_CHARS = 60_000;
export const LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-12-2025';
export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const invalid = () => { throw new RequestError(400, 'Unsupported AI request.'); };
const object = x => x && typeof x === 'object' && !Array.isArray(x);
export function validateGeneration(body) {
  if (!object(body) || !['gemini-2.5-flash', 'gemini-2.5-pro'].includes(body.model)) invalid();
  let chars = 0;
  const text = value => {
    if (typeof value !== 'string' || !value.trim()) invalid();
    chars += value.length;
    if (chars > MAX_TEXT_CHARS) throw new RequestError(413, 'Too much text. Please use a smaller document or shorter context.');
    return value;
  };
  let contents;
  if (typeof body.contents === 'string') contents = text(body.contents);
  else if (Array.isArray(body.contents) && body.contents.length <= 8 && body.contents.length > 0) {
    let files = 0;
    contents = body.contents.map(part => {
      if (!object(part)) invalid();
      if (typeof part.text === 'string' && !part.inlineData) return { text: text(part.text) };
      const data = part.inlineData;
      if (!object(data) || ++files > 1 || part.text || !['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(data.mimeType) || typeof data.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.data) || data.data.length > 3_800_000) invalid();
      return { inlineData: { mimeType: data.mimeType, data: data.data } };
    });
  } else invalid();
  const config = { maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 1024 }, httpOptions: { timeout: 55000 } };
  if (body.config !== undefined && !object(body.config)) invalid();
  const c = body.config || {};
  if (Object.keys(c).some(k => !['responseMimeType','responseSchema','tools'].includes(k))) invalid();
  if (c.responseMimeType !== undefined) {
    if (c.responseMimeType !== 'application/json') invalid();
    config.responseMimeType = c.responseMimeType;
  }
  if (c.responseSchema !== undefined) {
    if (JSON.stringify(c.responseSchema).length > 16000) invalid();
    let nodes = 0;
    function schema(s, depth = 0) {
      if (!object(s) || depth > 12 || ++nodes > 300 || !['OBJECT','ARRAY','STRING','NUMBER','INTEGER','BOOLEAN'].includes(s.type)) invalid();
      if (Object.keys(s).some(k => !['type','properties','items','required','description','enum'].includes(k))) invalid();
      const out = { type:s.type };
      if (s.properties !== undefined) {
        if (!object(s.properties) || Object.keys(s.properties).length > 100) invalid();
        out.properties = Object.fromEntries(Object.entries(s.properties).map(([k,v])=>[k,schema(v,depth+1)]));
      }
      if (s.items !== undefined) out.items = schema(s.items,depth+1);
      for (const k of ['required','enum']) if (s[k] !== undefined) {
        if (!Array.isArray(s[k]) || s[k].length > 100 || s[k].some(v => typeof v !== 'string')) invalid();
        out[k] = s[k];
      }
      if (s.description !== undefined) { if (typeof s.description !== 'string') invalid(); out.description=s.description; }
      return out;
    }
    config.responseSchema = schema(c.responseSchema);
  }
  if (c.tools !== undefined) {
    if (JSON.stringify(c.tools) !== '[{"googleSearch":{}}]') invalid();
    config.tools = [{ googleSearch: {} }];
  }
  return { model: body.model, contents, config };
}

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_MODEL_TEXT   = 'gemini-3.5-flash-lite';   // fast text + vision + audio
const GEMINI_MODEL_VISION = 'gemini-3.5-flash-lite';   // supports image input

function getGeminiKey() { return process.env.GEMINI_API_KEY; }

// systemPrompt is folded into the first user turn (Gemini supports systemInstruction
// in v1beta but folding is simpler and equally effective for these tasks).
async function geminiFetch(model, body, timeoutMs = 25_000) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured. Add it to server/.env');
    err.statusCode = 500;
    throw err;
  }
  return fetch(`${GEMINI_BASE_URL}/${model}:generateContent?key=${apiKey}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Extract all non-thought text parts from a Gemini response JSON
function geminiText(json) {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return '';
  return parts
    .filter((part) => !part?.thought && typeof part?.text === 'string')
    .map((part) => part.text)
    .join('');
}

function geminiFinishReason(json) {
  return json?.candidates?.[0]?.finishReason ?? null;
}

/** Exact token usage from Gemini usageMetadata (nulls if provider omitted it). */
function geminiUsage(json) {
  const u = json?.usageMetadata;
  if (!u || typeof u !== 'object') {
    return { prompt_tokens: null, completion_tokens: null, total_tokens: null, cached_tokens: null };
  }
  const prompt = u.promptTokenCount == null ? null : Number(u.promptTokenCount);
  const completion = u.candidatesTokenCount == null ? null : Number(u.candidatesTokenCount);
  let total = u.totalTokenCount == null ? null : Number(u.totalTokenCount);
  if (total == null && (prompt != null || completion != null)) {
    total = (prompt || 0) + (completion || 0);
  }
  const cached = u.cachedContentTokenCount == null ? null : Number(u.cachedContentTokenCount);
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : null,
    completion_tokens: Number.isFinite(completion) ? completion : null,
    total_tokens: Number.isFinite(total) ? total : null,
    cached_tokens: Number.isFinite(cached) ? cached : null,
  };
}

module.exports = { geminiFetch, geminiText, geminiFinishReason, geminiUsage, GEMINI_MODEL_TEXT, GEMINI_MODEL_VISION };

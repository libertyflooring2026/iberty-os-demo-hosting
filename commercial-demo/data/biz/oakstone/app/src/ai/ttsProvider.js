'use strict';
/**
 * Text-to-speech provider abstraction — synthesize(text, opts) returns a Buffer
 * of audio so EVERY device hears the same Liberty AI voice (unlike the browser's
 * built-in voices, which differ per device). The API key lives ONLY here, in
 * backend env — it is never sent to the browser, exactly like the Anthropic key.
 *
 *   TTS_PROVIDER = openai (default) | browser | (future) elevenlabs | cartesia
 *   OPENAI_API_KEY   SECRET, server-side only
 *
 * 'browser' => the app falls back to the device's speechSynthesis (no server
 * call, no cost). A server provider is used only when a key is present.
 */
const config = require('../config');
const logger = require('../logger');

function usingServerTts() { return config.ttsLive; }

// MIME type for each audio format OpenAI can return.
const CONTENT_TYPE = {
  mp3: 'audio/mpeg', opus: 'audio/ogg', aac: 'audio/aac',
  flac: 'audio/flac', wav: 'audio/wav', pcm: 'audio/L16',
};

// Strip citation tags, URLs and markdown so the voice reads cleanly.
function cleanText(t) {
  return String(t || '')
    .replace(/\[S\d+\]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_#`>|]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function openaiSpeak(text, opts) {
  opts = opts || {};
  const ctrl = new AbortController();
  const to = setTimeout(function () { ctrl.abort(); }, config.tts.timeoutMs);
  const started = Date.now();
  try {
    const fmt = config.tts.format;
    const body = {
      model: config.tts.model,
      input: text,
      voice: opts.voice || config.tts.voice,
      response_format: fmt,
    };
    // The gpt-4o-mini-tts model accepts a steerable "instructions" string
    // (tone/style). Older tts-1 / tts-1-hd models ignore it, so only send it
    // for the 4o family.
    if (config.tts.instructions && /mini-tts|gpt-4o/i.test(config.tts.model)) {
      body.instructions = config.tts.instructions;
    }
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'authorization': 'Bearer ' + config.tts.apiKey,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      let detail = 'HTTP ' + res.status;
      try { const j = await res.json(); detail = (j && j.error && j.error.message) || detail; } catch (e) { /* non-JSON error body */ }
      const err = new Error('tts_http_' + res.status);
      err.status = res.status; err.friendly = detail;
      throw err;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    try { require('../usage/usageStore').recordAI({ kind: 'voice_out', chars: String(text || '').length, model: config.tts.model }); } catch (e) { /* never block */ }
    logger.info('tts synthesis ok', {
      provider: 'openai', model: config.tts.model, voice: body.voice,
      bytes: buf.length, latencyMs: Date.now() - started,
    });
    return { audio: buf, contentType: CONTENT_TYPE[fmt] || 'application/octet-stream' };
  } finally { clearTimeout(to); }
}

/**
 * synthesize(text, opts) -> { audio: Buffer, contentType: string }
 * opts.voice optionally overrides the configured voice for one request.
 */
async function synthesize(text, opts) {
  const clean = cleanText(text);
  if (!clean) { const e = new Error('empty_text'); e.status = 400; e.friendly = 'No text to speak.'; throw e; }
  const capped = clean.slice(0, config.tts.maxChars);
  if (config.tts.provider === 'openai') return openaiSpeak(capped, opts);
  const e = new Error('tts_provider_unsupported');
  e.status = 501; e.friendly = 'Server TTS provider "' + config.tts.provider + '" is not implemented yet.';
  throw e;
}

// Non-secret status for diagnostics / the app's voice settings.
function health() {
  return {
    provider: config.tts.provider,
    model: config.tts.model,
    voice: config.tts.voice,
    format: config.tts.format,
    live: usingServerTts(),
    hasKey: !!config.tts.apiKey,
  };
}

module.exports = { synthesize: synthesize, health: health, usingServerTts: usingServerTts, _cleanText: cleanText };

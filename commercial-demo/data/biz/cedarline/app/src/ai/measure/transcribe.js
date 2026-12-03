'use strict';
/**
 * Server-side speech-to-text for Voice Measure.
 *
 * WHY THIS EXISTS: the app's existing voice uses the browser's built-in speech
 * recognition, which iPhones and iPads do not provide to web apps. On those
 * devices the app records short clips and sends them here instead. Android and
 * desktop Chrome keep using the built-in recognition (no server call, no cost).
 *
 * Uses the SAME OpenAI key the backend already has for spoken answers
 * (OPENAI_API_KEY). The key never leaves the server. Zero dependencies: Node 18+
 * provides fetch / FormData / Blob.
 */
const config = require('../../config');
const logger = require('../../logger');

// Recorder output type -> a filename extension OpenAI accepts.
const EXT = { 'audio/mp4': 'mp4', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/webm': 'webm', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3' };

function available() {
  if (!config.stt.apiKey) return { ok: false, error: 'transcribe_not_configured', message: 'Listening on this device needs the server voice key (OPENAI_API_KEY), which is not set on the backend.' };
  return { ok: true };
}

// On a near-silent clip a speech model can return its own prompt. Treat that as "nothing was said".
function words(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean); }
function isPromptEcho(text) {
  const t = words(text), p = words(config.stt.prompt);
  if (t.length < 4 || !p.length) return false;
  const inPrompt = t.filter(function (w) { return p.indexOf(w) >= 0; }).length;
  return inPrompt / t.length >= 0.8 && p.join(' ').indexOf(t.slice(0, 4).join(' ')) >= 0;
}

/** transcribe(Buffer, mimeType) -> { ok:true, text } | { ok:false, error, message }. Never throws. */
async function transcribe(audio, mime) {
  const av = available(); if (!av.ok) return av;
  if (!audio || !audio.length) return { ok: false, error: 'bad_request', message: 'No audio was received.' };
  if (audio.length > config.stt.maxBytes) return { ok: false, error: 'too_large', message: 'That recording was too long. Speak one room at a time.' };
  const base = String(mime || '').toLowerCase().split(';')[0].trim();
  const ext = EXT[base];
  if (!ext) return { ok: false, error: 'unsupported_audio', message: 'This device records in a format the server cannot read (' + (base || 'unknown') + ').' };

  const ctrl = new AbortController();
  const to = setTimeout(function () { ctrl.abort(); }, config.stt.timeoutMs);
  const started = Date.now();
  try {
    const form = new FormData();
    form.append('file', new Blob([audio], { type: base }), 'speech.' + ext);
    form.append('model', config.stt.model);
    form.append('language', 'en');
    form.append('response_format', 'json');
    if (config.stt.prompt) form.append('prompt', config.stt.prompt);
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', signal: ctrl.signal,
      headers: { authorization: 'Bearer ' + config.stt.apiKey }, // fetch sets the multipart boundary itself
      body: form,
    });
    let j = null; try { j = await res.json(); } catch (e) { /* non-JSON body */ }
    if (!res.ok) {
      logger.warn('transcribe failed', { status: res.status, reason: (j && j.error && j.error.message) || ('HTTP ' + res.status) });
      return { ok: false, error: 'transcribe_failed', message: 'I could not understand that recording. Please try again.' };
    }
    let text = String((j && j.text) || '').replace(/\s+/g, ' ').trim();
    if (isPromptEcho(text)) { logger.info('transcribe: prompt echo discarded', { chars: text.length }); text = ''; }
    try { require('../../usage/usageStore').recordAI({ kind: 'voice_in', model: config.stt.model, ms: Date.now() - started }); } catch (e) { /* never block */ }
    logger.info('transcribe ok', { model: config.stt.model, bytes: audio.length, chars: text.length, ms: Date.now() - started });
    return { ok: true, text: text };
  } catch (e) {
    logger.warn('transcribe error', { reason: (e && e.message) || String(e) });
    return { ok: false, error: (e && e.name === 'AbortError') ? 'transcribe_timeout' : 'transcribe_failed', message: 'I could not reach the transcription service. Please try again.' };
  } finally { clearTimeout(to); }
}

module.exports = { transcribe: transcribe, available: available, _isPromptEcho: isPromptEcho };

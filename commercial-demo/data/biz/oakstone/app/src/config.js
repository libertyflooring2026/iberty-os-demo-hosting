'use strict';
/**
 * Central configuration, loaded from environment variables.
 * A local ".env" file (KEY=VALUE per line) is parsed if present — no dotenv dependency.
 * SECRETS (API key) live only here, server-side. They are NEVER sent to the browser.
 */
const fs = require('fs');
const path = require('path');

// --- tiny .env loader (no external dependency) ---
(function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '..', '.env');
    if (!fs.existsSync(envPath)) return;
    const txt = fs.readFileSync(envPath, 'utf8');
    txt.split(/\r?\n/).forEach(function (line) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!m) return;
      let val = m[2];
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[m[1]] === undefined) process.env[m[1]] = val;
    });
  } catch (e) { /* ignore */ }
})();

function bool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  return /^(1|true|yes|on)$/i.test(String(v));
}
function num(v, dflt) {
  const n = parseInt(v, 10);
  return isNaN(n) ? dflt : n;
}

const config = {
  port: num(process.env.PORT, 8787),

  // Catalog connection (fill these in .env / Render env to go live)
  // Per the Broadlume/Catalog docs (api.rmaster.com): the API key is passed as
  // the `api_key` QUERY parameter, and /api/demo/version is the documented
  // read-only connectivity + auth test.
  rollmaster: {
    baseUrl: process.env.ROLLMASTER_BASE_URL || 'https://api.rmaster.com', // production host if Catalog gave you a different one
    apiKey: process.env.ROLLMASTER_API_KEY || '',          // SECRET — server-side only
    // How the credential is attached. Catalog uses the `api_key` query param.
    authScheme: process.env.ROLLMASTER_AUTH_SCHEME || 'query', // 'bearer' | 'header' | 'query' | 'basic'
    authHeader: process.env.ROLLMASTER_AUTH_HEADER || 'Authorization', // header name when authScheme='header'/'bearer'
    authQueryParam: process.env.ROLLMASTER_AUTH_QUERY || 'api_key',     // query param when authScheme='query'
    basicUser: process.env.ROLLMASTER_BASIC_USER || '',    // when authScheme='basic' (key as username, blank password)
    basicPass: process.env.ROLLMASTER_BASIC_PASS || '',
    // Your Catalog account segment — the word that replaces "demo" in the path
    // (e.g. api.rmaster.com/api/<account>/...). Set ROLLMASTER_ACCOUNT to go live.
    account: process.env.ROLLMASTER_ACCOUNT || 'demo',
    // Broadlume docs call the path segment the "alias" (clientid). For Oak & Stone it
    // equals the account; override only if Catalog gives a different alias.
    alias: process.env.ROLLMASTER_ALIAS || process.env.ROLLMASTER_ACCOUNT || 'demo',
    // Default Catalog company + branch codes (max length 2 each) for catalog reads.
    company: process.env.ROLLMASTER_COMPANY || '1',
    branch: process.env.ROLLMASTER_BRANCH || '1',
    quoteStatus: process.env.ROLLMASTER_QUOTE_STATUS || 'Q-MEASURED', // default status for app-created quotes
    // Form field name(s) that carry the option name into Catalog's job-location
    // "Building" / ship-to "Building". Comma-separated; if Catalog rejects them the
    // quote is re-sent without (never blocks a quote) and the result says what happened.
    buildingFields: (process.env.ROLLMASTER_BUILDING_FIELDS || 'shbuilding,building').split(',').map(function (x) { return x.trim(); }).filter(Boolean),
    healthPath: process.env.ROLLMASTER_HEALTH_PATH || ('/api/' + (process.env.ROLLMASTER_ACCOUNT || 'demo') + '/version'), // read-only connectivity test
    // Session-token auth for DATA endpoints (customers/orders/etc.): POST the token
    // endpoint, then send the returned token as the `token` header.
    tokenPath: process.env.ROLLMASTER_TOKEN_PATH || ('/api/' + (process.env.ROLLMASTER_ACCOUNT || 'demo') + '/token'),
    grantType: process.env.ROLLMASTER_GRANT_TYPE || 'client',
    username: process.env.ROLLMASTER_USERNAME || '',   // Catalog user login (for token)
    password: process.env.ROLLMASTER_PASSWORD || '',   // SECRET — server-side only
    tokenTtlMs: num(process.env.ROLLMASTER_TOKEN_TTL_MS, 10 * 60 * 1000),
    timeoutMs: num(process.env.ROLLMASTER_TIMEOUT_MS, 15000),
    maxRetries: num(process.env.ROLLMASTER_MAX_RETRIES, 2),
    pageSize: num(process.env.ROLLMASTER_PAGE_SIZE, 100),
    maxPages: num(process.env.ROLLMASTER_MAX_PAGES, 50),   // safety cap on pagination
  },

  // Mock mode: serve sample data without calling the real API (great for dev).
  mock: bool(process.env.ROLLMASTER_MOCK, true),  // DEFAULT TRUE so it runs out of the box

  // Cache TTLs (ms). Relatively static data (manufacturers/styles) cached longer.
  cache: {
    manufacturersTtlMs: num(process.env.CACHE_MANUFACTURERS_TTL_MS, 6 * 60 * 60 * 1000), // 6h
    stylesTtlMs: num(process.env.CACHE_STYLES_TTL_MS, 60 * 60 * 1000),                   // 1h
    colorsTtlMs: num(process.env.CACHE_COLORS_TTL_MS, 30 * 60 * 1000),                   // 30m
    productsTtlMs: num(process.env.CACHE_PRODUCTS_TTL_MS, 10 * 60 * 1000),               // 10m
  },

  // CORS allow-list. '*' is convenient for local dev (file:// origin shows as 'null').
  corsOrigins: (process.env.CORS_ORIGINS || '*'),

  // Basic rate limiting per IP.
  rateLimit: {
    windowMs: num(process.env.RATE_LIMIT_WINDOW_MS, 60 * 1000),
    max: num(process.env.RATE_LIMIT_MAX, 120),
  },

  // Google Calendar (Phase 1: one-way Oak & Stone -> Google).
  mockGoogle: bool(process.env.GOOGLE_MOCK, true), // DEFAULT TRUE so the flow runs without real creds
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',     // SECRET — server-side only
    redirectUri: process.env.GOOGLE_REDIRECT_URI || '',       // e.g. http://localhost:8787/api/google/callback
    calendarId: process.env.GOOGLE_CALENDAR_ID || 'primary',
    timeZone: process.env.GOOGLE_TIMEZONE || 'America/New_York',
  },

  // ===================================================================
  //  LIBERTY AI  (Phase 1 — document knowledge base / RAG, read-only)
  // ===================================================================
  // Mock generation runs out of the box (grounded extractive answers built
  // from REAL retrieval) so the whole pipeline works with no credentials.
  // Set AI_MOCK=false + a provider key to use a live LLM.
  // Default to LIVE Claude whenever an API key is configured. An explicit
  // AI_MOCK (true/false) always wins; only fall back to grounded mock answers
  // when no key is present. (Avoids silently serving canned answers in prod.)
  aiMock: bool(process.env.AI_MOCK, !(process.env.AI_API_KEY || process.env.ANTHROPIC_API_KEY)),
  ai: {
    // ---- generation (LLM) provider abstraction ----
    provider: (process.env.AI_PROVIDER || 'anthropic').toLowerCase(), // 'anthropic' (default); future: 'openai' | 'azure'
    model: process.env.AI_MODEL || 'claude-sonnet-5-5',
    apiKey: process.env.AI_API_KEY || process.env.ANTHROPIC_API_KEY || '', // SECRET — server-side only
    anthropicVersion: process.env.AI_ANTHROPIC_VERSION || '2023-06-01',
    maxTokens: num(process.env.AI_MAX_TOKENS, 700),
    temperature: Number(process.env.AI_TEMPERATURE || 0.2),
    timeoutMs: num(process.env.AI_TIMEOUT_MS, 30000),

    // ---- embeddings provider abstraction (OPTIONAL — hybrid still works without it) ----
    // 'none' (default) => lexical BM25 + synonym retrieval only, no external embeddings call.
    // 'openai' | 'voyage' => also blend vector similarity when a key is supplied.
    embeddingsProvider: (process.env.EMBEDDINGS_PROVIDER || 'none').toLowerCase(),
    embeddingsModel: process.env.EMBEDDINGS_MODEL || '',
    embeddingsApiKey: process.env.EMBEDDINGS_API_KEY || '', // SECRET — server-side only
    embeddingsTimeoutMs: num(process.env.EMBEDDINGS_TIMEOUT_MS, 30000),

    // ---- retrieval knobs ----
    topK: num(process.env.AI_TOP_K, 6),
    minConfidence: Number(process.env.AI_MIN_CONFIDENCE || 0.08), // below => "no clear Oak & Stone standard"
    chunkTargetChars: num(process.env.AI_CHUNK_TARGET_CHARS, 1200),
    chunkOverlapChars: num(process.env.AI_CHUNK_OVERLAP_CHARS, 180),

    // ---- storage + ingestion ----
    dataDir: process.env.AI_DATA_DIR || path.join(__dirname, '..', 'data', 'knowledge'),
    // Shared access code required on /api/ai/* when set (protects Anthropic credits +
    // internal manual once the backend is public). Empty = open (fine for local dev).
    accessToken: process.env.LIBERTY_ACCESS_TOKEN || process.env.AI_ACCESS_TOKEN || '',
    pdftotextCmd: process.env.PDFTOTEXT_CMD || 'pdftotext', // system tool used for PDF extraction
    disablePoppler: bool(process.env.AI_DISABLE_POPPLER, false), // force the pure-Node fallback extractor
    maxUploadBytes: num(process.env.AI_MAX_UPLOAD_BYTES, 32 * 1024 * 1024), // 32MB cap for PDF upload bodies
  },

  // ===================================================================
  //  TEXT-TO-SPEECH  (Liberty AI spoken answers)
  // ===================================================================
  // Provider-based so the voice engine can change without touching the app.
  //   TTS_PROVIDER = 'openai' (default) => this backend synthesizes the audio,
  //                  so every device (incl. iPhone) hears the SAME voice.
  //                = 'browser'          => the app uses the device's built-in
  //                  speechSynthesis voices (no server call, no cost).
  // The key lives ONLY here, in env — never sent to the browser.
  tts: {
    provider: (process.env.TTS_PROVIDER || 'openai').toLowerCase(), // 'openai' | 'browser' | future: 'elevenlabs' | 'cartesia'
    apiKey: process.env.OPENAI_API_KEY || process.env.TTS_API_KEY || '', // SECRET — server-side only
    model: process.env.TTS_MODEL || 'gpt-4o-mini-tts',                   // newest, cheap, steerable
    voice: process.env.TTS_VOICE || 'onyx',                              // confident, professional, American
    format: (process.env.TTS_FORMAT || 'mp3').toLowerCase(),             // mp3 plays everywhere incl. iOS
    instructions: process.env.TTS_INSTRUCTIONS ||
      'Speak in a natural, professional, confident and friendly American English voice, like a helpful internal company assistant. Clear and warm, not dramatic.',
    timeoutMs: num(process.env.TTS_TIMEOUT_MS, 30000),
    maxChars: num(process.env.TTS_MAX_CHARS, 4000), // per-request cap (safety + cost)
  },
};

config.aiLive = !config.aiMock && !!config.ai.apiKey;

// Server-side TTS is used only when a server provider is chosen AND a key is set;
// otherwise the app falls back to the browser's built-in voices.
config.ttsLive = config.tts.provider !== 'browser' && !!config.tts.apiKey;

// Realtor Outreach — shared team list stored on the persistent disk, next to
// the knowledge data (e.g. /var/data/realtors.json in production).
config.realtors = {
  dataFile: process.env.REALTORS_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'realtors.json'),
};
config.realtors.openHouseFile = process.env.OPEN_HOUSE_DATA_FILE || path.join(path.dirname(config.realtors.dataFile), 'open-houses.json');
config.realtors.officeVisitFile = process.env.OFFICE_VISIT_DATA_FILE || path.join(path.dirname(config.realtors.dataFile), 'office-visits.json');
// Edited texts / emails / scripts (Scripts page) — only the ones the team changed.
config.scriptsFile = process.env.SCRIPTS_DATA_FILE || path.join(path.dirname(config.realtors.dataFile), 'scripts.json');

// Imported integration (READ-ONLY import). Secrets are server-side only.
config.jobber = {
  clientId: process.env.JOBBER_CLIENT_ID || '',
  clientSecret: process.env.JOBBER_CLIENT_SECRET || '',          // SECRET — server-side only
  redirectUri: process.env.JOBBER_REDIRECT_URI || 'http://127.0.0.1:4601/api/jobber/callback',
  apiVersion: process.env.JOBBER_API_VERSION || '2025-04-16',    // X-JOBBER-GRAPHQL-VERSION (bump as Imported releases)
  authBase: process.env.JOBBER_AUTH_BASE || 'https://api.getjobber.com/api/oauth',
  graphqlUrl: process.env.JOBBER_GRAPHQL_URL || 'https://api.getjobber.com/api/graphql',
  dataDir: process.env.JOBBER_DATA_DIR || path.join(path.dirname(config.ai.dataDir), 'jobber'),
  timeoutMs: num(process.env.JOBBER_TIMEOUT_MS, 30000),
};
config.jobberConfigured = !!(config.jobber.clientId && config.jobber.clientSecret);

// ===================================================================
//  LIBERTY AI SKILLS  (shared framework — see src/ai/skills/)
// ===================================================================
// Everything a skill persists lives next to the knowledge data on the
// persistent disk (e.g. /var/data in production).
const DATA_ROOT = path.dirname(config.ai.dataDir);

// Web research: a separate, isolated Claude call that uses Anthropic's
// server-side web search tool. Uses the SAME API key as Liberty AI.
// Web search must be enabled once in the Claude Console (Settings → Capabilities).
config.research = {
  enabled: bool(process.env.AI_WEB_RESEARCH, true),
  webSearchTool: process.env.AI_WEB_SEARCH_TOOL || 'web_search_20250305', // Anthropic tool type
  model: process.env.AI_RESEARCH_MODEL || config.ai.model,
  maxSearches: num(process.env.AI_RESEARCH_MAX_SEARCHES, 5),              // per lookup (cost cap)
  maxTokens: num(process.env.AI_RESEARCH_MAX_TOKENS, 6000),  // includes the model's thinking
  timeoutMs: num(process.env.AI_RESEARCH_TIMEOUT_MS, 50000),             // per lookup; the app waits 150s per chat turn
  maxLookupsPerDay: num(process.env.AI_RESEARCH_MAX_PER_DAY, 300),        // company-wide daily safety cap
  backgroundShare: num(process.env.AI_RESEARCH_BACKGROUND_SHARE, 0.6),    // bulk / background lookups may use at most this share; the rest is kept for someone asking about one specific thing
  // Where the business is, so searches are localized. Config, not code.
  homeCity: process.env.LIBERTY_HOME_CITY || 'Charlotte',
  homeRegion: process.env.LIBERTY_HOME_REGION || 'North Carolina',
};

// Intelligence store: cached skill results with a "last checked" time.
config.intel = {
  dataDir: process.env.INTEL_DATA_DIR || path.join(DATA_ROOT, 'intel'),
  profileTtlMs: num(process.env.INTEL_PROFILE_TTL_DAYS, 30) * 24 * 60 * 60 * 1000,   // slow-changing facts
  listingsTtlMs: num(process.env.INTEL_LISTINGS_TTL_HOURS, 24) * 60 * 60 * 1000,     // dynamic facts
  notFoundTtlMs: num(process.env.INTEL_NOT_FOUND_TTL_DAYS, 3) * 24 * 60 * 60 * 1000, // don't re-pay for misses
};

// Catalog live catalog cache lives on the persistent disk next to the rest.
config.rollmaster.catalogDir = process.env.ROLLMASTER_CATALOG_DIR || path.join(DATA_ROOT, 'rollmaster');
config.rollmaster.catalogTtlMs = num(process.env.ROLLMASTER_CATALOG_TTL_HOURS, 24) * 60 * 60 * 1000;
config.rollmaster.catalogMaxPages = num(process.env.ROLLMASTER_CATALOG_MAX_PAGES, 300); // safety cap: pages × pageLimit rows

// Service area: ONE definition for the whole app. The file on the persistent
// disk wins; the repo default (config/service_area.default.json) is used until then.
config.serviceArea = {
  dataFile: process.env.SERVICE_AREA_FILE || path.join(DATA_ROOT, 'service_area.json'),
  defaultFile: process.env.SERVICE_AREA_DEFAULT_FILE || path.join(__dirname, '..', 'config', 'service_area.default.json'),
};

// Listing data source for skills that need active listings.
//   'web'  => best-effort from official/public pages via web research (default)
//   'none' => never look listings up; always say no listing source is connected
// A licensed provider (e.g. an MLS or listing-data API) plugs in here later.
config.listings = {
  provider: (process.env.LISTINGS_PROVIDER || 'web').toLowerCase(),
};

// ===================================================================
//  VOICE MEASURE  (speak a walkthrough; the app fills in the rooms)
// ===================================================================
// Interpreting a sentence uses the same Claude key as Liberty AI. A faster
// model can be chosen here without changing the rest of Liberty AI.
config.measure = {
  model: process.env.AI_MEASURE_MODEL || config.ai.model,
  // Current Claude models think before answering and that thinking counts against this limit,
  // so it must be roomy even though the answer itself is small.
  maxTokens: num(process.env.AI_MEASURE_MAX_TOKENS, 4000),
  // How hard the model should think per sentence. 'low' keeps Voice Measure fast. Set to 'off' to
  // send no effort setting at all. If the model rejects the setting it is dropped automatically.
  effort: (process.env.AI_MEASURE_EFFORT || 'low').toLowerCase(),
  timeoutMs: num(process.env.AI_MEASURE_TIMEOUT_MS, 20000),
};
// Server speech-to-text, used only by devices whose browser cannot listen
// (iPhone / iPad). Same OpenAI key the backend already uses for spoken answers.
config.stt = {
  apiKey: process.env.OPENAI_API_KEY || process.env.STT_API_KEY || '',   // SECRET — server-side only
  model: process.env.STT_MODEL || 'gpt-4o-mini-transcribe',
  timeoutMs: num(process.env.STT_TIMEOUT_MS, 20000),
  maxBytes: num(process.env.STT_MAX_BYTES, 6 * 1024 * 1024),             // per clip
  // Nudges the transcriber toward flooring words. Deliberately a WORD LIST with no rooms-plus-numbers
  // sentences: speech models can echo their prompt back on a near-silent clip, and that must never
  // look like a measurement.
  prompt: process.env.STT_PROMPT || 'Flooring vocabulary: feet, inches, by, width, length, carpet, LVP, laminate, hardwood, engineered hardwood, refinish, tile, subfloor, fireplace, threshold, transition, quarter round, closet, hallway, foyer.',
};

config.isLive = !config.mock && !!config.rollmaster.baseUrl && (!!config.rollmaster.apiKey || config.rollmaster.authScheme === 'basic');

module.exports = config;

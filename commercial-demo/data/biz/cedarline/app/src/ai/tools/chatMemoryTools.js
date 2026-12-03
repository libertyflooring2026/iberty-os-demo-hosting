'use strict';
/** Recall of earlier Liberty AI chats (read-only). Scoped to the person / device that is asking. */
const memory = require('../chatMemory');

function noOwner() { return { content: { available: false, note: 'Earlier chats cannot be looked up for this request (the app did not say whose chats to search).' } }; }

const SRC = 'PREVIOUS CHATS';
exports.tools = [
  { name: 'past_chats_search', source: SRC,
    description: 'Search this person\'s EARLIER Liberty AI conversations (not the current one) for something that was discussed before. Use when they refer to an earlier chat ("the realtor I asked about yesterday", "what did you tell me about the Wooten job", "like we discussed last week"), or when what they are asking for is not in this conversation and may have come up before. query = the names / key words to look for. period (optional) = today, yesterday, this_week, last_week, past_30_days, etc. Returns matching exchanges with their dates.',
    input_schema: { type: 'object', properties: { query: { type: 'string' }, period: { type: 'string' }, limit: { type: 'integer' } }, required: ['query'] },
    handler: function (i, ctx) {
      if (!ctx.ownerKey) return noOwner();
      const r = memory.search(ctx.ownerKey, { query: i.query, period: i.period, limit: i.limit, excludeId: ctx.conversationId });
      return { content: { found: r.length, matches: r, note: r.length ? 'These are from EARLIER chats. Say when it was discussed. Details may be out of date — check live records for anything that matters.' : 'Nothing matching was found in earlier chats. Say so plainly; do not guess.' } };
    } },
  { name: 'past_chats_recent', source: SRC,
    description: 'List this person\'s most recent earlier Liberty AI conversations (title and date). Use for "what were we talking about earlier / yesterday", "show my recent chats", or to find a conversation to open with past_chat_read. period is optional.',
    input_schema: { type: 'object', properties: { period: { type: 'string' }, limit: { type: 'integer' } } },
    handler: function (i, ctx) {
      if (!ctx.ownerKey) return noOwner();
      const r = memory.recent(ctx.ownerKey, { period: i.period, limit: i.limit, excludeId: ctx.conversationId });
      return { content: { found: r.length, conversations: r } };
    } },
  { name: 'past_chat_read', source: SRC,
    description: 'Read one earlier conversation in full, by the conversationId returned from past_chats_search or past_chats_recent.',
    input_schema: { type: 'object', properties: { conversation_id: { type: 'string' } }, required: ['conversation_id'] },
    handler: function (i, ctx) {
      if (!ctx.ownerKey) return noOwner();
      const c = memory.read(ctx.ownerKey, String(i.conversation_id || ''));
      return { content: c ? Object.assign({ found: true }, c) : { found: false, note: 'That conversation was not found.' } };
    } },
];

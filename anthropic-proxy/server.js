#!/usr/bin/env node
// anthropic-proxy — Anthropic Messages API translator + reverse proxy for 9Router.
// Listens on 127.0.0.1:20128 (public-facing via Cloudflare Tunnel):
//   POST /v1/messages, /anthropic/v1/messages  -> translated to 9Router /v1/chat/completions
//   POST /v1/messages/count_tokens             -> rough estimate (chars/4)
//   GET  /anthropic/health                     -> liveness (supervisor)
//   everything else                            -> reverse-proxied to 9Router on 20127
// Auth: the client's x-api-key / Authorization Bearer is forwarded upstream
// as-is, so the same 9Router API keys gate this endpoint (no open relay).
// Node stdlib only. Logs one line per request (no bodies, no keys).
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');

const CONFIG_PATH = process.env.ANTHROPIC_PROXY_CONFIG
  || `${process.env.HOME}/workspace/anthropic-proxy/config.json`;
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const UPSTREAM = (config.upstream || 'http://127.0.0.1:20127').replace(/\/$/, '');
const LISTEN_HOST = config.listenHost || '127.0.0.1';
const LISTEN_PORT = config.listenPort || 20128;
const MODEL_MAP = config.modelMap || {};
const DEFAULT_MODEL = config.defaultModel || 'kiro/claude-sonnet-4-5';
const MAX_BODY = 50 * 1024 * 1024;

function log(...a) { console.log(new Date().toISOString(), ...a); }

function mapModel(m) {
  if (!m) return DEFAULT_MODEL;
  if (m.includes('/')) return m; // already a 9Router model id, pass through
  if (MODEL_MAP[m]) return MODEL_MAP[m];
  for (const k of Object.keys(MODEL_MAP)) { // prefix match, e.g. dated names
    if (m.startsWith(k + '-') || m.startsWith(k)) return MODEL_MAP[k];
  }
  return DEFAULT_MODEL;
}

function blocksToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
  }
  return '';
}

function toOpenAIToolChoice(tc) {
  if (!tc) return 'auto';
  if (tc.type === 'auto') return 'auto';
  if (tc.type === 'any') return 'required';
  if (tc.type === 'none') return 'none';
  if (tc.type === 'tool') return { type: 'function', function: { name: tc.name } };
  return 'auto';
}

// Anthropic Messages request -> OpenAI Chat Completions request.
function anthropicToOpenAI(body) {
  const messages = [];
  if (body.system) {
    const sys = blocksToText(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const m of body.messages || []) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (typeof m.content === 'string') {
      messages.push({ role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
      const toolCalls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function',
        function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }));
      const msg = { role: 'assistant', content: text };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else {
      const contentArr = [];
      const toolResults = [];
      for (const b of blocks) {
        if (b.type === 'text') contentArr.push({ type: 'text', text: b.text || '' });
        else if (b.type === 'image' && b.source && b.source.type === 'base64') {
          contentArr.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
        } else if (b.type === 'tool_result') {
          let c = '';
          if (typeof b.content === 'string') c = b.content;
          else if (Array.isArray(b.content)) c = b.content.filter((x) => x.type === 'text').map((x) => x.text || '').join('');
          else if (b.content != null) c = JSON.stringify(b.content);
          if (b.is_error) c = `Error: ${c}`;
          toolResults.push({ role: 'tool', tool_call_id: b.tool_use_id, content: c });
        }
      }
      if (contentArr.length) {
        const c = contentArr.length === 1 && contentArr[0].type === 'text'
          ? contentArr[0].text : contentArr;
        messages.push({ role: 'user', content: c });
      } else if (!toolResults.length) {
        messages.push({ role: 'user', content: '' });
      }
      for (const t of toolResults) messages.push(t);
    }
  }
  const req = {
    model: mapModel(body.model),
    messages,
    max_tokens: body.max_tokens || 4096,
    stream: !!body.stream,
  };
  if (body.temperature != null) req.temperature = body.temperature;
  if (body.top_p != null) req.top_p = body.top_p;
  if (body.stop_sequences && body.stop_sequences.length) req.stop = body.stop_sequences;
  if (body.tools && body.tools.length) {
    req.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name, description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
    req.tool_choice = toOpenAIToolChoice(body.tool_choice);
  }
  if (req.stream) req.stream_options = { include_usage: true };
  return req;
}

function openAIToAnthropic(msg, model, usage, finishReason) {
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const tc of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function.arguments || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
  }
  const stop = finishReason === 'tool_calls' ? 'tool_use'
    : finishReason === 'length' ? 'max_tokens' : 'end_turn';
  return {
    id: `msg_${crypto.randomBytes(12).toString('hex')}`,
    type: 'message', role: 'assistant', model,
    content, stop_reason: stop, stop_sequence: null,
    usage: {
      input_tokens: (usage && usage.prompt_tokens) || 0,
      output_tokens: (usage && usage.completion_tokens) || 0,
    },
  };
}

function anthropicError(status, message) {
  const type = status === 401 ? 'authentication_error'
    : status === 429 ? 'rate_limit_error'
    : status === 400 ? 'invalid_request_error'
    : status === 404 ? 'not_found_error' : 'api_error';
  return { type: 'error', error: { type, message: String(message || 'upstream error').slice(0, 500) } };
}

function upstreamErrorMessage(text) {
  try {
    const d = JSON.parse(text);
    if (d && d.error) return typeof d.error === 'string' ? d.error : (d.error.message || JSON.stringify(d.error));
    if (d && d.message) return d.message;
  } catch { /* not JSON */ }
  return text.slice(0, 300) || 'upstream error';
}

// Parse an SSE body into an array of JSON events (skip "[DONE]").
function parseSSEChunks(text) {
  const events = [];
  for (const part of text.split('\n\n')) {
    for (const line of part.split('\n')) {
      if (line.startsWith('data:')) {
        const d = line.slice(5).trim();
        if (d && d !== '[DONE]') {
          try { events.push(JSON.parse(d)); } catch { /* ignore partial line */ }
        }
      }
    }
  }
  return events;
}

// Merge upstream SSE deltas (9Router streams even for non-stream requests)
// into one message + finish reason + usage.
function mergeSSE(events) {
  let content = '';
  const toolCalls = {};
  let finishReason = null;
  let usage = null;
  let id = null;
  let model = null;
  for (const e of events) {
    const ch = (e.choices && e.choices[0]) || {};
    if (e.id) id = e.id;
    if (e.model) model = e.model;
    const d = ch.delta || {};
    if (typeof d.content === 'string') content += d.content;
    for (const tc of d.tool_calls || []) {
      const i = tc.index ?? 0;
      toolCalls[i] = toolCalls[i] || { id: tc.id || '', name: '', args: '' };
      if (tc.id) toolCalls[i].id = tc.id;
      if (tc.function) {
        if (tc.function.name) toolCalls[i].name = tc.function.name;
        if (typeof tc.function.arguments === 'string') toolCalls[i].args += tc.function.arguments;
      }
    }
    if (ch.finish_reason) finishReason = ch.finish_reason;
    if (e.usage) usage = e.usage;
  }
  const tcs = Object.values(toolCalls).map((t) => ({
    id: t.id, type: 'function', function: { name: t.name, arguments: t.args },
  }));
  const message = { role: 'assistant', content };
  if (tcs.length) message.tool_calls = tcs;
  return { message, finishReason, usage, id, model };
}

function clientKey(req) {
  const h = req.headers['x-api-key'];
  if (h) return h;
  const a = req.headers.authorization || '';
  const m = a.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : '';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function callUpstream(openAIReq, apiKey) {
  return fetch(`${UPSTREAM}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(openAIReq),
  });
}

// Non-streaming / streaming Anthropic handlers live below as the
// *WithBody variants (the router reads the body once, then dispatches).

function handleCountTokens(req, res) {
  readBody(req).then((raw) => {
    let chars = 0;
    try {
      const body = JSON.parse(raw);
      chars += blocksToText(body.system).length;
      for (const m of body.messages || []) chars += blocksToText(m.content).length;
      for (const t of body.tools || []) chars += JSON.stringify(t).length;
    } catch { chars = raw.length; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(chars / 4)) }));
  }).catch(() => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicError(400, 'invalid JSON body')));
  });
}

// Reverse proxy: everything else goes to 9Router on 20127.
function proxyTo9Router(req, res, path) {
  const headers = { ...req.headers };
  delete headers.connection;
  delete headers['keep-alive'];
  delete headers['transfer-encoding'];
  headers.host = '127.0.0.1:20127';
  const preq = http.request(
    { host: '127.0.0.1', port: 20127, path, method: req.method, headers },
    (pres) => {
      const rh = { ...pres.headers };
      delete rh.connection;
      delete rh['keep-alive'];
      res.writeHead(pres.statusCode, rh);
      pres.pipe(res);
    },
  );
  preq.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad Gateway: 9router unreachable');
  });
  req.pipe(preq);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  let path = u.pathname;
  const isAnthropicPrefix = path.startsWith('/anthropic');
  if (isAnthropicPrefix) path = path.slice('/anthropic'.length) || '/';

  if (req.method === 'GET' && path === '/health' && isAnthropicPrefix) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'anthropic-proxy', upstream: UPSTREAM }));
    return;
  }
  if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
    handleCountTokens(req, res);
    return;
  }
  if (req.method === 'POST' && path === '/v1/messages') {
    const key = clientKey(req);
    if (!key) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(anthropicError(401, 'missing x-api-key')));
      return;
    }
    readBody(req).then(async (raw) => {
      // Re-parse here so stream/non-stream share one body read; wrap req.
      let body;
      try { body = JSON.parse(raw); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(anthropicError(400, 'invalid JSON body')));
        return;
      }
      if (body.stream) {
        await handleStreamWithBody(req, res, key, body);
      } else {
        await handleMessagesWithBody(req, res, key, body);
      }
    }).catch(() => {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(anthropicError(400, 'invalid JSON body')));
      }
    });
    return;
  }
  proxyTo9Router(req, res, isAnthropicPrefix ? path + u.search : req.url);
});

// Variants of the handlers that take an already-parsed body (avoids double read).
async function handleMessagesWithBody(req, res, apiKey, body) {
  const started = Date.now();
  const openAIReq = anthropicToOpenAI(body);
  openAIReq.stream = false;
  delete openAIReq.stream_options;
  let up;
  try {
    up = await callUpstream(openAIReq, apiKey);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicError(502, `upstream unreachable: ${e.message}`)));
    return;
  }
  const text = await up.text();
  if (!up.ok) {
    res.writeHead(up.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicError(up.status, upstreamErrorMessage(text))));
    log('POST /v1/messages', body.model, '->', openAIReq.model, 'ERR', up.status, `${Date.now() - started}ms`);
    return;
  }
  let msg; let finishReason = null; let usage = null; let upstreamModel = openAIReq.model;
  const trimmed = text.trim();
  if (trimmed.startsWith('data:')) {
    const merged = mergeSSE(parseSSEChunks(text));
    msg = merged.message; finishReason = merged.finishReason; usage = merged.usage;
    if (merged.model) upstreamModel = merged.model;
  } else {
    const d = JSON.parse(text);
    const ch = (d.choices && d.choices[0]) || {};
    msg = ch.message || { role: 'assistant', content: '' };
    finishReason = ch.finish_reason || null; usage = d.usage || null;
    if (d.model) upstreamModel = d.model;
  }
  const out = openAIToAnthropic(msg, body.model || upstreamModel, usage, finishReason);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(out));
  log('POST /v1/messages', body.model, '->', openAIReq.model, 'OK', out.stop_reason, `${Date.now() - started}ms`);
}

async function handleStreamWithBody(req, res, apiKey, body) {
  const started = Date.now();
  const openAIReq = anthropicToOpenAI(body);
  let up;
  try {
    up = await callUpstream(openAIReq, apiKey);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicError(502, `upstream unreachable: ${e.message}`)));
    return;
  }
  if (!up.ok) {
    const text = await up.text();
    res.writeHead(up.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicError(up.status, upstreamErrorMessage(text))));
    log('POST /v1/messages stream', body.model, '->', openAIReq.model, 'ERR', up.status, `${Date.now() - started}ms`);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const msgId = `msg_${crypto.randomBytes(12).toString('hex')}`;
  const anthropicModel = body.model || openAIReq.model;
  let startedMsg = false;
  let textBlockIndex = null;
  let nextBlockIndex = 0;
  const toolBlockIndex = new Map();
  const openBlocks = [];
  let finishReason = null;
  let usage = null;
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const startMsg = () => {
    if (startedMsg) return;
    startedMsg = true;
    send('message_start', {
      type: 'message_start',
      message: {
        id: msgId, type: 'message', role: 'assistant', model: anthropicModel,
        content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  };
  const openText = () => {
    if (textBlockIndex === null) {
      textBlockIndex = nextBlockIndex++;
      openBlocks.push(textBlockIndex);
      startMsg();
      send('content_block_start', {
        type: 'content_block_start', index: textBlockIndex,
        content_block: { type: 'text', text: '' },
      });
    }
  };
  const openTool = (upIndex, id, name) => {
    if (!toolBlockIndex.has(upIndex)) {
      const bi = nextBlockIndex++;
      toolBlockIndex.set(upIndex, bi);
      openBlocks.push(bi);
      startMsg();
      send('content_block_start', {
        type: 'content_block_start', index: bi,
        content_block: { type: 'tool_use', id, name, input: {} },
      });
    }
    return toolBlockIndex.get(upIndex);
  };
  try {
    let buf = '';
    for await (const chunk of up.body) {
      buf += Buffer.from(chunk).toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const part = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of part.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const d = line.slice(5).trim();
          if (!d || d === '[DONE]') continue;
          let e;
          try { e = JSON.parse(d); } catch { continue; }
          const ch = (e.choices && e.choices[0]) || {};
          const delta = ch.delta || {};
          if (typeof delta.content === 'string' && delta.content) {
            openText();
            send('content_block_delta', {
              type: 'content_block_delta', index: textBlockIndex,
              delta: { type: 'text_delta', text: delta.content },
            });
          }
          for (const tc of delta.tool_calls || []) {
            const upIndex = tc.index ?? 0;
            const id = tc.id || `toolu_${crypto.randomBytes(8).toString('hex')}`;
            const bi = openTool(upIndex, id, (tc.function && tc.function.name) || '');
            if (tc.function && typeof tc.function.arguments === 'string' && tc.function.arguments) {
              send('content_block_delta', {
                type: 'content_block_delta', index: bi,
                delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
              });
            }
          }
          if (ch.finish_reason) finishReason = ch.finish_reason;
          if (e.usage) usage = e.usage;
        }
      }
    }
  } catch (e) {
    log('stream read error:', e.message);
  }
  startMsg();
  for (const bi of openBlocks) {
    send('content_block_stop', { type: 'content_block_stop', index: bi });
  }
  const stop = finishReason === 'tool_calls' ? 'tool_use'
    : finishReason === 'length' ? 'max_tokens' : 'end_turn';
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stop, stop_sequence: null },
    usage: {
      input_tokens: (usage && usage.prompt_tokens) || 0,
      output_tokens: (usage && usage.completion_tokens) || 0,
    },
  });
  send('message_stop', { type: 'message_stop' });
  res.end();
  log('POST /v1/messages stream', body.model, '->', openAIReq.model, 'OK', stop, `${Date.now() - started}ms`);
}

server.on('clientError', (err, socket) => {
  socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(`anthropic-proxy listening on ${LISTEN_HOST}:${LISTEN_PORT} -> upstream ${UPSTREAM}`);
  log(`model map: ${JSON.stringify(MODEL_MAP)} (default ${DEFAULT_MODEL})`);
});

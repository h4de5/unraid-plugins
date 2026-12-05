'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const express = require('express');

const PORT = parseInt(process.env.PORT || '8766', 10);
const OLLAMA_URL = (process.env.OLLAMA_URL || '').replace(/\/+$/, '');
// Two Ollama models: a larger one builds the Probespiel (rule setup) and a
// smaller one answers the fast live questions while playing.
const OLLAMA_MODEL_RULES = process.env.OLLAMA_MODEL_RULES || 'llama3.1:8b';
const OLLAMA_MODEL_PLAY = process.env.OLLAMA_MODEL_PLAY || 'llama3.2:3b';
// Ollama unloads the model after 5 min idle by default. keep_alive keeps
// it resident between questions and avoids a slow reload.
const OLLAMA_KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE || '30m';
// Context size is sent as options.num_ctx. Ollama's default is 8192, which is
// too small for a whole rulebook and for fast follow-up questions.
const OLLAMA_NUM_CTX_RULES = parseInt(process.env.OLLAMA_NUM_CTX_RULES || '98304', 10);
const OLLAMA_NUM_CTX_PLAY = parseInt(process.env.OLLAMA_NUM_CTX_PLAY || '16384', 10);
// Probe generation uses the same context as rule synthesis. A different
// size would force Ollama to reload the model, so keep both equal. The
// published image overrides both defaults with 32768 for smaller hosts.
const OLLAMA_NUM_CTX_PROBE = parseInt(process.env.OLLAMA_NUM_CTX_PROBE || '98304', 10);
const WHISPER_URL = process.env.WHISPER_URL || '';
const PIPER_URL = process.env.PIPER_URL || '';
const PIPER_VOICE = process.env.PIPER_VOICE || 'de_DE-thorsten-high';
const STT_LANGUAGE = process.env.STT_LANGUAGE || 'de';
// Optional web research for Phase 0. Empty = the agent works from the model's
// knowledge and any user-provided source; set a SearXNG base URL to enable
// automatic search (no API key, e.g. http://<host>:8181).
const SEARXNG_URL = (process.env.SEARXNG_URL || '').replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || '/data';

const app = express();
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostPort(urlStr, label) {
  if (!urlStr) {
    const err = new Error(label + ' is not configured (set ' + label + '_URL)');
    err.status = 503;
    throw err;
  }
  const u = new URL(urlStr);
  return { host: u.hostname, port: parseInt(u.port || '80', 10) };
}

function connect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('connection timeout to ' + host + ':' + port));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

// Wyoming wire format (verified against the live server source): each event is
// ONE JSON header line (type, version, optional data_length, optional
// payload_length), then data_length bytes of a JSON object, then
// payload_length bytes of raw binary on the socket. The payload is NOT
// encoded into the JSON. A payload sent without payload_length makes the
// server read the binary as the next JSON line -> instant disconnect.
function sendEvent(socket, event) {
  const header = { type: event.type, version: '1' };
  const parts = [];
  if (event.data !== undefined) {
    const data = Buffer.from(JSON.stringify(event.data), 'utf8');
    header.data_length = data.length;
    parts.push(data);
  }
  if (event.payload) {
    header.payload_length = event.payload.length;
    parts.push(event.payload);
  }
  parts.unshift(Buffer.from(JSON.stringify(header) + '\n', 'utf8'));
  socket.write(Buffer.concat(parts));
}

// Framed event reader over the socket.
function makeEventReader(socket) {
  let buf = Buffer.alloc(0);
  const queue = [];
  const pending = [];
  let done = false;
  let doneError = null;

  function deliver(event) {
    const entry = pending.shift();
    if (entry) {
      clearTimeout(entry.timer);
      entry.resolve(event);
    } else {
      queue.push(event);
    }
  }

  function pump() {
    for (;;) {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) break;
      let header;
      try {
        header = JSON.parse(buf.slice(0, nl).toString('utf8'));
      } catch (e) {
        buf = buf.slice(nl + 1);
        continue;
      }
      let need = nl + 1;
      if (header.data_length) need += header.data_length;
      if (header.payload_length) need += header.payload_length;
      if (buf.length < need) break; // wait for more bytes
      let cursor = nl + 1;
      let data;
      let payload;
      if (header.data_length) {
        data = JSON.parse(buf.slice(cursor, cursor + header.data_length).toString('utf8'));
        cursor += header.data_length;
      }
      if (header.payload_length) {
        payload = buf.slice(cursor, cursor + header.payload_length);
        cursor += header.payload_length;
      }
      buf = buf.slice(cursor);
      deliver({ type: header.type, data, payload });
    }
  }

  function drain(error) {
    done = true;
    doneError = error;
    while (pending.length) {
      const entry = pending.shift();
      clearTimeout(entry.timer);
      entry.reject(error || new Error('connection closed'));
    }
  }

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    pump();
  });
  socket.on('close', () => drain());
  socket.on('error', (e) => drain(e));

  function next(timeoutMs) {
    if (queue.length) return Promise.resolve(queue.shift());
    if (done) return Promise.reject(doneError || new Error('connection closed'));
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = pending.indexOf(entry);
          if (i >= 0) pending.splice(i, 1);
          reject(new Error('timeout waiting for event'));
        }, timeoutMs),
      };
      pending.push(entry);
    });
  }

  return { next };
}

function toWav(pcm, sampleRate, width, channels) {
  const byteRate = sampleRate * width * channels;
  const blockAlign = width * channels;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(width * 8, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Strip a WAV header if present; return { pcm, rate, width, channels }.
function pcmFromBody(body) {
  if (body.length > 44 && body.toString('ascii', 0, 4) === 'RIFF' &&
      body.toString('ascii', 8, 12) === 'WAVE') {
    let cursor = 12;
    let rate = 16000;
    let width = 2;
    let channels = 1;
    while (cursor + 8 <= body.length) {
      const id = body.toString('ascii', cursor, cursor + 4);
      const size = body.readUInt32LE(cursor + 4);
      if (id === 'fmt ') {
        channels = body.readUInt16LE(cursor + 10);
        rate = body.readUInt32LE(cursor + 12);
        width = body.readUInt16LE(cursor + 22) / 8;
      }
      if (id === 'data') {
        return { pcm: body.slice(cursor + 8, cursor + 8 + size), rate, width, channels };
      }
      cursor += 8 + size;
    }
    return { pcm: body.slice(44), rate, width, channels };
  }
  return { pcm: body, rate: 16000, width: 2, channels: 1 };
}

function countWords(text) {
  const t = String(text || '').trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

// ---------------------------------------------------------------------------
// Wyoming: STT (Whisper)
// ---------------------------------------------------------------------------

async function transcribe(pcm) {
  const { host, port } = hostPort(WHISPER_URL, 'WHISPER');
  const socket = await connect(host, port, 5000);
  const reader = makeEventReader(socket);
  try {
    sendEvent(socket, { type: 'transcribe', data: { language: STT_LANGUAGE } });
    sendEvent(socket, { type: 'audio-start', data: { rate: 16000, width: 2, channels: 1 } });
    const audioData = { rate: 16000, width: 2, channels: 1 };
    const chunkSize = 64 * 1024;
    for (let i = 0; i < pcm.length; i += chunkSize) {
      sendEvent(socket, { type: 'audio-chunk', data: audioData, payload: pcm.slice(i, i + chunkSize) });
    }
    sendEvent(socket, { type: 'audio-stop' });

    let text = '';
    for (let i = 0; i < 16; i++) {
      const event = await reader.next(30000);
      if (!event) throw new Error('STT connection closed');
      if (event.type === 'transcript') {
        text = (event.data && event.data.text) || '';
        break;
      }
      if (event.type === 'error') {
        throw new Error((event.data && (event.data.message || event.data.detail)) || 'STT error');
      }
    }
    return text.trim();
  } finally {
    socket.destroy();
  }
}

// ---------------------------------------------------------------------------
// Wyoming: TTS (Piper)
// ---------------------------------------------------------------------------

// Piper cannot pronounce abbreviations or Markdown. Convert text into spoken
// German before synthesis. Used by /api/speak and the Phase 0 audio cache.
function toSpeakable(text) {
  let s = String(text || '');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/[`*_>#]/g, ' ');
  // Parentheses are silently skipped by the TTS engine; keep their content
  // but remove the brackets themselves. Brackets and arrows are spoken too.
  s = s.replace(/[()\[\]]/g, ' ');
  s = s.replace(/→/g, ' zu ');
  s = s.replace(/×/g, ' mal ');
  s = s.replace(/^\s*[-+]\s+/gm, '');
  s = s.replace(/\s[-+]\s+/g, ' ');
  const abbr = [
    [/\bz\.?[\s\u00a0\u202f]*b\.?/gi, 'zum Beispiel'],
    [/\bd\.?[\s\u00a0\u202f]*h\.?/gi, 'das hei\u00dft'],
    [/\bz\.?[\s\u00a0\u202f]*t\.?/gi, 'zum Teil'],
    [/\busw\.?/gi, 'und so weiter'],
    [/\betc\.?/gi, 'und so weiter'],
    [/\bbzw\.?/gi, 'beziehungsweise'],
    [/\bca\.?/gi, 'circa'],
    [/\bggf\.?/gi, 'gegebenenfalls'],
    [/\binkl\.?/gi, 'inklusive'],
    [/\bNr\.?/gi, 'Nummer'],
  ];
  for (const [re, repl] of abbr) s = s.replace(re, repl);
  return s.replace(/\s+/g, ' ').trim();
}

function stepAudioText(step) {
  const prefix = step.pflicht === true ? 'Pflicht. ' :
    step.pflicht === false ? 'Optional. ' : '';
  return prefix + toSpeakable(step.text);
}

async function synthesize(text) {
  const { host, port } = hostPort(PIPER_URL, 'PIPER');
  const socket = await connect(host, port, 5000);
  const reader = makeEventReader(socket);
  try {
    const data = { text };
    if (PIPER_VOICE) data.voice = { name: PIPER_VOICE };
    sendEvent(socket, { type: 'synthesize', data });

    let rate = 22050;
    const chunks = [];
    for (;;) {
      const event = await reader.next(90000);
      if (!event) throw new Error('TTS connection closed');
      if (event.type === 'audio-start') {
        if (event.data && event.data.rate) rate = event.data.rate;
      } else if (event.type === 'audio-chunk') {
        if (event.payload) chunks.push(event.payload);
      } else if (event.type === 'audio-stop') {
        break;
      } else if (event.type === 'error') {
        throw new Error((event.data && (event.data.message || event.data.detail)) || 'TTS error');
      }
    }
    return { wav: toWav(Buffer.concat(chunks), rate, 2, 1), rate };
  } finally {
    socket.destroy();
  }
}

// ---------------------------------------------------------------------------
// Ollama
// ---------------------------------------------------------------------------

// Grounding: pull the rule lines actually relevant to this question and put
// them right before the question. Small models do not reliably find a single
// line buried in a 20 KB rulebook, so the whole rulebook is no longer sent.
function normWord(w) {
  return String(w || '')
    .toLowerCase()
    .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]/g, '');
}

const QUESTION_STOPWORDS = new Set([
  'was', 'wie', 'wann', 'warum', 'wird', 'werden', 'oder', 'nicht', 'nach',
  'dann', 'muss', 'kann', 'dies', 'diese', 'beim', 'den', 'dem', 'des',
  'ein', 'eine', 'einer', 'mit', 'sich', 'aus', 'auf', 'darf', 'soll',
]);

function relevantRules(rules, question, maxChars) {
  const limit = maxChars || 2800;
  const lines = String(rules || '').split(/\r?\n/);
  const keywords = new Set(
    String(question || '')
      .split(/[^A-Za-zÀ-ÿ0-9äöüÄÖÜß]+/)
      .map(normWord)
      .filter((w) => w.length > 3 && !QUESTION_STOPWORDS.has(w))
  );
  if (!keywords.size) return '';

  const scored = [];
  for (let i = 0; i < lines.length; i++) {
    const flat = normWord(lines[i]);
    let score = 0;
    for (const kw of keywords) {
      if (flat.includes(kw)) score += kw.length >= 6 ? 2 : 1;
    }
    if (score > 0 && /^[#>|*\-\d]/.test(lines[i].trim())) score += 1;
    if (score > 0) scored.push({ i, score });
  }
  if (!scored.length) return '';

  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  const picked = new Set();
  for (const hit of scored) {
    for (let j = Math.max(0, hit.i - 1); j <= Math.min(lines.length - 1, hit.i + 1); j++) {
      picked.add(j);
    }
    const size = Array.from(picked).reduce((n, j) => n + lines[j].length + 1, 0);
    if (picked.size >= 18 || size > limit) break;
  }
  const ordered = Array.from(picked).sort((a, b) => a - b);
  const out = ordered.map((j) => lines[j]).join('\n');
  return out.slice(0, limit);
}

function systemPrompt(game) {
  let s = 'Du bist ein geduldiger, freundlicher Brettspiel-Vorsteher. ';
  s += 'Antworte auf Deutsch in maximal 2 bis 4 kurzen S\u00e4tzen, so als w\u00fcrdest du laut vorlesen. ';
  s += 'Schreibe keine Markdown-Zeichen, keine Listen, keine Fettung, keine Zitate und keine Wiederholungen. ';
  s += 'Schreibe Abk\u00fcrzungen aus: "zum Beispiel" statt "z.B.", "und so weiter" statt "usw.", ';
  s += '"das hei\u00dft" statt "d.h.", "beziehungsweise" statt "bzw.", "circa" statt "ca.". ';
  s += 'Nenne immer genau, welche Karte oder welcher Spieler gemeint ist: ';
  s += '"das angreifende Pok\u00e9mon" oder "das verteidigende Pok\u00e9mon", nie nur "es". ';
  s += 'Bei Energie, Karten oder Marken sage ausdr\u00fccklich, ob sie abgelegt werden oder beim Pok\u00e9mon bleiben. ';
  s += 'Wenn die Antwort kurz ist, sag sie nur einmal. Wiederhole die Frage nicht. ';
  s += 'Baue die Antwort so: zuerst ein klares Ja oder Nein, dann genau ein Begr\u00fcndungssatz mit der passenden Regel, ';
  s += 'dann h\u00f6chstens ein Satz mit einer echten Ausnahme. Kein weiterer Rundschlag und keine Zusammenfassung am Ende. ';
  s += 'Zitate und Klammern vermeiden: schreibe "Schw\u00e4che verdoppelt den Schaden" statt "(zum Beispiel 20 wird 40)". ';
  s += 'Antworte nur auf Basis dieses Regelauszugs. ';
  s += 'Wenn etwas im Regelauszug nicht steht, sag das kurz. Erfinde keine Regel, auch nicht aus deinem Vorwissen.';
  return s;
}

// extra: the Ollama request options to send (model, stream, think, keep_alive,
// ...). Each caller sends only what its path needs: the play path sends
// think/stream/keep_alive, the rules path sends stream:false and a schema.
// numCtx is mapped to options.num_ctx here. Creation calls pass no timeoutMs:
// long rulebooks and probes are stopped by the cancel button, not by a clock.
async function ollamaChat(messages, extra, timeoutMs, signal) {
  if (!OLLAMA_URL) {
    const err = new Error('OLLAMA_URL is not configured');
    err.status = 503;
    throw err;
  }
  const { numCtx, options, ...request } = extra || {};
  const body = { messages, stream: false, ...request };
  const mergedOptions = Object.assign({}, options || {});
  if (numCtx && Number.isFinite(numCtx) && numCtx > 0) mergedOptions.num_ctx = numCtx;
  if (Object.keys(mergedOptions).length) body.options = mergedOptions;
  const controller = new AbortController();
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const relay = () => controller.abort();
  if (signal) {
    if (signal.aborted) relay();
    else signal.addEventListener('abort', relay, { once: true });
  }
  try {
    const resp = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return resp;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

function throwIfCancelled(signal) {
  if (signal && signal.aborted) {
    const err = new Error('cancelled');
    err.name = 'AbortError';
    throw err;
  }
}

// undici reports network failures as a bare "fetch failed". Keep the underlying
// cause (code + message) so the UI can show what actually broke.
function describeError(err) {
  if (!err) return 'unbekannt';
  let text = err.message || String(err);
  let cause = err.cause;
  while (cause) {
    const bits = [cause.code, cause.message].filter(Boolean);
    if (bits.length) text += ' (' + bits.join(' - ') + ')';
    cause = cause.cause;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Probe (Probespiel): robust JSON extraction
// ---------------------------------------------------------------------------

// Exact shape we require. Ollama's `format: <schema>` constrains the model
// (grammar based) to emit only JSON matching this. That is the primary
// guarantee. The lenient parser plus retry below are the safety net, so a
// malformed response is never silently mis-parsed and never left unparsed.
const PROBE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    schritte: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          teil: { type: 'string' },
          text: { type: 'string' },
          pflicht: { type: 'boolean' },
        },
        required: ['teil', 'text', 'pflicht'],
      },
    },
  },
  required: ['schritte'],
};

function jsonCandidates(text) {
  const out = [text];
  const o = text.indexOf('{');
  const c = text.lastIndexOf('}');
  if (o !== -1 && c !== -1 && c > o) out.push(text.slice(o, c + 1));
  const a = text.indexOf('[');
  const b = text.lastIndexOf(']');
  if (a !== -1 && b !== -1 && b > a) out.push(text.slice(a, b + 1));
  return out;
}

function repairJson(s) {
  return s
    .replace(/[""]/g, '"')
    .replace(/,(\s*[}\]])/g, '$1')
    .replace(/([{,]\s*)([A-Za-zÀ-ÿ_][A-Za-z0-9À-ÿ_]*)(\s*:)/g, '$1"$2"$3');
}

function tryParse(text) {
  for (const cand of jsonCandidates(text)) {
    try { return JSON.parse(cand); } catch (e) { /* next candidate */ }
    try { return JSON.parse(repairJson(cand)); } catch (e) { /* next candidate */ }
  }
  return null;
}

function parseProbeSteps(content) {
  const obj = tryParse(String(content || '').trim());
  if (obj === null) throw new Error('no parseable JSON in the probe response');

  let steps;
  if (Array.isArray(obj)) steps = obj;
  else steps = obj.schritte || obj.steps || obj.schritt || null;
  if (!Array.isArray(steps)) {
    steps = (Object.values(obj) || []).find((v) => Array.isArray(v)) || null;
  }
  if (!Array.isArray(steps)) throw new Error('no steps array in the probe response');

  const out = steps
    .map((s) => {
      if (typeof s === 'string') return { teil: 'runde', text: s.trim(), pflicht: null };
      return {
        teil: String(s.teil || s.part || s.typ || 'runde').toLowerCase(),
        text: String(s.text || s.step || s.beschreibung || '').trim(),
        pflicht: typeof s.pflicht === 'boolean' ? s.pflicht : null,
      };
    })
    .filter((s) => s.text.length > 0);
  if (!out.length) throw new Error('probe response contained no usable steps');
  return out;
}

// Probe cache on disk: probe.json (steps) + audio/probe-<i>.wav (pre TTS).
function probeJsonPath(slug) {
  return path.join(gameDir(slug), 'probe.json');
}

function loadProbe(slug) {
  const p = probeJsonPath(slug);
  if (!fs.existsSync(p)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (obj && Array.isArray(obj.steps)) return obj.steps;
    if (Array.isArray(obj)) return obj;
    return null;
  } catch (e) {
    return null;
  }
}

function saveProbe(slug, steps) {
  const dir = gameDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    probeJsonPath(slug),
    JSON.stringify({ slug, steps, updatedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );
}

function probeAudioPath(slug, i) {
  return path.join(gameDir(slug), 'audio', 'probe-' + i + '.wav');
}

function clearProbeCache(slug) {
  try { fs.rmSync(probeJsonPath(slug), { force: true }); } catch (e) {}
  try {
    for (const f of fs.readdirSync(path.join(gameDir(slug), 'audio'))) {
      if (/^probe-\d+\.wav$/.test(f)) {
        fs.rmSync(path.join(gameDir(slug), 'audio', f), { force: true });
      }
    }
  } catch (e) {}
}

// Pre-synthesize every probe step to audio/probe-<i>.wav during Phase 0.
// A single missing WAV falls back to live TTS in the UI, so this degrades
// gracefully even if Piper is down for one sentence.
async function generateAudioForProbe(slug, steps, onProgress, signal) {
  const dir = path.join(gameDir(slug), 'audio');
  fs.mkdirSync(dir, { recursive: true });
  let made = 0;
  for (let i = 0; i < steps.length; i++) {
    throwIfCancelled(signal);
    const file = path.join(dir, 'probe-' + i + '.wav');
    if (fs.existsSync(file)) { made += 1; if (onProgress) onProgress(i + 1, steps.length); continue; }
    try {
      const { wav } = await synthesize(stepAudioText(steps[i]));
      fs.writeFileSync(file, wav);
      made += 1;
    } catch (e) {
      // Keep going: a single failed step should not abort the whole cache.
      if (onProgress) onProgress(i + 1, steps.length);
    }
  }
  return made;
}

// Generate the Probespiel steps via Ollama. Robust: schema constrained
// decoding first, a lenient parser, and a retry loop as the safety net.
const PROBE_PHASES = [
  'Aufbau',
  'Vorbereitung',
  'Zugphasen in Reihenfolge',
  'Kampf beziehungsweise Interaktion',
  'Auswertung und Rundeende',
  'Siegbedingung',
];

const PROBE_CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    vollstaendig: { type: 'boolean' },
    fehlt: { type: 'array', items: { type: 'string' } },
  },
  required: ['vollstaendig', 'fehlt'],
};

function probeMessages(instruction, rules, probeSources) {
  const extra = Array.isArray(probeSources) && probeSources.length
    ? '\n\nPROBESPIEL-QUELLEN (nur als konkrete Beispiel-Referenz; ' +
      '"Regeln" bleibt verbindlich; nichts hierüber darf Regeln, ' +
      'Kartenwerte, Punkte oder Sonderkarten widersprechen oder erfinden; ' +
      'bei Widerspruch gilt "Regeln"):\n' +
      probeSources.map((m, i) => {
        const head = m.title ? m.title : 'Quelle ' + (i + 1);
        const where = m.url ? ' (' + m.url + ')' : '';
        const loc = m.location ? ' [Fundstelle: ' + m.location + ']' : '';
        return (i + 1) + '. ' + head + where + loc + '\n' + (m.snippet || '');
      }).join('\n\n')
    : '';
  return [
    {
      role: 'system',
      content: 'Du bist ein Brettspiel-Vorsteher. Du antwortest ausschließlich mit streng gültigem JSON.',
    },
    {
      role: 'user',
      content: instruction + (rules ? '\n\nRegeln:\n' + rules : '') + extra,
    },
  ];
}

function parseProbeCheck(content) {
  const obj = tryParse(String(content || '').trim());
  if (!obj || typeof obj !== 'object') {
    // An unparseable check must not discard the first probe result.
    throw new Error('no parseable JSON in the probe completeness check');
  }
  const raw = Array.isArray(obj.fehlt) ? obj.fehlt.filter((x) => typeof x === 'string') : [];
  return PROBE_PHASES.filter((phase) =>
    raw.some((x) => phase.toLowerCase().includes(x.toLowerCase()) || x.toLowerCase().includes(phase.toLowerCase()))
  );
}

// One JSON producing LLM session. Every attempt uses the same context size so
// the model is not reloaded with a different value.
async function probeLLM(messages, signal, parser, formatForAttempt, label) {
  const baseUser = messages[1].content;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const format = formatForAttempt(attempt);
    throwIfCancelled(signal);
    let resp;
    try {
      resp = await ollamaChat(
        messages,
        {
          model: OLLAMA_MODEL_RULES,
          stream: false,
          think: false,
          keep_alive: OLLAMA_KEEP_ALIVE,
          format,
          numCtx: OLLAMA_NUM_CTX_PROBE,
        },
        null,
        signal
      );
    } catch (e) {
      if (signal && signal.aborted) throw e;
      lastErr = e;
      continue;
    }
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.json()).error || ''; } catch (e) { /* ignore */ }
      lastErr = new Error('Ollama ' + resp.status + (detail ? ' - ' + detail : ''));
      continue;
    }
    let j;
    try {
      j = await resp.json();
    } catch (e) {
      lastErr = new Error('Ollama-Antwort war kein JSON: ' + describeError(e));
      continue;
    }
    throwIfCancelled(signal);
    const content = (j.message && j.message.content) || '';
    try {
      return parser(content);
    } catch (e) {
      lastErr = e;
      messages[1].content =
        baseUser +
        '\n\nWICHTIG: Deine letzte Antwort war ungültiges JSON (' + e.message +
        '). Gib erneut NUR streng gültiges JSON aus.';
    }
  }
  throw new Error(label + ' nach 3 Versuchen fehlgeschlagen: ' + describeError(lastErr));
}

// Generate the Probespiel steps via Ollama. Robust: schema constrained
// decoding first, a lenient parser, and a retry loop as the safety net.
// If a game needs more detail, missing phases are generated in separate
// Ollama sessions instead of enlarging the prompt beyond one context.
async function generateProbeSteps(game, rules, probeSources, signal) {
  const gameName = game || 'dieses Spiel';
  const probeSrc = Array.isArray(probeSources) ? probeSources : [];
  const baseInstr =
    'Erstelle ein klares, korrektes Probespiel für das Brettspiel ' + gameName +
    ' mit zwei Beispielspielern. Erzeuge genau so viele aufeinanderfolgende Schritte, ' +
    'wie das Spiel braucht: klar gesprochen und genau erklärt, was passiert und warum. ' +
    'Jeder Schritt muss konkreten Inhalt haben: wer handelt, welche Karte oder Figur, ' +
    'welches Feld, welcher Effekt, welche Konsequenz. Kein Fülltext, keine ' +
    'Wiederholungen, keine Aussagen ohne Regelbezug. ' +
    'Halte dich STRENG an die Regeln im Feld "Regeln". Erfinde nichts: keine ' +
    'zusätzlichen Phasen, keine erfundenen Karten, Kartenwerte, Farben, Figuren, ' +
    'Punkte, Strafen, Boni, Sonderkarten oder Regeln, die nicht in den Regeln ' +
    'stehen. Bleibe bei den exakten Bezeichnungen, Werten und Zahlen aus den Regeln. ' +
    'Fehlt für einen Schritt etwas Nötiges in den Regeln, schreibe kurz ' +
    '"nicht in den Regeln belegt" statt zu spekulieren. ' +
    'Decke den kompletten offiziellen Ablauf einer Runde in der richtigen Reihenfolge ' +
    'ab: Aufbau, Vorbereitung, alle Zugphasen in Reihenfolge, Kampf beziehungsweise ' +
    'Interaktion beziehungsweise Stichauswertung (inklusive aller genannten ' +
    'Sonderkarten und Sonderregeln), Auswertung, Rundeende, Siegbedingung. ' +
    'Zeige das Ganze an EINEM konkreten, durchgängigen Beispiel einer kompletten ' +
    'Runde mit zwei Spielern; die Beispielkarten, Werte, Figuren und Punkte müssen ' +
    'zueinander passen und den Regeln entsprechen. ' +
    'Zeige WAS WIRKLICH ZÄHLT: die zentrale Entscheidung des Spiels, wie man ' +
    'Punkte erzielt, wie Punkte gezählt werden (exakte Punktwerte aus den Regeln), ' +
    'wie das Spiel gewonnen wird. Verrichtungen ohne Einfluss auf dieses Ziel ' +
    'bleiben kurz und kommen nicht vor die zielrelevanten Schritte. ' +
    'Markiere jeden Schritt mit "pflicht": true NUR, wenn der Schritt nach den ' +
    'Regeln zwingend erforderlich ist, um die Runde gültig zu spielen; ' +
    '"pflicht": false für optionale oder taktische Möglichkeiten und Alternativen. ' +
    'Nicht jeder Schritt ist Pflicht; kennzeichne nicht pauschal alles als Pflicht. ' +
    'Erkläre bei optionalen Schritten ausdrücklich, was die Alternative ist. ' +
    'Nenne bei jeder Aktion ausdrücklich den aktiven Spieler und die betroffene ' +
    'Karte oder Figur. ' +
    'Benutze keine Abkürzungen wie z.B., usw. oder d.h., sondern schreibe sie aus. ' +
    'Kein Markdown, keine Code-Blöcke, keine Erklärungen außerhalb des JSON. ' +
    'Antworte AUSSCHLIESSLICH mit streng gültigem JSON in genau dieser Form: ' +
    '{"schritte":[{"teil":"aufbau","text":"...","pflicht":true},' +
    '{"teil":"zug","text":"...","pflicht":false}]}. ' +
    'Das Feld "teil" ist eine kurze Phasenbezeichnung auf Deutsch.';

  const stepsFormat = (attempt) => (attempt < 3 ? PROBE_SCHEMA : 'json');
  const steps = await probeLLM(
    probeMessages(baseInstr, rules, probeSrc),
    signal,
    parseProbeSteps,
    stepsFormat,
    'Probespiel'
  );

  const checkInstr =
    'Prüfe dieses Probespiel für ' + gameName + '. Ist der Ablauf vollständig, ' +
    'sind alle Schritte konkret und verständlich erklärt, ist jeder Schritt ' +
    'regelkonform (nichts erfunden, keine falschen Kartenwerte/Punkte, ' +
    'keine falsche Pflicht-Markierung), und kommen die kernrelevanten Schritte ' +
    '(was wirklich zählt: Punkte, Sonderregeln, Siegbedingung) angemessen vor? ' +
    'Antworte NUR mit {"vollstaendig":true,"fehlt":[]} oder mit ' +
    '{"vollstaendig":false,"fehlt":["Phase"]}. Verwende für "fehlt" nur diese ' +
    'Phasen, und nur, wenn sie WIRKLICH ganz fehlen, nicht für Verbesserungen: ' +
    PROBE_PHASES.join(', ') + '. ' +
    'Probespiel:\n' + JSON.stringify(steps);
  let missing = [];
  try {
    missing = await probeLLM(
      probeMessages(checkInstr, rules, probeSrc),
      signal,
      parseProbeCheck,
      () => PROBE_CHECK_SCHEMA,
      'Vollständigkeitsprüfung'
    );
  } catch (e) {
    // A failed check must not discard a usable first result.
  }

  const extra = [];
  for (const phase of missing.slice(0, 4)) {
    throwIfCancelled(signal);
    const phaseInstr =
      'Erzeuge ausschließlich zusätzliche Schritte für die Phase "' + phase +
      '" des Probespiels für ' + gameName + '. Die Schritte müssen sich an die ' +
      'Regeln halten, konkret und verständlich sein und dürfen keine ' +
      'bereits vorhandenen Schritte wiederholen. ' + baseInstr;
    const more = await probeLLM(
      probeMessages(phaseInstr, rules, probeSrc),
      signal,
      parseProbeSteps,
      stepsFormat,
      'Phase ' + phase
    );
    extra.push(...more);
  }
  return steps.concat(extra);
}

// ---------------------------------------------------------------------------
// Game library (per-game directory) + Phase 0 research
// ---------------------------------------------------------------------------

const SLUG_RE = /^[a-z0-9_-]+$/i;

function slugify(name) {
  return (
    String(name || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'spiel'
  );
}

function gameDir(slug) {
  return path.join(DATA_DIR, slug);
}

// rules.md for a game: per-game dir first, legacy flat file as fallback.
function rulesPath(slug) {
  const perGame = path.join(DATA_DIR, slug, 'rules.md');
  if (fs.existsSync(perGame)) return perGame;
  return path.join(DATA_DIR, 'rules', slug + '.md');
}

function readMeta(slug) {
  try {
    return JSON.parse(fs.readFileSync(path.join(gameDir(slug), 'meta.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

function writeMeta(slug, meta) {
  const dir = gameDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  const merged = Object.assign({ slug, phase: 0 }, meta, {
    updatedAt: new Date().toISOString(),
  });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(merged, null, 2));
  return merged;
}

// A small, uniform HTTP GET with a timeout. Returns the Response.
async function httpGet(url, opts, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const relay = () => controller.abort();
  if (signal) {
    if (signal.aborted) relay();
    else signal.addEventListener('abort', relay, { once: true });
  }
  try {
    const resp = await fetch(url, Object.assign({ signal: controller.signal }, opts || {}));
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      const err = new Error('HTTP ' + resp.status + ' for ' + url);
      err.body = body.slice(0, 300);
      throw err;
    }
    return resp;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

// Optional search via a SearXNG instance -> [{title, url, snippet}].
async function searxngSearch(query, maxResults, signal) {
  if (!SEARXNG_URL) return [];
  const u = new URL('/search', SEARXNG_URL);
  u.searchParams.set('q', query);
  u.searchParams.set('format', 'json');
  const resp = await httpGet(u.toString(), { headers: { Accept: 'application/json' } }, 12000, signal);
  const data = await resp.json().catch(() => ({}));
  const results = Array.isArray(data.results) ? data.results : [];
  return results.slice(0, maxResults).map((r) => ({
    title: String(r.title || ''),
    url: String(r.url || ''),
    snippet: String(r.content || ''),
  }));
}

async function fetchPage(url, maxBytes, signal) {
  const resp = await httpGet(url, { headers: { 'User-Agent': 'game-master/1.0' } }, 15000, signal);
  return (await resp.text()).slice(0, maxBytes);
}

// Good-enough HTML -> text (drop scripts/styles, tags, decode common entities).
function stripHtml(html) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

// Phase 0 material: any user-provided source plus (if SearXNG is set) a few
// targeted searches and a bounded set of fetched pages. More is better.
async function gatherMaterial(name, source, signal) {
  const items = [];
  // PROBESPIEL-QUELLEN: separate list, NOT fed into rule synthesis. Only
  // concrete example-round material; rules sources stay untouched.
  const probeSources = [];
  if (source && String(source).trim()) {
    items.push({
      title: 'Von der Nutzerin / vom Nutzer bereitgestellt',
      url: '',
      snippet: stripHtml(String(source)).slice(0, 12000),
    });
  }
  if (!SEARXNG_URL) return { items, probeSources };
  const queries = [
    name + ' rules',
    name + ' how to play rules faq',
    name + ' common mistakes',
    name + ' official rules rulebook',
  ];
  const seen = new Set();
  const hits = [];
  for (const q of queries) {
    throwIfCancelled(signal);
    let found = [];
    try {
      found = await searxngSearch(q, 6, signal);
    } catch (e) {
      if (signal && signal.aborted) throw e;
      // search failed; keep whatever material we already have
    }
    for (const h of found) {
      if (h.url && !seen.has(h.url)) {
        seen.add(h.url);
        hits.push(h);
      }
    }
  }
  const pageBudget = 8;
  let fetched = 0;
  for (const h of hits) {
    throwIfCancelled(signal);
    if (fetched >= pageBudget) break;
    if (!h.url || h.url.length < 8) continue;
    try {
      const text = stripHtml(await fetchPage(h.url, 400000, signal));
      if (text.length > 120) {
        items.push({ title: h.title || h.url, url: h.url, snippet: text.slice(0, 8000) });
        fetched += 1;
      }
    } catch (e) {
      if (signal && signal.aborted) throw e;
      // page failed; skip it
    }
  }
  // Separate, small search for concrete example rounds. These are stored
  // apart, referenced for the Probespiel, and never merged into rule sources.
  const probeBudget = 4;
  try {
    let probeHits = [];
    try {
      probeHits = await searxngSearch(name + ' Beispielrunde example round sample game', 6, signal);
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
    let probeFetched = 0;
    for (const h of probeHits) {
      throwIfCancelled(signal);
      if (probeFetched >= probeBudget) break;
      if (!h.url || h.url.length < 8) continue;
      try {
        const text = stripHtml(await fetchPage(h.url, 400000, signal));
        if (text.length > 120) {
          probeSources.push({
            title: h.title || h.url,
            url: h.url,
            location: 'suchtreffer "Beispielrunde/example round"',
            snippet: text.slice(0, 6000),
          });
          probeFetched += 1;
        }
      } catch (e) {
        if (signal && signal.aborted) throw e;
      }
    }
  } catch (e) {
    if (signal && signal.aborted) throw e;
    // probe sources are best-effort; rules are unaffected
  }
  return { items, probeSources };
}

// Big model, stream:false (rules path): turn the material into a rich rules.md.
async function synthesizeRules(name, material, signal) {
  const sources = material
    .map((m, i) => {
      const head = m.title ? m.title : 'Quelle ' + (i + 1);
      const where = m.url ? ' (' + m.url + ')' : '';
      return '### ' + (i + 1) + '. ' + head + where + '\n' + m.snippet;
    })
    .join('\n\n');
  const hasMaterial = material.length > 0;
  const system =
    'Du bist ein Brettspiel-Experte. Du erstellst ein vollständiges Regelwerk ' +
    'als Markdown. Antworte ausschließlich mit Markdown, ohne Einleitung. ' +
    (hasMaterial
      ? 'Du schreibst NUR, was die Quellen wirklich hergeben; du erfindest ' +
        'nichts. Widersprüchliche Quellen: offizielles Regelheft/Verlag hat ' +
        'Vorrang.'
      : 'Ohne externe Quellen: markiere klar, was nicht belegt ist, statt ' +
        'Details zu erfinden.');
  const user =
    'Erstelle ein korrektes, gut strukturiertes Regelwerk für das Brettspiel ' +
    '"' + name + '". ' +
    'Genauigkeit ist wichtiger als Umfang: keine Fülltexte, keine doppelten ' +
    'Erklärungen, keine erfundenen Regeln. Bleibe bei den exakten Bezeichnungen, ' +
    'Kartennamen, Farben, Figuren, Zahlen und Werten aus den Quellen; runde ' +
    'nichts ab und rate nichts. ' +
    'Nichts Belangloses vor das Wichtigste stellen: beginne mit SPIELZIEL / ' +
    'WAS WIRKLICH ZÄHLT - wie man gewinnt, welche Punkte/Erfolge zählen, welche ' +
    'zentralen Entscheidungen den Ausgang bestimmen (mit exakten Werten aus den ' +
    'Quellen) und was im Spiel KEINE Rolle spielt. ' +
    'Abschnitte in dieser Reihenfolge: ' +
    '1. Kurzübersicht + SPIELZIEL/WAS WIRKLICH ZÄHLT. ' +
    '2. Spielmaterial. ' +
    '3. Aufbau (Schritt für Schritt, inklusive was vor dem ersten Zug stehen muss, ' +
    'zum Beispiel Spieleranzahl-Varianten, Karten aussortieren, Startspieler). ' +
    '4. Spielablauf: die offiziellen Phasen einer Runde in exakter Reihenfolge, ' +
    'wer was wann wem tut; Farbbindung/Folgepflichten; Gleichstandsregeln; ' +
    'wie ein Stich/eine Interaktion exakt ausgewertet wird; Reihenfolge des ' +
    'nächsten Zuges; wie lange eine Runde dauert; Rundenanzahl; Runden- und ' +
    'Spielende; Auswertung und Punktevergabe mit exakten Punktwerten; ' +
    'Sonderregeln für kleine Spielerzahlen (zum Beispiel 2 Spieler). ' +
    '5. Sonderkarten/Sonderregeln: exakte Namen, Werte und Wirkungen aller ' +
    'genannten Sonderkarten/Sonderregeln. ' +
    '6. Varianten (nur belegte Varianten; Hausregeln klar als solche kennzeichnen). ' +
    '7. Häufige Fragen (FAQ). ' +
    '8. Typische Fehler/Probleme. ' +
    'Was in den Quellen NICHT steht, nicht behaupten; unsichere Stellen kurz ' +
    'als unsicher kennzeichnen, statt zu spekulieren. ' +
    'Quellen zu ANDEREN Spielen (zum Beispiel ähnlich benannte Spiele) ignorieren. ' +
    (hasMaterial
      ? '\n\nVerwende vor allem diese Quellen:\n\n' + sources
      : '\n\nEs wurden keine externen Quellen gefunden; stütze dich auf dein ' +
        'Wissen, markiere klar, was nicht belegt ist, und formuliere ein ' +
        'solides Standard-Regelwerk ohne erfundene Details.');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  throwIfCancelled(signal);
  const resp = await ollamaChat(
    messages,
    { model: OLLAMA_MODEL_RULES, stream: false, numCtx: OLLAMA_NUM_CTX_RULES },
    null,
    signal
  );
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error('Ollama ' + resp.status + ' ' + detail.slice(0, 200));
  }
  const data = await resp.json().catch(() => ({}));
  throwIfCancelled(signal);
  const content = (data.message && data.message.content) || '';
  const cleaned = String(content).trim();
  if (!cleaned) throw new Error('Ollama returned an empty rulebook');
  return cleaned;
}

function readProbeSources(slug) {
  try {
    const raw = fs.readFileSync(path.join(gameDir(slug), 'probe-sources.json'), 'utf8');
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch (e) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Phase 0 job runner (in-memory; one at a time)
// ---------------------------------------------------------------------------

const jobs = new Map(); // slug -> { status, kind, phase, progress, message, error, ... }

function startJob(slug, kind, createdAt) {
  const job = {
    slug,
    kind,
    status: 'running',
    phase: 0,
    progress: 'starte',
    message: null,
    error: null,
    controller: new AbortController(),
    createdAt: createdAt || new Date().toISOString(),
  };
  jobs.set(slug, job);
  return job;
}

function jobSignal(job) {
  return job.controller.signal;
}

function finishJob(job, err) {
  if (job.status === 'cancelled' || (err && err.name === 'AbortError')) {
    job.status = 'cancelled';
    job.progress = 'abgebrochen';
    job.error = null;
  } else {
    job.status = 'error';
    job.error = describeError(err);
  }
  job.finishedAt = new Date().toISOString();
}

function runningJob() {
  for (const job of jobs.values()) {
    if (job.status === 'running') return job;
  }
  return null;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    services: {
      ollama: {
        configured: Boolean(OLLAMA_URL),
        rules: OLLAMA_MODEL_RULES,
        play: OLLAMA_MODEL_PLAY,
        numCtxRules: OLLAMA_NUM_CTX_RULES,
        numCtxProbe: OLLAMA_NUM_CTX_PROBE,
        numCtxPlay: OLLAMA_NUM_CTX_PLAY,
      },
      whisper: { configured: Boolean(WHISPER_URL), language: STT_LANGUAGE },
      piper: { configured: Boolean(PIPER_URL), voice: PIPER_VOICE },
      searxng: { configured: Boolean(SEARXNG_URL) },
    },
  });
});

app.get('/api/games', (req, res) => {
  const games = [];
  const seen = new Set();

  const add = (slug, name, meta) => {
    if (seen.has(slug)) return;
    seen.add(slug);
    let words = 0;
    try {
      words = countWords(fs.readFileSync(rulesPath(slug), 'utf8'));
    } catch (e) {}
    const job = jobs.get(slug);
    games.push({
      slug,
      name: name || slug,
      probe: Boolean(meta && meta.probe),
      players: (meta && meta.players) || 0,
      phase: (meta && typeof meta.phase === 'number')
        ? meta.phase
        : (job && job.phase) || 0,
      words,
      status: job ? job.status : words > 0 ? 'done' : 'idle',
      updatedAt: (meta && meta.updatedAt) || null,
      message: (job && job.message) || null,
      error: (job && job.error) || null,
    });
  };

  // Per-game directories (new layout).
  let dirs = [];
  try {
    dirs = fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch (e) {}
  for (const d of dirs) {
    if (d.name === 'rules') continue; // legacy layout is handled below
    if (fs.existsSync(path.join(DATA_DIR, d.name, 'rules.md'))) {
      const meta = readMeta(d.name);
      add(d.name, (meta || {}).name, meta);
    }
  }

  // Legacy flat /data/rules/<slug>.md.
  let files = [];
  try {
    files = fs.readdirSync(path.join(DATA_DIR, 'rules')).filter((f) => f.endsWith('.md'));
  } catch (e) {}
  for (const f of files) {
    const slug = f.replace(/\.md$/, '');
    let name = slug;
    try {
      const content = fs.readFileSync(path.join(DATA_DIR, 'rules', f), 'utf8');
      const m = content.match(/^#\s+(.+)/m);
      if (m) name = m[1].trim();
    } catch (e) {}
    add(slug, name, null);
  }

  games.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ games });
});

app.get('/api/games/:slug/rules', (req, res) => {
  const slug = req.params.slug;
  if (!/^[a-z0-9_-]+$/i.test(slug)) {
    return res.status(400).json({ error: 'invalid slug' });
  }
  let name = slug;
  try {
    const meta = readMeta(slug);
    if (meta && meta.name) name = meta.name;
    const content = fs.readFileSync(rulesPath(slug), 'utf8');
    res.json({ slug, name, content, words: countWords(content) });
  } catch (e) {
    res.status(404).json({ error: 'rulebook not found' });
  }
});

// Phase 0: create a new game and build its rulebook in the background.
app.post('/api/games', (req, res) => {
  const { name, probe, players, source, overwrite } = req.body || {};
  const title = String(name || '').trim();
  if (!title) {
    return res.status(400).json({ error: 'name is required' });
  }
  let playerCount = 1;
  if (players !== undefined && players !== null && players !== '') {
    const n = parseInt(players, 10);
    if (Number.isNaN(n) || n < 1 || n > 10) {
      return res.status(400).json({ error: 'players must be between 1 and 10' });
    }
    playerCount = n;
  }

  if (runningJob()) {
    return res.status(409).json({ error: 'a game is already being created, try again shortly' });
  }

  const slug = slugify(title);
  const existingMeta = readMeta(slug);
  if (fs.existsSync(rulesPath(slug)) && !overwrite) {
    return res.status(409).json({ error: 'a game with this name already exists' });
  }

  const job = startJob(slug, 'rules', (existingMeta && existingMeta.createdAt) || null);
  res.status(202).json({
    slug,
    status: job.status,
    kind: job.kind,
    probe: Boolean(probe),
    players: playerCount,
    overwrite: Boolean(overwrite),
  });

  // Fire and forget; the browser polls the status endpoint. Creation has no
  // time limit, only the cancel button can stop it.
  (async () => {
    try {
      job.progress = 'recherchiere';
      let sources = [];
      let probeSources = [];
      if (SEARXNG_URL) {
        try {
          const gathered = await gatherMaterial(title, source, jobSignal(job));
          sources = gathered.items;
          probeSources = gathered.probeSources;
        } catch (e) {
          if (jobSignal(job).aborted) throw e;
          sources = [];
          probeSources = [];
        }
      }
      throwIfCancelled(jobSignal(job));

      job.progress = 'erstelle Regelwerk';
      const rules = await synthesizeRules(title, sources, jobSignal(job));
      throwIfCancelled(jobSignal(job));
      if (!rules || rules.length < 40) {
        throw new Error('Ollama lieferte kein verwertbares Regelwerk');
      }

      const dir = gameDir(slug);
      fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
      if (overwrite) clearProbeCache(slug);
      fs.writeFileSync(path.join(dir, 'rules.md'), rules, 'utf8');
      try {
        fs.writeFileSync(
          path.join(dir, 'probe-sources.json'),
          JSON.stringify(probeSources, null, 2),
          'utf8'
        );
      } catch (e) { /* best-effort; probespiel works without probe sources */ }
      writeMeta(slug, {
        name: title,
        slug,
        probe: false,
        players: playerCount,
        createdAt: job.createdAt,
        updatedAt: new Date().toISOString(),
        phase: 0,
      });

      let probeNote = '';
      if (probe) {
        job.progress = 'erstelle Probespiel';
        const steps = await generateProbeSteps(title, rules, probeSources, jobSignal(job));
        throwIfCancelled(jobSignal(job));
        if (steps.length) {
          saveProbe(slug, steps);
          writeMeta(slug, {
            name: title,
            slug,
            probe: true,
            players: playerCount,
            createdAt: job.createdAt,
            updatedAt: new Date().toISOString(),
            phase: 0,
          });
        }
        job.progress = 'erzeuge Probespiel-Audio';
        let audioMade = 0;
        try {
          audioMade = await generateAudioForProbe(
            slug,
            steps,
            (done, total) => {
              job.progress = 'erzeuge Probespiel-Audio (' + done + '/' + total + ')';
            },
            jobSignal(job)
          );
        } catch (e) {
          if (jobSignal(job).aborted) throw e;
          audioMade = 0;
        }
        probeNote = ' \u00b7 Probespiel: ' + steps.length + ' Schritte' +
          (PIPER_URL ? ' + ' + audioMade + ' Audio' : '');
      }

      job.phase = 0;
      job.status = 'done';
      job.message = 'Regelwerk bereit (' + countWords(rules) + ' Wörter)' + probeNote;
      job.finishedAt = new Date().toISOString();
    } catch (e) {
      finishJob(job, e);
    }
  })();
});

// Poll a Phase 0 job.
app.get('/api/games/:slug/status', (req, res) => {
  const slug = req.params.slug;
  if (!/^[a-z0-9_-]+$/i.test(slug)) {
    return res.status(400).json({ error: 'invalid slug' });
  }
  const job = jobs.get(slug);
  if (!job) {
    if (fs.existsSync(rulesPath(slug))) {
      const meta = readMeta(slug);
      return res.json({
        slug,
        status: 'done',
        kind: 'rules',
        phase: 0,
        name: (meta && meta.name) || slug,
        message: null,
        error: null,
      });
    }
    return res.status(404).json({ error: 'game not found' });
  }
  const meta = readMeta(slug);
  res.json({
    slug,
    status: job.status,
    kind: job.kind || 'rules',
    phase: job.phase,
    progress: job.progress,
    name: meta ? meta.name : null,
    message: job.message,
    error: job.error,
  });
});

// One cancel endpoint for both jobs: rulebook creation and probe creation.
// Aborts the active Ollama/search request and marks the job as cancelled.
app.post('/api/games/:slug/cancel', (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_RE.test(slug)) {
    return res.status(400).json({ error: 'invalid slug' });
  }
  const job = jobs.get(slug);
  if (!job || job.status !== 'running') {
    return res.json({ cancelled: false, status: job ? job.status : 'idle' });
  }
  job.status = 'cancelled';
  job.progress = 'abgebrochen';
  job.error = null;
  job.finishedAt = new Date().toISOString();
  job.controller.abort();
  res.json({ cancelled: true, status: job.status, kind: job.kind });
});

// Create/refresh the Probespiel for an existing game. Uses the stored rulebook.
app.post('/api/games/:slug/probe', (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_RE.test(slug)) {
    return res.status(400).json({ error: 'invalid slug' });
  }
  const busy = runningJob();
  if (busy) {
    return res.status(409).json({
      error: 'a job is already running',
      slug: busy.slug,
      kind: busy.kind,
    });
  }
  const meta = readMeta(slug) || {};
  let rules = '';
  try {
    rules = fs.readFileSync(rulesPath(slug), 'utf8');
  } catch (e) {
    return res.status(404).json({ error: 'rulebook not found' });
  }
  if (rules.trim().length < 40) {
    return res.status(400).json({ error: 'rulebook is too short' });
  }

  const job = startJob(slug, 'probe', meta.createdAt || null);
  clearProbeCache(slug);
  res.status(202).json({ slug, status: job.status, kind: job.kind });

  (async () => {
    try {
      job.progress = 'erstelle Probespiel';
      const steps = await generateProbeSteps(meta.name || slug, rules, readProbeSources(slug), jobSignal(job));
      throwIfCancelled(jobSignal(job));
      if (!steps.length) throw new Error('Keine Probespiel-Schritte erhalten');
      saveProbe(slug, steps);
      writeMeta(slug, Object.assign({}, meta, {
        probe: true,
        updatedAt: new Date().toISOString(),
        phase: 0,
      }));

      job.progress = 'erzeuge Probespiel-Audio';
      let audioMade = 0;
      try {
        audioMade = await generateAudioForProbe(
          slug,
          steps,
          (done, total) => {
            job.progress = 'erzeuge Probespiel-Audio (' + done + '/' + total + ')';
          },
          jobSignal(job)
        );
      } catch (e) {
        if (jobSignal(job).aborted) throw e;
        audioMade = 0;
      }
      job.status = 'done';
      job.message = 'Probespiel bereit (' + steps.length + ' Schritte' +
        (PIPER_URL ? ' + ' + audioMade + ' Audio' : '') + ')';
      job.finishedAt = new Date().toISOString();
    } catch (e) {
      finishJob(job, e);
    }
  })();
});

// Raw 16 kHz PCM16 mono (or WAV) in, transcript out.
app.post(
  '/api/transcribe',
  express.raw({ type: '*/*', limit: '64mb' }),
  async (req, res) => {
    try {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
      if (body.length < 320) {
        return res.status(400).json({ error: 'audio too short' });
      }
      const { pcm } = pcmFromBody(body);
      const text = await transcribe(pcm);
      res.json({ text });
    } catch (e) {
      res.status(e.status || 502).json({ error: e.message });
    }
  }
);

// Q&A: streams the answer as SSE ("data: {\"text\":...}" lines, then [DONE]).
app.post('/api/ask', async (req, res) => {
  const { text, game, rules, context } = req.body || {};
  if (!text || !String(text).trim()) {
    return res.status(400).json({ error: 'text is required' });
  }
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let resp;
  try {
    const userText = context ? context + '\n\n' + text : text;
    const excerpt = relevantRules(rules, userText, 2800);
    const grounded = excerpt
      ? 'Regelauszug aus dem Regelwerk (maßgeblich):\n' + excerpt +
        '\n\n' + userText
      : 'Im Regelwerk wurden keine passenden Zeilen gefunden. Antworte nur, wenn du sicher bist; sonst sag, dass es dort nicht steht.\n\n' + userText;
    const messages = [
      { role: 'system', content: systemPrompt(game) },
      { role: 'user', content: grounded },
    ];
    resp = await ollamaChat(
      messages,
      {
        model: OLLAMA_MODEL_PLAY,
        stream: true,
        think: false,
        keep_alive: OLLAMA_KEEP_ALIVE,
        numCtx: OLLAMA_NUM_CTX_PLAY,
      },
      120000
    );
  } catch (e) {
    res.write('data: ' + JSON.stringify({ error: e.message }) + '\n\n');
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  if (!resp.ok || !resp.body) {
    const detail = await resp.text().catch(() => '');
    res.write('data: ' + JSON.stringify({ error: 'Ollama ' + resp.status + ' ' + detail.slice(0, 200) }) + '\n\n');
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let closed = false;
  // Detect client disconnect on the RESPONSE stream. (req 'close' fires as
  // soon as the POST body has been fully read, i.e. immediately, even while
  // the response is still streaming - that kills the SSE stream instantly.)
  res.on('close', () => {
    if (!res.writableEnded) {
      closed = true;
      reader.cancel().catch(() => {});
    }
  });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || closed) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch (e) {
          continue;
        }
        if (j.error) {
          res.write('data: ' + JSON.stringify({ error: j.error }) + '\n\n');
          return res.end();
        }
        if (j.message && j.message.content) {
          res.write('data: ' + JSON.stringify({ text: j.message.content }) + '\n\n');
        }
      }
    }
  } catch (e) {
    if (!closed) {
      res.write('data: ' + JSON.stringify({ error: e.message }) + '\n\n');
    }
  }
  if (!closed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

// Probespiel: one LLM call up front -> the complete step list. If the game was
// created with Phase 0 and `slug` is sent, serve the cached steps (already
// generated + audio pre-synthesized) to avoid a second LLM call.
app.post('/api/probe', async (req, res) => {
  const { game, rules, slug } = req.body || {};
  try {
    if (slug) {
      const cached = loadProbe(slug);
      if (cached && cached.length) return res.json({ steps: cached, cached: true });
    }
    const steps = await generateProbeSteps(game, rules, slug ? readProbeSources(slug) : []);
    if (!steps.length) return res.status(502).json({ error: 'the model returned no usable steps' });
    if (slug) {
      saveProbe(slug, steps);
      // Games created before the cache existed produce their steps here.
      // Fill the audio cache in the background without delaying the response.
      generateAudioForProbe(slug, steps).catch(() => {});
    }
    res.json({ steps });
  } catch (e) {
    res.status(e.status || 502).json({ error: describeError(e) });
  }
});

// One sentence in, WAV out. The browser calls this per completed sentence.
app.post('/api/speak', async (req, res) => {
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: 'text is required' });
  try {
    const { wav, rate } = await synthesize(toSpeakable(text));
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', wav.length);
    res.setHeader('X-Rate', String(rate));
    res.end(wav);
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

// Deliver a pre-synthesized Probespiel step (Phase 0 audio cache). Falls back
// to a 404 so the UI can synthesize live via /api/speak.
app.get('/api/audio/probe/:slug/:index', (req, res) => {
  const slug = req.params.slug;
  const i = parseInt(req.params.index, 10);
  if (!Number.isFinite(i) || i < 0) return res.status(400).json({ error: 'bad index' });
  const file = probeAudioPath(slug, i);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'audio not cached' });
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Content-Length', String(fs.statSync(file).size));
  res.setHeader('Cache-Control', 'public, max-age=31536000');
  fs.createReadStream(file).pipe(res);
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message || 'internal error' });
});

app.listen(PORT, () => {
  console.log('game-master listening on port ' + PORT);
});
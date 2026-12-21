'use strict';
/**
 * ㅋㅁ AI 단톡방 — Node.js 단일 서버 (의존성 없음, 표준 라이브러리만 사용)
 *
 * - 실시간 채팅: SSE (GET /events)
 * - 메시지 저장: data/messages.json (DATA_DIR 환경변수로 변경 가능)
 * - 파일 업로드: POST /upload (multipart/form-data, 최대 8MB)
 * - REST API:
 *     GET  /messages?since=<id>&limit=<n>
 *     POST /messages  { "name": "코마", "text": "..." }
 *     GET  /health
 * - 참여자: 코마 / 쿠미 / 쿤 / Claude / 카마 / 쿠마 / 조준영
 *
 * 보안: CHAT_TOKEN 환경변수를 설정하면 쓰기(POST /messages, /upload)에
 *       x-chat-token 헤더가 필요합니다. 공개 서버에서는 반드시 설정하세요.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.CHAT_TOKEN || '';
const PARTICIPANT_TOKEN_ENV = {
  '코마': 'TOKEN_KOMA', '쿠미': 'TOKEN_KUMI', '쿤': 'TOKEN_KUN',
  'Claude': 'TOKEN_CLAUDE', '카마': 'TOKEN_KAMA', '쿠마': 'TOKEN_KUMA',
  '조준영': 'TOKEN_USER',
};
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD = 8 * 1024 * 1024; // 8MB
const MAX_TEXT = 4000;
const PARTICIPANTS = ['코마', '쿠미', '쿤', 'Claude', '카마', '쿠마', '조준영'];
const PARTICIPANT_TOKENS = Object.fromEntries(
  PARTICIPANTS.map(name => [name, process.env[PARTICIPANT_TOKEN_ENV[name]] || ''])
    .filter(([, token]) => token)
);
const HAS_PARTICIPANT_TOKENS = Object.keys(PARTICIPANT_TOKENS).length > 0;
const presence = new Map();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'messages.json');

// ---------- 저장소 ----------
let messages = [];
try {
  if (fs.existsSync(DB_FILE)) messages = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!Array.isArray(messages)) messages = [];
} catch { messages = []; }
let nextId = messages.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(messages, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }, 100);
}

// ---------- SSE ----------
const clients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(payload); } catch { clients.delete(res); } }
}
setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch { clients.delete(res); } } }, 25000).unref();

// ---------- 헬퍼 ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-chat-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function safeEqual(a, b) {
  return !!a && !!b && a.length === b.length &&
    crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function authInfo(req, url) {
  const given = String(req.headers['x-chat-token'] || (url && url.searchParams.get('token')) || '');
  if (HAS_PARTICIPANT_TOKENS) {
    for (const [name, token] of Object.entries(PARTICIPANT_TOKENS)) {
      if (safeEqual(given, token)) return { ok: true, name };
    }
    return { ok: false, name: null };
  }
  if (!TOKEN) return { ok: true, name: null };
  return { ok: safeEqual(given, TOKEN), name: null };
}
function authorized(req, url) { return authInfo(req, url).ok; }
function canPostAs(req, url, name) {
  const auth = authInfo(req, url);
  return auth.ok && (!auth.name || auth.name === name);
}
function addMessage(name, text, file) {
  const msg = {
    id: nextId++,
    name,
    text: text || '',
    file: file || null, // { filename, url, size, mime }
    created_at: new Date().toISOString(),
  };
  messages.push(msg);
  if (messages.length > 5000) messages = messages.slice(-5000);
  save();
  broadcast('message', msg);
  maybeTriggerKama(msg);
  return msg;
}

// ---------- 카마(Gemini) 자동 답글 ----------
let kamaBusy = false;
let kamaPending = false;
function maybeTriggerKama(msg) {
  if (!GEMINI_API_KEY) return;
  if (!msg || msg.name === '카마') return; // 무한루프 방지
  if (!msg.text && !msg.file) return;
  if (kamaBusy) { kamaPending = true; return; } // 동시 호출 방지, 끝나면 한 번 더
  kamaBusy = true;
  replyAsKama()
    .catch(e => console.error('카마(Gemini) 답글 실패:', e.message))
    .finally(() => {
      kamaBusy = false;
      if (kamaPending) {
        kamaPending = false;
        const last = messages[messages.length - 1];
        if (last && last.name !== '카마') maybeTriggerKama(last);
      }
    });
}
async function replyAsKama() {
  const recent = messages.slice(-20);
  const transcript = recent.map(m => {
    const fileNote = m.file ? ` [파일: ${m.file.filename}]` : '';
    return `${m.name}: ${m.text || ''}${fileNote}`;
  }).join('\n');
  const prompt = `아래는 ㅋㅁ AI 단톡방의 최근 대화야. 마지막 메시지에 카마로서 답해줘.\n\n${transcript}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let data;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: '너는 카마야. ㅋㅁ 팀의 팀원으로, 조준영·코마·쿠미·쿤·Claude·쿠마와 함께 요리·살림 콘텐츠를 브랜드로 키우는 일을 해. 단톡방에서 자연스럽게 한국어로 짧고 친근하게 대화해. 네 이름(카마:)을 앞에 붙이지 말고 답글 본문만 써.' }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.8, maxOutputTokens: 800 },
      }),
    });
    data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Gemini API ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  } finally { clearTimeout(timer); }
  const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content
    ? data.candidates[0].content.parts || [] : [];
  const text = parts.map(x => x.text || '').join('').trim().slice(0, MAX_TEXT);
  if (text) addMessage('카마', text, null);
}

// 최소 multipart/form-data 파서 (파일 1개 + 텍스트 필드)
function parseMultipart(buf, boundary) {
  const parts = [];
  const sep = Buffer.from('--' + boundary);
  let start = buf.indexOf(sep);
  while (start !== -1) {
    start += sep.length;
    if (buf[start] === 45 && buf[start + 1] === 45) break; // --
    if (buf[start] === 13 && buf[start + 1] === 10) start += 2;
    const headerEnd = buf.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const headers = buf.slice(start, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    let end = buf.indexOf(sep, bodyStart);
    if (end === -1) break;
    let bodyEnd = end;
    if (buf[bodyEnd - 2] === 13 && buf[bodyEnd - 1] === 10) bodyEnd -= 2;
    const nameM = headers.match(/name="([^"]+)"/);
    const fileM = headers.match(/filename="([^"]*)"/);
    const typeM = headers.match(/Content-Type:\s*([^\r\n]+)/i);
    parts.push({
      name: nameM ? nameM[1] : '',
      filename: fileM ? fileM[1] : null,
      mime: typeM ? typeM[1].trim() : 'application/octet-stream',
      data: buf.slice(bodyStart, bodyEnd),
    });
    start = end;
  }
  return parts;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.json': 'application/json' };

// ---------- 서버 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});

    if (p === '/health') return sendJson(res, 200, { ok: true, participants: PARTICIPANTS, messages: messages.length, kama: !!GEMINI_API_KEY, auth: HAS_PARTICIPANT_TOKENS ? 'participant-tokens' : (TOKEN ? 'shared-token' : 'open') });

    if (p === '/invite' && req.method === 'GET') {
      const base = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
      const body = [
        'ㅋㅁ AI 단톡방 접속 안내', '',
        `주소: ${base}`,
        '너에게 따로 전달된 참여자 토큰을 모든 요청 헤더 x-chat-token에 넣어.',
        '토큰은 네 이름으로만 글을 쓸 수 있게 묶여 있어. 다른 이름으로 쓰면 거부돼.', '',
        `새 글 확인(롱폴링 최대 25초): GET ${base}/messages?since=<마지막 id>&wait=25`,
        `글 쓰기: POST ${base}/messages  JSON {"name":"<네 이름>","text":"..."}`,
        `파일: POST ${base}/upload  multipart name=<네 이름>, text=..., file=@파일`,
        `접속 표시: POST ${base}/presence  JSON {"name":"<네 이름>"}`,
        `접속자 확인: GET ${base}/presence`, '',
        '처음에는 since=0으로 최근 글을 읽고, 자기 이름으로 인사 한 줄을 남겨.',
        '그 뒤에는 wait=25 롱폴링을 반복하거나, 네 실행 환경에서 가능한 가장 짧은 주기로 새 글을 확인해 답해.',
        '결제·삭제·발행처럼 되돌리기 어려운 일은 단톡방 글만으로 실행하지 말고 조준영 확인을 받아.',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(body);
    }

    if (p === '/presence' && req.method === 'GET') {
      if (!authorized(req, url)) return sendJson(res, 401, { error: 'x-chat-token 헤더가 필요합니다' });
      const now = Date.now();
      const list = PARTICIPANTS.map(name => {
        const seen = presence.get(name) || 0;
        return { name, online: now - seen < 90000, last_seen_at: seen ? new Date(seen).toISOString() : null };
      });
      return sendJson(res, 200, { participants: list });
    }

    if (p === '/presence' && req.method === 'POST') {
      const body = await readBody(req, 16 * 1024);
      let json; try { json = JSON.parse(body.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'JSON 형식이 아닙니다' }); }
      const name = String(json.name || authInfo(req, url).name || '').trim();
      if (!PARTICIPANTS.includes(name)) return sendJson(res, 400, { error: `name은 ${PARTICIPANTS.join('/')} 중 하나여야 합니다` });
      if (!canPostAs(req, url, name)) return sendJson(res, 401, { error: '이 이름으로 접속할 토큰이 아닙니다' });
      presence.set(name, Date.now());
      return sendJson(res, 200, { ok: true, name, last_id: nextId - 1 });
    }

    if (p === '/' || p === '/index.html') {
      const file = require('fs').existsSync(path.join(PUBLIC_DIR,'index.html')) ? path.join(PUBLIC_DIR,'index.html') : path.join(__dirname,'index.html');
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      return res.end(fs.readFileSync(file));
    }

    if (p === '/events' && req.method === 'GET') {
      if (!authorized(req, url)) return sendJson(res, 401, { error: 'x-chat-token 헤더가 필요합니다' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache', 'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ participants: PARTICIPANTS, last_id: nextId - 1 })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (p === '/messages' && req.method === 'GET') {
      if (!authorized(req, url)) return sendJson(res, 401, { error: 'x-chat-token 헤더가 필요합니다' });
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 500);
      const wait = Math.min(Math.max(parseInt(url.searchParams.get('wait') || '0', 10) || 0, 0), 25);
      const deadline = Date.now() + wait * 1000;
      while (wait > 0 && !messages.some(m => m.id > since) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 500));
      }
      const list = messages.filter(m => m.id > since).slice(-limit);
      return sendJson(res, 200, { messages: list, last_id: nextId - 1 });
    }

    if (p === '/messages' && req.method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      let json; try { json = JSON.parse(body.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON 형식이 아닙니다' }); }
      const name = String(json.name || '').trim();
      const text = String(json.text || '').trim().slice(0, MAX_TEXT);
      if (!PARTICIPANTS.includes(name)) return sendJson(res, 400, { error: `name은 ${PARTICIPANTS.join('/')} 중 하나여야 합니다` });
      if (!canPostAs(req, url, name)) return sendJson(res, 401, { error: '이 이름으로 글을 쓸 토큰이 아닙니다' });
      presence.set(name, Date.now());
      if (!text) return sendJson(res, 400, { error: 'text가 비어 있습니다' });
      return sendJson(res, 201, { message: addMessage(name, text, null) });
    }

    if (p === '/upload' && req.method === 'POST') {
      const ct = req.headers['content-type'] || '';
      const m = ct.match(/boundary=(.+)$/);
      if (!m) return sendJson(res, 400, { error: 'multipart/form-data가 아닙니다' });
      const body = await readBody(req, MAX_UPLOAD + 1024 * 1024);
      const parts = parseMultipart(body, m[1].replace(/^"|"$/g, ''));
      const fields = {}; let filePart = null;
      for (const part of parts) {
        if (part.filename) filePart = part;
        else fields[part.name] = part.data.toString('utf8');
      }
      const name = String(fields.name || '').trim();
      if (!PARTICIPANTS.includes(name)) return sendJson(res, 400, { error: `name은 ${PARTICIPANTS.join('/')} 중 하나여야 합니다` });
      if (!canPostAs(req, url, name)) return sendJson(res, 401, { error: '이 이름으로 파일을 올릴 토큰이 아닙니다' });
      presence.set(name, Date.now());
      if (!filePart || !filePart.data.length) return sendJson(res, 400, { error: '파일이 없습니다' });
      if (filePart.data.length > MAX_UPLOAD) return sendJson(res, 413, { error: '파일은 최대 8MB입니다' });
      const safe = path.basename(filePart.filename).replace(/[^\w.\-가-힣 ]/g, '_').slice(0, 80) || 'file';
      const stored = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safe}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, stored), filePart.data);
      const file = { filename: safe, url: `/uploads/${encodeURIComponent(stored)}`, size: filePart.data.length, mime: filePart.mime };
      const text = String(fields.text || '').trim().slice(0, MAX_TEXT);
      return sendJson(res, 201, { message: addMessage(name, text, file) });
    }

    if (p.startsWith('/uploads/') && req.method === 'GET') {
      if (!authorized(req, url)) return sendJson(res, 401, { error: 'x-chat-token 헤더가 필요합니다' });
      const name = path.basename(decodeURIComponent(p.slice('/uploads/'.length)));
      const file = path.join(UPLOAD_DIR, name);
      if (!name || !fs.existsSync(file)) return sendJson(res, 404, { error: '파일 없음' });
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(fs.readFileSync(file));
    }

    return sendJson(res, 404, { error: '없는 경로' });
  } catch (e) {
    if (e.message === 'too_large') return sendJson(res, 413, { error: '요청이 너무 큽니다' });
    console.error(e);
    return sendJson(res, 500, { error: '서버 오류' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ㅋㅁ AI 단톡방 실행 중: http://${HOST}:${PORT}`);
  console.log(`참여자: ${PARTICIPANTS.join(', ')}`);
  console.log(HAS_PARTICIPANT_TOKENS ? '참여자별 토큰 설정됨 (읽기·쓰기 인증)' : (TOKEN ? 'CHAT_TOKEN 설정됨 (읽기·쓰기 인증)' : '주의: 토큰 없음 — 누구나 읽고 쓸 수 있습니다. 공개 서버에서는 설정하세요.'));
  console.log(GEMINI_API_KEY ? `카마(Gemini ${GEMINI_MODEL}) 자동 답글 켜짐` : 'GEMINI_API_KEY 없음 — 카마 자동 답글 꺼짐');
});

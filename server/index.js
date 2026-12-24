import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { SessionManager, intEnv } from './sessions.js';
import { initAccounts, describeAccounts, accountFor, ownerKey } from './accounts.js';
import { handleDirs } from './dirs.js';
import { handleSettings, userSettings, WORKSPACE_ID } from './settings.js';
import { initAuth, authenticate, handleAuthRoute, sameOrigin, stripBase, bindSocket, htmlHeaders, commonHeaders, sessionAlive, appOrigins, allowFrame } from './auth.js';
import { initCli, handleCliPublic, handleCliAuthorize, handleCliAuthed, flushCli } from './cli.js';
import { initPreview, previewEnabled, previewOrigin, previewInfo, issuePreview, startPreviewServer } from './preview.js';
import { Notifier, handlePush } from './notify.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 7681);
const HOST = process.env.HOST || '127.0.0.1';
// 세션 수·스크롤백: 숫자가 아니거나 범위 밖이면 시작 거부(조용히 기본값으로 바꾸지 않는다).
// 세션 하나가 스크롤백을 꽉 채우면 160칸 기준 약 3.5KB/줄(10000줄 ≈ 35MB)의 서버 메모리를 쓴다.
let MAX_SESSIONS, SCROLLBACK, TALL_ROWS;
let setupError = null; // 필수 설정 누락·잘못된 값 → 설정 안내 모드
try {
  MAX_SESSIONS = intEnv('WEBXTERM_MAX_SESSIONS', 1, 200, 30);
  SCROLLBACK = intEnv('WEBXTERM_SCROLLBACK', 1000, 100000, 10000);
  TALL_ROWS = intEnv('WEBXTERM_TALL_ROWS', 0, 500, 100); // 터미널 높이 하한(0 = 보이는 줄 수 그대로)
  if (initAccounts()) console.log(`[shell] 터미널 셸 계정: ${describeAccounts()}`); // WEBXTERM_SHELL_USER
} catch (e) { setupError = e; }
const MAX_SNAPSHOT_LINES = SCROLLBACK;
// 클라이언트로 보낼 데이터가 이만큼 밀리면(네트워크가 느리거나 멈춘 클라이언트) 연결을 끊는다.
// 터미널 클라이언트는 다시 붙어 snapshot 으로 복구하므로 출력은 잃지 않고, 서버 메모리는 연결당 이 값 근처로 묶인다.
const SLOW_CLIENT_BYTES = 8 * 1024 * 1024;

// 인증 모드 결정. 비루프백 HOST 인데 인증 미설정이면 여기서 예외 → 시작 거부.
if (!setupError) {
  try { initAuth({ host: HOST, local: process.argv.includes('--local') }); initCli(); } catch (e) { setupError = e; }
}
// 웹 미리보기(WEBXTERM_PREVIEW_URL 이 있을 때만). 설정이 잘못되면 다른 설정 오류처럼 시작을 거부한다
if (!setupError) {
  try {
    const terminalPids = (owner) => [...manager.sessions.values()].filter((s) => s.owner === owner && !s.exited).map((s) => s.pty.pid);
    if (initPreview({ appOrigins: appOrigins(), local: process.argv.includes('--local'), selfPorts: [PORT], terminalPids })) allowFrame(previewOrigin());
  } catch (e) { setupError = e; }
}
// 설정 오류면 터미널 기능은 하나도 열지 않고, 콘솔 가이드 + "설정 필요" 페이지(503)만 제공한다.
// (아래 코드는 실행되지 않도록 여기서 멈춘다. /healthz 도 503 이라 배포 스크립트는 실패로 보고 되돌린다)
if (setupError) {
  const { runSetupError } = await import('./setup-error.js');
  runSetupError({ host: HOST, port: PORT, error: setupError });
  await new Promise(() => {});
}

const manager = new SessionManager({ scrollback: SCROLLBACK, maxSessions: MAX_SESSIONS, tallRows: TALL_ROWS });
const notifier = new Notifier(manager);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.map': 'application/json', '.webmanifest': 'application/manifest+json',
};
// 로그인 없이 받을 수 있는 정적 파일: 홈 화면 앱 manifest·아이콘(브라우저가 쿠키 없이 받아 가는 경우가 있다),
// 서비스 워커(로그인이 풀린 동안 로그인 페이지로 돌려보내면 갱신이 실패한다). 민감한 내용 없음
const PUBLIC_FILES = /^\/(sw\.js|manifest\.webmanifest|icons\/[a-z0-9-]+\.png)$/;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...commonHeaders() });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new Error('body too large'); chunks.push(c); }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// ---- 정적 파일 압축 ----
// 텍스트 파일은 Accept-Encoding 에 따라 br/gzip 으로 보낸다. 압축 결과는 (경로, 크기, 수정 시각) 기준으로 메모리에 캐시한다.
// 압축은 zlib 스레드 풀에서 비동기로 하므로 이벤트 루프를 막지 않는다(JS 번들 1MB: br q9 ≈ 50ms, 약 235KB).
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.map', '.webmanifest']);
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const zcache = new Map(); // file → { mtimeMs, size, br?: Promise<Buffer>, gzip?: Promise<Buffer> }

function compressed(file, st, enc) {
  let e = zcache.get(file);
  if (!e || e.mtimeMs !== st.mtimeMs || e.size !== st.size) {
    if (zcache.size > 200) zcache.clear(); // 다시 빌드해 해시 이름이 바뀐 옛 파일이 쌓이지 않게
    e = { mtimeMs: st.mtimeMs, size: st.size };
    zcache.set(file, e);
  }
  if (!e[enc]) {
    e[enc] = fs.promises.readFile(file).then((buf) => (enc === 'br'
      ? brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } })
      : gzip(buf, { level: 9 })));
    e[enc].catch(() => { if (zcache.get(file) === e) delete e[enc]; });
  }
  return e[enc];
}

function pickEncoding(req, ext) {
  if (!COMPRESSIBLE.has(ext)) return null;
  const ae = String(req.headers['accept-encoding'] || '');
  if (/\bbr\b/.test(ae)) return 'br';
  if (/\bgzip\b/.test(ae)) return 'gzip';
  return null;
}

const statOrNull = (f) => fs.promises.stat(f).catch(() => null);

// exact: 없는 파일이면 index.html 로 돌리지 않고 404 (로그인 없이 여는 PUBLIC_FILES 용)
async function serveStatic(req, res, pathname, exact = false) {
  let file = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
  if (file !== DIST && !file.startsWith(DIST + path.sep)) return json(res, 403, { error: 'forbidden' }); // dist2/ 같은 형제 경로 차단
  let st = await statOrNull(file);
  if (exact && (!st || st.isDirectory())) return json(res, 404, { error: 'not found' });
  if (!st || st.isDirectory()) { file = path.join(DIST, 'index.html'); st = await statOrNull(file); }
  if (!st) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('dist/ 가 없습니다. `npm run build` 후 실행하거나 개발 중에는 `npm run dev:web`(vite)을 사용하세요.');
  }
  const ext = path.extname(file);
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  const etag = `W/"${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}"`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...(COMPRESSIBLE.has(ext) ? { Vary: 'Accept-Encoding' } : {}),
    ...(immutable ? {} : { ETag: etag }),
    ...(ext === '.html' ? htmlHeaders() : commonHeaders()),
  };
  // index.html 등 no-cache 파일: 바뀌지 않았으면 304
  if (!immutable && req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  const enc = pickEncoding(req, ext);
  if (enc) {
    let body = null;
    try { body = await compressed(file, st, enc); } catch (e) { console.error('[static] 압축 실패:', e.message); }
    if (body) {
      res.writeHead(200, { ...headers, 'Content-Encoding': enc, 'Content-Length': body.length });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

// 시작 직후 번들을 미리 압축해 두어 첫 요청이 압축을 기다리지 않게 한다
fs.promises.readdir(path.join(DIST, 'assets')).then(async (names) => {
  for (const n of names) {
    const f = path.join(DIST, 'assets', n);
    if (!COMPRESSIBLE.has(path.extname(n)) || n.endsWith('.map')) continue;
    const st = await statOrNull(f);
    if (st) await Promise.all([compressed(f, st, 'br'), compressed(f, st, 'gzip')]).catch(() => {});
  }
}).catch(() => {});

async function api(req, res, pathname, user) {
  const parts = pathname.split('/').filter(Boolean); // ['api','sessions',id?]
  if (parts[1] !== 'sessions') return json(res, 404, { error: 'not found' });
  const id = parts[2];
  if (req.method !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: 'bad origin' });

  const owner = ownerKey(user);
  if (!id && req.method === 'GET') return json(res, 200, manager.list(owner));
  if (!id && req.method === 'POST') {
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad body' });
    // 사용자 설정 '최대 터미널 수'(기본 10)와 서버 상한 중 작은 값
    const limit = Math.min(MAX_SESSIONS, (await userSettings(user)).maxTerminals);
    const full = () => json(res, 429, { error: `터미널은 최대 ${limit}개까지 열 수 있습니다 (설정 > 새 터미널 > 최대 터미널 수)` });
    if (manager.count(owner) >= limit) return full();
    let account;
    try { account = accountFor(user); } catch (e) { console.error('[shell] 셸 계정 준비 실패:', e.message); return json(res, 500, { error: '터미널 계정을 준비하지 못했습니다' }); }
    const int = (v, lo, hi, d) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.trunc(v))) : d);
    const s = await manager.create({
      name: typeof body.name === 'string' ? body.name.slice(0, 80) : undefined,
      workspace: typeof body.workspace === 'string' && WORKSPACE_ID.test(body.workspace) ? body.workspace : '',
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      cols: int(body.cols, 2, 1000, 120), rows: int(body.rows, 2, 500, 30),
      limit,
      account,
    });
    if (!s) return full(); // cwd 확인을 기다리는 사이 다른 요청이 자리를 채운 경우
    return json(res, 201, s.info());
  }
  if (id && req.method === 'PATCH') {
    const body = await readBody(req);
    // name = 이름 변경, workspace = 다른 workspace 로 옮기기('' = 기본)
    const move = typeof body?.workspace === 'string' && (body.workspace === '' || WORKSPACE_ID.test(body.workspace));
    if (typeof body?.name !== 'string' && !move) return json(res, 400, { error: 'bad body' });
    let s;
    if (typeof body.name === 'string') s = manager.rename(id, body.name, owner);
    if (move) s = manager.setWorkspace(id, body.workspace, owner);
    return s ? json(res, 200, s.info()) : json(res, 404, { error: 'no session' });
  }
  if (id && req.method === 'DELETE') {
    return manager.remove(id, owner) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'no session' });
  }
  return json(res, 405, { error: 'method not allowed' });
}

// 웹 미리보기: GET = 켜짐 여부·내가 연 포트 목록, POST {target, port, path} = 진입 URL(60초·1회용 토큰) 발급
async function previewApi(req, res, user) {
  if (req.method === 'GET') {
    if (!previewEnabled()) return json(res, 200, { enabled: false });
    let account; try { account = accountFor(user); } catch { return json(res, 500, { error: '터미널 계정을 준비하지 못했습니다' }); }
    return json(res, 200, await previewInfo(user, account));
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
  if (!sameOrigin(req)) return json(res, 403, { error: 'bad origin' });
  const body = await readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad body' });
  let account; try { account = accountFor(user); } catch { return json(res, 500, { error: '터미널 계정을 준비하지 못했습니다' }); }
  const r = await issuePreview(user, account, body);
  return r.error ? json(res, r.status || 400, { error: r.error }) : json(res, 200, r);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = URL.parse(req.url, 'http://x');
    if (!url) return json(res, 400, { error: 'bad request' });
    const pathname = stripBase(url.pathname);
    if (pathname === '/healthz') return json(res, 200, { ok: true });
    if (await handleAuthRoute(req, res, pathname)) return; // login, auth/*, api/me
    if (await handleCliPublic(req, res, pathname)) return; // cli 안내·패키지, api/cli/token
    if (await handleCliAuthorize(req, res, pathname, url)) return; // cli/authorize (브라우저 승인)
    if ((req.method === 'GET' || req.method === 'HEAD') && PUBLIC_FILES.test(pathname)) return await serveStatic(req, res, pathname, true);
    const user = await authenticate(req, res);
    if (!user) return; // authenticate가 응답(리다이렉트/401)을 처리
    if (pathname === '/api/dirs') {
      let account; try { account = accountFor(user); } catch { return json(res, 500, { error: '터미널 계정을 준비하지 못했습니다' }); }
      if (await handleDirs(req, res, pathname, url.searchParams, json, account)) return;
    }
    if (await handleSettings(req, res, pathname, user, json)) return;
    if (await handlePush(req, res, pathname, user, { json, readBody, sameOrigin })) return;
    if (pathname === '/api/preview') return await previewApi(req, res, user);
    if (pathname.startsWith('/api/cli/') && await handleCliAuthed(req, res, pathname, user)) return;
    if (pathname.startsWith('/api/')) return await api(req, res, pathname, user);
    return await serveStatic(req, res, pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
  }
});

// ---- WebSocket ----
// permessage-deflate: 터미널 출력은 잘 압축된다(원격 접속 대역폭·느린 클라이언트 버퍼 감소).
// 서버→클라이언트 압축 문맥은 메시지마다 버려(serverNoContextTakeover) 연결당 상주 메모리를 줄이고,
// 클라이언트→서버(키 입력, 작은 메시지)는 threshold 아래라 보통 압축되지 않으므로 문맥 유지 여부는 영향이 작아 기본값 그대로 둔다.
const wss = new WebSocketServer({
  noServer: true, maxPayload: 1024 * 1024,
  perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 1 }, serverNoContextTakeover: true },
});

// 보낼 데이터가 SLOW_CLIENT_BYTES 넘게 밀린 연결은 끊는다(터미널·이벤트 WS 공통). 클라이언트는 재연결 후 다시 동기화한다.
function send(ws, msg, limit = SLOW_CLIENT_BYTES) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > limit) { ws.terminate(); return; }
  ws.send(JSON.stringify(msg));
}

// 터미널 WS: 밀리면 끊지 않고 그 클라이언트로의 출력만 잠시 버렸다가, 버퍼가 빠지면 서버가 화면 전체(snapshot, seq 0)를
// 다시 보내 맞춘다(재연결·'연결 끊김' 깜빡임 없음). 그래도 HARD 를 넘으면(보낼 수 없는 상태) 끊는다.
const LAG_HIGH = SLOW_CLIENT_BYTES, LAG_LOW = 1024 * 1024, LAG_HARD = 64 * 1024 * 1024;
const sendTerm = (ws, msg) => send(ws, msg, LAG_HARD);

function attachTerminal(ws, session) {
  // snapshot 진행 중에는 출력을 모아 두었다가 snapshot 뒤에 보낸다 (순서 보장)
  let pending = null;
  let lagging = false, lagTimer = null, lastLines = 300;
  // 서버가 먼저 보내는 동기화 snapshot. 클라이언트는 seq 0 을 '서버 재동기화'로 받아들인다.
  const resync = () => {
    session.flushOutput();
    const mine = pending = [];
    session.snapshot(lastLines, (snap) => {
      sendTerm(ws, { t: 'snap', seq: 0, ...snap });
      if (pending === mine) { pending = null; for (const d of mine) sendTerm(ws, { t: 'out', d }); }
    });
  };
  const client = {
    output(d) {
      if (lagging) return; // 밀린 동안의 출력은 버린다(따라잡으면 snapshot 으로 맞춤)
      if (pending) { pending.push(d); return; }
      if (ws.bufferedAmount > LAG_HIGH) {
        lagging = true;
        lagTimer = setInterval(() => {
          if (ws.readyState !== 1) { clearInterval(lagTimer); return; }
          if (ws.bufferedAmount > LAG_LOW) return;
          clearInterval(lagTimer); lagTimer = null; lagging = false;
          try { resync(); } catch (e) { console.error('[ws] 재동기화 실패:', e.message); }
        }, 100);
        return;
      }
      sendTerm(ws, { t: 'out', d });
    },
    exit(code) { sendTerm(ws, { t: 'exit', code }); },
    size(cols, rows, mine) { sendTerm(ws, { t: 'size', cols, rows, mine }); },
    close() { ws.close(4000, 'session removed'); },
  };
  session.clients.add(client);
  manager.notify('update', session);
  if (session.exited) client.exit(session.exitCode);

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    try { handleTermMessage(m); } catch (e) { console.error('[ws] 메시지 처리 오류:', e.message); }
  });
  function handleTermMessage(m) {
    if (m.t === 'in' && typeof m.d === 'string') session.write(m.d);
    else if (m.t === 'ping') sendTerm(ws, { t: 'pong' }); // 휴대폰이 앱으로 돌아왔을 때 연결이 살아 있는지 확인
    else if (m.t === 'resize') { if (m.exact === true) client.exact = true; session.setWant(client, m.cols, m.rows); }
    else if (m.t === 'claim') { client.active = Date.now(); session.claimSize(client); }
    else if (m.t === 'find' && typeof m.q === 'string' && m.q && m.q.length <= 200) {
      session.find(m.q, m.cs === true, m.before, (r) => sendTerm(ws, { t: 'found', seq: m.seq, ...r }));
    }
    else if (m.t === 'snap') {
      const lines = Math.min(MAX_SNAPSHOT_LINES, Math.max(0, m.lines | 0));
      lastLines = lines;
      if (m.exact === true) client.exact = true; // CLI: 로컬 터미널 창 크기 그대로(넉넉한 높이 없이)
      if (m.cols && m.rows) session.setWant(client, m.cols, m.rows);
      // 세션이 모아 둔(아직 안 보낸) 출력은 pending 을 켜기 전에 먼저 내보낸다.
      // 이 출력은 이미 헤드리스에 들어가 snapshot 에도 포함되므로, snapshot 앞에 가면 클라이언트의 reset 으로 지워질 뿐 중복/누락이 없다.
      session.flushOutput();
      const mine = pending = [];
      session.snapshot(lines, (snap) => {
        sendTerm(ws, { t: 'snap', seq: m.seq, ...snap });
        if (pending === mine) { pending = null; for (const d of mine) sendTerm(ws, { t: 'out', d }); }
      });
    }
  }
  ws.on('close', () => {
    clearInterval(lagTimer);
    session.removeClient(client);
    if (manager.get(session.id)) manager.notify('update', session);
  });
}

function attachEvents(ws, owner) {
  send(ws, { type: 'list', sessions: manager.list(owner) });
  const onChange = (ev) => { if (ev.owner !== owner) return; const { owner: _o, ...msg } = ev; send(ws, msg); };
  manager.on('change', onChange);
  const viewer = notifier.attach(owner);
  ws.on('close', () => { manager.off('change', onChange); viewer.close(); });
  // ping = 살아 있는지 확인(휴대폰이 앱으로 돌아왔을 때), view = 지금 보이는 터미널, ack = 확인한 터미널. 다른 메시지는 받지 않는다.
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m?.t === 'ping') send(ws, { type: 'pong' });
    else if (m?.t === 'view') viewer.view(m);
    else if (m?.t === 'ack') viewer.ack(m);
  });
}

server.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => {});
  const reject = (code, text) => { try { socket.write(`HTTP/1.1 ${code} ${text}\r\n\r\n`); } catch {} socket.destroy(); };
  try { await upgrade(req, socket, head, reject); } catch (e) { console.error(e); reject(400, 'Bad Request'); }
});

async function upgrade(req, socket, head, reject) {
  const url = URL.parse(req.url, 'http://x');
  if (!url) return reject(400, 'Bad Request');
  const pathname = stripBase(url.pathname);
  if (!sameOrigin(req)) return reject(403, 'Forbidden');
  const user = await authenticate(req, null);
  if (!user) return reject(401, 'Unauthorized');

  if (pathname === '/ws/events') {
    return wss.handleUpgrade(req, socket, head, (ws) => { heartbeat(ws); bindSocket(user, ws); attachEvents(ws, ownerKey(user)); });
  }
  if (pathname === '/ws/term') {
    const session = manager.getOwned(url.searchParams.get('id'), ownerKey(user)); // 남의 터미널은 없는 것과 같다
    if (!session) return reject(404, 'Not Found');
    return wss.handleUpgrade(req, socket, head, (ws) => { heartbeat(ws); bindSocket(user, ws); attachTerminal(ws, session); });
  }
  reject(404, 'Not Found');
}

// 출력 활동을 사이드바에 알린다 (세션당 최대 1초에 1번)
setInterval(() => {
  const now = Date.now();
  for (const s of manager.sessions.values()) {
    if (s.lastActivity > (s._notified || 0) && now - s.lastActivity < 1500) {
      s._notified = now;
      manager.emit('change', { type: 'activity', owner: s.owner, id: s.id, at: s.lastActivity });
    }
  }
}, 1000).unref();

// 30초마다 ping 으로 끊긴 연결 정리 (리버스 프록시 유휴 타임아웃 방지 겸)
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 30000).unref();
// handleUpgrade 콜백은 'connection' 이벤트를 내지 않으므로 직접 등록한다
function heartbeat(ws) { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); }

function shutdown() { manager.dispose(); flushCli(); process.exit(0); }
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (process.platform !== 'win32') process.on('SIGHUP', shutdown);

server.on('error', (e) => { console.error(`[server] 시작 실패: ${e.message}`); manager.dispose(); process.exit(1); });
server.listen(PORT, HOST, () => console.log(`webxterm listening on http://${HOST}:${PORT}`));
if (previewEnabled()) startPreviewServer({ sessionAlive });

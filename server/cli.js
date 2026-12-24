// 터미널 CLI 클라이언트(`webxterm` 명령) 지원: 로그인(토큰 발급)·토큰 관리·CLI 패키지 배포.
//
// 로그인 흐름 (루프백 리다이렉트 + PKCE, gcloud/gh 와 같은 방식)
//   1. CLI 가 다른 PC 의 127.0.0.1:<임의 포트> 에 콜백 서버를 띄우고 브라우저로
//      cli/authorize?port&state&challenge&name&platform 을 연다(challenge = base64url(sha256(verifier))).
//   2. 브라우저(쿠키 로그인 상태)에서 '허용'을 누르면(POST, 같은 출처만) 1회용 코드(60초)를 만들어
//      http://127.0.0.1:<포트>/callback?code&state 로 보낸다.
//   3. CLI 가 POST api/cli/token {code, verifier} 로 토큰을 받는다. verifier 가 맞아야 하므로 코드가 새어도 쓸 수 없다.
//   남이 승인 링크를 보내 와서 눌러도, 토큰은 누른 사람 PC 의 127.0.0.1 로만 가므로 링크를 만든 쪽은 받을 수 없다.
//
// 토큰: 'wxt_' + 32바이트 난수. 서버에는 sha256 만 <설정 폴더>/cli-tokens.json(0600)에 저장(서버 재시작 후에도 유지).
//   마지막 사용 후 WEBXTERM_CLI_TOKEN_DAYS(기본 30)일이 지나면 만료, 계속 써도 발급 후 MAX_TOKEN_DAYS(90)일이면 만료
//   (그 사이 GitLab 에서 계정·그룹이 바뀌어도 서버는 알 수 없으므로 주기적으로 다시 로그인하게 한다).
//   웹 설정에서 기기별로 취소할 수 있고, 취소하면 그 토큰으로 연 WebSocket 도 바로 닫는다.
//   쓸 때마다 허용 계정 목록(그룹으로 들어온 계정은 발급 때 확인된 그룹이 아직 허용 목록에 있는지)을 다시 확인한다(auth.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { authenticate, sameOrigin, commonHeaders, redirectToLogin, clientIp } from './auth.js';
import { ownerKey } from './accounts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_DIR = path.join(ROOT, 'cli');
const CODE_TTL_MS = 60_000;
const MAX_PENDING = 100;
const MAX_TOKENS_PER_OWNER = 20;
const MAX_TOKEN_DAYS = 90; // 발급 후 절대 만료(계속 써도 이 기간이 지나면 다시 로그인)

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest();
const hashToken = (t) => sha256(t).toString('hex');
const dataDir = () => path.resolve(process.env.WEBXTERM_DATA_DIR?.trim() || path.join(os.homedir(), '.config', 'webxterm'));
const tokenFile = () => path.join(dataDir(), 'cli-tokens.json');
// 제어 문자 제거 + 길이 제한(기기 이름 등 화면에 보이는 값)
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

let tokenDays = 30;
const tokens = new Map(); // hash -> { id, hash, user, allowedBy, owner, name, platform, createdAt, lastUsedAt, exp }
const pending = new Map(); // code -> { challenge, user, allowedBy, name, platform, exp }
const sockets = new Map(); // token id -> Set<ws>

export function initCli() {
  const v = process.env.WEBXTERM_CLI_TOKEN_DAYS?.trim();
  if (v) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > MAX_TOKEN_DAYS) throw new Error(`WEBXTERM_CLI_TOKEN_DAYS 는 1~${MAX_TOKEN_DAYS} 사이 정수여야 합니다.`);
    tokenDays = n;
  }
  let list = [];
  try { list = JSON.parse(fs.readFileSync(tokenFile(), 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[cli] 토큰 파일을 읽지 못해 비어 있는 상태로 시작합니다:', e.message);
  }
  const now = Date.now();
  for (const r of Array.isArray(list) ? list : []) {
    if (r && typeof r.hash === 'string' && /^[0-9a-f]{64}$/.test(r.hash) && r.exp > now && r.user && r.owner) tokens.set(r.hash, r);
  }
}

// ---- 저장 ----
// 발급·취소·만료처럼 보안 상태가 바뀌면 바로(persistNow), 마지막 사용 시각 갱신은 모아서(persist) 쓴다.
// 서버 종료 때는 flushCli() 로 남은 저장을 마친다(취소 직후 재시작해도 취소한 토큰이 되살아나지 않게).
let saveTimer = null;
function persistNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const dir = dataDir();
  const tmp = path.join(dir, `.cli-tokens.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify([...tokens.values()], null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, tokenFile());
  } catch (e) {
    console.error('[cli] 토큰 저장 실패:', e.message);
    try { fs.unlinkSync(tmp); } catch {}
  }
}
function persist() {
  if (!saveTimer) saveTimer = setTimeout(persistNow, 2000);
}
export function flushCli() { if (saveTimer) persistNow(); }

// 만료 정리(토큰·1회용 코드)
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [h, r] of tokens) if (r.exp <= now) { tokens.delete(h); closeSockets(r.id, 'token expired'); changed = true; }
  for (const [c, p] of pending) if (p.exp <= now) pending.delete(c);
  if (changed) persistNow();
}, 60_000).unref();

// ---- 토큰 확인 (auth.js 의 authenticate 가 부른다) ----
// 맞으면 { id, user, allowedBy, groups }. 사용 시각 갱신은 허용 계정 확인을 통과한 뒤 touchCliToken 으로 한다.
export function verifyCliToken(token) {
  if (typeof token !== 'string' || !/^wxt_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const r = tokens.get(hashToken(token));
  if (!r) return null;
  if (r.exp <= Date.now() || r.createdAt + MAX_TOKEN_DAYS * 86400_000 <= Date.now()) { revoke(r, 'token expired'); return null; }
  return { id: r.id, user: r.user, allowedBy: r.allowedBy, groups: Array.isArray(r.groups) ? r.groups : [] };
}

// 마지막 사용 시각을 갱신하고 만료를 그만큼 늦춘다(발급 후 MAX_TOKEN_DAYS 를 넘지 않게). 저장은 1시간에 한 번만
export function touchCliToken(id) {
  const r = [...tokens.values()].find((t) => t.id === id);
  if (!r) return;
  const now = Date.now();
  const save = now - r.lastUsedAt > 3600_000;
  r.lastUsedAt = now;
  r.exp = Math.min(now + tokenDays * 86400_000, r.createdAt + MAX_TOKEN_DAYS * 86400_000);
  if (save) persist();
}

export function bindTokenSocket(tokenId, ws) {
  let set = sockets.get(tokenId);
  if (!set) sockets.set(tokenId, (set = new Set()));
  set.add(ws);
  ws.on('close', () => { set.delete(ws); if (!set.size && sockets.get(tokenId) === set) sockets.delete(tokenId); });
}
function closeSockets(tokenId, reason) {
  for (const ws of sockets.get(tokenId) || []) { try { ws.close(4401, reason); } catch {} }
  sockets.delete(tokenId);
}

function revoke(r, reason) {
  tokens.delete(r.hash);
  closeSockets(r.id, reason);
  persistNow();
}

// ---- HTTP ----
function send(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...commonHeaders(), ...extra });
  res.end(JSON.stringify(body));
  return true;
}

async function readRaw(req, max = 16 * 1024) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > max) throw new Error('body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

// 로그인 없이 받는 경로: CLI 안내(cli), CLI 패키지(cli/webxterm-cli.tgz), 버전(cli/version.json), 코드 → 토큰 교환(api/cli/token).
// 처리했으면 true.
export async function handleCliPublic(req, res, pathname) {
  if (pathname === '/cli' || pathname === '/cli/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', ...commonHeaders() });
    return res.end([
      'webxterm 터미널 클라이언트 (Windows·Linux, Node.js 22 이상)',
      '',
      '설치:',
      '  npm i -g <이 주소>/webxterm-cli.tgz',
      '업데이트:',
      '  webxterm update                  (0.1.3 부터. 그 전 버전은 설치 명령을 다시 실행)',
      '',
      '사용:',
      '  webxterm login <webxterm 주소>   처음 한 번, 브라우저에서 허용',
      '  webxterm ls                      내 터미널 목록',
      '  webxterm attach [번호|이름]      터미널에 붙기 (빠져나오기: Ctrl+])',
      '  webxterm new [이름]              새 터미널을 만들고 붙기',
      '  짧은 이름 wxt 도 같습니다.',
      '  웹 화면 왼쪽 아래 다운로드 버튼에서 이 서버 주소가 들어간 명령을 복사할 수 있습니다.',
      '',
    ].join('\n'));
  }
  if (pathname === '/cli/version.json') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    // CLI 가 업데이트 알림에, 다운로드 팝업이 버전 표시에 쓴다
    let version = null;
    try { version = JSON.parse(fs.readFileSync(path.join(CLI_DIR, 'package.json'), 'utf8')).version; } catch {}
    return send(res, version ? 200 : 500, version ? { version, package: 'cli/webxterm-cli.tgz' } : { error: 'cli package unavailable' }, { 'Cache-Control': 'no-cache' });
  }
  if (pathname === '/cli/webxterm-cli.tgz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    let pkg;
    try { pkg = cliPackage(); } catch (e) { console.error('[cli] 패키지 만들기 실패:', e.message); return send(res, 500, { error: 'cli package unavailable' }); }
    res.writeHead(200, {
      'Content-Type': 'application/gzip', 'Content-Length': pkg.length, 'Cache-Control': 'no-cache',
      'Content-Disposition': 'attachment; filename="webxterm-cli.tgz"', ...commonHeaders(),
    });
    return res.end(req.method === 'HEAD' ? undefined : pkg);
  }
  if (pathname === '/api/cli/token') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    let body;
    try { body = JSON.parse(await readRaw(req)); } catch { return send(res, 400, { error: 'bad body' }); }
    const code = typeof body?.code === 'string' ? body.code : '';
    const p = pending.get(code);
    if (!p) return send(res, 400, { error: '승인 코드가 없거나 이미 쓰였습니다. 다시 로그인하세요.' });
    pending.delete(code); // 1회용(verifier 가 틀려도 버린다)
    if (p.exp <= Date.now()) return send(res, 400, { error: '승인 코드가 만료되었습니다. 다시 로그인하세요.' });
    const got = sha256(String(body.verifier || ''));
    const want = Buffer.from(p.challenge, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return send(res, 400, { error: '승인 코드 확인에 실패했습니다.' });

    const owner = ownerKey(p.user);
    // 기기가 너무 많으면 가장 오래 안 쓴 것부터 정리
    const mine = [...tokens.values()].filter((r) => r.owner === owner).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (mine.length >= MAX_TOKENS_PER_OWNER) revoke(mine.shift(), 'token limit');
    const token = `wxt_${b64url(randomBytes(32))}`;
    const now = Date.now();
    const r = {
      id: randomUUID(), hash: hashToken(token), user: p.user, allowedBy: p.allowedBy, groups: p.groups, owner,
      name: p.name, platform: p.platform, createdAt: now, lastUsedAt: now, exp: now + tokenDays * 86400_000,
    };
    tokens.set(r.hash, r);
    persistNow();
    console.log(`[cli] 토큰 발급: ${p.user.username} 기기="${r.name}" (${r.platform}, ip=${clientIp(req)})`);
    return send(res, 200, { token, user: { username: p.user.username, name: p.user.name }, days: tokenDays });
  }
  return false;
}

// 로그인이 필요한 경로: 승인 화면(cli/authorize), 기기 목록·취소(api/cli/tokens), CLI 로그아웃(api/cli/logout)
export async function handleCliAuthed(req, res, pathname, user) {
  const m = /^\/api\/cli\/tokens(?:\/([0-9a-f-]{36}))?$/.exec(pathname);
  if (m) {
    const owner = ownerKey(user);
    const id = m[1];
    if (!id && req.method === 'GET') {
      const list = [...tokens.values()].filter((r) => r.owner === owner).sort((a, b) => b.lastUsedAt - a.lastUsedAt)
        .map((r) => ({ id: r.id, name: r.name, platform: r.platform, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, expiresAt: r.exp, current: r.id === user.tokenId }));
      return send(res, 200, { tokens: list, days: tokenDays });
    }
    if (id && req.method === 'DELETE') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const r = [...tokens.values()].find((t) => t.id === id && t.owner === owner);
      if (!r) return send(res, 404, { error: 'no token' });
      revoke(r, 'token revoked');
      console.log(`[cli] 토큰 취소: ${user.username} 기기="${r.name}" (ip=${clientIp(req)})`);
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'method not allowed' });
  }
  if (pathname === '/api/cli/logout') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    const r = user.tokenId && [...tokens.values()].find((t) => t.id === user.tokenId);
    if (r) revoke(r, 'logged out');
    return send(res, 200, { ok: true });
  }
  return false;
}

// ---- 승인 화면 ----
const AUTH_PARAMS = {
  port: (v) => (/^\d{1,5}$/.test(v) && +v >= 1024 && +v <= 65535 ? +v : null),
  state: (v) => (/^[A-Za-z0-9_-]{16,128}$/.test(v) ? v : null),
  challenge: (v) => (/^[A-Za-z0-9_-]{43}$/.test(v) ? v : null),
  name: (v) => clean(v, 60) || '이름 없는 기기',
  platform: (v) => clean(v, 30).replace(/[^\w.-]/g, '') || '?',
};
function readAuthParams(params) {
  const out = {};
  for (const [k, fix] of Object.entries(AUTH_PARAMS)) {
    out[k] = fix(String(params.get(k) ?? ''));
    if (out[k] == null) return null;
  }
  return out;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(res, status, title, inner) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    // 승인 후 이 PC 의 CLI(127.0.0.1)로 보낸다 — form-action 은 리다이렉트 대상에도 적용되므로 루프백을 허용한다
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:*; base-uri 'none'; frame-ancestors 'none'",
    ...commonHeaders(),
    // no-referrer 면 폼 제출의 Origin 이 'null' 이 되어 같은 출처 확인을 못 한다. 다른 출처(127.0.0.1 콜백)로는 여전히 안 보낸다
    'Referrer-Policy': 'same-origin',
  });
  res.end(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · webxterm</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f0f11;color:#e8e8ea;font:15px/1.6 system-ui,sans-serif}main{max-width:420px;padding:28px;border:1px solid #2a2a2e;border-radius:12px;background:#161618}h1{font-size:19px;margin:0 0 12px}dl{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;margin:16px 0;padding:12px;border-radius:8px;background:#0f0f11}dt{color:#9a9aa2}dd{margin:0;word-break:break-all}.warn{color:#f5c26b;font-size:13px}.row{display:flex;gap:10px;margin-top:18px}button{flex:1;padding:10px;border-radius:8px;border:1px solid #3a3a40;background:#222226;color:#e8e8ea;font:inherit;cursor:pointer}button.ok{background:#2f6fde;border-color:#2f6fde;color:#fff}</style></head><body><main>${inner}</main></body></html>`);
  return true;
}

export async function handleCliAuthorize(req, res, pathname, url) {
  if (pathname !== '/cli/authorize') return false;
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
  const user = await authenticate(req, null);
  if (req.method === 'GET') {
    if (!user) return redirectToLogin(req, res, pathname, `cli/authorize${url.search}`); // 로그인 후 이 화면으로 돌아온다
    const p = readAuthParams(url.searchParams);
    if (!p) return page(res, 400, '잘못된 요청', '<h1>잘못된 요청</h1><p>CLI 에서 <code>webxterm login</code> 을 다시 실행하세요.</p>');
    if (user.tokenId) return page(res, 403, '거부', '<h1>브라우저에서 승인하세요</h1>');
    const hidden = Object.entries(p).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('');
    return page(res, 200, '터미널 CLI 로그인 승인', `<h1>터미널 CLI 로그인 승인</h1>
<p>이 기기의 <b>webxterm</b> 명령이 <b>${esc(user.name || user.username)}</b> 계정의 터미널을 쓰려고 합니다.</p>
<dl><dt>기기</dt><dd>${esc(p.name)}</dd><dt>OS</dt><dd>${esc(p.platform)}</dd></dl>
<p class="warn">방금 이 PC 에서 직접 <code>webxterm login</code> 을 실행한 경우에만 허용하세요. 허용하면 이 PC 의 CLI 가 내 셸 전체를 쓸 수 있습니다.</p>
<form method="post" action="authorize">${hidden}<div class="row"><button name="action" value="deny">거부</button><button class="ok" name="action" value="allow" autofocus>허용</button></div></form>`);
  }
  // POST: 브라우저 폼 제출만 받는다(Origin 필수 + 같은 출처, 쿠키 로그인)
  if (!req.headers.origin || !sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
  if (!user || user.tokenId) return send(res, 401, { error: 'unauthorized' });
  let params;
  try { params = new URLSearchParams(await readRaw(req)); } catch { return send(res, 400, { error: 'bad body' }); }
  const p = readAuthParams(params);
  if (!p) return page(res, 400, '잘못된 요청', '<h1>잘못된 요청</h1>');
  const back = new URL(`http://127.0.0.1:${p.port}/callback`);
  back.searchParams.set('state', p.state);
  if (params.get('action') !== 'allow') {
    back.searchParams.set('error', 'denied');
  } else {
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    const code = b64url(randomBytes(32));
    const { id, username, name, avatar_url, local } = user;
    pending.set(code, {
      challenge: p.challenge, user: local ? { local: true, username: 'local', name: 'local' } : { id, username, name, avatar_url },
      allowedBy: user.allowedBy || 'user', groups: Array.isArray(user.groups) ? user.groups : [],
      name: p.name, platform: p.platform, exp: Date.now() + CODE_TTL_MS,
    });
    back.searchParams.set('code', code);
  }
  res.writeHead(303, { Location: back.toString(), 'Cache-Control': 'no-store', ...commonHeaders() });
  res.end();
  return true;
}

// ---- CLI 패키지(npm i -g 로 설치하는 tgz) ----
// cli/ 폴더의 파일을 npm 패키지 형식(package/ 아래 ustar + gzip)으로 묶는다. 파일이 바뀌면 다시 만든다.
let pkgCache = null;
const PKG_FILES = ['package.json', 'webxterm.mjs', 'README.md'];
function cliPackage() {
  const files = PKG_FILES.map((f) => ({ f, st: fs.statSync(path.join(CLI_DIR, f)) }));
  const key = files.map(({ f, st }) => `${f}:${st.size}:${st.mtimeMs}`).join('|');
  if (pkgCache?.key === key) return pkgCache.buf;
  const parts = [];
  for (const { f, st } of files) {
    // Windows 체크아웃(core.autocrlf)에서 CRLF 가 되면 Linux 에서 셔뱅이 'node\r' 로 깨진다 → LF 로 맞춘다
    const data = Buffer.from(fs.readFileSync(path.join(CLI_DIR, f), 'utf8').replace(/\r\n/g, '\n'), 'utf8');
    parts.push(tarHeader(`package/${f}`, data.length, f.endsWith('.mjs') ? 0o755 : 0o644, st.mtimeMs), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const buf = zlib.gzipSync(Buffer.concat(parts), { level: 9 });
  pkgCache = { key, buf };
  return buf;
}
function tarHeader(name, size, mode, mtimeMs) {
  const h = Buffer.alloc(512);
  const put = (s, off, len) => h.write(s, off, len, 'utf8');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12); put(oct(Math.floor(mtimeMs / 1000), 12), 136, 12);
  put('        ', 148, 8); put('0', 156, 1); put('ustar\0', 257, 6); put('00', 263, 2);
  let sum = 0; for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

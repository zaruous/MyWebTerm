// 웹 미리보기: 터미널에서 띄운 개발 서버(npm run dev 등)를 브라우저의 dockview 패널(iframe)로 보여 준다.
// 설계: docs/02.개발/2026-12-08-웹-미리보기-설계.md
//
// - 미리보기는 webxterm 과 **다른 출처**(WEBXTERM_PREVIEW_URL)에서 서빙한다. 같은 출처면 미리보기 페이지의 스크립트가
//   로그인된 세션으로 /ws/term 에 붙어 셸을 쓸 수 있기 때문이다.
// - 경로 방식(/preview/5173/…)은 개발 서버의 절대 경로(/@vite/client 등)가 깨지므로, 출처 루트 전체를 대상 포트로 넘긴다.
// - 흐름: webxterm 이 서명 토큰 발급(60초, 1회) → iframe 이 /__wxp/enter?t= 로 진입 → 쿠키(wxp)로 바꿔 심고 302
//         → 이후 요청·WebSocket(HMR)은 쿠키의 대상으로 그대로 전달.
// - 대상: container = 127.0.0.1:<포트>(그 포트의 LISTEN 소켓 uid 가 주인 셸 계정과 같을 때만)
//         host      = WEBXTERM_PREVIEW_HOST_ADDR(기본 host.docker.internal):<포트>(허용 사용자·포트 범위만, 기본 꺼짐)
// 외부 의존성 없이 node:http·node:net 으로만 프록시한다.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const env = process.env;
// 미리보기 쿠키 이름: https 면 __Host- 접두사(같은 사이트의 다른 호스트가 Domain 쿠키로 덮지 못하게)
const cookieName = () => (cfg?.secure ? '__Host-wxp' : 'wxp');
const TOKEN_MS = 60_000;
const COOKIE_S = 12 * 3600;
const RESERVED = '/__wxp/';
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate']);

let cfg = null;
const usedNonces = new Map(); // 토큰 1회 사용: nonce -> 만료 시각

// "3000-3999,5173" → [[3000,3999],[5173,5173]]
export function parsePorts(v) {
  const out = [];
  for (const part of String(v || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part);
    if (!m) throw new Error(`WEBXTERM_PREVIEW_HOST_PORTS 형식이 올바르지 않습니다: ${part} (예: 3000-3999,5173)`);
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    if (a < 1 || b > 65535 || a > b) throw new Error(`WEBXTERM_PREVIEW_HOST_PORTS 범위가 올바르지 않습니다: ${part}`);
    out.push([a, b]);
  }
  return out;
}
const inRanges = (ranges, p) => ranges.some(([a, b]) => p >= a && p <= b);
const validPort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

/**
 * 설정 읽기. WEBXTERM_PREVIEW_URL 이 없으면 기능 꺼짐(null).
 * appOrigins: webxterm 화면의 출처 목록(미리보기를 iframe 으로 넣을 수 있는 부모). null 이면 로컬 모드(루프백 아무 포트).
 */
export function initPreview({ appOrigins, local, selfPorts, terminalPids }) {
  const raw = env.WEBXTERM_PREVIEW_URL?.trim();
  if (!raw) { cfg = null; return null; }
  let u;
  try { u = new URL(raw); } catch { throw new Error(`WEBXTERM_PREVIEW_URL 이 올바른 URL 이 아닙니다: ${raw}`); }
  if (!/^https?:$/.test(u.protocol) || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    throw new Error('WEBXTERM_PREVIEW_URL 은 http(s)://호스트[:포트] 형태(하위 경로 없음)여야 합니다.');
  }
  // 같은 출처면 보안 경계가 사라진다 → 시작 거부
  // 로컬 모드(공개 주소 없음)는 루프백 주소의 포트로 비교한다
  const loop = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(u.hostname);
  const uPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if ((appOrigins || []).includes(u.origin) || (!appOrigins && loop && (selfPorts || []).includes(uPort))) {
    throw new Error('WEBXTERM_PREVIEW_URL 은 webxterm 과 다른 출처(호스트)여야 합니다.');
  }
  const port = Number(env.WEBXTERM_PREVIEW_PORT || 7682);
  if (!validPort(port)) throw new Error('WEBXTERM_PREVIEW_PORT 는 1~65535 사이 숫자여야 합니다.');
  const hostRanges = parsePorts(env.WEBXTERM_PREVIEW_HOST_PORTS);
  const hostUsers = String(env.WEBXTERM_PREVIEW_HOST_USERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  cfg = {
    origin: u.origin,
    secure: u.protocol === 'https:',
    port,
    bind: env.WEBXTERM_PREVIEW_HOST?.trim() || env.HOST || '127.0.0.1',
    hostAddr: env.WEBXTERM_PREVIEW_HOST_ADDR?.trim() || 'host.docker.internal',
    hostRanges,
    hostUsers,
    appOrigins: appOrigins || null,
    local: !!local,
    selfPorts: new Set([...(selfPorts || []), port]),
    terminalPids, // (ownerKey) => 그 주인의 터미널 셸 pid 목록 (Windows 로컬 개발에서 포트 주인 판단용)
    key: randomBytes(32), // 재시작하면 토큰·쿠키 무효 → 패널이 다시 발급받는다
  };
  console.log(`[preview] 웹 미리보기 사용: ${cfg.origin} (리스너 ${cfg.bind}:${cfg.port})`
    + (hostRanges.length ? ` / 호스트 대상 ${cfg.hostAddr} 포트 ${env.WEBXTERM_PREVIEW_HOST_PORTS} 사용자 ${hostUsers.join(',') || '(없음)'}` : ' / 호스트 대상 꺼짐'));
  return cfg;
}
export const previewEnabled = () => !!cfg;
export const previewOrigin = () => cfg?.origin || null;

// ---- 서명 ----
const mac = (v) => createHmac('sha256', cfg.key).update(v).digest('base64url');
function seal(obj) { const v = Buffer.from(JSON.stringify(obj)).toString('base64url'); return `${v}.${mac(v)}`; }
function open(s) {
  if (typeof s !== 'string' || s.length > 2048) return null;
  const i = s.lastIndexOf('.');
  if (i <= 0) return null;
  const v = s.slice(0, i), a = Buffer.from(s.slice(i + 1)), b = Buffer.from(mac(v));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(v, 'base64url').toString('utf8')); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
setInterval(() => { const now = Date.now(); for (const [k, e] of usedNonces) if (e < now) usedNonces.delete(k); }, 60_000).unref();

// ---- 열린 포트(LISTEN) 찾기 ----
// Linux: /proc/net/tcp·tcp6 에서 state 0A(LISTEN) 이고 uid 가 같은 줄. 로컬 주소가 루프백이거나 전체(0.0.0.0, ::)인 것만.
export function parseProcNet(text, v6) {
  const out = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== '0A') continue;
    const [addr, portHex] = f[1].split(':');
    const uid = Number(f[7]);
    // host: 프록시가 접속할 주소. ::1 에만 열린 서버(Node 의 'localhost' 가 IPv6 로 풀린 경우)는 ::1 로 붙는다
    let host = null;
    if (!v6) { if (addr === '00000000' || addr.endsWith('7F')) host = '127.0.0.1'; } // 0.0.0.0, 127.x.x.x(리틀 엔디언이라 마지막 바이트가 127)
    else if (/^0{32}$/.test(addr) || /^0000000000000000FFFF0000(00000000|[0-9A-F]{6}7F)$/.test(addr)) host = '127.0.0.1'; // ::, ::ffff:0.0.0.0, ::ffff:127.x
    else if (addr === '00000000000000000000000001000000') host = '::1';
    if (host) out.push({ port: parseInt(portHex, 16), uid, host });
  }
  return out;
}
const portCache = { at: 0, list: null, pending: null };
async function listening() {
  if (portCache.list && Date.now() - portCache.at < 1500) return portCache.list;
  portCache.pending ??= (async () => {
    let list = [];
    if (process.platform === 'linux') {
      for (const [f, v6] of [['/proc/net/tcp', false], ['/proc/net/tcp6', true]]) {
        try { list.push(...parseProcNet(await fs.promises.readFile(f, 'utf8'), v6)); } catch {}
      }
    } else if (process.platform === 'win32') {
      list = await new Promise((resolve) => {
        execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 3000 }, (e1, out4) => {
          execFile('netstat', ['-ano', '-p', 'TCPv6'], { windowsHide: true, timeout: 3000 }, (e2, out6) => {
            const r = [];
            for (const l of `${out4 || ''}\n${out6 || ''}`.split(/\r?\n/)) {
              const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(l);
              if (m && /^(127\.|0\.0\.0\.0$|\[::\]$)/.test(m[1])) r.push({ port: Number(m[2]), uid: null, pid: Number(m[3]), host: '127.0.0.1' });
              else if (m && m[1] === '[::1]') r.push({ port: Number(m[2]), uid: null, pid: Number(m[3]), host: '::1' });
            }
            resolve(r);
          });
        });
      });
    }
    // 같은 포트·uid 는 하나로(IPv4 로 닿는 쪽 우선)
    const by = new Map();
    for (const x of list) { const k = `${x.port}:${x.uid}`; if (!by.has(k) || x.host === '127.0.0.1') by.set(k, x); }
    portCache.list = [...by.values()];
    portCache.at = Date.now();
    portCache.pending = null;
    return portCache.list;
  })();
  return portCache.pending;
}
// Windows(로컬 개발): uid 가 없으므로 '내 터미널(PTY)에서 시작한 프로세스'가 연 포트만 고른다
const treeCache = { at: 0, parent: null, pending: null };
async function parentMap() {
  if (treeCache.parent && Date.now() - treeCache.at < 1500) return treeCache.parent;
  treeCache.pending ??= new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'],
    { windowsHide: true, timeout: 5000 }, (e, out) => {
      const m = new Map();
      for (const l of String(out || '').split(/\r?\n/)) { const [a, b] = l.trim().split(/\s+/).map(Number); if (a) m.set(a, b); }
      treeCache.parent = m; treeCache.at = Date.now(); treeCache.pending = null;
      resolve(m);
    });
  });
  return treeCache.pending;
}
async function underTerminals(pid, roots) {
  if (!roots.size) return false;
  const parent = await parentMap();
  for (let p = pid, n = 0; p && n < 64; p = parent.get(p), n++) if (roots.has(p)) return true;
  return false;
}

// 이 계정이 연 포트 목록. 분리 계정(term_<id>)은 uid 로 고르고, 서버와 같은 계정이면 서버 uid 로 고른다.
// /proc 가 없는 OS(Windows 로컬 개발)는 로컬 모드에서만 루프백 포트 전부를 허용한다.
async function ownedPorts(account) {
  const all = await listening();
  let uid = null;
  if (account?.separated) uid = account.uid;
  else if (typeof process.getuid === 'function') uid = process.getuid();
  const roots = new Set(cfg.terminalPids?.(account?.key) || []);
  const mine = new Map();
  for (const x of all) {
    if (cfg.selfPorts.has(x.port)) continue;
    if (x.uid == null ? !(cfg.local && await underTerminals(x.pid, roots)) : x.uid !== uid) continue;
    if (!mine.has(x.port) || x.host === '127.0.0.1') mine.set(x.port, x.host);
  }
  return mine; // port -> 접속 주소
}
const hostAllowedFor = (user) => cfg.hostRanges.length > 0
  && (cfg.local || cfg.hostUsers.includes(String(user?.username || '').toLowerCase()) || cfg.hostUsers.includes(`id:${user?.id}`));

/** 화면용 정보: { enabled, ports:[{target, port}], host:{ enabled, ports } } */
export async function previewInfo(user, account) {
  if (!cfg) return { enabled: false };
  const host = hostAllowedFor(user);
  return {
    enabled: true,
    ports: [...(await ownedPorts(account)).keys()].sort((a, b) => a - b).map((port) => ({ target: 'container', port })),
    host: { enabled: host, ports: host ? env.WEBXTERM_PREVIEW_HOST_PORTS : null },
  };
}

// 대상 허용 확인. target 'auto' 는 컨테이너에 그 포트가 있으면 컨테이너, 아니면 호스트(허용된 경우)
async function resolveTarget(user, account, target, port) {
  if (!validPort(port) || cfg.selfPorts.has(port)) return { error: '열 수 없는 포트입니다', status: 400 };
  const owned = (await ownedPorts(account)).has(port);
  if ((target === 'container' || target === 'auto') && owned) return { target: 'container' };
  if ((target === 'host' || target === 'auto') && hostAllowedFor(user) && inRanges(cfg.hostRanges, port)) return { target: 'host' };
  if (target === 'host') return { error: '호스트(PC) 포트는 허용 목록에 있는 것만 열 수 있습니다', status: 403 };
  return { error: `포트 ${port} 에서 실행 중인 내 개발 서버가 없습니다`, status: 404 };
}

/** POST /api/preview → { url, target, port } 또는 { error, status } */
export async function issuePreview(user, account, body) {
  if (!cfg) return { error: '웹 미리보기가 꺼져 있습니다', status: 404 };
  const port = Number(body?.port);
  const want = ['container', 'host', 'auto'].includes(body?.target) ? body.target : 'auto';
  let p = typeof body?.path === 'string' && body.path.startsWith('/') && !body.path.startsWith('//') ? body.path.slice(0, 2000) : '/';
  if (p.startsWith(RESERVED)) p = '/';
  const r = await resolveTarget(user, account, want, port);
  if (r.error) return r;
  const tok = seal({
    k: 'enter', n: randomBytes(9).toString('base64url'), exp: Date.now() + TOKEN_MS,
    s: user?.sid || null, t: r.target, p: port, u: r.target === 'container' ? (account?.separated ? account.uid : null) : null,
    o: account?.key || null, sep: !!account?.separated, path: p,
  });
  return { url: `${cfg.origin}${RESERVED}enter?t=${encodeURIComponent(tok)}`, target: r.target, port };
}

// ---- 미리보기 리스너 ----
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function stripCookies(header) {
  const keep = String(header || '').split(';').map((s) => s.trim()).filter((s) => s && !/^(?:__Host-)?(?:wxp|webxterm_sid|webxterm_oauth)=/.test(s));
  return keep.length ? keep.join('; ') : null;
}
function frameAncestors() {
  return cfg.appOrigins?.length ? cfg.appOrigins.join(' ') : "'self' http://127.0.0.1:* http://localhost:*";
}
function pageHeaders(extra) {
  return {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${frameAncestors()}`,
    ...extra,
  };
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function sendPage(res, status, title, body) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, pageHeaders());
  res.end(`<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<body style="margin:0;font:14px/1.6 system-ui,'Malgun Gothic',sans-serif;background:#0e0e10;color:#e8e8ea;display:grid;place-items:center;height:100vh">
<div style="max-width:460px;padding:24px;text-align:center"><div style="font-size:17px;font-weight:600;margin-bottom:8px">${esc(title)}</div>
<div style="color:#8b8b93">${esc(body)}</div></div>`);
}

// 쿠키 확인: 서명·만료·로그인 세션 살아 있음·(컨테이너면) 포트 주인. 통과하면 { host, port }
async function authorize(req, sessionAlive) {
  const c = open(cookies(req)[cookieName()]);
  if (!c || c.k !== 'cookie' || !(c.exp > Date.now())) return { status: 401 };
  if (c.s && !sessionAlive(c.s)) return { status: 401 };
  if (c.t === 'container') {
    const account = { key: c.o, separated: !!c.sep, uid: c.u };
    const host = (await ownedPorts(account)).get(c.p);
    if (!host) return { status: 403, port: c.p };
    return { host, port: c.p };
  }
  if (c.t === 'host' && inRanges(cfg.hostRanges, c.p)) return { host: cfg.hostAddr, port: c.p };
  return { status: 403, port: c.p };
}

// 개발 서버로 보낼 헤더: hop-by-hop 제거, Host·Origin·Referer 를 localhost:<포트> 로, webxterm·미리보기 쿠키 제거
function upstreamHeaders(req, port, keepUpgrade) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP.has(k) && !(keepUpgrade && (k === 'connection' || k === 'upgrade'))) continue;
    if (k.startsWith('x-forwarded-') || k === 'forwarded' || k === 'x-real-ip') continue;
    h[k] = v;
  }
  const local = `localhost:${port}`;
  h.host = local;
  if (h.origin) h.origin = `http://${local}`;
  if (h.referer) { try { const r = new URL(h.referer); h.referer = `http://${local}${r.pathname}${r.search}`; } catch { delete h.referer; } }
  const ck = stripCookies(h.cookie);
  if (ck) h.cookie = ck; else delete h.cookie;
  return h;
}
// 개발 서버 응답 헤더: iframe 을 막는 헤더 제거, localhost 로 가는 리다이렉트는 같은 출처 경로로
function downstreamHeaders(headers, port) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP.has(k) || k === 'x-frame-options') continue;
    if (k === 'content-security-policy') {
      const kept = String(v).split(';').map((s) => s.trim()).filter((s) => s && !/^frame-ancestors\b/i.test(s)).join('; ');
      if (kept) h[k] = kept;
      continue;
    }
    if (k === 'location') {
      try {
        const u = new URL(v, `http://localhost:${port}`);
        h[k] = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) && Number(u.port || 80) === port ? `${u.pathname}${u.search}${u.hash}` : v;
      } catch { h[k] = v; }
      continue;
    }
    h[k] = v;
  }
  // CSP 는 헤더가 여러 개면 모두 적용된다 → frame-ancestors 만 담은 정책을 따로 붙인다
  const csp = `frame-ancestors ${frameAncestors()}`;
  h['content-security-policy'] = h['content-security-policy'] ? [h['content-security-policy'], csp] : csp;
  return h;
}

function enter(req, res, url) {
  const t = open(url.searchParams.get('t'));
  if (!t || t.k !== 'enter' || !(t.exp > Date.now()) || usedNonces.has(t.n)) {
    return sendPage(res, 401, '미리보기 링크가 만료되었습니다', 'webxterm 의 미리보기 패널에서 새로고침(⟳)을 누르면 다시 열립니다.');
  }
  usedNonces.set(t.n, t.exp);
  const c = seal({ k: 'cookie', exp: Date.now() + COOKIE_S * 1000, s: t.s, t: t.t, p: t.p, u: t.u, sep: t.sep, o: t.o });
  // iframe(다른 출처) 안에서 쓰는 쿠키: https 면 SameSite=None + Partitioned(CHIPS), http(로컬 개발)면 Lax(같은 사이트 루프백)
  const attrs = cfg.secure ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
  res.writeHead(302, pageHeaders({
    'Set-Cookie': `${cookieName()}=${c}; Path=/; HttpOnly; ${attrs}; Max-Age=${COOKIE_S}`,
    Location: t.path || '/',
  }));
  res.end();
}

function proxyHttp(req, res, dest) {
  const up = http.request({ host: dest.host, port: dest.port, method: req.method, path: req.url, headers: upstreamHeaders(req, dest.port, false) });
  up.setTimeout(120_000, () => up.destroy(new Error('timeout')));
  up.on('response', (r) => {
    res.writeHead(r.statusCode || 502, downstreamHeaders(r.headers, dest.port));
    r.pipe(res);
    r.on('error', () => res.destroy());
  });
  up.on('error', () => sendPage(res, 502, `개발 서버(:${dest.port})에 연결하지 못했습니다`, '개발 서버가 꺼졌거나 아직 시작 중입니다. 서버를 띄운 뒤 새로고침(⟳)을 누르세요.'));
  req.pipe(up);
  req.on('aborted', () => up.destroy());
}

function proxyUpgrade(req, socket, head, dest) {
  const up = net.connect(dest.port, dest.host);
  const kill = () => { socket.destroy(); up.destroy(); };
  up.setTimeout(10_000, () => { if (up.connecting) kill(); });
  up.on('error', kill);
  socket.on('error', kill);
  up.on('connect', () => {
    up.setTimeout(0);
    const headers = upstreamHeaders(req, dest.port, true);
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(headers)) for (const one of [].concat(v)) raw += `${k}: ${String(one).replace(/[\r\n]/g, '')}\r\n`;
    up.write(`${raw}\r\n`);
    if (head?.length) up.write(head);
    up.pipe(socket).pipe(up);
  });
  up.on('close', () => socket.destroy());
  socket.on('close', () => up.destroy());
}

/** 미리보기 리스너 시작. sessionAlive(sid): webxterm 로그인 세션이 살아 있는지 */
export function startPreviewServer({ sessionAlive }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = URL.parse(req.url, 'http://x');
      if (!url) return sendPage(res, 400, '잘못된 요청', '');
      if (url.pathname === `${RESERVED}enter`) return enter(req, res, url);
      if (url.pathname.startsWith(RESERVED)) return sendPage(res, 404, '없는 경로', '');
      const a = await authorize(req, sessionAlive);
      if (a.status === 401) return sendPage(res, 401, '미리보기 권한이 없습니다', 'webxterm 의 미리보기 패널에서 다시 열어 주세요(로그아웃했거나 서버가 다시 시작됨).');
      if (a.status) return sendPage(res, 403, `포트 ${a.port ?? ''} 를 열 수 없습니다`, '내 터미널에서 띄운 개발 서버가 아니거나 허용 목록 밖의 포트입니다.');
      proxyHttp(req, res, a);
    } catch (e) {
      console.error('[preview]', e);
      if (!res.headersSent) sendPage(res, 500, '미리보기 오류', String(e.message || e)); else res.destroy();
    }
  });
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    const reject = (code, text) => { try { socket.write(`HTTP/1.1 ${code} ${text}\r\n\r\n`); } catch {} socket.destroy(); };
    try {
      const url = URL.parse(req.url, 'http://x');
      if (!url || url.pathname.startsWith(RESERVED)) return reject(404, 'Not Found');
      const a = await authorize(req, sessionAlive);
      if (a.status) return reject(a.status, a.status === 401 ? 'Unauthorized' : 'Forbidden');
      proxyUpgrade(req, socket, head, a);
    } catch (e) { console.error('[preview]', e); reject(400, 'Bad Request'); }
  });
  server.on('error', (e) => console.error(`[preview] 리스너 오류: ${e.message}`));
  server.listen(cfg.port, cfg.bind, () => console.log(`[preview] listening on http://${cfg.bind}:${cfg.port}`));
  return server;
}

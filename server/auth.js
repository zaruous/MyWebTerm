// 인증/인가: GitLab OAuth 로그인 + 허용 목록 + 서버측 세션.
// 웹 터미널 = 호스트 셸 전체 권한이므로 설정이 애매하면 항상 거부(fail closed)한다.
//
// 모드 (initAuth 에서 결정)
//   - gitlab : GITLAB_URL + GITLAB_CLIENT_ID + GITLAB_CLIENT_SECRET 모두 설정. WEBXTERM_PUBLIC_URL 필수.
//   - local  : OAuth 미설정 + HOST 가 루프백. 로컬 개발용. 프록시 경유 요청(X-Forwarded-*)·비루프백 Host 는 거부.
//   - none   : OAuth 미설정 + WEBXTERM_AUTH=none 명시. 인증 없음(경고 출력).
//   그 외(비루프백 HOST 인데 미설정, 일부만 설정 등)는 서버 시작을 거부한다.
//
// 세션: 메모리 Map(무작위 id). 쿠키 값 = id.HMAC(id). 고정 만료(WEBXTERM_SESSION_HOURS, 기본 12시간).
//   서버 재시작 시 터미널 세션과 마찬가지로 로그인도 사라진다. 로그아웃/만료 시 해당 세션의 WebSocket 도 닫는다.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authorizeUrl, exchangeAndFetchUser, randomToken } from './oauth.js';
import { verifyCliToken, touchCliToken, bindTokenSocket } from './cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGIN_FILES = [path.join(ROOT, 'dist', 'login.html'), path.join(ROOT, 'web', 'public', 'login.html')];
// 쿠키 이름: https + 루트 경로(하위 경로 없음)면 __Host- 접두사를 붙인다. 브라우저가 Secure·Path=/·Domain 없음을 강제하므로
// 같은 사이트의 다른 호스트(예: 웹 미리보기 webxterm-preview.<tailnet>.ts.net 에서 도는 개발 사이트)가
// Domain=<tailnet>.ts.net 쿠키를 심어 세션 쿠키를 가리거나 덮는 것(cookie tossing)을 막는다.
// 하위 경로(/webxterm/)로 공개하면 Path=/ 가 아니라서 접두사 없이 쓴다.
const SESSION_NAME = 'webxterm_sid';
const OAUTH_NAME = 'webxterm_oauth';
const NEXT_NAME = 'webxterm_next'; // 로그인 뒤 돌아갈 화면(CLI 승인 화면만)
const cookieName = (name) => (cfg?.hostPrefix ? `__Host-${name}` : name);
const sessionCookie = () => cookieName(SESSION_NAME);
const oauthCookie = () => cookieName(OAUTH_NAME);
const nextCookie = () => cookieName(NEXT_NAME);
const NEXT_RE = /^cli\/authorize\?[A-Za-z0-9_.~%&=+-]{1,1000}$/;
const OAUTH_TTL_S = 600;
const env = process.env;

let cfg = null; // initAuth 결과
const sessions = new Map(); // sid -> { user, exp, sockets:Set<ws> }
const usedStates = new Map(); // 사용한 OAuth state -> 만료 시각
const MAX_USED_STATES = 10000;

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
export const clientIp = (req) => String(req.headers['x-real-ip'] || req.socket?.remoteAddress || '?');
const isLoopbackHost = (h) => {
  const s = String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return s === 'localhost' || s === '::1' || /^127\.\d+\.\d+\.\d+$/.test(s);
};
const withSlash = (u) => (u.endsWith('/') ? u : `${u}/`);

export function initAuth({ host, local = false }) {
  const gitlabUrl = env.GITLAB_URL?.trim();
  const clientId = env.GITLAB_CLIENT_ID?.trim();
  const clientSecret = env.GITLAB_CLIENT_SECRET?.trim();
  const publicUrl = env.WEBXTERM_PUBLIC_URL?.trim();
  const mode = (env.WEBXTERM_AUTH || '').trim().toLowerCase();
  const anyOAuth = gitlabUrl || clientId || clientSecret;

  let base = null;
  if (publicUrl) {
    try { base = new URL(withSlash(publicUrl)); } catch { throw new Error(`WEBXTERM_PUBLIC_URL 이 올바른 URL 이 아닙니다: ${publicUrl}`); }
    if (!/^https?:$/.test(base.protocol) || base.search || base.hash) throw new Error('WEBXTERM_PUBLIC_URL 은 http(s)://호스트[/하위경로/] 형태여야 합니다.');
  }
  const common = {
    base,
    basePath: base ? base.pathname : '/', // 예: '/webxterm/'
    cookiePath: base ? (base.pathname.replace(/\/$/, '') || '/') : '/',
    secure: base?.protocol === 'https:',
    hostPrefix: base?.protocol === 'https:' && base.pathname === '/',
    trustProxy: env.WEBXTERM_TRUST_PROXY === '1',
  };

  if (mode === 'none') {
    if (anyOAuth) throw new Error('WEBXTERM_AUTH=none 과 GITLAB_* 설정이 함께 있습니다. 하나만 지정하세요.');
    // 무인증으로 외부(리버스 프록시) 공개가 되는 설정 조합은 거부한다
    if (publicUrl || common.trustProxy) throw new Error('WEBXTERM_AUTH=none 은 WEBXTERM_PUBLIC_URL / WEBXTERM_TRUST_PROXY 와 함께 쓸 수 없습니다.');
    if (!isLoopbackHost(host) && !local) throw new Error('WEBXTERM_AUTH=none 으로 루프백이 아닌 주소에 열려면 --local 도 함께 지정해야 합니다.');
    cfg = { ...common, mode: 'none' };
    console.warn('\n' + '!'.repeat(72) + '\n!! 경고: WEBXTERM_AUTH=none — 인증 없이 셸 접근을 허용합니다. 접근 가능한 누구나 이 호스트를 제어할 수 있습니다.\n' + '!'.repeat(72) + '\n');
    return cfg;
  }
  if (mode && mode !== 'gitlab') throw new Error(`알 수 없는 WEBXTERM_AUTH 값: ${mode} (gitlab | none)`);

  if (!anyOAuth) {
    if (mode === 'gitlab') throw new Error('WEBXTERM_AUTH=gitlab 이지만 GITLAB_URL / GITLAB_CLIENT_ID / GITLAB_CLIENT_SECRET 이 없습니다.');
    // 설정 파일 누락 등으로 조용히 무인증 모드가 되는 것을 막는다: 로컬 모드는 --local 로 명시해야만 켜진다
    if (!local) {
      throw new Error('GitLab 인증이 설정되지 않았습니다(GITLAB_URL / GITLAB_CLIENT_ID / GITLAB_CLIENT_SECRET / WEBXTERM_PUBLIC_URL). '
        + '로컬 개발이면 `node server/index.js --local` (npm run dev:server) 로 실행하세요.');
    }
    if (publicUrl) throw new Error('--local 모드에서는 WEBXTERM_PUBLIC_URL 을 쓸 수 없습니다(외부 공개용 설정과 무인증 모드는 함께 쓸 수 없음).');
    if (!isLoopbackHost(host)) {
      throw new Error(`HOST=${host} 는 루프백이 아닌데 인증이 설정되지 않았습니다. GITLAB_URL, GITLAB_CLIENT_ID, GITLAB_CLIENT_SECRET, WEBXTERM_PUBLIC_URL 을 설정하거나, `
        + '정말로 인증 없이 열려면 WEBXTERM_AUTH=none 을 명시하세요.');
    }
    cfg = { ...common, mode: 'local' };
    console.log('[auth] 인증 미설정: 루프백 전용 로컬 모드 (프록시 경유 요청은 거부)');
    return cfg;
  }
  if (!gitlabUrl || !clientId || !clientSecret) {
    throw new Error('GitLab OAuth 설정이 불완전합니다: GITLAB_URL, GITLAB_CLIENT_ID, GITLAB_CLIENT_SECRET 을 모두 설정하세요.');
  }
  if (!base) throw new Error('GitLab 인증을 쓰려면 WEBXTERM_PUBLIC_URL(외부에서 접속하는 주소, 하위 경로 포함)이 필요합니다. 예: https://example.com/webxterm/');
  let gl, glApi;
  try { gl = new URL(withSlash(gitlabUrl)); glApi = new URL(withSlash(env.GITLAB_INTERNAL_URL?.trim() || gitlabUrl)); } catch { throw new Error('GITLAB_URL / GITLAB_INTERNAL_URL 이 올바른 URL 이 아닙니다.'); }

  const hours = Number(env.WEBXTERM_SESSION_HOURS || 12);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) throw new Error('WEBXTERM_SESSION_HOURS 는 0보다 크고 720 이하인 숫자여야 합니다.');
  // 허용 계정은 코드에 두지 않고 환경변수로만 받는다. 비어 있거나 예시 값이면 시작을 거부(fail closed)
  const allowedUsers = list(env.WEBXTERM_ALLOWED_USERS).map((s) => s.toLowerCase());
  const allowedGroups = list(env.WEBXTERM_ALLOWED_GROUPS); // 명시했을 때만 사용
  if (!allowedUsers.length && !allowedGroups.length) throw new Error('WEBXTERM_ALLOWED_USERS 에 로그인을 허용할 GitLab 사용자명(또는 id:<숫자>)을 설정하세요.');
  if (allowedUsers.some((u) => /^your-|^change-me/.test(u))) throw new Error('WEBXTERM_ALLOWED_USERS 가 예시 값입니다. 본인 GitLab 사용자명으로 바꾸세요.');
  let secret = env.WEBXTERM_SESSION_SECRET || '';
  if (/^change-me/i.test(secret)) throw new Error('WEBXTERM_SESSION_SECRET 이 예시 값입니다. openssl rand -hex 32 로 새로 만드세요.');
  if (/^change-me/i.test(clientSecret)) throw new Error('GITLAB_CLIENT_SECRET 이 예시 값입니다.');
  if (secret.length < 32) {
    throw new Error('WEBXTERM_SESSION_SECRET 을 32자 이상으로 설정하세요. (예: openssl rand -hex 32)');
  }
  cfg = {
    ...common,
    mode: 'gitlab',
    gitlabUrl: gl.toString(),
    gitlabOrigin: gl.origin,
    gitlabApiBase: glApi.toString(),
    clientId,
    clientSecret,
    redirectUri: new URL('auth/gitlab/callback', base).toString(),
    scopes: env.GITLAB_SCOPES?.trim() || (allowedGroups.length ? 'read_user read_api' : 'read_user'),
    allowedUsers,
    allowedGroups,
    groupMinAccess: Number(env.WEBXTERM_GROUP_MIN_ACCESS || 30),
    secret,
    sessionMs: hours * 3600_000,
  };
  console.log(`[auth] GitLab 로그인 사용: ${cfg.gitlabUrl} (redirect_uri=${cfg.redirectUri}, scope=${cfg.scopes})`);
  console.log(`[auth] 허용 사용자: ${allowedUsers.join(', ') || '(없음)'}${allowedGroups.length ? ` / 허용 그룹: ${allowedGroups.join(', ')} (access_level>=${cfg.groupMinAccess})` : ''}`);
  return cfg;
}

export const authEnabled = () => cfg?.mode === 'gitlab';

// 프록시가 하위 경로를 떼지 않고 넘기는 경우(/webxterm/xxx)에도 동작하도록 base 경로를 제거한다.
export function stripBase(pathname) {
  const bp = cfg?.basePath || '/';
  if (bp !== '/' && (pathname + '/').startsWith(bp)) return '/' + pathname.slice(bp.length);
  return pathname;
}

// 앱 기준 경로 → 브라우저용 URL. PUBLIC_URL 이 있으면 절대 URL, 없으면 현재 경로 기준 상대 URL.
function appUrl(pathname, target) {
  if (cfg.base) return new URL(target, cfg.base).toString();
  const depth = (pathname.match(/\//g) || []).length - 1;
  return (depth > 0 ? '../'.repeat(depth) : './') + target;
}

// ---- 쿠키 / 서명 ----
const sign = (v) => createHmac('sha256', cfg.secret).update(v).digest('base64url');
function signed(v) { return `${v}.${sign(v)}`; }
function unsign(s) {
  const i = s?.lastIndexOf('.') ?? -1;
  if (i <= 0) return null;
  const v = s.slice(0, i), a = Buffer.from(s.slice(i + 1)), b = Buffer.from(sign(v));
  return a.length === b.length && timingSafeEqual(a, b) ? v : null;
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function isSecure(req) {
  return cfg.secure || (cfg.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
}
function cookie(req, name, value, maxAge) {
  return `${name}=${value}; Path=${cfg.cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure(req) ? '; Secure' : ''}`;
}

// ---- 세션 ----
function currentSession(req) {
  const sid = unsign(cookies(req)[sessionCookie()]);
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (s.exp <= Date.now()) { endSession(sid, 'session expired'); return null; }
  return { sid, ...s };
}
function endSession(sid, reason) {
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  for (const ws of s.sockets) { try { ws.close(4401, reason); } catch {} }
}
// 만료 세션 정리 + 열린 WebSocket 종료
setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions) if (s.exp <= now) endSession(sid, 'session expired');
  for (const [k, e] of usedStates) if (e < now) usedStates.delete(k);
}, 60_000).unref();

// 웹 미리보기 쿠키가 묶인 로그인 세션이 아직 살아 있는지(로그아웃·만료되면 미리보기도 끊는다)
export function sessionAlive(sid) {
  const s = sessions.get(sid);
  return !!s && s.exp > Date.now();
}

// webxterm 화면의 출처 목록(미리보기 iframe 의 부모로 허용할 곳). 공개 주소가 없으면(로컬 모드) null
export function appOrigins() {
  if (!cfg?.base) return null;
  return [...new Set([cfg.base.origin, ...ALLOWED])];
}

// 미리보기 출처를 iframe 으로 넣을 수 있게 CSP frame-src 에 추가한다
let frameSrc = null;
export function allowFrame(origin) { frameSrc = origin; }

// WebSocket 을 세션에 묶어 로그아웃/만료 시 함께 닫는다.
export function bindSocket(user, ws) {
  if (user?.tokenId) return bindTokenSocket(user.tokenId, ws); // CLI 토큰: 토큰 취소·만료 때 닫는다
  const s = user?.sid && sessions.get(user.sid);
  if (!s) return;
  s.sockets.add(ws);
  ws.on('close', () => s.sockets.delete(ws));
}

// ---- 보안 헤더 ----
export function htmlHeaders() {
  const img = ["'self'", 'data:'];
  if (cfg?.gitlabOrigin) img.push(cfg.gitlabOrigin, 'https://secure.gravatar.com', 'https://www.gravatar.com');
  const connect = ["'self'"];
  if (cfg?.base) connect.push(`${cfg.base.protocol === 'https:' ? 'wss' : 'ws'}://${cfg.base.host}`);
  return {
    'Content-Security-Policy': [
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", `img-src ${img.join(' ')}`,
      "font-src 'self' data:", `connect-src ${connect.join(' ')}`, `frame-src 'self'${frameSrc ? ` ${frameSrc}` : ''}`, "object-src 'none'", "base-uri 'none'",
      "form-action 'self'", "frame-ancestors 'none'",
    ].join('; '),
    ...commonHeaders(),
  };
}
export function commonHeaders() {
  const h = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
  if (cfg?.secure) h['Strict-Transport-Security'] = 'max-age=31536000';
  return h;
}

// ---- 인증 검사 ----
// authenticate(req, res): 사용자 객체를 반환하거나, 거부 시 null.
//   - res 가 있으면(HTTP) 거부 응답(로그인 페이지 리다이렉트/401)을 직접 보낸다.
//   - res 가 null 이면(WebSocket upgrade) 호출측이 401로 거절한다.
export async function authenticate(req, res) {
  // CLI 토큰(Authorization: Bearer wxt_...). 쿠키보다 먼저 보고, 헤더가 있는데 틀리면 쿠키로 넘어가지 않는다
  const auth = String(req.headers.authorization || '');
  const bearer = () => {
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    return m && verifyCliToken(m[1]);
  };
  const local = { username: 'local', name: 'local', local: true };
  if (cfg.mode === 'none' || cfg.mode === 'local') {
    if (cfg.mode === 'local') {
      // 루프백 전용: 리버스 프록시를 거친 요청이나 DNS 리바인딩(비루프백 Host)은 거부
      const proxied = req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers.forwarded || req.headers['x-real-ip'];
      let hostOk = false;
      try { hostOk = isLoopbackHost(new URL(`http://${req.headers.host}`).hostname); } catch {}
      if (proxied || !hostOk) {
        if (res) deny(res, 403, '인증이 설정되지 않은 로컬 모드에서는 루프백 직접 접속만 허용됩니다. GitLab OAuth 를 설정하세요.');
        return null;
      }
    }
    if (!auth) return local;
    // 무인증 모드라도 CLI 토큰이 오면 확인한다(취소한 토큰이 그대로 통하지 않게, 로컬에서 토큰 흐름 검증용)
    const t = bearer();
    if (t?.user?.local) { touchCliToken(t.id); return { ...local, tokenId: t.id }; }
    if (res) deny(res, 401, 'invalid token');
    return null;
  }
  if (auth) {
    const t = bearer();
    if (t && isAllowed(t.user, t.allowedBy, t.groups)) {
      touchCliToken(t.id);
      return { ...t.user, allowedBy: t.allowedBy, groups: t.groups, tokenId: t.id };
    }
    if (t) console.warn(`[auth] 거부: 허용 목록에서 빠진 사용자의 CLI 토큰 ${t.user.username} (ip=${clientIp(req)})`);
    if (res) deny(res, 401, 'invalid token');
    return null;
  }
  const s = currentSession(req);
  if (s) return { ...s.user, sid: s.sid };
  if (res) {
    const pathname = stripBase(new URL(req.url, 'http://x').pathname);
    const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/')
      && (/\btext\/html\b/.test(req.headers.accept || '') || !path.extname(pathname) || pathname.endsWith('.html'));
    if (wantsPage) {
      res.writeHead(302, { Location: appUrl(pathname, 'login'), 'Cache-Control': 'no-store', ...commonHeaders() });
      res.end();
    } else deny(res, 401, 'unauthorized');
  }
  return null;
}
// 허용 계정인지: 사용자 이름·id 가 허용 목록에 있거나, 로그인 때 소속이 확인된 그룹이 아직 허용 그룹 목록에 있는 경우.
// CLI 토큰은 오래 쓰므로 쓸 때마다 이걸로 다시 확인한다(목록에서 빼면 바로 막힌다).
// GitLab 쪽 그룹 탈퇴는 서버가 알 수 없으므로 토큰 절대 만료(cli.js MAX_TOKEN_DAYS)로 묶는다.
function isAllowed(user, allowedBy, groups = []) {
  if (cfg.mode !== 'gitlab' || !user || user.local) return false;
  const uname = String(user.username || '').toLowerCase();
  if (cfg.allowedUsers.includes(uname) || cfg.allowedUsers.includes(`id:${user.id}`)) return true;
  return allowedBy === 'group' && groups.some((g) => cfg.allowedGroups.includes(g));
}

// 로그인 화면으로 보내면서, 로그인 뒤 target(CLI 승인 화면)으로 돌아오게 한다
export function redirectToLogin(req, res, pathname, target) {
  const extra = cfg.mode === 'gitlab' && NEXT_RE.test(target)
    ? { 'Set-Cookie': cookie(req, nextCookie(), signed(Buffer.from(target).toString('base64url')), OAUTH_TTL_S) } : {};
  res.writeHead(302, { Location: appUrl(pathname, 'login'), 'Cache-Control': 'no-store', ...commonHeaders(), ...extra });
  res.end();
  return true;
}

function deny(res, status, error) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...commonHeaders() });
  res.end(JSON.stringify({ error, login: 'login' }));
}

// ---- 인증 라우트: login, auth/gitlab/start, auth/gitlab/callback, auth/logout, api/me ----
// 처리했으면 true. pathname 은 stripBase 된 값.
export async function handleAuthRoute(req, res, pathname) {
  const redirect = (target, extra = {}) => {
    res.writeHead(302, { Location: appUrl(pathname, target), 'Cache-Control': 'no-store', ...commonHeaders(), ...extra });
    res.end();
    return true;
  };
  const json = (status, body, extra = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...commonHeaders(), ...extra });
    res.end(JSON.stringify(body));
    return true;
  };

  if (pathname === '/api/me' && req.method === 'GET') {
    if (cfg.mode !== 'gitlab') return json(200, { user: null, authEnabled: false });
    const s = currentSession(req);
    if (!s) return json(401, { user: null, authEnabled: true, login: 'login' });
    const { username, name, avatar_url } = s.user;
    return json(200, { user: { username, name, avatar_url }, authEnabled: true, expiresAt: s.exp });
  }

  if (pathname === '/auth/logout') {
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    if (!sameOrigin(req)) return json(403, { error: 'bad origin' });
    if (cfg.mode !== 'gitlab') return json(200, { ok: true, authEnabled: false });
    const sid = unsign(cookies(req)[sessionCookie()]);
    if (sid) endSession(sid, 'logged out');
    return json(200, { ok: true, login: 'login' }, { 'Set-Cookie': cookie(req, sessionCookie(), '', 0) });
  }

  if (pathname === '/login' || pathname === '/login.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: 'method not allowed' });
    if (cfg.mode !== 'gitlab' || currentSession(req)) return redirect('./');
    return serveLogin(res);
  }

  if (pathname === '/auth/gitlab/start') {
    if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
    if (cfg.mode !== 'gitlab') return redirect('./');
    const state = randomToken(), verifier = randomToken(48);
    const payload = Buffer.from(JSON.stringify({ s: state, v: verifier, e: Date.now() + OAUTH_TTL_S * 1000 })).toString('base64url');
    res.writeHead(302, {
      Location: authorizeUrl(cfg, { state, verifier }),
      'Set-Cookie': cookie(req, oauthCookie(), signed(payload), OAUTH_TTL_S),
      'Cache-Control': 'no-store',
      ...commonHeaders(),
    });
    res.end();
    return true;
  }

  if (pathname === '/auth/gitlab/callback') {
    if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
    if (cfg.mode !== 'gitlab') return redirect('./');
    const clear = { 'Set-Cookie': cookie(req, oauthCookie(), '', 0) }; // state 쿠키는 1회용
    const fail = (code) => redirect(`login?error=${code}`, clear);
    const q = new URL(req.url, 'http://x').searchParams;
    let st = null;
    try { st = JSON.parse(Buffer.from(unsign(cookies(req)[oauthCookie()]) || '', 'base64url').toString('utf8')); } catch {}
    const state = q.get('state') || '';
    if (!st || typeof st.s !== 'string' || st.e < Date.now() || !safeEqual(st.s, state) || usedStates.has(st.s)) return fail('state');
    if (usedStates.size >= MAX_USED_STATES) return fail('busy'); // 무한 증가 방지(정상 사용에선 도달 불가)
    usedStates.set(st.s, st.e); // state 1회용(같은 쿠키로 콜백 재전송 차단)
    if (q.get('error')) return fail(q.get('error') === 'access_denied' ? 'cancelled' : 'gitlab');
    const code = q.get('code');
    if (!code) return fail('gitlab');

    let result;
    try { result = await exchangeAndFetchUser(cfg, { code, verifier: st.v }); } catch (e) {
      console.warn('[auth] GitLab 로그인 실패:', e.message);
      return fail('gitlab');
    }
    const { user, groups } = result;
    if (user.state !== 'active' || user.locked === true || user.bot === true) {
      console.warn(`[auth] 거부: 비활성 계정 ${user.username} (state=${user.state}, ip=${clientIp(req)})`);
      return fail('blocked');
    }
    if (!cfg.allowedUsers.length && !cfg.allowedGroups.length) return fail('no_allowlist');
    const uname = user.username.toLowerCase();
    const byUser = cfg.allowedUsers.includes(uname) || cfg.allowedUsers.includes(`id:${user.id}`);
    const allowed = byUser || groups.length > 0;
    if (!allowed) {
      console.warn(`[auth] 거부: 허용 목록에 없는 사용자 ${user.username} (id=${user.id}, ip=${clientIp(req)})`);
      return fail('denied');
    }
    const sid = randomToken();
    sessions.set(sid, {
      user: { id: user.id, username: user.username, name: user.name || user.username, avatar_url: user.avatar_url || null, allowedBy: byUser ? 'user' : 'group', groups },
      exp: Date.now() + cfg.sessionMs,
      sockets: new Set(),
    });
    console.log(`[auth] 로그인: ${user.username} (id=${user.id}, ip=${clientIp(req)}${groups.length ? `, groups=${groups.join(',')}` : ''})`);
    // 로그인 전에 열려던 CLI 승인 화면이 있으면 그리로 돌아간다(서명된 1회용 쿠키, 형식 검사)
    let next = './';
    try {
      const t = Buffer.from(unsign(cookies(req)[nextCookie()]) || '', 'base64url').toString('utf8');
      if (NEXT_RE.test(t)) next = t;
    } catch {}
    res.writeHead(302, {
      Location: appUrl(pathname, next),
      'Set-Cookie': [
        cookie(req, oauthCookie(), '', 0), cookie(req, nextCookie(), '', 0), cookie(req, sessionCookie(), signed(sid), Math.floor(cfg.sessionMs / 1000)),
        ...(cfg.hostPrefix ? [cookie(req, SESSION_NAME, '', 0)] : []), // 접두사 없던 예전 쿠키 정리
      ],
      'Cache-Control': 'no-store',
      ...commonHeaders(),
    });
    res.end();
    return true;
  }
  return false;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// 로그인 페이지: 인라인 CSS/JS 를 그대로 두고, 인라인 스크립트는 sha256 해시로만 허용하는 CSP 를 붙인다.
function serveLogin(res) {
  const file = LOGIN_FILES.find((f) => fs.existsSync(f));
  if (!file) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('login.html 이 없습니다.');
    return true;
  }
  const html = fs.readFileSync(file, 'utf8');
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src ${hashes.join(' ') || "'none'"}; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    ...commonHeaders(),
  });
  res.end(html);
  return true;
}

// CSWSH/CSRF 방지: 브라우저가 보낸 Origin 이 WEBXTERM_PUBLIC_URL 의 origin 이거나,
// 요청 Host(프록시 뒤라면 X-Forwarded-Host)와 같아야 한다.
const ALLOWED = list(env.WEBXTERM_ALLOWED_ORIGINS);
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 비브라우저 클라이언트(curl 등). 쿠키는 SameSite=Lax 라 교차 사이트 요청에 실리지 않는다
  if (ALLOWED.includes(origin)) return true;
  if (cfg?.base) return origin === cfg.base.origin; // 공개 주소가 정해져 있으면 그 origin(스킴·호스트·포트)만 허용
  try {
    const o = new URL(origin);
    const host = (cfg?.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    return o.protocol === 'http:' && o.host === String(host).split(',')[0].trim(); // 로컬 모드(공개 주소 없음)는 http 루프백만
  } catch { return false; }
}

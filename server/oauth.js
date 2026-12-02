// GitLab OAuth2(authorization code + PKCE S256) 호출부. 상태(state/verifier)는 auth.js 가 서명 쿠키로 보관한다.
import { createHash, randomBytes } from 'node:crypto';

const TIMEOUT_MS = 10_000;

export const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const randomToken = (n = 32) => b64url(randomBytes(n));
export const pkceChallenge = (verifier) => b64url(createHash('sha256').update(verifier).digest());

// 브라우저가 이동할 GitLab 인가 URL (외부 주소 GITLAB_URL 기준)
export function authorizeUrl(cfg, { state, verifier }) {
  const u = new URL('oauth/authorize', cfg.gitlabUrl);
  u.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: cfg.scopes,
    state,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

async function call(url, init) {
  const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, body };
}

// code → access token → 사용자 정보. 서버 간 호출은 GITLAB_INTERNAL_URL(있으면)로 보낸다.
export async function exchangeAndFetchUser(cfg, { code, verifier }) {
  const tok = await call(new URL('oauth/token', cfg.gitlabApiBase), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: cfg.redirectUri,
      code_verifier: verifier,
    }),
  });
  const token = tok.ok && typeof tok.body?.access_token === 'string' ? tok.body.access_token : null;
  if (!token) throw new Error(`GitLab 토큰 교환 실패 (HTTP ${tok.status})`);
  try {
    const auth = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const me = await call(new URL('api/v4/user', cfg.gitlabApiBase), { headers: auth });
    if (!me.ok || !me.body || typeof me.body.username !== 'string' || !Number.isInteger(me.body.id)) {
      throw new Error(`GitLab 사용자 조회 실패 (HTTP ${me.status})`);
    }
    const user = me.body;
    // 그룹 허용 목록은 명시적으로 설정했을 때만 조회한다 (read_api 스코프 필요)
    const groups = [];
    for (const g of cfg.allowedGroups) {
      const url = new URL(`api/v4/groups/${encodeURIComponent(g)}/members/all/${user.id}`, cfg.gitlabApiBase);
      const m = await call(url, { headers: auth });
      if (m.ok && m.body && (m.body.access_level ?? 0) >= cfg.groupMinAccess && (m.body.state ?? 'active') === 'active') {
        groups.push(g);
      }
    }
    return { user, groups };
  } finally {
    // 토큰은 신원 확인에만 쓰고 바로 폐기한다 (실패해도 무시)
    fetch(new URL('oauth/revoke', cfg.gitlabApiBase), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, token }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => {});
  }
}

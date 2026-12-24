// 상대 경로만 사용한다: 리버스 프록시가 /webxterm/ 처럼 하위 경로로 올려도 동작.
const base = new URL('.', location.href);

export function wsUrl(path) {
  const u = new URL(path, base);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

async function req(method, path, body, extra) {
  const r = await fetch(new URL(path, base), {
    ...extra,
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) checkAuth();
  if (!r.ok) throw new Error(d.error || `${r.status}`);
  return d;
}

// 로그인 상태 확인: 로그인이 풀렸으면(401) 로그인 페이지로 보낸다.
// WebSocket 거절은 브라우저가 상태 코드를 알려주지 않으므로 연결이 끊길 때마다 이걸로 판단한다.
let checking = null;
export function checkAuth() {
  checking ??= fetch(new URL('api/me', base), { credentials: 'same-origin', cache: 'no-store' })
    .then(async (r) => {
      if (r.status === 401) { location.href = new URL('login', base).toString(); return null; }
      return r.ok ? r.json() : null;
    })
    .catch(() => null)
    .finally(() => { setTimeout(() => { checking = null; }, 3000); });
  return checking;
}
export const logout = () => fetch(new URL('auth/logout', base), { method: 'POST', credentials: 'same-origin' })
  .finally(() => { location.href = new URL('login', base).toString(); });

export const api = {
  create: (opts = {}) => req('POST', 'api/sessions', opts),
  rename: (id, name) => req('PATCH', `api/sessions/${id}`, { name }),
  move: (id, workspace) => req('PATCH', `api/sessions/${id}`, { workspace }),
  remove: (id) => req('DELETE', `api/sessions/${id}`),
  // path 생략 = 홈 폴더, '' = 최상위(드라이브 목록 또는 /)
  dirs: (path) => req('GET', path == null ? 'api/dirs' : `api/dirs?path=${encodeURIComponent(path)}`),
  // 사용자 설정(서버에 사용자별 저장). PUT 은 바꾼 키만 보내도 된다.
  getSettings: () => req('GET', 'api/settings', undefined, { cache: 'no-store' }),
  // keepalive: 창을 닫는 중에도 저장 요청이 끝까지 가도록
  saveSettings: (patch) => req('PUT', 'api/settings', patch, { keepalive: true }),
  // 배경 이미지: 원본 바이트 그대로 올린다(형식은 서버가 파일 내용으로 판별)
  uploadBackground: async (file) => {
    const r = await fetch(new URL('api/settings/background', base), {
      method: 'PUT', body: file, credentials: 'same-origin',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) checkAuth();
    if (!r.ok) throw new Error(d.error || `${r.status}`);
    return d;
  },
  removeBackground: () => req('DELETE', 'api/settings/background'),
  // 웹 미리보기: 켜짐 여부·내가 연 포트 / 진입 URL 발급(60초·1회용)
  previewInfo: () => req('GET', 'api/preview', undefined, { cache: 'no-store' }),
  // 작업 완료 푸시: 공개 키 / 이 기기 구독 등록·해제·시험
  pushKey: () => req('GET', 'api/push', undefined, { cache: 'no-store' }),
  pushAdd: (sub) => req('POST', 'api/push', sub),
  pushRemove: (endpoint) => req('DELETE', 'api/push', { endpoint }),
  pushTest: (endpoint) => req('POST', 'api/push/test', { endpoint }),
  previewOpen: (target, port, path) => req('POST', 'api/preview', { target, port, path }),
  // 터미널 CLI(webxterm 명령) 로그인한 기기 목록 / 취소
  cliTokens: () => req('GET', 'api/cli/tokens', undefined, { cache: 'no-store' }),
  revokeCliToken: (id) => req('DELETE', `api/cli/tokens/${id}`),
};

// 최근 사용한 작업 폴더(빠른 선택용)
const RECENT_KEY = 'webxterm.recentCwds.v1';
export function recentCwds() {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function rememberCwd(cwd) {
  if (!cwd) return;
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([cwd, ...recentCwds().filter((x) => x !== cwd)].slice(0, 8))); } catch {}
}

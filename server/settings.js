// 사용자별 설정 저장: GET/PUT /api/settings
// - 저장 위치: <설정 폴더>/settings/<키>.json  (설정 폴더 = WEBXTERM_DATA_DIR 또는 ~/.config/webxterm)
//   키는 GitLab 사용자 id(u123) 또는 로컬 모드(local)만 쓴다. 사용자 이름으로 경로를 만들지 않는다.
// - 폴더 0700, 파일 0600, 임시 파일에 쓴 뒤 rename(원자적 교체)
// - 스키마에 없는 키는 버리고, 타입·범위는 기본값/경계값으로 바로잡는다.
// - 서버 동작에는 영향이 없다(셸·명령 선택 같은 항목은 두지 않는다). 클라이언트 표시용 값만 저장한다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { sameOrigin } from './auth.js';

const MAX_BODY = 64 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;

const int = (lo, hi, d) => (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d);
const num = (lo, hi, step, d) => (v) => (typeof v === 'number' && Number.isFinite(v)
  ? Math.round(Math.max(lo, Math.min(hi, v)) / step) * step : d);
const oneOf = (list, d) => (v) => (list.includes(v) ? v : d);
const bool = (d) => (v) => (typeof v === 'boolean' ? v : d);
// 제어 문자 제거 + 길이 제한
const str = (max, d, re) => (v) => {
  if (typeof v !== 'string') return d;
  let s = v.replace(/[\u0000-\u001f\u007f]/g, '');
  if (re) s = s.replace(re, '');
  return s.trim().slice(0, max);
};

// 'HH:MM'(24시간). 형식이 다르면 기본값
const hhmm = (d) => (v) => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : d);
// IANA 시간대 이름. 런타임이 모르는 이름이면 ''
const timeZone = (v) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(v)) return '';
  try { new Intl.DateTimeFormat('en-US', { timeZone: v }); return v; } catch { return ''; }
};

// workspace(터미널 목록·탭 배치·명령을 나누는 단위): [{ id, name }] 최대 20개. 기본 workspace(id '')는 목록에 넣지 않는다
export const WORKSPACE_ID = /^[a-z0-9]{1,16}$/;
const workspaces = (v) => {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const w of v) {
    const name = str(40, '')(w?.name);
    if (!name || typeof w.id !== 'string' || !WORKSPACE_ID.test(w.id) || out.some((x) => x.id === w.id)) continue;
    out.push({ id: w.id, name });
    if (out.length >= 20) break;
  }
  return out;
};

// 명령 팔레트에 등록한 명령: [{ name, cmd, run, ws }] 최대 50개(ws = workspace id, '' 기본, '*' 모두). cmd 는 여러 줄(줄바꿈·탭)만 허용하고 나머지 제어 문자는 지운다.
// 서버는 실행하지 않는다 — 클라이언트가 고르면 그 터미널에 입력으로 보낼 뿐이다.
const commands = (v) => {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const c of v) {
    if (!c || typeof c !== 'object' || typeof c.cmd !== 'string') continue;
    const cmd = c.cmd.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+$/, '').slice(0, 1000);
    if (!cmd.trim()) continue;
    const name = str(60, '')(c.name) || cmd.split('\n')[0].slice(0, 60);
    const ws = c.ws === '*' || (typeof c.ws === 'string' && WORKSPACE_ID.test(c.ws)) ? c.ws : '';
    out.push({ name, cmd, run: c.run !== false, ws });
    if (out.length >= 50) break;
  }
  return out;
};

// 사이드 패널 터미널 순서(사용자가 끌어서 정함): 세션 id(UUID) 목록, 최대 100개. 없는 id 는 클라이언트가 무시한다
const sessionOrder = (v) => (Array.isArray(v)
  ? [...new Set(v.filter((x) => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 100) : []);

// 키: [정규화 함수(기본값 포함)]
export const SCHEMA = {
  fontSize: int(10, 24, 13),
  // 터치 기기(휴대폰·태블릿) 글꼴 크기. 0 = PC 값(fontSize)을 따름. 터미널 위 두 손가락 핀치로도 바꾼다
  fontSizeMobile: (v) => (v === 0 ? 0 : int(6, 40, 0)(v)),
  fontMobileMin: int(6, 20, 8), // 터치 기기 글꼴 크기 범위(핀치·슬라이더)
  fontMobileMax: int(12, 40, 24),
  font: oneOf(['jetbrains', 'd2coding', 'cascadia', 'consolas', 'system', 'custom'], 'jetbrains'),
  fontCustom: str(100, '', /[^\p{L}\p{N} _.,'"-]/gu), // 글꼴 이름만(따옴표·쉼표·공백 등)
  lineHeight: (v) => Number(num(1, 1.6, 0.05, 1.15)(v).toFixed(2)),
  cursorStyle: oneOf(['block', 'bar', 'underline'], 'block'),
  cursorBlink: bool(true),
  theme: oneOf(['dark', 'soft', 'light'], 'dark'),
  initialLines: int(100, 2000, 300),
  pageLines: int(200, 5000, 1000),
  keybar: oneOf(['auto', 'always', 'hidden'], 'auto'),
  pasteConfirm: bool(true),
  swipeSwitch: bool(true), // 터치 기기: 터미널을 좌우로 밀어 이전·다음 터미널로
  defaultCwd: str(1024, ''),
  newTerminalWhere: oneOf(['tab', 'split'], 'tab'),
  maxTerminals: int(1, 30, 10), // 동시에 열어 둘 수 있는 터미널 수(서버 상한 WEBXTERM_MAX_SESSIONS 안에서)
  gpu: bool(true), // WebGL(GPU) 렌더링 — 실패하거나 GPU 컨텍스트가 모자라면 자동으로 기본 렌더러
  // 배경 이미지. bgVersion 은 업로드/제거 때 서버만 바꾼다(클라이언트 값은 무시). 0 = 이미지 없음
  bgEnabled: bool(false),
  bgVersion: int(0, Number.MAX_SAFE_INTEGER, 0),
  bgOpacity: int(0, 100, 35), // 이미지 불투명도 %
  bgFit: oneOf(['cover', 'contain', 'width', 'tile', 'center'], 'cover'),
  bgFitMobile: oneOf(['cover', 'contain', 'width', 'tile', 'center'], 'width'), // 화면 너비 720px 이하
  bgPosition: oneOf(['center', 'top', 'bottom', 'left', 'right'], 'center'),
  bgBlur: int(0, 20, 0), // px
  bgDim: int(0, 80, 30), // 이미지 위 덮개(테마 배경색) %
  termOpacity: int(0, 100, 100), // 터미널 배경색 불투명도 %
  bgScope: oneOf(['terminal', 'app'], 'terminal'),
  notifyBell: bool(true), // 터미널 벨(작업 완료·확인 대기) 알림: 화면 표시와 푸시
  notifySound: bool(false), // 화면이 열려 있을 때 알림 소리
  // 집중 시간: 이 시간에는 푸시·소리·안내 막대를 막고 표시만 남긴다. 시각은 timeZone 기준(서버 시계의 지역 시간은 쓰지 않는다)
  quietEnabled: bool(false),
  quietStart: hhmm('22:00'),
  quietEnd: hhmm('08:00'),
  timeZone, // 브라우저의 IANA 시간대(예: Asia/Seoul). 비었거나 모르는 값이면 '' → 서버 시간대
  commands,
  workspaces,
  sessionOrder,
};

export function sanitize(obj) {
  const src = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  const out = {};
  for (const [k, fix] of Object.entries(SCHEMA)) out[k] = fix(Object.hasOwn(src, k) ? src[k] : undefined);
  return out;
}

export const dataDir = () => path.resolve(process.env.WEBXTERM_DATA_DIR?.trim() || path.join(os.homedir(), '.config', 'webxterm'));
const settingsDir = () => path.join(dataDir(), 'settings');

// 다른 서버 모듈(index.js)이 사용자 설정값을 읽을 때 쓴다. 키를 못 만들거나 읽기 실패면 기본값
export async function userSettings(user) {
  const key = userKey(user);
  return key ? load(key) : sanitize({});
}

// 저장 키: 숫자 GitLab id 또는 local 만 허용
function userKey(user) {
  if (user?.local === true) return 'local';
  if (Number.isSafeInteger(user?.id) && user.id > 0) return `u${user.id}`;
  return null;
}

async function load(key) {
  try { return sanitize(JSON.parse(await fs.readFile(path.join(settingsDir(), `${key}.json`), 'utf8'))); }
  catch { return sanitize({}); } // 없거나 깨진 파일 = 기본값
}

async function save(key, value) {
  const dir = settingsDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await writeAtomic(path.join(dir, `${key}.json`), JSON.stringify(value, null, 2));
}

// ---- 배경 이미지 ----
// 형식은 Content-Type 이 아니라 파일 앞부분(매직 바이트)으로 판별한다. SVG 등 그 밖의 형식은 받지 않는다.
export function sniffImage(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
const bgFile = (key) => path.join(settingsDir(), `${key}-bg`);

// 본문을 받으며 크기 제한(8MB, 넘으면 바로 중단) 후 형식 판별. 성공하면 { data, mime }
async function receiveImage(req) {
  let size = 0; const chunks = [];
  try {
    for await (const c of req) {
      size += c.length;
      if (size > MAX_IMAGE) throw Object.assign(new Error('이미지는 8MB 까지 올릴 수 있습니다'), { status: 413 });
      chunks.push(c);
    }
  } catch (e) {
    if (e.status) throw e;
    throw Object.assign(new Error('업로드가 중단되었습니다'), { status: 400 });
  }
  if (!size) throw Object.assign(new Error('빈 파일입니다'), { status: 400 });
  const data = Buffer.concat(chunks, size);
  const mime = sniffImage(data.subarray(0, 16));
  if (!mime) throw Object.assign(new Error('PNG·JPEG·WebP·GIF 이미지만 쓸 수 있습니다'), { status: 415 });
  return { data, mime };
}

// 임시 파일(0600)에 쓴 뒤 rename
export async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function handleBackground(req, res, key, json) {
  const file = bgFile(key);
  if (req.method === 'GET') {
    let data;
    try { data = await fs.readFile(file); } catch { json(res, 404, { error: '배경 이미지가 없습니다' }); return; }
    const mime = sniffImage(data.subarray(0, 16));
    if (!mime) { json(res, 404, { error: '배경 이미지가 없습니다' }); return; }
    const st = await fs.stat(file);
    const etag = `"${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}"`;
    const headers = {
      'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache', ETag: etag,
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Referrer-Policy': 'no-referrer', 'Content-Disposition': 'inline',
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Length': data.length });
    res.end(data);
    return;
  }
  if (req.method !== 'PUT' && req.method !== 'DELETE') { json(res, 405, { error: 'method not allowed' }); return; }
  if (!sameOrigin(req)) { json(res, 403, { error: 'bad origin' }); return; }
  if (req.method === 'DELETE') {
    const value = await serial(key, async () => {
      await fs.rm(file, { force: true });
      const v = sanitize({ ...(await load(key)), bgEnabled: false, bgVersion: 0 });
      await save(key, v);
      return v;
    });
    json(res, 200, value);
    return;
  }
  // 큰 본문은 다 받지 않고 끊는다
  const tooBig = () => { res.once('finish', () => req.destroy()); json(res, 413, { error: '이미지는 8MB 까지 올릴 수 있습니다' }); };
  if (Number(req.headers['content-length']) > MAX_IMAGE) { tooBig(); return; }
  let got;
  try { got = await receiveImage(req); } catch (e) {
    if (e.status === 413) tooBig(); else json(res, e.status || 400, { error: e.message });
    return;
  }
  const value = await serial(key, async () => {
    await fs.mkdir(settingsDir(), { recursive: true, mode: 0o700 });
    await writeAtomic(file, got.data);
    const prev = await load(key);
    const v = sanitize({ ...prev, bgEnabled: true, bgVersion: Math.max(Date.now(), prev.bgVersion + 1) });
    await save(key, v);
    return v;
  });
  json(res, 200, value);
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('설정이 너무 큽니다'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('잘못된 JSON'), { status: 400 }); }
}

// 같은 사용자의 동시 PUT 이 서로 덮어쓰지 않도록 키별로 순서대로 처리
const queues = new Map();
export function serial(key, fn) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(key, next);
  next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
  return next;
}

/**
 * /api/settings 요청이면 처리하고 true, 아니면 false. 인증은 호출 측(index.js)에서 먼저 끝낸다.
 * PUT 은 부분 갱신: 저장된 값 위에 덮어쓴 뒤 스키마로 정규화한다.
 * /api/settings/background: GET(이미지), PUT(원본 바이트 업로드, 8MB), DELETE(제거)
 */
export async function handleSettings(req, res, pathname, user, json) {
  if (pathname !== '/api/settings' && pathname !== '/api/settings/background') return false;
  const key = userKey(user);
  if (!key) { json(res, 403, { error: 'no user' }); return true; }
  if (pathname === '/api/settings/background') { await handleBackground(req, res, key, json); return true; }
  if (req.method === 'GET') { json(res, 200, await load(key)); return true; }
  if (req.method !== 'PUT') { json(res, 405, { error: 'method not allowed' }); return true; }
  if (!sameOrigin(req)) { json(res, 403, { error: 'bad origin' }); return true; }
  if (Number(req.headers['content-length']) > MAX_BODY) { json(res, 413, { error: '설정이 너무 큽니다' }); return true; }
  let body;
  try { body = await readJson(req); } catch (e) { json(res, e.status || 400, { error: e.message }); return true; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { error: 'bad body' }); return true; }
  const value = await serial(key, async () => {
    const prev = await load(key);
    const merged = sanitize({ ...prev, ...body, bgVersion: prev.bgVersion }); // bgVersion 은 서버만 바꾼다
    await save(key, merged);
    return merged;
  });
  json(res, 200, value);
  return true;
}

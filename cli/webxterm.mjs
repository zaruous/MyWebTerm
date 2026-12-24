#!/usr/bin/env node
// webxterm CLI: webxterm 서버의 터미널에 로컬 터미널로 붙는다(Windows·Linux). 외부 의존성 없음(Node 22.4+ 내장 WebSocket·fetch).
// 프로토콜은 브라우저와 같다(/ws/term): C→S in/resize/claim/snap/ping, S→C snap/out/size/exit/pong.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomBytes } from 'node:crypto';

const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const DETACH_KEY = 0x1d; // Ctrl+]
const out = process.stdout;

// ---- 설정 파일 (서버 주소별 토큰) ----
const configDir = () => (process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'webxterm')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'webxterm'));
const configFile = () => path.join(configDir(), 'cli.json');

function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return { current: typeof c.current === 'string' ? c.current : null, servers: c.servers && typeof c.servers === 'object' ? c.servers : {} };
  } catch { return { current: null, servers: {} }; }
}
function saveConfig(c) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = `${configFile()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, configFile());
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

class CliError extends Error {}
const die = (msg) => { throw new CliError(msg); };

function normalizeBase(u) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`); } catch { die(`주소가 올바르지 않습니다: ${u}`); }
  url.hash = ''; url.search = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.toString();
}
const isLoopback = (base) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname);

// 사용할 서버: --server 옵션 > 마지막으로 로그인한 서버
function server(opts) {
  const c = loadConfig();
  const base = opts.server ? normalizeBase(opts.server) : c.current;
  if (!base) die('로그인한 서버가 없습니다. 먼저 실행하세요: webxterm login https://<webxterm 주소>/');
  const s = c.servers[base];
  if (!s?.token) die(`${base} 에 로그인하지 않았습니다. 실행하세요: webxterm login ${base}`);
  return { base, token: s.token, user: s.user };
}

// ---- HTTP ----
async function call({ base, token }, method, p, body) {
  let r;
  try {
    r = await fetch(new URL(p, base), {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), 'User-Agent': `webxterm-cli/${VERSION}` },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
  } catch (e) { die(`서버에 연결하지 못했습니다(${base}): ${e.cause?.code || e.message}`); }
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) die(`로그인이 만료되었거나 취소되었습니다. 다시 실행하세요: webxterm login ${base}`);
  if (!r.ok) die(d.error || `서버 오류 (${r.status})`);
  return d;
}

// ---- 업데이트 알림 ----
// 서버가 내려주는 CLI 버전이 더 새로우면 한 줄 알린다. 서버 응답이 늦어도 명령을 막지 않게 짧게 기다리고, 하루 한 번만 확인한다.
const newer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
};
async function updateNotice(base) {
  const c = loadConfig();
  const s = c.servers[base];
  if (!s) return;
  const now = Date.now();
  if (!(s.latest && newer(s.latest, VERSION)) && s.checkedAt && now - s.checkedAt < 86400_000) return;
  if (!s.checkedAt || now - s.checkedAt >= 86400_000) {
    try {
      const r = await fetch(new URL('cli/version.json', base), { signal: AbortSignal.timeout(1500), redirect: 'manual' });
      const d = await r.json();
      if (typeof d.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(d.version)) { s.latest = d.version; s.checkedAt = now; saveConfig(c); }
    } catch { return; }
  }
  if (s.latest && newer(s.latest, VERSION)) {
    console.error(`새 버전이 있습니다: ${VERSION} → ${s.latest}  업데이트: webxterm update`);
  }
}

// ---- 화면 너비(한글 등 넓은 글자 = 2칸) ----
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;
const width = (s) => [...s].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)));
function cut(s, w) {
  if (width(s) <= w) return s;
  let o = '';
  for (const ch of s) { if (width(o + ch) > w - 1) break; o += ch; }
  return `${o}…`;
}
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

async function sessions(srv) {
  const list = await call(srv, 'GET', 'api/sessions');
  return Array.isArray(list) ? list : [];
}

function printSessions(list) {
  if (!list.length) { console.log('터미널이 없습니다. 새로 만들기: webxterm new [이름]'); return; }
  const rows = list.map((s, i) => [
    String(i + 1), cut(s.name || '', 24), s.exited ? `종료(${s.exitCode ?? '?'})` : '실행 중',
    s.clients ? `${s.clients}곳` : '-', `${s.cols}x${s.rows}`, ago(s.lastActivity || s.createdAt), cut(s.title || s.cwd || '', 40),
  ]);
  const head = ['#', '이름', '상태', '접속', '크기', '활동', '제목/폴더'];
  const w = head.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i]))));
  console.log(head.map((h, i) => pad(h, w[i])).join('  '));
  for (const r of rows) console.log(r.map((c, i) => pad(c, w[i])).join('  '));
}

// 번호(1부터) · 이름 · id 앞부분(4자 이상) · 이름 일부(하나만 맞을 때)
function resolve(list, target) {
  const t = String(target);
  if (/^\d+$/.test(t) && +t >= 1 && +t <= list.length) return list[+t - 1];
  const exact = list.filter((s) => s.name === t);
  if (exact.length === 1) return exact[0];
  if (t.length >= 4) { const byId = list.filter((s) => s.id.startsWith(t)); if (byId.length === 1) return byId[0]; }
  const part = list.filter((s) => (s.name || '').toLowerCase().includes(t.toLowerCase()));
  if (part.length === 1) return part[0];
  die(part.length > 1 ? `'${t}' 에 맞는 터미널이 여러 개입니다. 번호로 고르세요 (webxterm ls).` : `'${t}' 터미널이 없습니다 (webxterm ls).`);
}

async function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: out });
  const ac = new AbortController();
  rl.on('SIGINT', () => ac.abort()); // Ctrl+C = 취소
  rl.on('close', () => ac.abort()); // Ctrl+D·입력 끝
  try { return (await rl.question(q, { signal: ac.signal })).trim(); } catch (e) {
    if (e?.name === 'AbortError') die('\n취소했습니다.');
    throw e;
  } finally { rl.close(); }
}

// ---- 명령 ----
async function cmdLogin(args, opts) {
  const c = loadConfig();
  const target = args[0] || opts.server || c.current;
  if (!target) die('사용법: webxterm login https://<webxterm 주소>/');
  const base = normalizeBase(target);
  if (new URL(base).protocol === 'http:' && !isLoopback(base)) console.warn('주의: https 가 아닌 주소입니다. 토큰이 암호화되지 않은 채 오갑니다.');

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  // 브라우저가 승인 결과(1회용 코드)를 돌려줄 이 PC 의 콜백 서버
  let done;
  const result = new Promise((res, rej) => { done = { res, rej }; });
  const srv = http.createServer((req, res) => {
    const u = URL.parse(req.url, 'http://127.0.0.1');
    if (!u || u.pathname !== '/callback') { res.writeHead(404).end(); return; }
    const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
    const denied = u.searchParams.get('error') === 'denied';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>webxterm</title><body style="font:16px system-ui;background:#0f0f11;color:#e8e8ea;display:grid;place-items:center;height:90vh"><p>${ok ? '로그인되었습니다. 이 창을 닫고 터미널로 돌아가세요.' : denied ? '거부했습니다.' : '잘못된 응답입니다. 다시 시도하세요.'}</p>`);
    if (u.searchParams.get('state') !== state) return; // 다른 요청은 무시하고 계속 기다린다
    if (ok) done.res(u.searchParams.get('code'));
    else done.rej(new CliError(denied ? '브라우저에서 거부했습니다.' : '승인 응답이 올바르지 않습니다.'));
  });
  await new Promise((res, rej) => srv.once('error', rej).listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  const auth = new URL('cli/authorize', base);
  for (const [k, v] of Object.entries({ port, state, challenge, name: opts.name || os.hostname(), platform: `${process.platform}-${process.arch}` })) auth.searchParams.set(k, String(v));

  console.log('브라우저에서 webxterm 로그인 후 "허용"을 누르세요.');
  console.log(`브라우저가 열리지 않으면 이 PC 의 브라우저로 직접 여세요:\n  ${auth}\n`);
  if (!opts['no-browser']) openBrowser(auth.toString());
  const timer = setTimeout(() => done.rej(new CliError('5분 안에 승인하지 않아 취소했습니다.')), 5 * 60_000);
  let code;
  try { code = await result; } finally { clearTimeout(timer); srv.close(); srv.closeAllConnections?.(); }

  let r, d;
  try {
    r = await fetch(new URL('api/cli/token', base), {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', 'User-Agent': `webxterm-cli/${VERSION}` },
      body: JSON.stringify({ code, verifier }),
    });
    d = await r.json().catch(() => ({}));
  } catch (e) { die(`서버에 연결하지 못했습니다: ${e.cause?.code || e.message}`); }
  if (!r.ok || typeof d.token !== 'string') die(d.error || `토큰을 받지 못했습니다 (${r.status})`);
  c.servers[base] = { token: d.token, user: d.user, at: Date.now() };
  c.current = base;
  saveConfig(c);
  console.log(`로그인했습니다: ${d.user?.name || d.user?.username} @ ${base}`);
  console.log(`(토큰은 마지막 사용 후 ${d.days}일 동안 유효합니다. 이제 실행하세요: webxterm attach)`);
}

function openBrowser(url) {
  try {
    let cmd, args;
    if (process.platform === 'win32') [cmd, args] = ['rundll32', ['url.dll,FileProtocolHandler', url]];
    else if (process.platform === 'darwin') [cmd, args] = ['open', [url]];
    else {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return; // 화면 없는 리눅스(ssh 등)
      [cmd, args] = ['xdg-open', [url]];
    }
    const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
    p.on('error', () => {});
    p.unref();
  } catch {}
}

async function cmdLogout(args, opts) {
  const c = loadConfig();
  const base = opts.server ? normalizeBase(opts.server) : c.current;
  if (!base || !c.servers[base]) { console.log('로그인한 서버가 없습니다.'); return; }
  try { await call({ base, token: c.servers[base].token }, 'POST', 'api/cli/logout'); } catch (e) { console.warn(`서버에서 토큰을 취소하지 못했습니다: ${e.message}`); }
  delete c.servers[base];
  if (c.current === base) c.current = Object.keys(c.servers)[0] || null;
  saveConfig(c);
  console.log(`로그아웃했습니다: ${base}`);
}

async function cmdWhoami(args, opts) {
  const srv = server(opts);
  const d = await call(srv, 'GET', 'api/cli/tokens');
  const me = d.tokens?.find((t) => t.current);
  console.log(`서버: ${srv.base}`);
  console.log(`계정: ${srv.user?.name || srv.user?.username || '?'}`);
  if (me) console.log(`기기: ${me.name} (토큰 만료: ${new Date(me.expiresAt).toLocaleString()})`);
}

// ---- 업데이트 ----
// 지금 실행 중인 CLI 가 설치된 npm prefix. 기본 위치가 아니어도(nvm·--prefix) 같은 곳을 업데이트하려고 구한다.
// npm 전역 설치 구조(<prefix>/lib/node_modules/webxterm-cli, Windows 는 <prefix>\node_modules\webxterm-cli)가 아니면 null
function installDir() {
  try { return path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))); } catch { return null; }
}
function installPrefix() {
  const dir = installDir();
  if (!dir || path.basename(dir) !== 'webxterm-cli' || path.basename(path.dirname(dir)) !== 'node_modules') return null;
  const up = path.dirname(path.dirname(dir));
  if (process.platform === 'win32') return up;
  return path.basename(up) === 'lib' ? path.dirname(up) : null;
}

// 서버가 내려주는 CLI 버전을 바로 확인해, 더 새로우면 npm 으로 이 CLI 를 다시 설치한다(로그인 없이도 된다)
async function cmdUpdate(args, opts) {
  const c = loadConfig();
  const base = opts.server ? normalizeBase(opts.server) : c.current;
  if (!base) die('서버 주소가 없습니다. 실행하세요: webxterm update --server https://<webxterm 주소>/');
  let latest;
  try {
    const r = await fetch(new URL('cli/version.json', base), { signal: AbortSignal.timeout(10_000), redirect: 'manual', headers: { 'User-Agent': `webxterm-cli/${VERSION}` } });
    const d = await r.json().catch(() => ({}));
    if (r.ok && typeof d.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(d.version)) latest = d.version;
  } catch (e) { die(`서버에 연결하지 못했습니다(${base}): ${e.cause?.code || (e.name === 'TimeoutError' ? '시간 초과' : e.message)}`); }
  if (!latest) die(`서버에서 CLI 버전을 확인하지 못했습니다(${base}).`);
  // 업데이트 알림이 같은 내용을 다시 확인하지 않게 적어 둔다
  const remember = () => { try { const n = loadConfig(); if (n.servers[base]) { n.servers[base].latest = latest; n.servers[base].checkedAt = Date.now(); saveConfig(n); } } catch {} };
  if (!newer(latest, VERSION) && !opts.force) {
    remember();
    console.log(`이미 최신입니다: ${VERSION} (서버 ${latest})`);
    return;
  }

  const url = new URL('cli/webxterm-cli.tgz', base).toString();
  const manual = `npm i -g ${url}`;
  const prefix = installPrefix();
  if (!prefix) die(`npm 으로 전역 설치한 CLI 가 아니어서 자동으로 업데이트할 수 없습니다. 직접 실행하세요: ${manual}`);
  const win = process.platform === 'win32';
  // Windows 의 npm 은 npm.cmd 라 셸을 거쳐야 한다 → 셸이 해석할 글자가 든 주소·경로는 넘기지 않는다
  if (win && (/[^\w.\-~:/\[\]@]/.test(url) || /["%&|<>^!]/.test(prefix))) die(`이 주소·설치 경로로는 자동으로 업데이트할 수 없습니다. 직접 실행하세요: ${manual}`);
  const same = latest === VERSION;
  console.log(same ? `다시 설치합니다: ${latest}` : `업데이트합니다: ${VERSION} → ${latest}`);
  const code = await new Promise((res) => {
    const p = win
      ? spawn(`npm i -g --prefix "${prefix}" ${url}`, { stdio: 'inherit', shell: true })
      : spawn('npm', ['i', '-g', '--prefix', prefix, url], { stdio: 'inherit' });
    p.on('error', () => res(-1));
    p.on('exit', (n) => res(n ?? 1));
  });
  if (code === -1) die(`npm 을 실행하지 못했습니다. 직접 실행하세요: ${manual}`);
  if (code !== 0) die(`npm 이 실패했습니다(코드 ${code}). 직접 실행하세요: ${manual}`);
  let now = null;
  try { now = JSON.parse(fs.readFileSync(path.join(installDir(), 'package.json'), 'utf8')).version; } catch {}
  if (now !== latest) die(`설치는 끝났지만 이 CLI 의 버전이 ${now || '?'} 입니다(기대 ${latest}). 확인: webxterm --version`);
  remember();
  console.log(same ? `다시 설치했습니다: ${latest}` : `업데이트했습니다: ${VERSION} → ${latest}`);
}

async function cmdLs(args, opts) { printSessions(await sessions(server(opts))); }

async function cmdNew(args, opts) {
  const srv = server(opts);
  const s = await call(srv, 'POST', 'api/sessions', {
    name: args[0], cwd: opts.cwd, cols: out.columns || 120, rows: out.rows || 30,
  });
  if (opts['no-attach']) { console.log(`만들었습니다: ${s.name}`); return; }
  return attach(srv, s, opts);
}

async function cmdRm(args, opts) {
  if (!args[0]) die('사용법: webxterm rm <번호|이름>');
  const srv = server(opts);
  const s = resolve(await sessions(srv), args[0]);
  if (!opts.yes) {
    const a = await ask(`'${s.name}' 터미널을 종료할까요? 실행 중인 프로그램도 끝납니다 [y/N] `);
    if (!/^y(es)?$/i.test(a)) { console.log('취소했습니다.'); return; }
  }
  await call(srv, 'DELETE', `api/sessions/${s.id}`);
  console.log(`종료했습니다: ${s.name}`);
}

async function cmdAttach(args, opts) {
  const srv = server(opts);
  const list = await sessions(srv);
  let s;
  if (args[0]) s = resolve(list, args[0]);
  else if (!list.length) {
    const a = await ask('터미널이 없습니다. 새로 만들까요? [Y/n] ');
    if (/^n/i.test(a)) return;
    return cmdNew([], opts);
  } else if (list.length === 1) s = list[0];
  else {
    printSessions(list);
    const a = await ask('\n붙을 터미널 번호 (Enter = 1, n = 새 터미널): ');
    if (/^n$/i.test(a)) return cmdNew([], opts);
    s = resolve(list, a || '1');
  }
  return attach(srv, s, opts);
}

// ---- 터미널 붙기 ----
// 로컬 터미널을 원래대로: 대체 화면·마우스·붙여넣기 모드 등 원격 앱이 켜 둔 모드를 끈다
// 대체 화면 나가기(?1049l)는 대체 화면이 아닐 때도 저장된 커서(기본 맨 위)로 돌아가고, 스크롤 영역 초기화(CSI r)도 커서를 맨 위로 옮긴다.
// 그래서 커서 저장(ESC 7)·복원(ESC 8)으로 감싼다 — 안내 문구가 화면 위쪽 내용을 덮어쓰지 않게.
// (대체 화면이었으면 ESC 7 은 대체 화면 쪽에 저장되고, ESC 8 은 일반 화면에서 ?1049h 때 저장된 위치로 돌아간다)
const RESET_MODES = '\x1b7\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?2004l'
  + '\x1b[?1l\x1b>\x1b[?7h\x1b[?25h\x1b[r\x1b8\x1b[0m\x1b[ q';

function attach(srv, session, opts) {
  const stdin = process.stdin;
  if (!stdin.isTTY || !out.isTTY) die('터미널(TTY)에서 실행해야 합니다.');
  const lines = opts.lines === undefined ? 1000 : Number(opts.lines); // parse 에서 검사함
  const wsBase = new URL(`ws/term?id=${encodeURIComponent(session.id)}`, srv.base);
  wsBase.protocol = wsBase.protocol === 'https:' ? 'wss:' : 'ws:';

  return new Promise((resolveDone, rejectDone) => {
    let ws = null, seq = 0, mine = false, opened = false, finished = false;
    let retry = 0, retryTimer = null, pingTimer = null, pongAt = 0, notice = false, lostSize = false;
    let gotSnap = false, exitCode; // exitCode: 서버가 알린 셸 종료 코드(undefined = 아직 실행 중)
    const decoder = new StringDecoder('utf8');
    const size = () => ({ cols: out.columns || 80, rows: out.rows || 24 });
    const sendMsg = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };
    const title = (t) => out.write(`\x1b]0;${t.replace(/[\x00-\x1f\x7f-\x9f]/g, '')}\x07`); // C0·C1 제어 문자 제거
    // 서버 터미널이 Windows(ConPTY)면 시작할 때 win32-input-mode(ESC[?9001h)를 켜 달라고 한다. 이걸 로컬 터미널에 넘기면
    // 이 창의 키 입력 방식이 바뀌어 방향키·Ctrl+] 가 깨지므로 걸러 낸다. 메시지 끝에서 잘린 조각은 다음 메시지와 이어 본다.
    let held = '';
    const toLocal = (d) => {
      d = held + d; held = '';
      const cut = /\x1b(?:\[(?:\?(?:9(?:0(?:0(?:1)?)?)?)?)?)?$/.exec(d);
      if (cut) { held = cut[0]; d = d.slice(0, cut.index); }
      return d.replace(/\x1b\[\?9001[hl]/g, '');
    };
    const requestSnap = () => { const { cols, rows } = size(); sendMsg({ t: 'snap', seq: ++seq, lines, cols, rows, exact: true }); };

    const finish = (msg, err) => {
      if (finished) return;
      finished = true;
      clearTimeout(retryTimer); clearInterval(pingTimer);
      try { ws?.close(); } catch {}
      out.removeListener('resize', onResize);
      stdin.removeListener('data', onData);
      for (const sig of SIGNALS) process.removeListener(sig, onSignal);
      process.removeListener('exit', onExit);
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
      out.write(`${RESET_MODES}\x1b]0;\x07\r\n`);
      if (msg) out.write(`${msg}\r\n`);
      if (err) rejectDone(new CliError(err)); else resolveDone();
    };

    const onResize = () => { const { cols, rows } = size(); sendMsg({ t: 'resize', cols, rows, exact: true }); };
    const onData = (buf) => {
      const i = buf.indexOf(DETACH_KEY);
      const chunk = i >= 0 ? buf.subarray(0, i) : buf;
      if (chunk.length && ws?.readyState === 1) {
        if (!mine) sendMsg({ t: 'claim' }); // 이 창에서 조작했다 → 크기 주인으로
        const d = decoder.write(chunk);
        if (d) sendMsg({ t: 'in', d });
      }
      if (i >= 0) finish(`[분리됨] '${session.name}' 은(는) 서버에서 계속 실행 중입니다. 다시 붙기: webxterm attach ${JSON.stringify(session.name)}`);
    };

    const connect = () => {
      if (finished) return;
      try {
        ws = new WebSocket(wsBase, { headers: { Authorization: `Bearer ${srv.token}`, 'User-Agent': `webxterm-cli/${VERSION}` } });
      } catch (e) { return finish(null, `연결하지 못했습니다: ${e.message}`); }
      ws.onopen = () => {
        clearTimeout(connectTimer);
        opened = true; retry = 0;
        if (notice) { notice = false; title(`${session.name} · webxterm`); }
        const { cols, rows } = size();
        // 크기 알림 → 크기 주인 요청 → 화면(snapshot) 요청. 서버가 새 크기로 바꾼 뒤의 화면을 받는다
        sendMsg({ t: 'resize', cols, rows, exact: true });
        sendMsg({ t: 'claim' });
        requestSnap();
        pongAt = Date.now();
        clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          // 응답 없는 연결(네트워크가 조용히 끊김)은 닫고 다시 붙는다
          if (Date.now() - pongAt > 45_000) { try { sock.close(); } catch {} onClosed({ code: 1006 }); return; }
          sendMsg({ t: 'ping' });
        }, 15_000);
      };
      ws.onmessage = (ev) => {
        if (finished || ws !== sock) return; // 끝낸 뒤·이전 연결에서 늦게 도착한 메시지는 쓰지 않는다
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        pongAt = Date.now();
        if (!m || typeof m !== 'object') return;
        if (m.t === 'out') { if (typeof m.d === 'string') out.write(toLocal(m.d)); }
        else if (m.t === 'snap') {
          if (m.seq !== 0 && m.seq !== seq) return; // 지난 요청의 응답
          if (typeof m.data !== 'string') return;
          // 처음 붙을 때는 보이는 화면만 지우고, 다시 맞출 때(재연결·밀림 복구)는 로컬 스크롤 기록도 지워 중복을 막는다
          out.write(`${RESET_MODES}\x1b[H\x1b[2J${gotSnap ? '\x1b[3J' : ''}`);
          gotSnap = true;
          held = '';
          out.write(toLocal(m.data));
          if (exitCode !== undefined) finish(`[터미널이 종료되었습니다 (코드 ${exitCode ?? '?'})]`); // 종료된 터미널: 마지막 화면을 보여 준 뒤 끝냄
        } else if (m.t === 'size') {
          // 다른 화면(휴대폰·브라우저)이 크기를 가져가면 그 크기로 그려져 이 창에서는 어긋나 보인다 → 제목에 표시.
          // 이 창에서 다시 조작해 크기를 되찾으면 서버 화면을 새로 받아 깨끗하게 다시 그린다.
          if (!m.mine) { if (gotSnap) lostSize = true; title(`[다른 화면 크기 ${m.cols}x${m.rows}] ${session.name} · webxterm`); }
          else if (!mine) {
            title(`${session.name} · webxterm`);
            if (lostSize) { lostSize = false; requestSnap(); }
          }
          mine = !!m.mine;
        }
        else if (m.t === 'exit') {
          // 이미 종료된 터미널에 붙으면 서버는 exit 를 snapshot 보다 먼저 보낸다 → 화면을 받은 뒤 끝낸다
          exitCode = Number.isInteger(m.code) ? m.code : null;
          if (gotSnap) finish(`[터미널이 종료되었습니다 (코드 ${exitCode ?? '?'})]`);
        }
      };
      // 연결이 끝나면 한 번만 처리한다. Node 22 내장 WebSocket 은 접속 자체가 실패하면 error 만 내고 close 를 내지 않아
      // (readyState 가 CONNECTING 에 머묾) error·close·접속 시간 초과를 모두 여기로 모은다.
      const sock = ws;
      let closed = false;
      const connectTimer = setTimeout(() => { if (!opened && ws === sock) { try { sock.close(); } catch {} onClosed({ code: 1006 }); } }, 15_000);
      const onClosed = async (ev) => {
        if (closed) return;
        closed = true;
        clearTimeout(connectTimer);
        clearInterval(pingTimer);
        if (finished || ws !== sock) return;
        if (ev.code === 4000) return finish('[터미널이 삭제되었습니다]');
        if (ev.code === 4401) return finish(null, `로그인이 만료되었거나 취소되었습니다. 다시 실행하세요: webxterm login ${srv.base}`);
        if (!opened) {
          // 업그레이드 거절은 상태 코드를 알 수 없으므로 HTTP 로 원인을 확인한다
          try {
            const list = await sessions(srv);
            if (!list.some((s) => s.id === session.id)) return finish(null, '터미널이 없습니다(이미 종료됨).');
          } catch (e) { if (e instanceof CliError && /로그인/.test(e.message)) return finish(null, e.message); }
          if (finished) return; // 확인하는 사이 Ctrl+] 로 빠져나간 경우
        }
        if (!notice) { notice = true; title(`[연결 끊김] ${session.name}`); out.write(`\r\n\x1b[7m[연결이 끊겼습니다 — 다시 연결 중… (Ctrl+] 로 그만두기)]\x1b[0m\r\n`); }
        opened = false;
        const wait = Math.min(10_000, 500 * 2 ** retry++);
        retryTimer = setTimeout(connect, wait);
      };
      ws.onclose = (ev) => onClosed(ev);
      ws.onerror = () => { if (sock.readyState !== 1) onClosed({ code: 1006 }); }; // 열린 뒤의 오류는 close 가 뒤따른다
    };

    // 밖에서 끝내거나(창 닫기·kill) 예기치 않게 끝나도 로컬 터미널을 원래대로(raw 모드·대체 화면·마우스 해제)
    const SIGNALS = process.platform === 'win32' ? ['SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGTERM', 'SIGHUP'];
    const onSignal = () => { finish('[종료 신호를 받아 끝냅니다]'); process.exit(1); };
    const onExit = () => { if (!finished) { try { stdin.setRawMode(false); } catch {} out.write(RESET_MODES); } };
    for (const sig of SIGNALS) process.on(sig, onSignal);
    process.on('exit', onExit);

    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    out.on('resize', onResize);
    title(`${session.name} · webxterm`);
    connect();
  });
}

// ---- 인자 ----
const HELP = `webxterm ${VERSION} — webxterm 터미널에 로컬 터미널로 붙기

사용법:
  webxterm login <주소>          브라우저로 승인해 로그인 (예: webxterm login https://host/)
  webxterm ls                    내 터미널 목록
  webxterm attach [대상]         터미널에 붙기 (대상: 번호·이름·id 앞부분, 생략하면 고르기)
  webxterm new [이름]            새 터미널을 만들고 붙기
  webxterm rm <대상>             터미널 종료
  webxterm whoami                로그인한 서버·계정
  webxterm logout                이 기기의 토큰 취소
  webxterm update                서버의 새 버전으로 이 CLI 업데이트

옵션:
  -s, --server <주소>            다른 서버 (기본: 마지막으로 로그인한 서버)
  --lines <N>                    붙을 때 받아 올 기록 줄 수 (기본 1000)
  --cwd <폴더>                   new: 시작 폴더
  --name <기기 이름>             login: 웹 설정에 보일 이 기기 이름 (기본: 컴퓨터 이름)
  --no-browser                   login: 브라우저를 열지 않고 주소만 출력
  -y, --yes                      rm: 확인 없이
  --force                        update: 같은 버전이어도 다시 설치

붙은 상태에서 Ctrl+] 를 누르면 빠져나온다(터미널은 서버에서 계속 실행).
짧은 이름 wxt 도 같다.`;

function parse(argv) {
  const args = [], opts = {};
  const alias = { s: 'server', y: 'yes', h: 'help', v: 'version' };
  const flags = new Set(['yes', 'help', 'version', 'no-attach', 'no-browser', 'force']);
  const valued = new Set(['server', 'lines', 'cwd', 'name']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    const m = /^--?([\w-]+)(?:=(.*))?$/.exec(a);
    if (!m || /^-\d/.test(a)) { args.push(a); continue; }
    const k = alias[m[1]] || m[1];
    if (flags.has(k)) { opts[k] = true; continue; }
    if (!valued.has(k)) die(`알 수 없는 옵션: ${a} (webxterm help)`);
    const v = m[2] ?? argv[++i];
    if (v === undefined || (m[2] === undefined && /^-/.test(v) && !/^-\d/.test(v))) die(`${a} 다음에 값이 필요합니다.`);
    opts[k] = v;
  }
  if (opts.lines !== undefined && !(/^\d+$/.test(opts.lines) && +opts.lines <= 100000)) die('--lines 는 0~100000 사이 정수여야 합니다.');
  return { args, opts };
}

const COMMANDS = {
  login: cmdLogin, logout: cmdLogout, whoami: cmdWhoami,
  ls: cmdLs, list: cmdLs, attach: cmdAttach, a: cmdAttach, new: cmdNew, rm: cmdRm, kill: cmdRm,
  update: cmdUpdate, upgrade: cmdUpdate,
};

// 붙기 전에(화면이 바뀌기 전에) 업데이트 알림. 실패해도 명령은 그대로
async function notice(opts) {
  try { const c = loadConfig(); const base = opts.server ? normalizeBase(opts.server) : c.current; if (base) await updateNotice(base); } catch {}
}

async function main() {
  const { args, opts } = parse(process.argv.slice(2));
  if (opts.version) { console.log(VERSION); return; }
  const name = args.shift();
  if (opts.help || name === 'help') { console.log(HELP); return; }
  if (!name) {
    if (!loadConfig().current) { console.log(HELP); return; }
    await notice(opts);
    return cmdAttach([], opts);
  }
  const fn = COMMANDS[name];
  if (!fn) die(`알 수 없는 명령: ${name}\n\n${HELP}`);
  if (!['login', 'logout', 'update', 'upgrade'].includes(name)) await notice(opts);
  return fn(args, opts);
}

main().then(() => process.exit(0), (e) => {
  if (e instanceof CliError) console.error(e.message);
  else console.error(e?.stack || e);
  process.exit(1);
});

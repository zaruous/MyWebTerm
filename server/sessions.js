// 터미널 세션: PTY + 서버측 헤드리스 터미널(전체 스크롤백 보관).
// 웹 클라이언트는 최근 N줄만 받고, 위로 스크롤하면 더 많은 줄을 요청한다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import pty from 'node-pty';
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';

const { Terminal } = headless;
const { SerializeAddon } = serialize;

// 정수 환경변수: 비어 있으면 기본값, 숫자가 아니거나 범위 밖이면 예외(→ index.js 가 시작 거부)
export function intEnv(name, lo, hi, def) {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return def;
  const v = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || v < lo || v > hi) throw new Error(`${name}=${raw} 은(는) ${lo}~${hi} 사이의 정수여야 합니다`);
  return v;
}

// pty 흐름 제어: 헤드리스 터미널이 아직 처리하지 못한 출력이 HIGH 를 넘으면 pty 읽기를 멈추고 LOW 아래로 내려가면 재개한다.
// (헤드리스 write 는 대기 데이터가 5천만 자를 넘으면 예외를 던진다 — 리눅스 pty 는 파싱보다 빨리 읽히므로 필수)
// 클라이언트 전송 속도와는 묶지 않는다(느린 클라이언트 하나가 세션 전체를 멈추지 않도록, 느린 쪽은 index.js 에서 끊는다).
const BACKLOG_HIGH = 2 * 1024 * 1024;
const BACKLOG_LOW = 200 * 1024;
// 출력 묶음 전송: 작은 pty 조각을 모아 FLUSH_MS 또는 FLUSH_BYTES 마다 한 프레임으로 보낸다
const FLUSH_MS = 4;
const FLUSH_BYTES = 64 * 1024;
// 제목(meta) 변경 알림은 세션당 초당 최대 4회(마지막 값은 반드시 전달)
const META_INTERVAL_MS = 250;
const CWD_TIMEOUT_MS = 2000;
// xterm 이 스스로 보내는 응답(포커스 보고, 커서 위치·장치 속성·색 응답). 사용자의 키 입력으로 치지 않는다
const AUTO_REPLY = /^(?:\x1b\[[IO]|\x1b\[[?>]?[\d;]*[cRn]|\x1b\[\?[\d;]*\$y|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

// 마우스 보고(마우스를 쓰는 앱 위에서 움직이기만 해도 온다). 키 입력·벨 확인으로 치지 않는다. 누르기는 화면이 따로 확인으로 알린다
const MOUSE_REPORT = /^(?:\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\s\S]{3})+$/;

import { insideHome } from './accounts.js';

function defaultShell(account) {
  if (process.env.WEBXTERM_SHELL) return process.env.WEBXTERM_SHELL;
  if (account?.separated) return account.shell;
  if (process.platform === 'win32') return 'powershell.exe';
  return process.env.SHELL || '/bin/bash';
}

// Linux/macOS: 알려진 셸은 로그인 셸(-l)로 띄운다. systemd 서비스 환경은 PATH 등이 최소한이라
// ssh 접속처럼 /etc/profile, ~/.profile(~/.bash_profile)을 읽어야 평소 쓰던 환경이 된다.
const LOGIN_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'mksh', 'fish']);
function defaultArgs(shell) {
  if (process.platform === 'win32') return [];
  return LOGIN_SHELLS.has(path.basename(shell)) ? ['-l'] : [];
}

// 셸에 넘길 환경: 서버 설정(비밀값 포함)과 systemd 내부 변수는 빼고, 터미널/로캘 변수를 채운다.
// PORT/HOST 를 남기면 터미널에서 띄운 다른 개발 서버가 webxterm 포트를 쓰려 하므로 함께 뺀다.
const HIDDEN_ENV = /^(GITLAB_|WEBXTERM_)|^(PORT|HOST|INVOCATION_ID|JOURNAL_STREAM|NOTIFY_SOCKET|MANAGERPID|SYSTEMD_EXEC_PID|WATCHDOG_PID|WATCHDOG_USEC)$/;
function shellEnv(account) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!HIDDEN_ENV.test(k)) env[k] = v;
  if (account?.separated) Object.assign(env, { HOME: account.home, USER: account.name, LOGNAME: account.name, SHELL: account.shell });
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  // 로캘이 비어 있으면(최소 환경의 서비스) 한글이 깨지므로 UTF-8 로 둔다. 로그인 셸이 /etc/profile 등에서 다시 덮을 수 있다.
  if (process.platform !== 'win32' && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = 'C.UTF-8';
  return env;
}

// 시작 폴더: 절대 경로로 바꾸고, 없거나 폴더가 아니면 홈 폴더로 대신한다(오류 대신 폴백).
// 실제로 쓰인 경로는 info().cwd 로 클라이언트에 돌아간다.
// 비동기 + 시간 제한: 응답 없는 네트워크 드라이브 등에서 이벤트 루프(모든 사용자)가 멈추지 않게, 시간을 넘기면 홈으로 대신한다.
export async function resolveCwd(cwd, account, timeoutMs = CWD_TIMEOUT_MS) {
  const home = account?.home ?? os.homedir();
  if (typeof cwd !== 'string' || !cwd.trim()) return home;
  let p = cwd.trim();
  if (p === '~') p = home;
  else if (/^~[\\/]/.test(p)) p = path.join(home, p.slice(2));
  p = path.resolve(p);
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(r, timeoutMs, null); });
  const st = await Promise.race([fs.promises.stat(p).catch(() => null), timeout]);
  clearTimeout(timer);
  if (!st?.isDirectory()) return home;
  return (await insideHome(account, p)) ? p : home; // 분리 계정: 홈 밖은 홈으로
}

class Session extends EventEmitter {
  constructor({ name, workspace = '', cwd, cols = 120, rows = 30, shell, args, scrollback, account, tallRows = 0 }) {
    super();
    this.id = randomUUID();
    this.owner = account?.key ?? 'local'; // 이 터미널의 주인(목록·열기·이름 변경·종료는 주인만)
    this.name = name;
    this.workspace = workspace; // 화면에서 나누어 보는 단위(settings.js workspaces 의 id, '' = 기본). 권한과는 무관
    this.cwd = cwd; // SessionManager.create 가 resolveCwd 로 확인한 경로
    this.shell = shell || defaultShell(account);
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.exited = false;
    this.exitCode = null;
    this.clients = new Set();
    this.sizeOwner = null; // 터미널 크기를 정하는 화면(마지막으로 조작한 쪽)
    // 보이는 줄 수보다 크게 잡는 터미널 높이(0 = 끔). 긴 답도 '화면 안'에 있게 해서 크기가 바뀌어도 Claude Code 가
    // 다시 그릴 때 지울 수 있게 한다(#3). 화면은 그중 내용이 있는 아래쪽만 보여 주고 위쪽은 스크롤로 본다.
    this.tallRows = tallRows;
    rows = Math.max(rows, tallRows);

    this.term = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.lastMeta = 0;
    this.metaTimer = null;
    this.term.onTitleChange((t) => { this.title = t; this.emitMetaThrottled(); });
    // 벨: 작업이 끝났거나 확인을 기다린다는 신호(알릴지는 notify.js 가 정한다). 데스크톱 알림 시퀀스도 벨로 본다.
    // 보낸 글은 알림에 쓰지 않는다(잠금 화면에 보일 수 있음). OSC 9;4 는 진행률 표시라 뺀다.
    this.lastInput = 0; // 사용자가 마지막으로 키를 입력한 시각
    this.bellAt = 0; // 확인하지 않은 벨의 시각(0 = 없음). 화면의 초록 표시
    this.notifiedAt = 0; // 마지막으로 알린(안내 막대·푸시) 시각
    this.ackSeq = 0; // 확인한 횟수(벨을 판단하는 사이 확인했는지 보는 용도)
    this.term.onBell(() => this.emit('bell'));
    this.term.parser.registerOscHandler(9, (d) => { if (!/^\d+(;|$)/.test(d)) this.emit('bell'); return true; });
    this.term.parser.registerOscHandler(777, (d) => { if (d.startsWith('notify;')) this.emit('bell'); return true; });
    // 전체 화면 앱(vim·less·htop 등, alternate 버퍼)은 화면 전체에 그리므로 보이는 크기로 줄였다가, 나오면 다시 키운다.
    // 출력 처리 중에 불리므로 크기 변경은 그 뒤로 미룬다.
    this.term.buffer.onBufferChange((b) => {
      if (this.tallRows) setTimeout(() => this.fitOwner(b.type === 'alternate' ? '전체 화면 앱 시작' : '전체 화면 앱 끝'));
    });

    this.backlog = 0; // 헤드리스가 아직 처리하지 못한 글자 수
    this.paused = false;
    this.outQ = [];
    this.outLen = 0;
    this.flushTimer = null;

    this.pty = pty.spawn(this.shell, args ?? defaultArgs(this.shell), {
      name: 'xterm-256color', cols, rows, cwd: this.cwd, env: shellEnv(account),
      ...(account?.separated ? { uid: account.uid, gid: account.gid } : {}),
    });
    this.pty.onData((data) => {
      this.lastActivity = Date.now();
      this.backlog += data.length;
      try {
        this.term.write(data, () => {
          this.backlog -= data.length;
          if (this.paused && this.backlog < BACKLOG_LOW) { this.paused = false; try { this.pty.resume(); } catch {} }
        });
      } catch (e) {
        // 흐름 제어로 생기지 않아야 하지만, 생겨도 서버 전체가 죽지 않게 한다(헤드리스 스크롤백만 일부 누락)
        this.backlog -= data.length;
        console.error(`[session ${this.id}] 헤드리스 write 실패:`, e.message);
      }
      if (!this.paused && this.backlog > BACKLOG_HIGH) { this.paused = true; try { this.pty.pause(); } catch {} }
      this.outQ.push(data);
      this.outLen += data.length;
      if (this.outLen >= FLUSH_BYTES) this.flushOutput();
      else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushOutput(), FLUSH_MS);
    });
    this.pty.onExit(({ exitCode }) => {
      this.flushOutput();
      this.exited = true;
      this.exitCode = exitCode;
      for (const c of this.clients) c.exit(exitCode);
      this.emit('exit');
      this.emitMeta();
    });
  }

  /** 모아 둔 출력을 지금 클라이언트들에 보낸다. snapshot 요청 처리 전에도 불러 순서를 맞춘다. */
  flushOutput() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.outQ.length) return;
    const d = this.outQ.length === 1 ? this.outQ[0] : this.outQ.join('');
    this.outQ = [];
    this.outLen = 0;
    for (const c of this.clients) c.output(d);
  }

  emitMeta() {
    if (this.metaTimer) { clearTimeout(this.metaTimer); this.metaTimer = null; }
    this.lastMeta = Date.now();
    this.emit('meta');
  }

  // 초당 META_INTERVAL_MS 간격으로 제한하되, 마지막 변경은 trailing 으로 반드시 보낸다
  emitMetaThrottled() {
    const wait = this.lastMeta + META_INTERVAL_MS - Date.now();
    if (wait <= 0) this.emitMeta();
    else if (!this.metaTimer) this.metaTimer = setTimeout(() => { this.metaTimer = null; this.emitMeta(); }, wait);
  }

  get cols() { return this.term.cols; }
  get rows() { return this.term.rows; }

  info() {
    return {
      id: this.id, name: this.name, workspace: this.workspace, title: this.title || '', cwd: this.cwd, shell: this.shell,
      createdAt: this.createdAt, lastActivity: this.lastActivity,
      exited: this.exited, exitCode: this.exitCode, clients: this.clients.size,
      cols: this.cols, rows: this.rows, bellAt: this.bellAt,
    };
  }

  write(data) {
    if (this.exited) return;
    if (!AUTO_REPLY.test(data) && !MOUSE_REPORT.test(data)) { this.lastInput = Date.now(); if (this.bellAt) this.emit('input'); } // 입력 = 벨 확인
    this.pty.write(data);
  }

  /**
   * 터미널 크기를 바꾼다. 크기가 바뀌면 Claude Code 는 화면에 남은 마지막 답 전체를 새 폭으로 다시 그리는데,
   * 답이 화면보다 길면 이미 위쪽 기록으로 올라간 예전 모양은 지울 수 없어 중복으로 남는다(#3, 실제 Claude Code 로 재현).
   * 그래서 언제·무엇 때문에 크기가 바뀌었는지 로그로 남긴다(중복이 보인 시각과 맞춰 원인 확인).
   */
  resize(cols, rows, reason = '') {
    cols = Math.max(2, Math.min(1000, cols | 0));
    rows = Math.max(2, Math.min(500, rows | 0));
    if (cols === this.cols && rows === this.rows) return;
    if (this.sized) console.log(`[session ${this.id.slice(0, 8)}] 크기 ${this.cols}x${this.rows} → ${cols}x${rows}${reason ? ` (${reason})` : ''}`);
    this.sized = true; // 첫 크기 지정(화면이 처음 붙을 때)은 로그에서 뺀다
    this.term.resize(cols, rows);
    if (!this.exited) this.pty.resize(cols, rows);
    this.announceSize();
  }

  // 터미널 크기는 하나뿐이라, 여러 화면이 붙어 있으면 '마지막으로 조작한 화면(sizeOwner)'의 크기를 쓴다.
  // 다른 화면은 이 크기를 그대로 따라 그린다(남으면 비고, 모자라면 잘림) — 출력이 깨지지 않게.
  announceSize() {
    for (const c of this.clients) c.size?.(this.cols, this.rows, c === this.sizeOwner);
  }

  // 크기 주인 화면이 원하는 크기에 맞춘다. 높이는 tallRows 만큼 넉넉하게(전체 화면 앱이 떠 있으면 보이는 그대로).
  fitOwner(reason) {
    const w = this.sizeOwner?.want;
    if (!w || this.killed) return;
    const alt = this.term.buffer.active.type === 'alternate';
    // CLI(exact)는 로컬 터미널 창 크기 그대로 — 더 높으면 로컬 화면 밖으로 커서가 나가 깨진다
    this.resize(w.cols, alt || this.sizeOwner.exact ? w.rows : Math.max(w.rows, this.tallRows), reason);
  }

  // 화면이 원하는 크기(자기 영역에 맞는 칸 수)를 알린다. 주인이 없으면 주인이 된다.
  setWant(client, cols, rows) {
    client.want = { cols, rows };
    if (!this.clients.has(this.sizeOwner)) { this.sizeOwner = client; this.announceSize(); }
    if (this.sizeOwner === client) this.fitOwner('화면 크기 변경');
  }

  // 사용자가 이 화면을 조작했다 → 크기 주인으로
  claimSize(client) {
    if (this.sizeOwner === client || !this.clients.has(client)) return;
    this.sizeOwner = client;
    this.announceSize();
    this.fitOwner('다른 화면이 크기 가져감');
  }

  // 화면이 떨어졌다. 주인이었으면 남은 화면 중 마지막으로 조작한 쪽에 넘긴다.
  removeClient(client) {
    this.clients.delete(client);
    if (this.sizeOwner !== client) return;
    let next = null;
    for (const c of this.clients) if (c.want && (!next || (c.active || 0) > (next.active || 0))) next = c;
    this.sizeOwner = next;
    this.announceSize();
    this.fitOwner('크기 주인 화면이 떠남');
  }

  /**
   * 마지막 `lines`줄의 스크롤백 + 현재 화면을 ANSI로 직렬화한다.
   * 헤드리스 write 큐는 FIFO이므로 빈 write의 콜백 시점에 직렬화하면
   * 그 이전 출력은 모두 포함되고, 이후 출력은 client가 따로 버퍼링한다.
   */
  snapshot(lines, cb) {
    this.term.write('', () => {
      const buf = this.term.buffer.normal;
      const available = Math.max(0, buf.length - this.term.rows);
      const n = Math.min(Math.max(0, lines | 0), available);
      const data = this.serializer.serialize({ scrollback: n });
      cb({ data, lines: n, total: available, hasMore: n < available, cols: this.cols, rows: this.rows });
    });
  }

  /**
   * 클라이언트가 아직 받지 않은 스크롤백(아래에서 `before`줄 위쪽)에서 q 를 찾는다(일반 글자 검색, 정규식 아님).
   * 자동 줄바꿈으로 이어진 줄은 한 줄로 보고 찾는다. 결과: { count: 찾은 줄 수, need: 가장 가까운 결과까지 받아야 할 스크롤백 줄 수(없으면 0) }
   */
  find(q, caseSensitive, before, cb) {
    this.term.write('', () => {
      const buf = this.term.buffer.normal;
      const available = Math.max(0, buf.length - this.term.rows);
      const limit = available - Math.max(0, before | 0); // 이 줄보다 위(작은 번호)에서 시작하는 줄만
      const needle = caseSensitive ? q : q.toLowerCase();
      let count = 0, nearest = -1;
      let y = 0;
      while (y < limit) {
        const start = y;
        let text = buf.getLine(y)?.translateToString(true) ?? '';
        while (y + 1 < buf.length && buf.getLine(y + 1)?.isWrapped) text += buf.getLine(++y)?.translateToString(true) ?? '';
        y++;
        if ((caseSensitive ? text : text.toLowerCase()).includes(needle)) { count++; nearest = start; }
      }
      cb({ count, need: nearest < 0 ? 0 : available - nearest });
    });
  }

  kill() {
    this.killed = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.metaTimer);
    if (!this.exited) { try { this.pty.kill(); } catch {} }
    this.term.dispose();
  }
}

export class SessionManager extends EventEmitter {
  constructor({ scrollback = 10000, maxSessions = 30, tallRows = 0 } = {}) {
    super();
    this.sessions = new Map();
    this.counters = new Map(); // 주인별 '터미널 N' 번호
    this.scrollback = scrollback;
    this.maxSessions = maxSessions; // 서버 전체 상한
    this.tallRows = tallRows; // 터미널 높이 하한(보이는 줄 수보다 크게, Session 참고)
    this.creating = new Map(); // 주인별 cwd 확인 대기 중인 생성 요청(동시 요청이 상한을 넘지 않도록 자리 예약)
  }

  // 변경 알림에는 주인을 붙여, 이벤트 소켓이 자기 터미널 것만 받게 한다
  notify(type, s, extra = {}) { this.emit('change', { type, owner: s.owner, ...(type === 'remove' ? { id: s.id } : { session: s.info() }), ...extra }); }

  list(owner) {
    return [...this.sessions.values()].filter((s) => owner == null || s.owner === owner)
      .map((s) => s.info()).sort((a, b) => a.createdAt - b.createdAt);
  }

  count(owner) { let n = 0; for (const s of this.sessions.values()) if (s.owner === owner) n++; return n; }

  get(id) { return this.sessions.get(id); }
  /** 주인의 터미널만 돌려준다(남의 것이면 없는 것과 같다) */
  getOwned(id, owner) { const s = this.sessions.get(id); return s && s.owner === owner ? s : undefined; }

  /** 세션을 만든다. opts.account = 셸 계정(accounts.js), opts.limit = 주인별 상한. 상한에 걸리면 null. */
  async create(opts = {}) {
    const owner = opts.account?.key ?? 'local';
    const pending = this.creating.get(owner) || 0;
    let total = 0; for (const n of this.creating.values()) total += n;
    if (this.sessions.size + total >= this.maxSessions) return null;
    if (this.count(owner) + pending >= (opts.limit ?? Infinity)) return null;
    this.creating.set(owner, pending + 1);
    let cwd;
    try { cwd = await resolveCwd(opts.cwd, opts.account); } finally { this.creating.set(owner, (this.creating.get(owner) || 1) - 1); }
    const no = (this.counters.get(owner) || 0) + 1;
    this.counters.set(owner, no);
    const s = new Session({ ...opts, cwd, scrollback: this.scrollback, tallRows: this.tallRows, name: opts.name?.trim() || `터미널 ${no}` });
    this.sessions.set(s.id, s);
    // 활동(출력)마다 목록을 알리면 과하므로 meta 변경만 알린다
    s.on('meta', () => this.notify('update', s));
    s.on('bell', () => this.emit('bell', s));
    s.on('input', () => this.emit('input', s));
    this.notify('create', s);
    return s;
  }

  rename(id, name, owner) {
    const s = this.getOwned(id, owner);
    if (!s) return null;
    s.name = String(name).trim().slice(0, 80) || s.name;
    this.notify('update', s);
    return s;
  }

  setWorkspace(id, workspace, owner) {
    const s = this.getOwned(id, owner);
    if (!s) return null;
    s.workspace = workspace;
    this.notify('update', s);
    return s;
  }

  remove(id, owner) {
    const s = owner === undefined ? this.sessions.get(id) : this.getOwned(id, owner);
    if (!s) return false;
    for (const c of s.clients) c.close();
    s.kill();
    this.sessions.delete(id);
    this.notify('remove', s);
    return true;
  }

  dispose() { for (const id of [...this.sessions.keys()]) this.remove(id); }
}

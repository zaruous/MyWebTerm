import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { previewHost, previewInfo, localTarget } from './PreviewView.jsx';
import { wsUrl } from './api.js';
import KeyBar, { useKeybar, ctrlChar, QuickBar } from './KeyBar.jsx';
import { addRecent, commandAtCursor } from './recent.js';
import { openPalette } from './CommandPalette.jsx';
import { onWake, PROBE_MS } from './wake.js';
import { ack, useUnread } from './notify.js';
import { getSettings, useSettings, settingsReady, updateSettings, fontFamilyOf, fontSizeOf, themeOf, bgActive, withAlpha, fontMobileRange } from './settings.js';

// 처음 붙을 때 가져오는 스크롤백 줄 수(initialLines), 위로 스크롤 시 추가로 가져오는 줄 수(pageLines)는 설정값을 쓴다.
const initialLines = () => getSettings().initialLines;
const pageLines = () => getSettings().pageLines;
// 받아온 줄 위로 새 출력이 쌓일 여유분
const LIVE_MARGIN = 2000;
const TAP_SLOP = 10; // 이 픽셀 안에서 떼면 '탭'(크기 주인 가져오기), 넘게 움직이면 스크롤·끌기

// 터미널 모양 관련 설정 → xterm 옵션
// 배경 이미지를 쓰면 터미널 배경색을 반투명(termOpacity)으로 해서 뒤의 이미지(App 의 배경 레이어)가 보이게 한다
const termTheme = (st) => {
  const t = themeOf(st);
  return bgActive(st) ? { ...t, background: withAlpha(t.background, st.termOpacity) } : t;
};
const termOptions = (st) => ({
  fontFamily: fontFamilyOf(st), fontSize: fontSizeOf(st), lineHeight: st.lineHeight,
  cursorStyle: st.cursorStyle, cursorBlink: st.cursorBlink, theme: termTheme(st),
});

// 여러 줄 붙여넣기 확인 미리보기
function PasteConfirm({ text, onOk, onCancel }) {
  const lines = text.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/);
  const okRef = useRef(null);
  useEffect(() => { okRef.current?.focus(); }, []);
  return (
    <div
      className="paste-confirm" role="dialog" aria-label="여러 줄 붙여넣기 확인"
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') onCancel(); }}
    >
      <div className="pc-title">{lines.length}줄을 붙여넣을까요?</div>
      <pre className="pc-preview">{lines.slice(0, 6).join('\n')}{lines.length > 6 ? `\n… (${lines.length - 6}줄 더)` : ''}</pre>
      <div className="pc-btns">
        <button className="btn" onClick={onCancel}>취소</button>
        <button className="btn primary" ref={okRef} onClick={onOk}>붙여넣기</button>
      </div>
    </div>
  );
}

// 열린 터미널 화면들: 세션 id → { openSearch, input(text), focus }. 명령 팔레트가 활성 터미널을 다룰 때 쓴다.
export const terminals = new Map();

// 링크 열기: http(s)만, 새 탭에서(이 창을 건드리지 못하게 noopener).
// 웹 미리보기가 켜져 있으면 localhost:<포트> 링크는 오른쪽 미리보기로 연다(Ctrl/⌘+클릭은 지금처럼 새 탭)
const openLink = (e, uri) => {
  if (!/^https?:\/\//i.test(uri)) return;
  const local = localTarget(uri);
  if (local && previewInfo().enabled && previewHost.open && !(e?.ctrlKey || e?.metaKey)) {
    previewHost.open({ target: 'auto', ...local });
    return;
  }
  window.open(uri, '_blank', 'noopener,noreferrer');
};

// 검색 결과 강조 색(검색 애드온 decorations 는 #rrggbb 만 받는다)
const SEARCH_DECO = {
  matchBackground: '#7c5c00', matchOverviewRuler: '#d4a017',
  activeMatchBackground: '#d97706', activeMatchColorOverviewRuler: '#f59e0b',
};

// 스크롤백 검색 막대. 위(↑) = 더 이전 결과, 아래(↓) = 더 최근 결과.
// 받아 둔 스크롤백에서 먼저 찾고, 그 위로 더 없으면 서버에 남은 기록에서 찾아 필요한 만큼 더 받아 온다(older).
function SearchBar({ api, onClose }) {
  const [q, setQ] = useState('');
  const [cs, setCs] = useState(false);
  const [res, setRes] = useState({ index: -1, count: 0 });
  const [note, setNote] = useState('');
  const inputRef = useRef(null);
  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);
  useEffect(() => api.onResults((r) => setRes(r)), [api]);
  useEffect(() => { setNote(''); if (q) api.find(q, cs, 'prev', true); else api.clear(); }, [q, cs, api]);
  const go = async (dir) => {
    if (!q) return;
    setNote(dir === 'older' ? '이전 기록에서 찾는 중…' : '');
    const r = await api.find(q, cs, dir);
    setNote(r || '');
  };
  const counter = !q ? '' : res.count ? `${res.index + 1}/${res.count}${res.count >= 1000 ? '+' : ''}` : '없음';
  return (
    <div
      className="term-search" role="search"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); onClose(); }
        else if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? 'next' : 'older'); }
      }}
    >
      <input
        ref={inputRef} value={q} placeholder="찾기" spellCheck={false} autoCapitalize="off" autoCorrect="off"
        onChange={(e) => setQ(e.target.value)} aria-label="터미널 출력에서 찾기"
      />
      <span className="ts-count">{note || counter}</span>
      <button type="button" className={`ts-btn ${cs ? 'on' : ''}`} title="대소문자 구분" onClick={() => setCs(!cs)}>Aa</button>
      <button type="button" className="ts-btn" title="이전(위) 결과 · Enter" onClick={() => go('older')}>↑</button>
      <button type="button" className="ts-btn" title="다음(아래) 결과 · Shift+Enter" onClick={() => go('next')}>↓</button>
      <button type="button" className="ts-btn" title="닫기 · Esc" onClick={onClose}>×</button>
    </div>
  );
}

// 클립보드에 쓰기. 보안 연결(https·localhost)이 아니면 navigator.clipboard 가 없어 예전 방식으로
export async function copyText(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('copy failed');
}

// 좌우로 밀어 터미널 바꾸기: 손가락을 이만큼(px, 화면 너비의 22% 와 비교해 작은 쪽) 밀고 떼면 넘어간다
const SWIPE_MIN = 70, SWIPE_MAX = 140;

/**
 * swipe: { target(fromId, dir) → 세션|null, open(id) }  좌우로 밀어 이전(dir -1)·다음(+1) 터미널로 (App 이 준다)
 */
export default function TerminalView({ sessionId, exited, onFocus, swipe }) {
  const hostRef = useRef(null);
  const [status, setStatus] = useState('connecting'); // connecting | open | closed | gone
  const [loading, setLoading] = useState(false);
  const [atTop, setAtTop] = useState(false); // 최상단 도달 + 더 없음
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const swipeRef = useRef(swipe);
  swipeRef.current = swipe;
  const [quickOpen, setQuickOpen] = useState(false); // 빠른 명령 막대
  const [swipeHint, setSwipeHint] = useState(null); // 밀고 있는 동안 보이는 안내 { text, armed }
  const showKeys = useKeybar();
  const st = useSettings();
  const bell = useUnread().has(sessionId); // 확인하지 않은 벨 → 배경에 초록을 섞는다
  const bellRef = useRef(bell);
  bellRef.current = bell;
  const fitRef = useRef(null);
  const [paste, setPaste] = useState(null); // 확인 대기 중인 붙여넣기 텍스트
  const [toast, setToast] = useState(''); // 잠깐 보이는 안내(복사했습니다 등)
  const [selBar, setSelBar] = useState(false); // 터치로 고른 글이 있으면 복사 막대를 보인다
  const showToastRef = useRef(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchApiRef = useRef(null);
  // 화면 키 막대용: 입력 전송 함수 / 터미널 / 고정 수식키(Ctrl, Alt)
  const sendRef = useRef(null);
  const termRef = useRef(null);
  const [mods, setMods] = useState({ ctrl: false, alt: false });
  const modsRef = useRef(mods);
  // 고정 수식키가 켜져 있으면 다음 입력 한 번에 적용하고 해제한다
  const applyMods = (d) => {
    const m = modsRef.current;
    if (!m.ctrl && !m.alt) return d;
    if (m.ctrl) d = ctrlChar(d);
    if (m.alt) d = '' + d;
    modsRef.current = { ctrl: false, alt: false };
    setMods(modsRef.current);
    return d;
  };

  useEffect(() => {
    const term = new Terminal({
      ...termOptions(getSettings()), allowProposedApi: true, allowTransparency: true,
      scrollback: initialLines() + LIVE_MARGIN,
      linkHandler: { activate: openLink }, // OSC 8 링크(ls --hyperlink 등)
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon({ highlightLimit: 1000 });
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon(openLink)); // 출력에 보이는 http(s) 주소를 클릭(탭)해서 열기
    term.open(hostRef.current);

    let ws = null;
    let disposed = false;
    let retry = 0;
    let retryTimer = null;
    let seq = 0;
    let pendingSeq = 0; // 응답 대기 중인 snapshot
    let pendingKind = null; // 'init' | 'history'
    let pendingAfter = null; // history 를 받아 다시 그린 뒤 부를 함수(검색이 쓴다). 인자: 이전 맨 윗줄의 새 위치(실패 시 null)
    let prevScrollback = 0;
    let hasMore = false;
    let serverTotal = 0; // 서버가 보관 중인 스크롤백 줄 수(snap 응답의 total)
    // 터미널 크기는 서버에 하나뿐이다. 이 화면이 원하는 크기(want)를 알리고, 실제로는 서버 크기(srv)대로 그린다.
    // 여러 화면이 붙어 있으면 마지막으로 조작한 화면의 크기를 쓰므로, 조작할 때 claim 을 보낸다.
    let want = null, srv = null, mine = false;

    const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };
    sendRef.current = send;
    termRef.current = term;
    const scrollbackLen = () => term.buffer.normal.length - term.rows;

    const requestSnapshot = (lines, kind, after = null) => {
      if (pendingSeq) { after?.(null); return; }
      pendingSeq = ++seq;
      pendingKind = kind;
      pendingAfter = after;
      prevScrollback = scrollbackLen();
      if (kind === 'history') setLoading(true);
      send({ t: 'snap', seq: pendingSeq, lines, ...(want || { cols: term.cols, rows: term.rows }) });
    };

    const loadMore = () => {
      if (!hasMore || pendingSeq || term.buffer.active.type !== 'normal') return;
      // 요청 크기를 기하급수로 늘린다(매번 처음부터 다시 받으므로, 고정 증가면 끝까지 올릴 때 전송·직렬화가 줄 수의 제곱으로 는다)
      const cur = scrollbackLen();
      const want = Math.max(cur * 2, cur + pageLines());
      requestSnapshot(serverTotal ? Math.min(serverTotal, want) : want, 'history');
    };

    const applySize = (cols, rows) => {
      if (!cols || !rows) return;
      srv = { cols, rows };
      if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
    };
    const onMessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'out') term.write(m.d);
      else if (m.t === 'pong') { clearTimeout(probeTimer); probeTimer = null; }
      else if (m.t === 'found') { findWait.get(m.seq)?.(m); findWait.delete(m.seq); }
      else if (m.t === 'size') { mine = m.mine; applySize(m.cols, m.rows); }
      else if (m.t === 'snap') {
        // seq 0 = 서버가 먼저 보낸 재동기화(출력이 밀렸다가 따라잡은 경우). 내 요청이 대기 중이면 그 응답이 따로 온다.
        if (m.seq !== pendingSeq && m.seq !== 0) return;
        const mine = m.seq === pendingSeq;
        const kind = mine ? pendingKind : null;
        hasMore = m.hasMore;
        serverTotal = m.total || 0;
        // 다시 그리는 동안(맨 아래로 튀는 순간)은 화면을 숨긴다
        if (kind === 'history') hostRef.current?.classList.add('reloading');
        if (kind !== 'history') follow = true; // 처음 붙기·재동기화: 내용이 있는 아래쪽부터
        term.reset();
        term.options.scrollback = m.lines + LIVE_MARGIN;
        applySize(m.cols, m.rows); // 직렬화된 크기 그대로 다시 그린다
        term.write(m.data, () => {
          if (kind === 'history') {
            // 이전에 보던 위치(새로 붙은 줄 바로 아래)를 유지
            term.scrollToLine(Math.max(0, m.lines - prevScrollback));
          }
          requestAnimationFrame(() => {
            hostRef.current?.classList.remove('reloading');
            if (!mine) return;
            pendingSeq = 0;
            pendingKind = null;
            setLoading(false);
            setAtTop(false);
            const after = pendingAfter;
            pendingAfter = null;
            after?.(kind === 'history' ? Math.max(0, m.lines - prevScrollback) : null);
          });
        });
      } else if (m.t === 'exit') {
        term.write(`\r\n\x1b[2m[프로세스 종료: ${m.code}]\x1b[0m\r\n`);
      }
    };

    // 연결이 끊겼을 때 기다리던 요청(snapshot·검색)을 정리한다
    const dropPending = () => {
      pendingSeq = 0;
      { const after = pendingAfter; pendingAfter = null; after?.(null); }
      for (const f of findWait.values()) f(null);
      findWait.clear();
      setLoading(false);
    };
    let gone = false; // 세션이 지워짐(4000): 다시 연결하지 않는다
    let probeTimer = null, connectTimer = null;
    const connect = () => {
      if (disposed) return;
      setStatus('connecting');
      const sock = ws = new WebSocket(wsUrl(`ws/term?id=${encodeURIComponent(sessionId)}`));
      // 연결 시도가 응답 없이 걸려 있으면(휴대폰 네트워크 전환 직후 등) 버리고 다시
      clearTimeout(connectTimer);
      connectTimer = setTimeout(() => { if (ws === sock && sock.readyState === 0) reconnectNow(); }, 8000);
      ws.onopen = () => {
        clearTimeout(connectTimer);
        retry = 0;
        mine = false;
        lastSize = '';
        setStatus('open');
        safeFit();
        pendingSeq = 0;
        requestSnapshot(initialLines(), 'init');
      };
      ws.onmessage = onMessage;
      ws.onclose = (e) => {
        if (disposed || ws !== sock) return;
        clearTimeout(connectTimer); clearTimeout(probeTimer); probeTimer = null;
        dropPending();
        if (e.code === 4000) { gone = true; setStatus('gone'); return; }
        setStatus('closed');
        retryTimer = setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
      };
      ws.onerror = () => {};
    };
    // 지금 연결을 버리고 대기 없이 새로 연결한다(죽은 연결은 close 가 한참 뒤에 오므로 기다리지 않는다)
    const reconnectNow = () => {
      if (disposed || gone) return;
      clearTimeout(retryTimer); clearTimeout(probeTimer); clearTimeout(connectTimer); probeTimer = null;
      const old = ws;
      ws = null;
      if (old) { old.onopen = old.onmessage = old.onclose = null; try { old.close(); } catch {} }
      dropPending();
      retry = 0;
      connect();
    };
    // 앱으로 돌아왔거나 네트워크가 다시 잡혔을 때: 끊겨 있으면 바로 다시 연결하고,
    // 열려 있다고 나오면 ping 으로 확인해 답이 없으면(백그라운드 동안 끊긴 연결) 새로 연결한다.
    const offWake = onWake(() => {
      if (disposed || gone) return;
      if (!ws || ws.readyState >= 2) { reconnectNow(); return; }
      if (ws.readyState === 0) return; // 연결 중(connectTimer 가 지켜본다)
      if (probeTimer) return;
      send({ t: 'ping' });
      probeTimer = setTimeout(() => { probeTimer = null; reconnectNow(); }, PROBE_MS);
    });

    // ---- 스크롤백 검색 ----
    // 받아 둔 버퍼는 검색 애드온으로 찾고, 맨 위 결과에서 더 위로 가면 서버의 나머지 기록에서 찾아
    // 가장 가까운 결과가 들어오도록 스크롤백을 더 받은 뒤(history 와 같은 경로) 이어서 찾는다.
    const findWait = new Map();
    let findSeq = 0;
    const askServer = (q, cs) => new Promise((resolve) => {
      if (ws?.readyState !== 1) { resolve(null); return; }
      const id = ++findSeq;
      const timer = setTimeout(() => { findWait.delete(id); resolve(null); }, 10000);
      findWait.set(id, (r) => { clearTimeout(timer); resolve(r); });
      send({ t: 'find', seq: id, q, cs, before: scrollbackLen() });
    });
    let results = { index: -1, count: 0 };
    const resultSubs = new Set();
    const resSub = search.onDidChangeResults((r) => {
      results = { index: r.resultIndex, count: r.resultCount };
      for (const f of resultSubs) f(results);
      // 찾은 줄이 숨긴 줄(보이는 창 밖의 화면 부분)에 있으면 xterm 은 이미 보인다고 여기므로 창을 옮긴다
      requestAnimationFrame(() => {
        const p = term.getSelectionPosition();
        if (!p || !atBottom()) return;
        const row = p.start.y - term.buffer.active.viewportY;
        if (row < off || row >= off + visRows()) { follow = false; setOff(row - (visRows() >> 1)); }
      });
    });
    const sopts = (cs, incremental) => ({ caseSensitive: cs, incremental, decorations: SEARCH_DECO });
    searchApiRef.current = {
      onResults: (f) => { resultSubs.add(f); f(results); return () => resultSubs.delete(f); },
      clear: () => { search.clearDecorations(); term.clearSelection(); },
      // dir: 'prev'(입력 중: 맨 아래에서 가장 가까운 것) | 'older'(위로) | 'next'(아래로). 돌려주는 값 = 잠깐 보일 안내
      async find(q, cs, dir, incremental) {
        if (dir === 'next') { search.findNext(q, sopts(cs)); return ''; }
        if (dir === 'prev') { search.findPrevious(q, sopts(cs, incremental)); return ''; }
        const atOldest = results.count === 0 || results.index === 0;
        if (!atOldest || !hasMore || term.buffer.active.type !== 'normal' || pendingSeq) {
          search.findPrevious(q, sopts(cs));
          return atOldest && results.count > 1 ? '맨 아래로' : '';
        }
        const r = await askServer(q, cs);
        if (disposed) return '';
        if (!r) return '찾지 못했습니다(연결)';
        if (!r.need) {
          search.findPrevious(q, sopts(cs));
          return results.count ? '이전 기록에 더 없음' : '없음';
        }
        // 가장 가까운 결과 줄 + 화면 한 쪽 여유. 너무 조금씩 받지 않도록 한 번에 pageLines 이상
        const cur = scrollbackLen();
        const lines = Math.min(serverTotal || Infinity, Math.max(r.need + term.rows, cur + pageLines()));
        return new Promise((resolve) => requestSnapshot(lines, 'history', (row) => {
          if (row == null) { resolve('불러오지 못했습니다'); return; }
          // 이전에 받아 둔 부분의 맨 윗줄부터 위로 찾는다(검색 애드온은 선택 위치에서 시작)
          term.select(0, row, 1);
          search.findPrevious(q, sopts(cs));
          resolve(`이전 기록에서 ${r.count}건`);
        }));
      },
    };
    terminals.set(sessionId, {
      openSearch: () => setSearchOpen(true),
      // 등록한 명령 보내기: run = 줄마다 Enter 로 실행, 아니면 붙여넣기처럼 입력만(bracketed paste 지원 셸은 실행되지 않음)
      input: (text, run) => {
        if (run) send({ t: 'in', d: text.replace(/\r?\n/g, '\r') + '\r' });
        else term.paste(text);
      },
      focus: () => term.focus(),
    });

    // 크기 조정: 이 화면에 맞는 칸 수를 서버에 알린다(실제 크기는 서버가 정해 돌려준다).
    // 보이지 않는(크기 0) 상태에서는 건너뛴다
    let lastSize = '';
    const safeFit = () => {
      const el = hostRef.current;
      if (!el || el.clientWidth < 20 || el.clientHeight < 20) return;
      let d;
      try { d = fit.proposeDimensions(); } catch { return; }
      if (!d || !d.cols || !d.rows || !isFinite(d.cols) || !isFinite(d.rows)) return;
      want = { cols: d.cols, rows: d.rows };
      if (!srv) applySize(want.cols, want.rows); // 서버 크기를 받기 전엔 우선 내 크기로
      refreshView(); // 보이는 줄 수가 바뀌었을 수 있다(휴대폰 키보드 등 — 서버 터미널 크기는 그대로)
      const size = `${want.cols}x${want.rows}`;
      if (size !== lastSize) { lastSize = size; send({ t: 'resize', ...want }); }
    };
    // 사용자가 이 화면을 조작하면(누르기·키 입력) 크기 주인이 된다. 자동 응답(onData)으로는 가져가지 않는다.
    const claim = () => { if (!mine && ws?.readyState === 1) { mine = true; send({ t: 'claim' }); } };
    fitRef.current = safeFit;
    let fitTimer = null;
    const ro = new ResizeObserver(() => { clearTimeout(fitTimer); fitTimer = setTimeout(safeFit, 30); });
    ro.observe(hostRef.current);

    // 복사: 선택한 상태에서 Enter(또는 Ctrl+Shift+C). Ctrl+C 는 셸의 중단(^C)으로 그대로 둔다.
    let toastTimer = null;
    const showToast = (msg) => { setToast(msg); clearTimeout(toastTimer); toastTimer = setTimeout(() => setToast(''), 1500); };
    showToastRef.current = showToast;
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !term.hasSelection()) return true;
      const enter = e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
      const ctrlShiftC = e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c');
      if (!enter && !ctrlShiftC) return true;
      e.preventDefault();
      const text = term.getSelection();
      term.clearSelection();
      copyText(text).then(() => showToast('복사했습니다'), () => showToast('복사하지 못했습니다'));
      return false;
    });
    const dataSub = term.onData((d) => {
      // Enter: 보내기 전에 커서 줄의 명령을 최근 명령으로 모은다(빠른 명령 막대)
      if (d === '\r' && !modsRef.current.ctrl && !modsRef.current.alt) {
        try { const c = commandAtCursor(term); if (c) addRecent(c); } catch {}
      }
      send({ t: 'in', d: applyMods(d) });
      if (!follow) { follow = true; requestAnimationFrame(refreshView); } // 입력하면 xterm 처럼 맨 아래(커서)로
    });
    const binSub = term.onBinary((d) => send({ t: 'in', d }));
    const scrollSub = term.onScroll((y) => {
      if (y < term.buffer.active.baseY) { follow = false; if (off) setOff(0); } // 스크롤백을 보는 중: 화면 맨 윗줄부터 이어진다
      if (y === 0 && term.buffer.active.type === 'normal') {
        if (hasMore) loadMore(); else setAtTop(scrollbackLen() > 0);
      } else setAtTop(false);
    });
    // 이미 최상단에 있을 때 휠을 더 올리면 onScroll 이 안 오므로 직접 감지
    // 불러오는 동안의 휠은 버린다(다시 그린 뒤 위치 복원이 어긋나지 않도록)
    let wheelAcc = 0;
    const onWheel = (e) => {
      if (pendingKind === 'history') { e.preventDefault(); e.stopPropagation(); return; }
      // 숨긴 줄(보이는 창 위·아래)이 남아 있으면 xterm 대신 창을 움직인다
      const b = term.buffer.active;
      if (b.type === 'normal' && term.modes.mouseTrackingMode === 'none' && atBottom() && (e.deltaY < 0 ? off > 0 : e.deltaY > 0 && off < autoOff())) {
        e.preventDefault(); e.stopPropagation();
        const h = cellH();
        wheelAcc += e.deltaMode === 1 ? e.deltaY * h : e.deltaMode === 2 ? e.deltaY * visRows() * h : e.deltaY;
        const lines = Math.trunc(wheelAcc / h);
        // 한 번에 최대 3줄: 스크롤백 구간(xterm 휠 처리)과 같은 속도로
        if (lines) { wheelAcc = 0; scrollView(-Math.max(-3, Math.min(3, lines))); }
        return;
      }
      wheelAcc = 0;
      if (e.deltaY < 0 && b.viewportY === 0) loadMore();
    };
    hostRef.current.addEventListener('wheel', onWheel, { passive: false, capture: true });
    // 터치 스크롤: xterm 은 손가락 끌기를 스크롤로 바꿔 주지 않으므로 줄 단위 휠 이벤트로 바꿔 넘긴다.
    // (휠 경로를 그대로 타므로 이전 내용 불러오기·전체 화면 앱·마우스 모드도 같게 동작). 손을 떼면 관성으로 조금 더 간다.
    const touch = { id: null, x: 0, y: 0, x0: 0, y0: 0, acc: 0, moving: false, v: 0, t: 0, target: null, raf: 0 };
    // 좌우 밀기(터미널 바꾸기). 세로 스크롤이 시작되기 전에 가로로 더 많이 움직이면 밀기로 본다.
    const sw = { on: false, dx: 0, dir: 0, target: null, armed: false };
    const swipeThreshold = () => Math.min(SWIPE_MAX, Math.max(SWIPE_MIN, (hostRef.current?.clientWidth || 360) * 0.22));
    const swipeMove = (dx) => {
      sw.dx = dx;
      const dir = dx < 0 ? 1 : -1; // 왼쪽으로 밀면 다음, 오른쪽으로 밀면 이전
      if (dir !== sw.dir) { sw.dir = dir; sw.target = swipeRef.current?.target(sessionId, dir) || null; }
      const armed = !!sw.target && Math.abs(dx) >= swipeThreshold();
      if (armed && !sw.armed) navigator.vibrate?.(10);
      sw.armed = armed;
      const el = hostRef.current;
      if (el) { el.style.transition = 'none'; el.style.transform = `translateX(${Math.max(-48, Math.min(48, dx * 0.3))}px)`; }
      const name = sw.target?.name;
      setSwipeHint({
        armed,
        text: !sw.target ? (dir > 0 ? '마지막 터미널입니다' : '첫 터미널입니다') : dir > 0 ? `${name} ▶` : `◀ ${name}`,
      });
    };
    const swipeEnd = (commit) => {
      const go = commit && sw.armed && sw.target;
      const el = hostRef.current;
      if (el) { el.style.transition = 'transform .15s ease'; el.style.transform = ''; }
      Object.assign(sw, { on: false, dx: 0, dir: 0, target: null, armed: false });
      setSwipeHint(null);
      if (!go) return;
      // 키보드가 열려 있었으면 넘어간 터미널에도 입력 포커스를 준다(키보드가 닫히지 않게)
      const typing = document.activeElement === term.textarea;
      swipeRef.current?.open(go.id, typing);
    };
    const cellH = () => {
      const s = term.element?.querySelector('.xterm-screen');
      return (s && term.rows && s.clientHeight / term.rows) || 16;
    };
    // ---- 보이는 창: 서버 터미널이 보이는 줄 수보다 클 때 ----
    // 서버는 터미널을 보이는 줄 수보다 크게 잡는다(WEBXTERM_TALL_ROWS). 긴 답도 '화면 안'에 있어야 크기가 바뀔 때
    // Claude Code 가 지우고 다시 그릴 수 있기 때문이다(#3). 화면 전체를 그리되 위쪽 off 줄을 위로 밀어 숨기고,
    // 평소(follow)에는 내용(커서·마지막 글자)이 있는 아래쪽을 따라간다. 위로 스크롤하면 숨긴 줄부터 보이고, 그다음 스크롤백.
    let off = 0, follow = true;
    const visRows = () => Math.min(term.rows, want?.rows || term.rows);
    const maxOff = () => Math.max(0, term.rows - visRows());
    const atBottom = () => term.buffer.active.viewportY === term.buffer.active.baseY;
    // 내용이 있는 마지막 줄(화면 기준) + 1. 커서 아래에 그린 줄(Claude Code 입력칸 아래 안내 등)도 넣는다
    const contentBottom = () => {
      const b = term.buffer.active;
      for (let y = term.rows - 1; y > b.cursorY; y--) if (b.getLine(b.baseY + y)?.translateToString(true).trim()) return y + 1;
      return b.cursorY + 1;
    };
    const autoOff = () => Math.max(0, Math.min(maxOff(), contentBottom() - visRows()));
    const setOff = (n) => {
      off = Math.max(0, Math.min(maxOff(), n));
      if (term.element) term.element.style.transform = off ? `translateY(${-off * cellH()}px)` : '';
    };
    const refreshView = () => setOff(follow && atBottom() ? autoOff() : atBottom() ? off : 0);
    // 위(+)·아래(-)로 lines 줄 스크롤: 위로는 숨긴 줄 → 스크롤백(맨 위면 더 불러오기), 아래로는 스크롤백 → 숨긴 줄 → 따라가기.
    // 일반 버퍼이고 마우스 모드가 아닐 때만 부른다.
    const scrollView = (lines) => {
      const b = term.buffer.active;
      if (lines > 0) {
        if (atBottom() && off > 0) { const k = Math.min(lines, off); follow = false; setOff(off - k); lines -= k; }
        if (lines > 0) { if (b.viewportY === 0) loadMore(); else term.scrollLines(-lines); }
      } else if (lines < 0) {
        let n = -lines;
        if (!atBottom()) { const k = Math.min(n, b.baseY - b.viewportY); term.scrollLines(k); n -= k; }
        if (n > 0 && atBottom()) { const a = autoOff(); setOff(Math.min(a, off + n)); if (off >= a) follow = true; }
      }
    };
    const viewSubs = [term.onWriteParsed(refreshView), term.onResize(refreshView)];
    // 숨긴 줄에 있는 입력칸에 포커스가 가면 브라우저가 term-host 자체를 스크롤하므로 되돌린다(창 위치는 off 로만)
    const onHostScroll = () => { const h = hostRef.current; if (h?.scrollTop) h.scrollTop = 0; };
    hostRef.current.addEventListener('scroll', onHostScroll);
    const wheelBy = (px) => {
      touch.acc += px;
      const lines = Math.trunc(touch.acc / cellH());
      if (!lines) return;
      touch.acc -= lines * cellH();
      if (pendingKind === 'history') return; // 불러오는 동안은 멈춘다(휠과 같게)
      // 일반 스크롤백: xterm 이 합성 휠로는 스크롤하지 않으므로 직접 움직인다
      if (term.buffer.active.type === 'normal' && term.modes.mouseTrackingMode === 'none') {
        scrollView(lines);
        return;
      }
      // 전체 화면 앱(alternate 버퍼)·마우스 모드: xterm 의 휠 처리(화살표 키·마우스 보고)에 맡긴다
      const target = touch.target?.isConnected ? touch.target : term.element?.querySelector('.xterm-screen');
      // 손가락을 아래로 끌면(+) 위쪽 내용을 본다(deltaY 음수)
      target?.dispatchEvent(new WheelEvent('wheel', { deltaY: -lines, deltaMode: 1, bubbles: true, cancelable: true }));
    };
    const stopFling = () => { cancelAnimationFrame(touch.raf); touch.raf = 0; };
    // 두 손가락 핀치: 터치 기기 글꼴 크기(fontSizeMobile)를 바꾼다 → 칸 수가 다시 맞춰진다. 브라우저 확대 대신.
    const pinch = { d0: 0, size0: 0 };
    const pinchDist = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    // 길게 눌러 글 고르기: 움직이지 않고 450ms 누르면 그 자리 단어를 고르고, 손을 떼지 않고 끌면 범위를 넓힌다.
    // 위·아래 끝으로 끌면 스크롤하며 계속 고른다. 손을 떼면 복사 막대가 뜬다. 마우스 모드 앱(vim 등)에서도 동작한다.
    const sel = { on: false, timer: 0, a0: 0, a1: 0, last: null, edgeTimer: 0, hadSel: false };
    const cellAt = (cx, cy, clamp) => {
      const screen = term.element?.querySelector('.xterm-screen');
      if (!screen) return null;
      const r = screen.getBoundingClientRect();
      let col = Math.floor((cx - r.left) / (r.width / term.cols));
      let row = Math.floor((cy - r.top) / (r.height / term.rows));
      if (!clamp && (col < 0 || col >= term.cols || row < 0 || row >= term.rows)) return null;
      col = Math.max(0, Math.min(term.cols - 1, col)); row = Math.max(0, Math.min(term.rows - 1, row));
      return (term.buffer.active.viewportY + row) * term.cols + col; // 버퍼 전체에서의 칸 번호
    };
    const selectRange = (a, b) => {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      term.select(lo % term.cols, Math.floor(lo / term.cols), hi - lo + 1);
    };
    // 누른 칸의 단어(공백이 아닌 글자 묶음) 범위. 빈 칸이면 그 칸만
    const wordAt = (idx) => {
      const y = Math.floor(idx / term.cols), x = idx % term.cols;
      const line = term.buffer.active.getLine(y);
      const ch = (i) => line?.getCell(i)?.getChars() || ' ';
      if (!line || !ch(x).trim()) return [idx, idx];
      let s0 = x, e0 = x;
      while (s0 > 0 && (ch(s0 - 1).trim() || line.getCell(s0 - 1)?.getWidth() === 0)) s0--;
      while (e0 < term.cols - 1 && (ch(e0 + 1).trim() || line.getCell(e0 + 1)?.getWidth() === 0)) e0++;
      return [y * term.cols + s0, y * term.cols + e0];
    };
    const extendTo = (cx, cy) => {
      const i = cellAt(cx, cy, true);
      if (i == null) return;
      if (i < sel.a0) selectRange(i, sel.a1); else selectRange(sel.a0, Math.max(sel.a1, i));
    };
    // 손가락이 화면 위·아래 끝에 있으면 한 줄씩 스크롤하며 범위를 넓힌다
    const edgeScroll = () => {
      const p = sel.last, screen = term.element?.querySelector('.xterm-screen');
      if (!sel.on || !p || !screen) return;
      // 보이는 부분(숨긴 줄 제외)의 위·아래 끝
      const r = screen.getBoundingClientRect(), v = hostRef.current?.getBoundingClientRect() || r, h = cellH();
      const top = Math.max(r.top, v.top), bottom = Math.min(r.bottom, v.bottom);
      const d = p.y < top + h ? -1 : p.y > bottom - h ? 1 : 0;
      if (d < 0 && !off && !term.buffer.active.viewportY) return; // 맨 위: 더 불러오면 다시 그려져 고른 범위가 풀린다
      if (d) { scrollView(-d); extendTo(p.x, p.y); }
    };
    const startSelect = () => {
      sel.timer = 0;
      const i = cellAt(touch.x, touch.y, false);
      if (i == null || touch.id == null) return;
      sel.on = true;
      [sel.a0, sel.a1] = wordAt(i);
      selectRange(sel.a0, sel.a1);
      sel.last = { x: touch.x, y: touch.y };
      sel.edgeTimer = setInterval(edgeScroll, 80);
      navigator.vibrate?.(15);
    };
    const endSelect = () => {
      clearTimeout(sel.timer); sel.timer = 0;
      clearInterval(sel.edgeTimer); sel.edgeTimer = 0;
      const was = sel.on;
      sel.on = false;
      if (was && term.hasSelection()) setSelBar(true);
      return was;
    };
    // 길게 누르면 뜨는 브라우저 메뉴(붙여넣기 등)는 고르는 중에는 막는다
    const onContextMenu = (e) => { if (sel.on || term.hasSelection()) { e.preventDefault(); e.stopPropagation(); } };
    const selSub = term.onSelectionChange(() => { if (!term.hasSelection()) setSelBar(false); });
    const onTouchStart = (e) => {
      stopFling();
      endSelect();
      if (e.touches.length === 2) { pinch.d0 = pinchDist(e); pinch.size0 = fontSizeOf(getSettings()); }
      if (e.touches.length !== 1) { touch.id = null; return; }
      const p = e.touches[0];
      Object.assign(touch, { id: p.identifier, x: p.clientX, y: p.clientY, x0: p.clientX, y0: p.clientY, acc: 0, moving: false, v: 0, t: e.timeStamp, target: e.target });
      sel.hadSel = term.hasSelection();
      if (e.target.closest?.('.xterm-screen')) sel.timer = setTimeout(startSelect, 450);
    };
    const onTouchMove = (e) => {
      if (e.touches.length === 2 && pinch.d0 > 0) {
        e.preventDefault();
        e.stopPropagation();
        const [lo, hi] = fontMobileRange(getSettings());
        const size = Math.round(Math.min(hi, Math.max(lo, pinch.size0 * pinchDist(e) / pinch.d0)));
        if (size !== fontSizeOf(getSettings())) { updateSettings({ fontSizeMobile: size }); showToast(`글꼴 ${size}px`); }
        return;
      }
      const p = [...e.changedTouches].find((x) => x.identifier === touch.id);
      if (!p || e.touches.length !== 1) { endSelect(); if (sw.on) swipeEnd(false); return; }
      if (sw.on) {
        e.preventDefault();
        e.stopPropagation();
        swipeMove(p.clientX - touch.x0);
        return;
      }
      if (sel.on) {
        e.preventDefault();
        e.stopPropagation();
        sel.last = { x: p.clientX, y: p.clientY };
        extendTo(p.clientX, p.clientY);
        return;
      }
      const dy = p.clientY - touch.y;
      // 밀기로 넘어가기 전(12px 미만)의 가로 움직임도 막는다. 첫 touchmove 를 놓아 두면 브라우저가 앞·뒤로 가기 제스처로 가져간다(#8)
      if (!touch.moving && swipeRef.current && getSettings().swipeSwitch && Math.abs(p.clientX - touch.x0) > Math.abs(p.clientY - touch.y0)) e.preventDefault();
      if (!touch.moving && Math.abs(dy) < 8 && Math.abs(p.clientX - touch.x) < 8) return; // 탭(키보드 열기)과 구분
      clearTimeout(sel.timer); sel.timer = 0; // 움직였으면 길게 누르기가 아니라 스크롤
      const dx0 = p.clientX - touch.x0, dy0 = p.clientY - touch.y0;
      if (!touch.moving && swipeRef.current && getSettings().swipeSwitch && Math.abs(dx0) >= 12 && Math.abs(dx0) > 1.5 * Math.abs(dy0)) {
        e.preventDefault();
        e.stopPropagation();
        sw.on = true;
        swipeMove(dx0);
        return;
      }
      if (!touch.moving && Math.abs(dy) < 8) return;
      touch.moving = true;
      e.preventDefault();
      e.stopPropagation();
      const dt = Math.max(1, e.timeStamp - touch.t);
      touch.v = 0.8 * (dy / dt) + 0.2 * touch.v;
      touch.y = p.clientY; touch.t = e.timeStamp;
      wheelBy(dy);
    };
    // 탭으로 커서 옮기기: 커서가 있는 줄(줄바꿈으로 이어진 줄 포함)을 누르면 그 자리까지 ←/→ 를 보낸다.
    // 셸·Claude Code 입력처럼 화살표로 커서가 움직이는 곳에서 가운데 글자를 고칠 수 있게. 마우스 모드 앱은 건드리지 않는다.
    const tapMoveCursor = (p) => {
      const buf = term.buffer.active;
      if (term.modes.mouseTrackingMode !== 'none' || buf.viewportY !== buf.baseY) return;
      const screen = term.element?.querySelector('.xterm-screen');
      if (!screen) return;
      const r = screen.getBoundingClientRect();
      const col = Math.floor((p.clientX - r.left) / (r.width / term.cols));
      const row = Math.floor((p.clientY - r.top) / (r.height / term.rows));
      if (col < 0 || col >= term.cols || row < 0 || row >= term.rows) return;
      const tRow = buf.viewportY + row, cRow = buf.baseY + buf.cursorY, cCol = buf.cursorX;
      if (tRow === cRow && col === cCol) return;
      // 같은 논리 줄(자동 줄바꿈으로 이어진 줄)인지
      const lo = Math.min(tRow, cRow), hi = Math.max(tRow, cRow);
      for (let y = lo + 1; y <= hi; y++) if (!buf.getLine(y)?.isWrapped) return;
      // 두 위치 사이의 글자 수(넓은 글자는 한 글자, 그 뒤 빈 칸은 세지 않음)
      const before = tRow < cRow || (tRow === cRow && col < cCol);
      let [y, x] = before ? [tRow, col] : [cRow, cCol];
      const [ey, ex] = before ? [cRow, cCol] : [tRow, col];
      let n = 0;
      while (y < ey || (y === ey && x < ex)) {
        const cell = buf.getLine(y)?.getCell(x);
        if (!cell || cell.getWidth() !== 0) n++;
        if (++x >= term.cols) { x = 0; y++; }
      }
      if (!n || n > 2000) return;
      const app = term.modes.applicationCursorKeysMode;
      const key = before ? (app ? '\x1bOD' : '\x1b[D') : (app ? '\x1bOC' : '\x1b[C');
      send({ t: 'in', d: key.repeat(n) });
    };
    const onTouchEnd = (e) => {
      if (e.touches.length < 2) pinch.d0 = 0;
      if (![...e.changedTouches].some((x) => x.identifier === touch.id)) return;
      const wasMoving = touch.moving;
      touch.id = null; touch.moving = false;
      if (sw.on) { e.preventDefault(); swipeEnd(e.type === 'touchend'); return; }
      if (endSelect()) { e.preventDefault(); return; } // 고르기를 마침: 키보드를 열지 않고 복사 막대를 띄운다
      if (!wasMoving && sel.hadSel) { term.clearSelection(); return; } // 고른 글이 있을 때 탭하면 선택만 푼다
      if (!wasMoving && e.changedTouches.length === 1) tapMoveCursor(e.changedTouches[0]);
      if (!wasMoving || Math.abs(touch.v) < 0.3 || e.timeStamp - touch.t > 100) return;
      let v = touch.v, last = performance.now();
      const step = (now) => {
        const dt = now - last; last = now;
        wheelBy(v * dt);
        v *= Math.pow(0.995, dt);
        touch.raf = Math.abs(v) > 0.05 ? requestAnimationFrame(step) : 0;
      };
      touch.raf = requestAnimationFrame(step);
    };
    hostRef.current.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    hostRef.current.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    hostRef.current.addEventListener('touchend', onTouchEnd, { capture: true });
    hostRef.current.addEventListener('touchcancel', onTouchEnd, { capture: true });
    hostRef.current.addEventListener('contextmenu', onContextMenu, { capture: true });
    // 여러 줄 붙여넣기 확인: xterm 의 paste 처리보다 먼저(캡처 단계) 가로챈다
    const onPaste = (e) => {
      if (!getSettings().pasteConfirm) return;
      const text = e.clipboardData?.getData('text/plain') || '';
      if (!/[\r\n]/.test(text.replace(/[\r\n]+$/, ''))) return; // 끝의 줄바꿈뿐이면 그대로 보낸다
      e.preventDefault();
      e.stopImmediatePropagation();
      setPaste(text);
    };
    hostRef.current.addEventListener('paste', onPaste, { capture: true });
    // 안드로이드 키보드(삼성 키보드·천지인 등) 중복 입력 막기:
    // 키를 누르면 keyCode 229 키다운 뒤 input(insertText) 이 오는데, xterm 은 229 키다운으로 입력칸 값 변화를 한 번,
    // insertText 이벤트로 한 번 더 보내 공백·숫자·한 번에 확정한 단어가 두 번 들어간다('플립7.플립7.').
    // 229 키다운 직후의 조합 아닌 insertText 는 xterm 에 닿기 전에(부모 캡처 단계) 막아 229 경로로 한 번만 보낸다.
    let last229 = false, composing = false;
    // 새 키가 오면 입력칸 되돌리기를 미룬다(xterm 이 이전 값을 읽고 비교하는 사이에 끼어들지 않게)
    const onKeyDown229 = (e) => { last229 = e.keyCode === 229; clearTimeout(clearTimer); };
    const onCompStart = () => { composing = true; clearTimeout(clearTimer); };
    const onCompEnd = () => { composing = false; };
    // xterm 은 숨은 입력칸(textarea)을 비우지 않아 친 글이 계속 쌓이고, 229 뒤 값 비교에서 길이가 같은 변경(천지인으로 '가'→'개')이면
    // 입력칸 전체를 다시 보낸다 → 긴 글을 치면 앞부분이 통째로 반복된다. 터치 기기에서는 조합이 끝나 xterm 이 보낸 뒤 입력칸을 되돌린다.
    // 완전히 비우지 않고 공백 한 칸을 남긴다: 키보드의 백스페이스가 '앞 글자 지우기'로 오면 지울 글자가 있어야
    // xterm 이 길이 감소를 보고 DEL 을 보낸다(빈 칸이면 지우기 자체가 일어나지 않음).
    const touchDevice = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const PAD = ' ';
    let clearTimer = null;
    const resetTextarea = () => {
      const ta = term.textarea;
      if (!ta || composing || ta.value === PAD) return;
      ta.value = PAD;
      ta.setSelectionRange(PAD.length, PAD.length);
    };
    const clearTextareaSoon = () => {
      if (!touchDevice) return;
      clearTimeout(clearTimer);
      // xterm 의 처리(setTimeout 0)가 끝난 뒤에
      clearTimer = setTimeout(resetTextarea, 30);
    };
    const onTaFocus = () => { if (touchDevice) resetTextarea(); };
    term.textarea?.addEventListener('focus', onTaFocus);
    const onInputDedupe = (e) => {
      const dup = touchDevice && last229 && !composing && !e.isComposing && e.inputType === 'insertText' && e.target === term.textarea;
      last229 = false;
      if (dup) e.stopImmediatePropagation();
      if (!composing && !e.isComposing) clearTextareaSoon();
    };
    const onCompEndClear = () => clearTextareaSoon();
    hostRef.current.addEventListener('keydown', onKeyDown229, { capture: true });
    hostRef.current.addEventListener('compositionstart', onCompStart, { capture: true });
    hostRef.current.addEventListener('compositionend', onCompEnd, { capture: true });
    hostRef.current.addEventListener('input', onInputDedupe, { capture: true });
    hostRef.current.addEventListener('compositionend', onCompEndClear);
    const wrapEl = hostRef.current.parentElement;
    // 누르기는 '움직이지 않은 탭·클릭'일 때만 크기를 가져온다. 스크롤·끌기로 가져오면 다른 화면에서 보던
    // 터미널 크기가 바뀌어(SIGWINCH) 출력 중인 Claude Code 같은 화면이 접히며 내용이 중복으로 쌓인다(#3).
    let tap = null;
    // 터미널을 누르면(클릭·터치) 그 터미널의 벨을 확인한 것으로 친다. 마우스를 올리거나 움직이는 것으로는 아니다
    const onTapDown = (e) => { tap = { id: e.pointerId, x: e.clientX, y: e.clientY }; if (bellRef.current) ack(sessionId); };
    const onTapUp = (e) => {
      const t = tap; tap = null;
      if (t && t.id === e.pointerId && Math.abs(e.clientX - t.x) < TAP_SLOP && Math.abs(e.clientY - t.y) < TAP_SLOP) claim();
    };
    const onTapCancel = () => { tap = null; };
    wrapEl.addEventListener('pointerdown', onTapDown, { capture: true });
    wrapEl.addEventListener('pointerup', onTapUp, { capture: true });
    wrapEl.addEventListener('pointercancel', onTapCancel, { capture: true });
    wrapEl.addEventListener('keydown', claim, { capture: true });
    const focusSub = term.textarea && (() => {
      const h = () => onFocusRef.current?.();
      term.textarea.addEventListener('focus', h);
      return () => term.textarea?.removeEventListener('focus', h);
    })();

    // 설정(처음 불러올 줄 수 등)을 받은 뒤 연결한다
    settingsReady.then(() => { if (!disposed) connect(); });
    const el = hostRef.current;
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      clearTimeout(probeTimer);
      clearTimeout(connectTimer);
      offWake();
      clearTimeout(fitTimer);
      ro.disconnect();
      el?.removeEventListener('wheel', onWheel, { capture: true });
      stopFling();
      clearTimeout(toastTimer);
      el?.removeEventListener('touchstart', onTouchStart, { capture: true });
      el?.removeEventListener('touchmove', onTouchMove, { capture: true });
      el?.removeEventListener('touchend', onTouchEnd, { capture: true });
      el?.removeEventListener('touchcancel', onTouchEnd, { capture: true });
      el?.removeEventListener('contextmenu', onContextMenu, { capture: true });
      endSelect();
      if (el) { el.style.transform = ''; el.style.transition = ''; }
      selSub.dispose();
      el?.removeEventListener('paste', onPaste, { capture: true });
      el?.removeEventListener('keydown', onKeyDown229, { capture: true });
      el?.removeEventListener('compositionstart', onCompStart, { capture: true });
      el?.removeEventListener('compositionend', onCompEnd, { capture: true });
      el?.removeEventListener('input', onInputDedupe, { capture: true });
      el?.removeEventListener('compositionend', onCompEndClear);
      term.textarea?.removeEventListener('focus', onTaFocus);
      clearTimeout(clearTimer);
      wrapEl.removeEventListener('pointerdown', onTapDown, { capture: true });
      wrapEl.removeEventListener('pointerup', onTapUp, { capture: true });
      wrapEl.removeEventListener('pointercancel', onTapCancel, { capture: true });
      wrapEl.removeEventListener('keydown', claim, { capture: true });
      fitRef.current = null;
      focusSub?.();
      resSub.dispose();
      terminals.delete(sessionId);
      searchApiRef.current = null;
      dataSub.dispose(); binSub.dispose(); scrollSub.dispose();
      for (const s of viewSubs) s.dispose();
      el?.removeEventListener('scroll', onHostScroll);
      ws?.close();
      sendRef.current = null;
      termRef.current = null;
      term.dispose();
    };
  }, [sessionId]);

  // 설정 변경을 열린 터미널에 바로 반영(재연결 없이). 글꼴·줄 간격이 바뀌면 칸 수가 달라지므로 다시 맞춘다.
  const optKey = JSON.stringify(termOptions(st));
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const o = JSON.parse(optKey);
    for (const k of Object.keys(o)) {
      if (JSON.stringify(term.options[k]) !== JSON.stringify(o[k])) term.options[k] = o[k];
    }
    requestAnimationFrame(() => fitRef.current?.());
  }, [optKey]);

  // GPU 가속(WebGL): 접속한 기기의 GPU 로 그린다. 필요할 때만 불러오고, 실패하거나 GPU 컨텍스트를 잃으면
  // (브라우저당 동시 컨텍스트 수 제한 등) 애드온을 내려 기본(DOM) 렌더러로 돌아간다.
  const gpuOn = st.gpu;
  useEffect(() => {
    const term = termRef.current;
    if (!term || !gpuOn) return;
    let addon = null, cancelled = false;
    import('@xterm/addon-webgl').then(({ WebglAddon }) => {
      if (cancelled || termRef.current !== term) return;
      try {
        addon = new WebglAddon();
        addon.onContextLoss(() => { try { addon?.dispose(); } catch {} addon = null; });
        term.loadAddon(addon);
      } catch (e) {
        console.warn('[webxterm] WebGL 사용 불가, 기본 렌더러 사용:', e?.message || e);
        try { addon?.dispose(); } catch {}
        addon = null;
      }
    }).catch(() => {});
    return () => { cancelled = true; try { addon?.dispose(); } catch {} };
  }, [gpuOn, sessionId]);

  const finishPaste = (ok) => {
    const term = termRef.current;
    if (ok && term && paste) term.paste(paste); // bracketed paste·줄바꿈 변환은 xterm 이 처리
    setPaste(null);
    term?.focus();
  };

  const onKey = (seq) => {
    const term = termRef.current;
    if (!term) return;
    const d = typeof seq === 'function' ? seq(term.modes.applicationCursorKeysMode) : seq;
    sendRef.current?.({ t: 'in', d: applyMods(d) });
    onFocusRef.current?.();
  };
  const copySelection = () => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    const text = term.getSelection().replace(/(\s*\r?\n)+\s*$/, ''); // 화면 아래 빈 줄은 빼고
    term.clearSelection();
    copyText(text).then(() => showToastRef.current?.('복사했습니다'), () => showToastRef.current?.('복사하지 못했습니다'));
  };
  const selectAll = () => termRef.current?.selectAll();
  const clearSel = () => termRef.current?.clearSelection();
  // 빠른 명령 고르기: 등록한 명령은 그 설정대로(바로 실행/입력만), 최근 명령은 입력만. 고르면 막대를 닫는다
  const pickQuick = (cmd, run) => {
    setQuickOpen(false);
    terminals.get(sessionId)?.input(cmd, run);
    onFocusRef.current?.();
  };
  const onMod = (k) => { modsRef.current = { ...modsRef.current, [k]: !modsRef.current[k] }; setMods(modsRef.current); };

  return (
    <div className={`term-wrap ${showKeys ? 'has-keys' : ''} ${showKeys && quickOpen ? 'has-quick' : ''} ${st.theme === 'light' ? 'light' : ''} ${bgActive(st) ? 'bg-on' : ''}`} style={{ background: termTheme(st).background }}>
      <div className="term-host" ref={hostRef} />
      <div className={`term-bell ${bell ? 'on' : ''}`} aria-hidden="true" />
      {loading && <div className="term-pill">이전 내용 불러오는 중…</div>}
      {toast && <div className="term-pill">{toast}</div>}
      {swipeHint && <div className={`term-pill swipe ${swipeHint.armed ? 'armed' : 'muted'}`}>{swipeHint.text}</div>}
      {!loading && atTop && <div className="term-pill muted">처음입니다</div>}
      {status === 'connecting' && <div className="term-pill">연결 중…</div>}
      {status === 'closed' && <div className="term-pill warn">연결 끊김 · 재연결 중…</div>}
      {status === 'gone' && <div className="term-overlay">세션이 종료되었습니다</div>}
      {exited && status === 'open' && <div className="term-pill muted bottom">프로세스 종료됨</div>}
      {searchOpen && searchApiRef.current && (
        <SearchBar api={searchApiRef.current} onClose={() => { searchApiRef.current?.clear(); setSearchOpen(false); termRef.current?.focus(); }} />
      )}
      {selBar && (
        <div className="sel-bar" onPointerDown={(e) => e.preventDefault()}>
          <button type="button" className="btn primary" onClick={copySelection}>복사</button>
          <button type="button" className="btn" onClick={selectAll}>전체 선택</button>
          <button type="button" className="btn" onClick={clearSel}>취소</button>
        </div>
      )}
      {paste != null && <PasteConfirm text={paste} onOk={() => finishPaste(true)} onCancel={() => finishPaste(false)} />}
      {showKeys && quickOpen && <QuickBar onPick={pickQuick} onRegister={() => { setQuickOpen(false); openPalette({ edit: { name: '', cmd: '', run: true } }); }} />}
      {showKeys && <KeyBar mods={mods} onKey={onKey} onMod={onMod} onPalette={openPalette} quickOpen={quickOpen} onQuick={() => setQuickOpen((v) => !v)} />}
    </div>
  );
}

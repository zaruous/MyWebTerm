import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { wsUrl } from './api.js';
import KeyBar, { useKeybar, ctrlChar } from './KeyBar.jsx';
import { getSettings, useSettings, settingsReady, fontFamilyOf, themeOf, bgActive, withAlpha } from './settings.js';

// 처음 붙을 때 가져오는 스크롤백 줄 수(initialLines), 위로 스크롤 시 추가로 가져오는 줄 수(pageLines)는 설정값을 쓴다.
const initialLines = () => getSettings().initialLines;
const pageLines = () => getSettings().pageLines;
// 받아온 줄 위로 새 출력이 쌓일 여유분
const LIVE_MARGIN = 2000;

// 터미널 모양 관련 설정 → xterm 옵션
// 배경 이미지를 쓰면 터미널 배경색을 반투명(termOpacity)으로 해서 뒤의 이미지(App 의 배경 레이어)가 보이게 한다
const termTheme = (st) => {
  const t = themeOf(st);
  return bgActive(st) ? { ...t, background: withAlpha(t.background, st.termOpacity) } : t;
};
const termOptions = (st) => ({
  fontFamily: fontFamilyOf(st), fontSize: st.fontSize, lineHeight: st.lineHeight,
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

export default function TerminalView({ sessionId, exited, onFocus }) {
  const hostRef = useRef(null);
  const [status, setStatus] = useState('connecting'); // connecting | open | closed | gone
  const [loading, setLoading] = useState(false);
  const [atTop, setAtTop] = useState(false); // 최상단 도달 + 더 없음
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const showKeys = useKeybar();
  const st = useSettings();
  const fitRef = useRef(null);
  const [paste, setPaste] = useState(null); // 확인 대기 중인 붙여넣기 텍스트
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
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);

    let ws = null;
    let disposed = false;
    let retry = 0;
    let retryTimer = null;
    let seq = 0;
    let pendingSeq = 0; // 응답 대기 중인 snapshot
    let pendingKind = null; // 'init' | 'history'
    let prevScrollback = 0;
    let hasMore = false;
    let serverTotal = 0; // 서버가 보관 중인 스크롤백 줄 수(snap 응답의 total)

    const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };
    sendRef.current = send;
    termRef.current = term;
    const scrollbackLen = () => term.buffer.normal.length - term.rows;

    const requestSnapshot = (lines, kind) => {
      if (pendingSeq) return;
      pendingSeq = ++seq;
      pendingKind = kind;
      prevScrollback = scrollbackLen();
      if (kind === 'history') setLoading(true);
      send({ t: 'snap', seq: pendingSeq, lines, cols: term.cols, rows: term.rows });
    };

    const loadMore = () => {
      if (!hasMore || pendingSeq || term.buffer.active.type !== 'normal') return;
      // 요청 크기를 기하급수로 늘린다(매번 처음부터 다시 받으므로, 고정 증가면 끝까지 올릴 때 전송·직렬화가 줄 수의 제곱으로 는다)
      const cur = scrollbackLen();
      const want = Math.max(cur * 2, cur + pageLines());
      requestSnapshot(serverTotal ? Math.min(serverTotal, want) : want, 'history');
    };

    const onMessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.t === 'out') term.write(m.d);
      else if (m.t === 'snap') {
        // seq 0 = 서버가 먼저 보낸 재동기화(출력이 밀렸다가 따라잡은 경우). 내 요청이 대기 중이면 그 응답이 따로 온다.
        if (m.seq !== pendingSeq && m.seq !== 0) return;
        const mine = m.seq === pendingSeq;
        const kind = mine ? pendingKind : null;
        hasMore = m.hasMore;
        serverTotal = m.total || 0;
        // 다시 그리는 동안(맨 아래로 튀는 순간)은 화면을 숨긴다
        if (kind === 'history') hostRef.current?.classList.add('reloading');
        term.reset();
        term.options.scrollback = m.lines + LIVE_MARGIN;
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
          });
        });
      } else if (m.t === 'exit') {
        term.write(`\r\n\x1b[2m[프로세스 종료: ${m.code}]\x1b[0m\r\n`);
      }
    };

    const connect = () => {
      if (disposed) return;
      setStatus('connecting');
      ws = new WebSocket(wsUrl(`ws/term?id=${encodeURIComponent(sessionId)}`));
      ws.onopen = () => {
        retry = 0;
        setStatus('open');
        safeFit();
        pendingSeq = 0;
        requestSnapshot(initialLines(), 'init');
      };
      ws.onmessage = onMessage;
      ws.onclose = (e) => {
        if (disposed) return;
        pendingSeq = 0;
        setLoading(false);
        if (e.code === 4000) { setStatus('gone'); return; }
        setStatus('closed');
        retryTimer = setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
      };
      ws.onerror = () => {};
    };

    // 크기 조정: 보이지 않는(크기 0) 상태에서는 건너뛴다
    let lastSize = '';
    const safeFit = () => {
      const el = hostRef.current;
      if (!el || el.clientWidth < 20 || el.clientHeight < 20) return;
      try { fit.fit(); } catch { return; }
      const size = `${term.cols}x${term.rows}`;
      if (size !== lastSize) { lastSize = size; send({ t: 'resize', cols: term.cols, rows: term.rows }); }
    };
    fitRef.current = safeFit;
    let fitTimer = null;
    const ro = new ResizeObserver(() => { clearTimeout(fitTimer); fitTimer = setTimeout(safeFit, 30); });
    ro.observe(hostRef.current);

    const dataSub = term.onData((d) => send({ t: 'in', d: applyMods(d) }));
    const binSub = term.onBinary((d) => send({ t: 'in', d }));
    const scrollSub = term.onScroll((y) => {
      if (y === 0 && term.buffer.active.type === 'normal') {
        if (hasMore) loadMore(); else setAtTop(scrollbackLen() > 0);
      } else setAtTop(false);
    });
    // 이미 최상단에 있을 때 휠을 더 올리면 onScroll 이 안 오므로 직접 감지
    // 불러오는 동안의 휠은 버린다(다시 그린 뒤 위치 복원이 어긋나지 않도록)
    const onWheel = (e) => {
      if (pendingKind === 'history') { e.preventDefault(); e.stopPropagation(); return; }
      if (e.deltaY < 0 && term.buffer.active.viewportY === 0) loadMore();
    };
    hostRef.current.addEventListener('wheel', onWheel, { passive: false, capture: true });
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
      clearTimeout(fitTimer);
      ro.disconnect();
      el?.removeEventListener('wheel', onWheel, { capture: true });
      el?.removeEventListener('paste', onPaste, { capture: true });
      fitRef.current = null;
      focusSub?.();
      dataSub.dispose(); binSub.dispose(); scrollSub.dispose();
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
  const onMod = (k) => { modsRef.current = { ...modsRef.current, [k]: !modsRef.current[k] }; setMods(modsRef.current); };

  return (
    <div className={`term-wrap ${showKeys ? 'has-keys' : ''} ${st.theme === 'light' ? 'light' : ''} ${bgActive(st) ? 'bg-on' : ''}`} style={{ background: termTheme(st).background }}>
      <div className="term-host" ref={hostRef} />
      {loading && <div className="term-pill">이전 내용 불러오는 중…</div>}
      {!loading && atTop && <div className="term-pill muted">처음입니다</div>}
      {status === 'connecting' && <div className="term-pill">연결 중…</div>}
      {status === 'closed' && <div className="term-pill warn">연결 끊김 · 재연결 중…</div>}
      {status === 'gone' && <div className="term-overlay">세션이 종료되었습니다</div>}
      {exited && status === 'open' && <div className="term-pill muted bottom">프로세스 종료됨</div>}
      {paste != null && <PasteConfirm text={paste} onOk={() => finishPaste(true)} onCancel={() => finishPaste(false)} />}
      {showKeys && <KeyBar mods={mods} onKey={onKey} onMod={onMod} />}
    </div>
  );
}

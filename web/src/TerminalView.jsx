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
    // 터미널 크기는 서버에 하나뿐이다. 이 화면이 원하는 크기(want)를 알리고, 실제로는 서버 크기(srv)대로 그린다.
    // 여러 화면이 붙어 있으면 마지막으로 조작한 화면의 크기를 쓰므로, 조작할 때 claim 을 보낸다.
    let want = null, srv = null, mine = false;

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
      const m = JSON.parse(ev.data);
      if (m.t === 'out') term.write(m.d);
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
        mine = false;
        lastSize = '';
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
      const size = `${want.cols}x${want.rows}`;
      if (size !== lastSize) { lastSize = size; send({ t: 'resize', ...want }); }
    };
    // 사용자가 이 화면을 조작하면(누르기·키 입력) 크기 주인이 된다. 자동 응답(onData)으로는 가져가지 않는다.
    const claim = () => { if (!mine && ws?.readyState === 1) { mine = true; send({ t: 'claim' }); } };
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
    // 터치 스크롤: xterm 은 손가락 끌기를 스크롤로 바꿔 주지 않으므로 줄 단위 휠 이벤트로 바꿔 넘긴다.
    // (휠 경로를 그대로 타므로 이전 내용 불러오기·전체 화면 앱·마우스 모드도 같게 동작). 손을 떼면 관성으로 조금 더 간다.
    const touch = { id: null, y: 0, acc: 0, moving: false, v: 0, t: 0, target: null, raf: 0 };
    const cellH = () => {
      const s = term.element?.querySelector('.xterm-screen');
      return (s && term.rows && s.clientHeight / term.rows) || 16;
    };
    const wheelBy = (px) => {
      touch.acc += px;
      const lines = Math.trunc(touch.acc / cellH());
      if (!lines) return;
      touch.acc -= lines * cellH();
      if (pendingKind === 'history') return; // 불러오는 동안은 멈춘다(휠과 같게)
      // 일반 스크롤백: xterm 이 합성 휠로는 스크롤하지 않으므로 직접 움직인다
      if (term.buffer.active.type === 'normal' && term.modes.mouseTrackingMode === 'none') {
        if (lines > 0 && term.buffer.active.viewportY === 0) loadMore();
        else term.scrollLines(-lines);
        return;
      }
      // 전체 화면 앱(alternate 버퍼)·마우스 모드: xterm 의 휠 처리(화살표 키·마우스 보고)에 맡긴다
      const target = touch.target?.isConnected ? touch.target : term.element?.querySelector('.xterm-screen');
      // 손가락을 아래로 끌면(+) 위쪽 내용을 본다(deltaY 음수)
      target?.dispatchEvent(new WheelEvent('wheel', { deltaY: -lines, deltaMode: 1, bubbles: true, cancelable: true }));
    };
    const stopFling = () => { cancelAnimationFrame(touch.raf); touch.raf = 0; };
    const onTouchStart = (e) => {
      stopFling();
      if (e.touches.length !== 1) { touch.id = null; return; }
      const p = e.touches[0];
      Object.assign(touch, { id: p.identifier, y: p.clientY, acc: 0, moving: false, v: 0, t: e.timeStamp, target: e.target });
    };
    const onTouchMove = (e) => {
      const p = [...e.changedTouches].find((x) => x.identifier === touch.id);
      if (!p || e.touches.length !== 1) return;
      const dy = p.clientY - touch.y;
      if (!touch.moving && Math.abs(dy) < 8) return; // 탭(키보드 열기)과 구분
      touch.moving = true;
      e.preventDefault();
      e.stopPropagation();
      const dt = Math.max(1, e.timeStamp - touch.t);
      touch.v = 0.8 * (dy / dt) + 0.2 * touch.v;
      touch.y = p.clientY; touch.t = e.timeStamp;
      wheelBy(dy);
    };
    const onTouchEnd = (e) => {
      if (![...e.changedTouches].some((x) => x.identifier === touch.id)) return;
      const wasMoving = touch.moving;
      touch.id = null; touch.moving = false;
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
    const wrapEl = hostRef.current.parentElement;
    wrapEl.addEventListener('pointerdown', claim, { capture: true });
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
      clearTimeout(fitTimer);
      ro.disconnect();
      el?.removeEventListener('wheel', onWheel, { capture: true });
      stopFling();
      el?.removeEventListener('touchstart', onTouchStart, { capture: true });
      el?.removeEventListener('touchmove', onTouchMove, { capture: true });
      el?.removeEventListener('touchend', onTouchEnd, { capture: true });
      el?.removeEventListener('touchcancel', onTouchEnd, { capture: true });
      el?.removeEventListener('paste', onPaste, { capture: true });
      wrapEl.removeEventListener('pointerdown', claim, { capture: true });
      wrapEl.removeEventListener('keydown', claim, { capture: true });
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

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';

// 웹 미리보기 패널: 터미널에서 띄운 개발 서버를 iframe 으로 보여 준다.
// iframe 은 webxterm 과 다른 출처(미리보기 리스너)라서 안쪽 스크립트가 터미널 세션을 쓸 수 없다.
// 진입 URL 은 60초·1회용 토큰이라 저장하지 않고, 패널을 붙일 때·새로고침할 때마다 새로 받는다.

// App 이 open 을 채운다: open({ target, port, path }, { direction })
export const previewHost = { open: null };

// 켜짐 여부·내가 연 포트 목록을 여러 화면(사이드바·팔레트·링크)이 함께 쓴다. 보이는 동안 5초마다 갱신
const store = { info: { enabled: false, ports: [] }, subs: new Set(), timer: null, users: 0 };
async function refresh() {
  try { store.info = await api.previewInfo(); } catch { /* 일시 오류는 이전 값 유지 */ }
  for (const f of store.subs) f(store.info);
}
export const previewInfo = () => store.info;
export function usePreviewInfo() {
  const [info, setInfo] = useState(store.info);
  useEffect(() => {
    store.subs.add(setInfo);
    if (store.users++ === 0) {
      refresh();
      store.timer = setInterval(() => { if (store.info.enabled && document.visibilityState === 'visible') refresh(); }, 5000);
    }
    return () => {
      store.subs.delete(setInfo);
      if (--store.users === 0) clearInterval(store.timer);
    };
  }, []);
  return info;
}
export const refreshPreviewInfo = refresh;

// 터미널 출력의 http://localhost:<포트>/… 링크 → { port, path } (아니면 null)
export function localTarget(uri) {
  let u;
  try { u = new URL(uri); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/.test(u.hostname) || !u.port) return null;
  return { port: Number(u.port), path: `${u.pathname}${u.search}${u.hash}` || '/' };
}

const WIDTHS = [
  { key: 'phone', label: '휴대폰 (390px)', w: 390, icon: <svg viewBox="0 0 16 16"><rect x="4.5" y="1.5" width="7" height="13" rx="1.5" /><path d="M7 12.5h2" /></svg> },
  { key: 'tablet', label: '태블릿 (768px)', w: 768, icon: <svg viewBox="0 0 16 16"><rect x="2.5" y="1.5" width="11" height="13" rx="1.5" /><path d="M7 12.5h2" /></svg> },
  { key: 'full', label: '패널 전체 폭', w: null, icon: <svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" /><path d="M5.5 14h5" /></svg> },
];
const TARGET_LABEL = { container: '터미널', host: 'PC', auto: '' };

export default function PreviewView({ target = 'auto', port, path = '/', onParams, onFocus }) {
  const [src, setSrc] = useState(null);
  const [err, setErr] = useState(null);
  const [resolved, setResolved] = useState(target);
  const [addr, setAddr] = useState(path);
  const [width, setWidth] = useState('full');
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const load = useCallback(async (p) => {
    const my = ++seq.current;
    setErr(null); setLoading(true);
    try {
      const r = await api.previewOpen(target, port, p);
      if (my !== seq.current) return;
      setResolved(r.target);
      setSrc(r.url);
    } catch (e) {
      if (my !== seq.current) return;
      setErr(e.message); setSrc(null); setLoading(false);
    }
  }, [target, port]);

  useEffect(() => { load(path); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = (p) => {
    const v = (p || '/').trim();
    const next = v.startsWith('/') ? v : `/${v}`;
    setAddr(next);
    onParams?.({ path: next });
    load(next);
  };
  // 새 탭: 팝업 차단을 피하려고 먼저 빈 창을 열고, 토큰을 받은 뒤 이동한다
  const openTab = async () => {
    const w = window.open('about:blank', '_blank');
    try {
      const r = await api.previewOpen(target, port, addr);
      if (w) { w.opener = null; w.location.href = r.url; }
    } catch (e) { w?.close(); setErr(e.message); }
  };
  const wpx = WIDTHS.find((x) => x.key === width)?.w;

  return (
    <div className="pv" onMouseDown={onFocus}>
      <div className="pv-bar">
        <button className="pv-btn" title="새로고침 (토큰 다시 받기)" onClick={() => load(addr)}>
          <svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.5-3.55M13 2.5v3h-3" /></svg>
        </button>
        <span className={`pv-chip ${err ? 'bad' : ''}`} title={resolved === 'host' ? 'PC(Docker 호스트)에서 실행 중인 서버' : '내 터미널(컨테이너)에서 실행 중인 서버'}>
          <i />{TARGET_LABEL[resolved] ? `${TARGET_LABEL[resolved]} : ` : ':'}{port}
        </span>
        <form className="pv-addr" onSubmit={(e) => { e.preventDefault(); go(addr); }}>
          <span className="host">localhost:{port}</span>
          <input value={addr} spellCheck={false} autoCapitalize="off" autoCorrect="off" onChange={(e) => setAddr(e.target.value)} aria-label="경로" />
        </form>
        <div className="pv-seg" role="group" aria-label="화면 폭">
          {WIDTHS.map((x) => (
            <button key={x.key} className={width === x.key ? 'on' : ''} title={x.label} onClick={() => setWidth(x.key)}>{x.icon}</button>
          ))}
        </div>
        <button className="pv-btn" title="새 탭에서 열기" onClick={openTab}>
          <svg viewBox="0 0 16 16"><path d="M9 2.5h4.5V7M13.5 2.5 7 9M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" /></svg>
        </button>
      </div>
      <div className={`pv-body ${wpx ? 'framed' : ''}`}>
        {err && (
          <div className="pv-msg">
            <div className="t">미리보기를 열 수 없습니다</div>
            <div className="d">{err}</div>
            <button className="btn" onClick={() => load(addr)}>다시 시도</button>
          </div>
        )}
        {src && (
          <iframe
            key={src}
            className="pv-frame"
            title={`미리보기 :${port}`}
            src={src}
            style={wpx ? { width: `${wpx}px` } : undefined}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
            allow="clipboard-read; clipboard-write; fullscreen"
            onLoad={() => setLoading(false)}
          />
        )}
        {loading && !err && <div className="pv-loading">불러오는 중…</div>}
      </div>
    </div>
  );
}

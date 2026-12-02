import { useEffect, useRef, useState } from 'react';
import { api, recentCwds } from './api.js';

function baseName(p) {
  const parts = (p || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

// 작업 폴더 + 이름을 골라 새 터미널 만들기
export default function NewSessionDialog({ initialCwd, onCancel, onCreate }) {
  const [data, setData] = useState(null); // { path, parent, entries }
  const [input, setInput] = useState(initialCwd || '');
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const recent = useRef(recentCwds()).current;
  const reqId = useRef(0);

  const load = async (p) => {
    const my = ++reqId.current;
    setErr('');
    try {
      const d = await api.dirs(p);
      if (my !== reqId.current) return null;
      setData(d);
      setInput(d.path);
      return d;
    } catch (e) {
      if (my === reqId.current) setErr(e.message);
      return null;
    }
  };

  useEffect(() => {
    // 처음 경로가 없거나 잘못됐으면 홈 폴더로
    (async () => { if (!(await load(initialCwd || undefined)) && initialCwd) await load(undefined); })();
    const onKey = (e) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async (cwd) => {
    if (busy) return;
    let target = (cwd ?? input).trim();
    // 직접 입력한 경로는 먼저 확인한다(서버는 잘못된 경로를 홈 폴더로 바꾸므로)
    if (target && target !== data?.path) {
      const d = await load(target);
      if (!d || !d.path) return;
      target = d.path;
    }
    if (!target) return;
    setBusy(true);
    try { await onCreate({ cwd: target, name: name.trim() || undefined }); } catch (e) { setErr(e.message); setBusy(false); }
  };

  const entries = (data?.entries || []).filter((e) => showHidden || !e.hidden);
  const hiddenCount = (data?.entries || []).length - entries.length;

  return (
    <div className="dlg-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="dlg" role="dialog" aria-label="새 터미널">
        <div className="dlg-head">
          <span>새 터미널</span>
          <button className="icon-btn" title="닫기" onClick={onCancel}>×</button>
        </div>

        <label className="dlg-label">이름 (선택)</label>
        <input
          className="dlg-input" value={name} maxLength={80} placeholder="자동"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') create(); }}
        />

        <label className="dlg-label">작업 폴더</label>
        <div className="dlg-path">
          <button className="icon-btn" title="상위 폴더" disabled={data?.parent == null} onClick={() => load(data.parent)}>
            <svg viewBox="0 0 16 16"><path d="M8 13V3M4 7l4-4 4 4" /></svg>
          </button>
          <input
            className="dlg-input mono" value={input} spellCheck={false} autoCapitalize="off" autoCorrect="off"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') load(input.trim()); }}
          />
          <button className="icon-btn" title="홈 폴더" onClick={() => load(undefined)}>
            <svg viewBox="0 0 16 16"><path d="M2.5 7.5 8 3l5.5 4.5M4 6.5v6.5h8V6.5" /></svg>
          </button>
        </div>

        {recent.length > 0 && (
          <div className="dlg-recent">
            {recent.map((p) => (
              <button key={p} className="chip" title={p} onClick={() => load(p)}>{baseName(p)}</button>
            ))}
          </div>
        )}

        <ul className="dlg-list">
          {!data && !err && <li className="empty">불러오는 중…</li>}
          {data && entries.length === 0 && <li className="empty">하위 폴더가 없습니다</li>}
          {entries.map((e) => (
            <li key={e.path} className={e.hidden ? 'hidden' : ''} onClick={() => load(e.path)} title={e.path}>
              <svg viewBox="0 0 16 16"><path d="M1.5 4.5a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" /></svg>
              <span>{e.name}</span>
            </li>
          ))}
        </ul>
        {err && <div className="dlg-err">{err}</div>}

        <div className="dlg-foot">
          {hiddenCount > 0 || showHidden ? (
            <label className="dlg-check">
              <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
              숨김 폴더{hiddenCount ? ` ${hiddenCount}개` : ''}
            </label>
          ) : <span />}
          <div className="dlg-btns">
            <button className="btn" onClick={onCancel}>취소</button>
            <button className="btn primary" disabled={busy || !input.trim()} onClick={() => create()}>여기서 열기</button>
          </div>
        </div>
      </div>
    </div>
  );
}

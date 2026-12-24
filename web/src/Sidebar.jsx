import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useSettings, updateSettings, orderSessions } from './settings.js';
import { workspaceOf } from './workspace.js';
import WorkspaceBar from './WorkspaceBar.jsx';

function ago(t, now) {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간`;
  return `${Math.floor(s / 86400)}일`;
}

function shortPath(p) {
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : p;
}

// 터치 기기: 꾹 누르면 브라우저가 끌기(draggable)를 시작해 터치가 취소되므로 끌기를 쓰지 않는다(도킹 끌기는 PC 용)
const coarse = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false);

// 순서 바꾸기: 끄는 터미널(dragId)을 target 앞(after=false)·뒤에 놓는다. 지금 있는 터미널 전체 순서를 저장
function reorder(ids, dragId, targetId, after) {
  if (dragId === targetId) return null;
  const rest = ids.filter((id) => id !== dragId);
  const i = rest.indexOf(targetId);
  if (i < 0 || !ids.includes(dragId)) return null;
  rest.splice(after ? i + 1 : i, 0, dragId);
  return rest.join() === ids.join() ? null : rest;
}
// 끄는 위치(clientY)가 항목 위쪽 반이면 앞, 아래쪽 반이면 뒤
const dropAt = (el, y) => {
  const r = el.getBoundingClientRect();
  return { id: el.dataset.id, after: y > r.top + r.height / 2 };
};

function Item({ s, active, open, busy, now, dragMime, drop, dragging, onOpen, onRename, onKill, onDropHint, onDropOn, onTouchDrag }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(s.name);

  useEffect(() => { if (!editing) setName(s.name); }, [s.name, editing]);

  // 휴대폰: 꾹 누르면(500ms) 이름 바꾸기. 손을 뗄 때 편집을 시작해야(사용자 동작 안) 입력칸 초점과 함께 키보드가 뜬다
  // 꾹 누른 뒤 손을 떼지 않고 움직이면 순서 바꾸기(끌기)
  const press = useRef({ timer: 0, x: 0, y: 0, ready: false, drag: false });
  const liRef = useRef(null);
  const cancelPress = () => { clearTimeout(press.current.timer); press.current.timer = 0; };
  useEffect(() => cancelPress, []);
  const onTouchStart = (e) => {
    if (editing || e.touches.length !== 1 || e.target.closest('button')) return;
    const t = e.touches[0];
    press.current = { x: t.clientX, y: t.clientY, ready: false, drag: false, timer: setTimeout(() => {
      press.current.ready = true;
      navigator.vibrate?.(15);
    }, 500) };
  };
  // touchmove 는 목록 스크롤을 막아야 해서(preventDefault) passive 가 아닌 리스너로 단다(React 는 passive)
  useEffect(() => {
    const el = liRef.current;
    if (!el) return;
    const move = (e) => {
      const t = e.touches[0], p = press.current;
      if (!t) return;
      if (p.drag || (p.ready && Math.hypot(t.clientX - p.x, t.clientY - p.y) > 8)) {
        e.preventDefault();
        p.drag = true;
        onTouchDrag('move', s.id, t.clientX, t.clientY);
      } else if (Math.hypot(t.clientX - p.x, t.clientY - p.y) > 8) { cancelPress(); p.ready = false; }
    };
    el.addEventListener('touchmove', move, { passive: false });
    return () => el.removeEventListener('touchmove', move);
  }, [s.id, onTouchDrag]);
  const onTouchEnd = (e) => {
    cancelPress();
    const p = press.current;
    if (p.drag) { p.drag = false; p.ready = false; e.preventDefault(); onTouchDrag('end', s.id); return; }
    if (!p.ready) return;
    p.ready = false;
    e.preventDefault(); // 뒤따르는 클릭(터미널 열기)을 막는다
    flushSync(() => setEditing(true));
  };
  const onTouchCancel = () => {
    cancelPress();
    if (press.current.drag) onTouchDrag('cancel', s.id);
    press.current.ready = false; press.current.drag = false;
  };
  const commit = () => { setEditing(false); if (name.trim() && name !== s.name) onRename(s.id, name.trim()); };
  const state = s.exited ? 'exited' : busy ? 'busy' : 'idle';

  return (
    <li
      ref={liRef} data-id={s.id}
      className={`item ${active ? 'active' : ''} ${open ? 'open' : ''} ${s.bellAt ? 'bell' : ''} ${dragging ? 'dragging' : ''} ${drop?.id === s.id ? (drop.after ? 'drop-after' : 'drop-before') : ''}`}
      draggable={!editing && !coarse}
      onDragStart={(e) => { e.dataTransfer.setData(dragMime, s.id); e.dataTransfer.effectAllowed = 'copyMove'; onDropHint(null, s.id); }}
      onDragEnd={() => onDropHint(null, null)}
      // 다른 항목 위로 끌고 오면 순서 바꾸기(도킹 영역에 놓으면 지금처럼 도킹)
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(dragMime)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        onDropHint(dropAt(e.currentTarget, e.clientY));
      }}
      onDrop={(e) => {
        const id = e.dataTransfer.getData(dragMime);
        if (!id) return;
        e.preventDefault();
        const d = dropAt(e.currentTarget, e.clientY);
        onDropOn(id, d.id, d.after);
      }}
      onClick={() => !editing && onOpen(s.id)}
      onDoubleClick={(e) => { e.stopPropagation(); setEditing(true); }}
      onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel}
      onContextMenu={(e) => { if (press.current.timer || press.current.ready || press.current.drag) e.preventDefault(); }}
      title="클릭: 열기 · 더블클릭(휴대폰은 꾹 누르기): 이름 변경 · 목록 안에서 끌면 순서 변경(휴대폰은 꾹 누른 채 이동) · 터미널 영역으로 끌면 도킹"
    >
      <span className={`dot ${state}`} />
      <div className="item-body">
        {editing ? (
          <input
            className="rename" autoFocus value={name} maxLength={80}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setName(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={commit}
            onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { setName(s.name); setEditing(false); } }}
          />
        ) : (
          <div className="item-name">{s.name}</div>
        )}
        <div className="item-sub">{s.title && !/[\\/]/.test(s.title) ? s.title : shortPath(s.cwd)}</div>
      </div>
      <div className="item-meta">
        <span className="item-time">{s.exited ? '종료' : ago(s.lastActivity, now)}</span>
        <button
          className="kill"
          title="터미널 종료"
          onClick={(e) => { e.stopPropagation(); onKill(s.id); }}
        >×</button>
      </div>
    </li>
  );
}

export default function Sidebar({ sessions: all, workspace, onMove, activity, online, activeId, openIds, dragMime, onOpen, onCreate, onCreateAt, onRename, onKill, onClose, onSettings, onDownload, user, onLogout, preview, onOpenPreview }) {
  const [now, setNow] = useState(Date.now());
  const [q, setQ] = useState('');
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(t); }, []);

  // 순서: 사용자가 정한 순서(sessionOrder, PC·휴대폰 공유) → 거기 없는 터미널은 만든 순서로 뒤에
  const { sessionOrder } = useSettings();
  const sessions = all && all.filter((s) => workspaceOf(s) === workspace); // 지금 workspace 의 터미널만
  const ordered = orderSessions(sessions, sessionOrder);
  const [drop, setDrop] = useState(null); // 놓을 자리 표시 { id, after }
  const [dragId, setDragId] = useState(null);
  const moveTo = (id, targetId, after) => {
    setDrop(null); setDragId(null);
    const next = reorder(ordered.map((s) => s.id), id, targetId, after);
    if (!next) return;
    // 다른 workspace 터미널의 순서는 그대로 뒤에 남긴다
    const others = orderSessions(all, sessionOrder).map((s) => s.id).filter((x) => !next.includes(x));
    updateSettings({ sessionOrder: [...next, ...others] });
  };
  const onDropHint = (d, drag) => {
    if (drag !== undefined) setDragId(drag);
    setDrop((cur) => (cur?.id === d?.id && cur?.after === d?.after ? cur : d));
  };
  // 휴대폰: 꾹 누른 채 움직이는 손가락 아래 항목을 찾는다
  const touchDropRef = useRef(null);
  const onTouchDrag = useRef(null);
  onTouchDrag.current = (kind, id, x, y) => {
    if (kind === 'move') {
      setDragId(id);
      const el = document.elementFromPoint(x, y)?.closest?.('.list .item');
      const d = el ? dropAt(el, y) : null;
      touchDropRef.current = d;
      onDropHint(d);
    } else {
      const d = touchDropRef.current;
      touchDropRef.current = null;
      if (kind === 'end' && d) moveTo(id, d.id, d.after); else { setDrop(null); setDragId(null); }
    }
  };
  const touchDrag = useRef((...a) => onTouchDrag.current(...a)).current;

  const list = ordered
    .map((s) => ({ ...s, lastActivity: Math.max(s.lastActivity, activity[s.id] || 0) }))
    // 순서는 만든 순서(서버 createdAt) 그대로. 활동 순으로 바꾸면 여러 터미널이 동시에 돌 때 자리가 바뀌어 잘못 누르게 된다
    .filter((s) => !q || `${s.name} ${s.title} ${s.cwd}`.toLowerCase().includes(q.toLowerCase()));

  return (
    <aside className="sidebar">
      <header className="sb-head">
        <div className="brand">
          <span className="logo">
            <svg viewBox="0 0 16 16"><path d="M3.5 5l3 3-3 3M8.5 11.5h4" /></svg>
          </span>
          webxterm
        </div>
        <button className="icon-btn" title="목록 닫기" onClick={onClose}>
          <svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M6 2.5v11" /></svg>
        </button>
      </header>

      <WorkspaceBar sessions={all} dragMime={dragMime} onMove={(id, to) => { setDrop(null); setDragId(null); onMove(id, to); }} />

      <div className="new-row">
        <button className="new-btn" onClick={onCreate} title="새 터미널 (설정의 기본 작업 폴더, 없으면 홈 폴더)">
          <svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" /></svg>
          새 터미널
        </button>
        <button className="new-more" onClick={onCreateAt} title="폴더·이름을 골라 새 터미널">
          <svg viewBox="0 0 16 16"><path d="M1.5 4.5a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" /></svg>
        </button>
      </div>

      {(sessions?.length || 0) > 4 && (
        <input className="search" placeholder="검색" value={q} onChange={(e) => setQ(e.target.value)} />
      )}

      <div className="sb-section">세션 <span className="count">{sessions?.length ?? ''}</span></div>
      <ul className="list">
        {sessions === null && <li className="empty">불러오는 중…</li>}
        {sessions?.length === 0 && <li className="empty">실행 중인 세션이 없습니다</li>}
        {list.map((s) => (
          <Item
            key={s.id} s={s} now={now} dragMime={dragMime}
            active={s.id === activeId} open={openIds.includes(s.id)}
            busy={now - s.lastActivity < 3000}
            drop={drop && drop.id !== dragId ? drop : null} dragging={s.id === dragId}
            onOpen={onOpen} onRename={onRename} onKill={onKill}
            onDropHint={onDropHint} onDropOn={moveTo} onTouchDrag={touchDrag}
          />
        ))}
      </ul>

      {preview?.enabled && (
        <>
          <div className="sb-section" title="내 터미널에서 띄운 개발 서버(열린 포트). 누르면 오른쪽에 미리보기">미리보기 <span className="count">{preview.ports?.length || ''}</span></div>
          <ul className="list pv-list">
            {!preview.ports?.length && <li className="empty">열린 포트가 없습니다 (npm run dev 등)</li>}
            {preview.ports?.map((p) => (
              <li key={p.port}>
                <button className={`pv-item ${openIds.includes(`preview:${p.port}`) ? 'open' : ''}`} onClick={() => onOpenPreview(p)} title={`localhost:${p.port} 미리보기`}>
                  <span className="dot" /><span className="port">:{p.port}</span><span className="tag">터미널</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      <footer className="sb-foot">
        <span className={`conn ${online ? 'on' : 'off'}`} title={online ? '서버 연결됨' : '서버 연결 끊김'} />
        {user ? (
          <>
            {user.avatar_url ? <img className="avatar" src={user.avatar_url} alt="" /> : <span className="avatar">{user.username[0]}</span>}
            <span className="who" title={user.name}>{user.username}</span>
            <button className="logout" onClick={onLogout}>로그아웃</button>
          </>
        ) : <span className="who">{online ? '서버 연결됨' : '서버 연결 끊김'}</span>}
        <button className="icon-btn gear" title="터미널 CLI 다운로드 (다른 PC 의 터미널로 붙기)" aria-label="터미널 CLI 다운로드" onClick={onDownload}>
          <svg viewBox="0 0 16 16"><path d="M8 2v8M4.8 7 8 10.2 11.2 7M2.5 11.5v2h11v-2" /></svg>
        </button>
        <button className="icon-btn gear" title="설정" aria-label="설정" onClick={onSettings}>
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" /></svg>
        </button>
      </footer>
    </aside>
  );
}

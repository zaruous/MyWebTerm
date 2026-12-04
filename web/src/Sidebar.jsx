import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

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

function Item({ s, active, open, busy, now, dragMime, onOpen, onRename, onKill }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(s.name);

  useEffect(() => { if (!editing) setName(s.name); }, [s.name, editing]);

  // 휴대폰: 꾹 누르면(500ms) 이름 바꾸기. 손을 뗄 때 편집을 시작해야(사용자 동작 안) 입력칸 초점과 함께 키보드가 뜬다
  const press = useRef({ timer: 0, x: 0, y: 0, ready: false });
  const cancelPress = () => { clearTimeout(press.current.timer); press.current.timer = 0; };
  useEffect(() => cancelPress, []);
  const onTouchStart = (e) => {
    if (editing || e.touches.length !== 1 || e.target.closest('button')) return;
    const t = e.touches[0];
    press.current = { x: t.clientX, y: t.clientY, ready: false, timer: setTimeout(() => {
      press.current.ready = true;
      navigator.vibrate?.(15);
    }, 500) };
  };
  const onTouchMove = (e) => {
    const t = e.touches[0], p = press.current;
    if (t && Math.hypot(t.clientX - p.x, t.clientY - p.y) > 8) { cancelPress(); p.ready = false; }
  };
  const onTouchEnd = (e) => {
    cancelPress();
    if (!press.current.ready) return;
    press.current.ready = false;
    e.preventDefault(); // 뒤따르는 클릭(터미널 열기)을 막는다
    flushSync(() => setEditing(true));
  };
  const commit = () => { setEditing(false); if (name.trim() && name !== s.name) onRename(s.id, name.trim()); };
  const state = s.exited ? 'exited' : busy ? 'busy' : 'idle';

  return (
    <li
      className={`item ${active ? 'active' : ''} ${open ? 'open' : ''}`}
      draggable={!editing && !coarse}
      onDragStart={(e) => { e.dataTransfer.setData(dragMime, s.id); e.dataTransfer.effectAllowed = 'copyMove'; }}
      onClick={() => !editing && onOpen(s.id)}
      onDoubleClick={(e) => { e.stopPropagation(); setEditing(true); }}
      onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={cancelPress}
      onContextMenu={(e) => { if (press.current.timer || press.current.ready) e.preventDefault(); }}
      title="클릭: 열기 · 더블클릭(휴대폰은 꾹 누르기): 이름 변경 · 끌어서 원하는 위치에 도킹"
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

export default function Sidebar({ sessions, activity, online, activeId, openIds, dragMime, onOpen, onCreate, onCreateAt, onRename, onKill, onClose, onSettings, user, onLogout }) {
  const [now, setNow] = useState(Date.now());
  const [q, setQ] = useState('');
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(t); }, []);

  const list = (sessions || [])
    .map((s) => ({ ...s, lastActivity: Math.max(s.lastActivity, activity[s.id] || 0) }))
    .filter((s) => !q || `${s.name} ${s.title} ${s.cwd}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.lastActivity - a.lastActivity);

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
            onOpen={onOpen} onRename={onRename} onKill={onKill}
          />
        ))}
      </ul>

      <footer className="sb-foot">
        <span className={`conn ${online ? 'on' : 'off'}`} title={online ? '서버 연결됨' : '서버 연결 끊김'} />
        {user ? (
          <>
            {user.avatar_url ? <img className="avatar" src={user.avatar_url} alt="" /> : <span className="avatar">{user.username[0]}</span>}
            <span className="who" title={user.name}>{user.username}</span>
            <button className="logout" onClick={onLogout}>로그아웃</button>
          </>
        ) : <span className="who">{online ? '서버 연결됨' : '서버 연결 끊김'}</span>}
        <button className="icon-btn gear" title="설정" aria-label="설정" onClick={onSettings}>
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" /></svg>
        </button>
      </footer>
    </aside>
  );
}

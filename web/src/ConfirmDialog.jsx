import { useEffect, useRef, useState } from 'react';

// 앱 안 확인 대화상자 (window.confirm 대신). askConfirm(...) 은 누른 버튼의 key, 취소면 null 로 끝난다.
const host = { open: null };

export function askConfirm({ title, body, buttons, defaultKey }) {
  return new Promise((resolve) => {
    if (!host.open) { resolve(null); return; }
    host.open({ title, body, buttons, defaultKey, resolve });
  });
}

export function ConfirmHost() {
  const [req, setReq] = useState(null);
  const defRef = useRef(null);
  useEffect(() => { host.open = setReq; return () => { host.open = null; }; }, []);
  useEffect(() => { if (req) defRef.current?.focus(); }, [req]);
  if (!req) return null;
  const close = (key) => { setReq(null); req.resolve(key); };
  return (
    <div className="dlg-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(null); }}>
      <div
        className="dlg confirm-dlg" role="alertdialog" aria-label={req.title}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } }}
      >
        <div className="confirm-title">{req.title}</div>
        {req.body && <div className="confirm-body">{req.body}</div>}
        <div className="dlg-btns confirm-btns">
          {req.buttons.map((b) => (
            <button
              key={b.key}
              ref={b.key === req.defaultKey ? defRef : undefined}
              className={`btn ${b.kind || ''}`}
              onClick={() => close(b.key === 'cancel' ? null : b.key)}
            >{b.label}</button>
          ))}
        </div>
      </div>
    </div>
  );
}

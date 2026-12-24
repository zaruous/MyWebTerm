import { useState } from 'react';
import { useSettings } from './settings.js';
import { askConfirm } from './ConfirmDialog.jsx';
import { allWorkspaces, useWorkspace, switchWorkspace, workspaceOf, addWorkspace, renameWorkspace, removeWorkspace, MAX_WORKSPACES } from './workspace.js';

// 사이드 패널 위쪽 workspace 칩: 누르면 전환, 터미널을 끌어다 놓으면 그 workspace 로 옮긴다.
// 지금 보는 칩(기본 제외)의 ✎ 로 이름 변경·지우기
export default function WorkspaceBar({ sessions, dragMime, onMove }) {
  const st = useSettings();
  const ws = useWorkspace();
  const [edit, setEdit] = useState(null); // { id: null(새로) | id, name }
  const [over, setOver] = useState(null);
  const count = new Map(), bell = new Set();
  for (const s of sessions || []) {
    const w = workspaceOf(s);
    count.set(w, (count.get(w) || 0) + 1);
    if (s.bellAt) bell.add(w);
  }
  const save = () => {
    const name = edit.name.trim();
    if (!name) return;
    if (edit.id) renameWorkspace(edit.id, name);
    else { const id = addWorkspace(name); if (id) switchWorkspace(id); }
    setEdit(null);
  };
  const remove = async () => {
    const { id } = edit;
    const name = allWorkspaces().find((w) => w.id === id)?.name;
    const ok = await askConfirm({
      title: `'${name}' workspace를 지울까요?`,
      body: '터미널은 끝나지 않습니다. 안에 있던 터미널과 등록한 명령은 기본 workspace로 옮겨집니다.',
      buttons: [{ key: 'cancel', label: '취소' }, { key: 'del', label: '지우기', kind: 'danger' }],
      defaultKey: 'cancel',
    });
    if (ok === 'del') { removeWorkspace(id); setEdit(null); }
  };
  return (
    <div className="ws-bar" role="group" aria-label="workspace">
      {allWorkspaces(st).map((w) => (
        <span key={w.id} className={`ws-chip ${w.id === ws ? 'on' : ''} ${over === w.id ? 'over' : ''}`}>
          <button
            type="button" aria-pressed={w.id === ws} data-ws={w.id}
            title={bell.has(w.id) ? `${w.name} (확인할 터미널 있음)` : w.name}
            onClick={() => { setEdit(null); switchWorkspace(w.id); }}
            onDragOver={(e) => { if (e.dataTransfer.types.includes(dragMime)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(w.id); } }}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => { const id = e.dataTransfer.getData(dragMime); setOver(null); if (id) { e.preventDefault(); onMove(id, w.id); } }}
          >
            {bell.has(w.id) && w.id !== ws && <i className="ws-bell" />}
            <span className="ws-name">{w.name}</span>
            {count.get(w.id) > 0 && <span className="ws-count">{count.get(w.id)}</span>}
          </button>
          {w.id && w.id === ws && <button type="button" className="ws-edit" title="workspace 이름 변경·지우기" onClick={() => setEdit({ id: w.id, name: w.name })}>✎</button>}
        </span>
      ))}
      {st.workspaces.length < MAX_WORKSPACES && (
        <button type="button" className="ws-add" title="새 workspace" aria-label="새 workspace" onClick={() => setEdit({ id: null, name: '' })}>＋</button>
      )}
      {edit && (
        <div className="ws-form">
          <input
            autoFocus value={edit.name} maxLength={40} placeholder="workspace 이름" aria-label="workspace 이름"
            onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) save();
              if (e.key === 'Escape') setEdit(null);
            }}
          />
          <button type="button" className="chip" disabled={!edit.name.trim()} onClick={save}>{edit.id ? '저장' : '만들기'}</button>
          {edit.id && <button type="button" className="chip danger" onClick={remove}>지우기</button>}
          <button type="button" className="chip" onClick={() => setEdit(null)}>취소</button>
        </div>
      )}
    </div>
  );
}

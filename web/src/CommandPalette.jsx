import { useEffect, useMemo, useRef, useState } from 'react';
import { useSettings, updateSettings } from './settings.js';
import { ALL, allWorkspaces, commandIn, commandWorkspace, useWorkspace, workspaceName } from './workspace.js';
import { askConfirm } from './ConfirmDialog.jsx';
import { previewHost, previewInfo } from './PreviewView.jsx';

// 명령 팔레트(Ctrl+Shift+P, 탭 바·키 막대의 ⌘ 버튼).
// - 등록한 명령: 고르면 활성 터미널에 보낸다(바로 실행 또는 입력만). 설정과 같이 서버에 저장 → PC·휴대폰 공유
//   지금 workspace 의 명령(과 '모든 workspace' 로 등록한 명령)만 나온다
// - 앱 동작(새 터미널·분할·찾기·설정…)과 열 터미널 목록
// - 입력한 글이 맞는 항목이 없어도 '터미널에 보내기'·'명령으로 등록' 으로 쓸 수 있다(휴대폰 키보드 대신 입력창)

// 어디서든(키 막대·탭 바) 팔레트 열기. App 이 등록한다.
export const paletteHost = { open: null };
export const openPalette = (opts) => paletteHost.open?.(opts);

const norm = (s) => s.toLowerCase();
const match = (item, words) => {
  const hay = norm(`${item.label} ${item.hint || ''} ${item.keywords || ''}`);
  return words.every((w) => hay.includes(w));
};

// 명령 등록·수정 양식
function CommandForm({ initial, onSave, onCancel }) {
  const [name, setName] = useState(initial.name || '');
  const [cmd, setCmd] = useState(initial.cmd || '');
  const [run, setRun] = useState(initial.run !== false);
  const st = useSettings();
  const [ws, setWs] = useState(initial.ws);
  const cmdRef = useRef(null);
  useEffect(() => { cmdRef.current?.focus(); }, []);
  const ok = cmd.trim().length > 0;
  const save = () => { if (ok) onSave({ name: name.trim() || cmd.trim().split('\n')[0].slice(0, 60), cmd: cmd.replace(/\s+$/, ''), run, ws }); };
  return (
    <div className="cp-form" onKeyDown={(e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    }}>
      <div className="dlg-head"><span>{initial.index != null ? '명령 수정' : '명령 등록'}</span></div>
      <div className="dlg-label">명령</div>
      <textarea
        ref={cmdRef} className="dlg-input mono cp-cmd" rows={3} value={cmd} spellCheck={false} autoCapitalize="off" autoCorrect="off"
        placeholder="예: git status" maxLength={1000} onChange={(e) => setCmd(e.target.value)}
      />
      <div className="dlg-label">이름 (비우면 명령 첫 줄)</div>
      <input className="dlg-input" value={name} maxLength={60} placeholder="예: 깃 상태" onChange={(e) => setName(e.target.value)} />
      {st.workspaces.length > 0 && (
        <>
          <div className="dlg-label">workspace</div>
          <select className="dlg-input" value={ws} aria-label="workspace" onChange={(e) => setWs(e.target.value)}>
            {allWorkspaces(st).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            <option value={ALL}>모든 workspace</option>
          </select>
        </>
      )}
      <label className="dlg-check cp-run">
        <input type="checkbox" checked={run} onChange={(e) => setRun(e.target.checked)} />
        고르면 바로 실행 (끄면 입력만 해 두고 Enter 는 직접)
      </label>
      <div className="dlg-foot">
        <span className="set-hint">Ctrl+Enter 저장 · 여러 줄이면 줄마다 실행</span>
        <div className="dlg-btns">
          <button className="btn" onClick={onCancel}>취소</button>
          <button className="btn primary" disabled={!ok} onClick={save}>저장</button>
        </div>
      </div>
    </div>
  );
}

/**
 * actions: [{ id, label, hint?, keywords?, run() }]  앱 동작 + 터미널 열기 (App 이 만든다)
 * terminal: 활성 터미널 { input(text, run), focus } | null
 */
export default function CommandPalette({ actions, terminal, onClose, initialEdit }) {
  const st = useSettings();
  const commands = st.commands;
  const ws = useWorkspace();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [edit, setEdit] = useState(initialEdit || null); // 양식: { index?, name, cmd, run }
  const inputRef = useRef(null);
  const listRef = useRef(null);
  useEffect(() => { if (!edit) inputRef.current?.focus(); }, [edit]);

  const close = (refocus = true) => { onClose(); if (refocus) terminal?.focus(); };
  const sendCmd = (c) => { close(false); terminal?.input(c.cmd, c.run); terminal?.focus(); };

  const items = useMemo(() => {
    const words = norm(q).split(/\s+/).filter(Boolean);
    const cmdItems = commands.map((c, i) => ({ c, i })).filter(({ c }) => commandIn(c, ws)).map(({ c, i }, k) => ({
      id: `cmd-${i}`, kind: 'cmd', index: i, first: k === 0, label: c.name, hint: c.cmd.replace(/\n/g, ' ⏎ '), badge: c.run ? '실행' : '입력',
      disabled: !terminal, run: () => sendCmd(c),
    }));
    const list = [...cmdItems, ...actions].filter((it) => match(it, words));
    if (q.trim()) {
      const text = q.trim();
      const pm = /^(?:localhost)?:?(\d{2,5})(\/.*)?$/.exec(text);
      if (pm && !pm[2] && list.some((it) => it.id === `pv-${Number(pm[1])}`)) { /* 열린 포트 목록에 이미 있다 */ } else if (pm && previewInfo().enabled && previewHost.open) {
        list.unshift({ id: 'adhoc-preview', label: `미리보기 열기: localhost:${pm[1]}${pm[2] || ''}`, hint: '내 터미널의 포트, 없으면 허용된 PC 포트', run: () => { onClose(); previewHost.open({ target: 'auto', port: Number(pm[1]), path: pm[2] || '/' }); } });
      }
      if (terminal) list.push({ id: 'adhoc-send', label: `터미널에서 실행: ${text}`, hint: 'Enter 를 붙여 보냅니다', run: () => sendCmd({ cmd: text, run: true }) });
      list.push({ id: 'adhoc-add', label: `명령으로 등록: ${text}`, run: () => setEdit({ name: '', cmd: text, run: true }) });
    }
    list.push({ id: 'add', label: '새 명령 등록…', hint: '자주 쓰는 명령을 저장해 두고 여기서 골라 실행', run: () => setEdit({ name: '', cmd: '', run: true }) });
    return list;
  }, [q, commands, ws, actions, terminal]);

  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => {
    listRef.current?.querySelector('.cp-item.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const pick = (it) => { if (!it || it.disabled) return; it.run(); };
  const saveCommand = (c) => {
    if (edit.index == null && commands.length >= 50) { alert('명령은 모든 workspace를 합해 50개까지 등록할 수 있습니다'); return; }
    const next = [...commands];
    if (edit.index != null) next[edit.index] = c; else next.push(c);
    updateSettings({ commands: next.slice(0, 50) });
    setEdit(null);
    setQ('');
  };
  const removeCommand = async (i) => {
    const ok = await askConfirm({
      title: `'${commands[i].name}' 명령을 지울까요?`,
      buttons: [{ key: 'cancel', label: '취소' }, { key: 'del', label: '지우기', kind: 'danger' }],
      defaultKey: 'cancel',
    });
    if (ok === 'del') updateSettings({ commands: commands.filter((_, k) => k !== i) });
    inputRef.current?.focus();
  };
  const move = (i, d) => {
    let j = i + d; // 다른 workspace 의 명령은 건너뛰고 보이는 이웃과 바꾼다
    while (j >= 0 && j < commands.length && !commandIn(commands[j], ws)) j += d;
    if (j < 0 || j >= commands.length) return;
    const next = [...commands];
    [next[i], next[j]] = [next[j], next[i]];
    updateSettings({ commands: next });
  };

  return (
    <div className="dlg-backdrop cp-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="dlg cp" role="dialog" aria-label="명령 팔레트">
        {edit ? (
          <CommandForm initial={{ ...edit, ws: edit.ws ?? ws }} onSave={saveCommand} onCancel={() => { setEdit(null); }} />
        ) : (
          <>
            <input
              ref={inputRef} className="dlg-input cp-input" value={q} spellCheck={false} autoCapitalize="off" autoCorrect="off"
              placeholder="명령·동작·터미널 찾기, 또는 보낼 명령 입력" aria-label="명령 찾기"
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
                else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
                else if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); pick(items[sel]); }
              }}
            />
            <ul className="cp-list" ref={listRef} role="listbox">
              {items.map((it, i) => (
                <li
                  key={it.id} role="option" aria-selected={i === sel}
                  className={`cp-item ${i === sel ? 'on' : ''} ${it.disabled ? 'disabled' : ''} ${it.kind === 'cmd' ? 'cmd' : ''}`}
                  onMouseMove={() => { if (sel !== i) setSel(i); }}
                  onClick={() => pick(it)}
                >
                  <div className="cp-text">
                    <div className="cp-label">{it.label}</div>
                    {it.hint && <div className="cp-hint">{it.hint}</div>}
                  </div>
                  {it.badge && <span className={`cp-badge ${it.badge === '실행' ? 'run' : ''}`}>{it.badge}</span>}
                  {it.kind === 'cmd' && (
                    <span className="cp-tools" onClick={(e) => e.stopPropagation()}>
                      <button type="button" title="위로" disabled={it.first} onClick={() => move(it.index, -1)}>↑</button>
                      <button type="button" title="수정" onClick={() => setEdit({ index: it.index, ...commands[it.index], ws: commandWorkspace(commands[it.index]) })}>✎</button>
                      <button type="button" title="지우기" onClick={() => removeCommand(it.index)}>×</button>
                    </span>
                  )}
                  {it.keys && <kbd className="cp-kbd">{it.keys}</kbd>}
                </li>
              ))}
            </ul>
            <div className="cp-foot">↑↓ 이동 · Enter 선택 · Esc 닫기{st.workspaces.length > 0 && ` · workspace: ${workspaceName(ws)}`}{!terminal && ' · 활성 터미널이 없어 명령은 보낼 수 없습니다'}</div>
          </>
        )}
      </div>
    </div>
  );
}

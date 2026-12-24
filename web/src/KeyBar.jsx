import { useSyncExternalStore } from 'react';
import { getSettings, subscribeSettings, useSettings } from './settings.js';
import { useWorkspace, commandIn } from './workspace.js';
import { getRecent, subscribeRecent, clearRecent } from './recent.js';

// 화면 키 막대 표시 여부
// - 기본값: 설정(keybar) 자동(터치 기기 pointer: coarse 에서 켬) / 항상 / 숨김
// - 탭 바의 키 버튼으로 바꾼 값은 이 기기에서만 덮어쓴다(localStorage). 설정을 바꾸면 덮어쓴 값은 지운다.
const KEY = 'webxterm.keybar.v1';
const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
let override = (() => {
  try { const v = localStorage.getItem(KEY); if (v !== null) return v === '1'; } catch {}
  return null;
})();
const subs = new Set();
const notify = () => { for (const f of subs) f(); };
function keybarEnabled() {
  if (override !== null) return override;
  const mode = getSettings().keybar;
  return mode === 'always' ? true : mode === 'hidden' ? false : coarse;
}
export function useKeybar() {
  return useSyncExternalStore((cb) => {
    subs.add(cb);
    const off = subscribeSettings(cb);
    return () => { subs.delete(cb); off(); };
  }, keybarEnabled);
}
export function toggleKeybar() {
  override = !keybarEnabled();
  try { localStorage.setItem(KEY, override ? '1' : '0'); } catch {}
  notify();
}
// 설정 화면에서 모드를 바꿀 때: 이 기기의 덮어쓰기를 지워 설정이 바로 적용되게 한다
export function clearKeybarOverride() {
  override = null;
  try { localStorage.removeItem(KEY); } catch {}
  notify();
}
export const keybarOverridden = () => override !== null;

// Ctrl+문자 → 제어 문자. 해당 없으면 그대로.
export function ctrlChar(c) {
  if (c.length !== 1) return c;
  const code = c.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64); // @ A-Z [ \ ] ^ _
  if (c === ' ' || c === '2') return '\x00';
  if (c >= '3' && c <= '7') return String.fromCharCode(code - 24); // 3→ESC … 7→^_
  if (c === '?' || c === '8') return '\x7f';
  return c;
}

// app = 응용 커서 키 모드(DECCKM; vim/less 등)
const KEYS = [
  { id: 'esc', label: 'Esc', seq: '\x1b' },
  { id: 'tab', label: 'Tab', seq: '\t' },
  { id: 'ctrl', label: 'Ctrl', mod: true },
  { id: 'alt', label: 'Alt', mod: true },
  { id: 'up', label: '↑', seq: (app) => (app ? '\x1bOA' : '\x1b[A') },
  { id: 'down', label: '↓', seq: (app) => (app ? '\x1bOB' : '\x1b[B') },
  { id: 'left', label: '←', seq: (app) => (app ? '\x1bOD' : '\x1b[D') },
  { id: 'right', label: '→', seq: (app) => (app ? '\x1bOC' : '\x1b[C') },
  { id: 'home', label: 'Home', seq: (app) => (app ? '\x1bOH' : '\x1b[H') },
  { id: 'end', label: 'End', seq: (app) => (app ? '\x1bOF' : '\x1b[F') },
  { id: 'pgup', label: 'PgUp', seq: '\x1b[5~' },
  { id: 'pgdn', label: 'PgDn', seq: '\x1b[6~' },
  { id: 'pipe', label: '|', seq: '|' },
  { id: 'slash', label: '/', seq: '/' },
  { id: 'dash', label: '-', seq: '-' },
  { id: 'tilde', label: '~', seq: '~' },
];

/**
 * mods: { ctrl, alt } (한 번 누르면 다음 입력 한 번에만 적용되는 고정 수식키)
 * onKey(seqFn|string), onMod('ctrl'|'alt')
 */
export default function KeyBar({ mods, onKey, onMod, onPalette, quickOpen, onQuick }) {
  return (
    <div
      className="keybar"
      // 버튼이 포커스를 가져가면 모바일 키보드가 닫히므로 막는다
      onMouseDown={(e) => e.preventDefault()}
    >
      {onPalette && <button type="button" tabIndex={-1} className="kb-key palette" title="명령 팔레트" onClick={onPalette}>⌘</button>}
      {onQuick && <button type="button" tabIndex={-1} className={`kb-key quick ${quickOpen ? 'on' : ''}`} title="빠른 명령" aria-pressed={quickOpen} onClick={onQuick}>⚡</button>}
      {KEYS.map((k) => (
        <button
          key={k.id}
          type="button"
          tabIndex={-1}
          className={`kb-key ${k.mod ? 'mod' : ''} ${k.mod && mods[k.id] ? 'on' : ''}`}
          onClick={() => (k.mod ? onMod(k.id) : onKey(k.seq))}
        >{k.label}</button>
      ))}
    </div>
  );
}

/**
 * 빠른 명령 막대: 키 막대 위에 뜨는 칩 줄. 등록한 명령(설정, PC·휴대폰 공유) 다음에 최근 명령(이 기기).
 * 등록한 명령은 그 명령의 '바로 실행' 설정을 따르고, 최근 명령은 입력만 해 둔다(Enter 는 직접).
 * onPick(cmd, run), onRegister() 명령 등록(팔레트 열기)
 */
export function QuickBar({ onPick, onRegister }) {
  const ws = useWorkspace();
  const commands = useSettings().commands.filter((c) => commandIn(c, ws)); // 지금 workspace 의 명령만
  const recent = useSyncExternalStore(subscribeRecent, getRecent);
  const reg = new Set(commands.map((c) => c.cmd));
  const rec = recent.filter((c) => !reg.has(c));
  return (
    <div className="quickbar" onMouseDown={(e) => e.preventDefault()} role="toolbar" aria-label="빠른 명령">
      {commands.map((c, i) => (
        <button key={`c${i}`} type="button" tabIndex={-1} className="qb-chip reg" title={c.cmd} onClick={() => onPick(c.cmd, c.run)}>
          {c.run && <span className="qb-run">⏎</span>}{c.name}
        </button>
      ))}
      {rec.map((c) => (
        <button key={`r${c}`} type="button" tabIndex={-1} className="qb-chip" title={c} onClick={() => onPick(c, false)}>{c}</button>
      ))}
      {!commands.length && !rec.length && <span className="qb-empty">명령을 실행하면 여기에 모입니다</span>}
      <button type="button" tabIndex={-1} className="qb-chip ghost" onClick={onRegister}>＋ 등록</button>
      {rec.length > 0 && <button type="button" tabIndex={-1} className="qb-chip ghost" onClick={clearRecent}>최근 지우기</button>}
    </div>
  );
}

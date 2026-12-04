// 최근 명령(빠른 명령 막대용). 이 기기에만(localStorage) 둔다.
// Enter 를 누른 순간 커서 줄에서 프롬프트 뒤의 글을 읽어 모은다. 화면에 보이는 글만 읽으므로
// 화면에 나오지 않는 비밀번호 입력은 모이지 않는다. 프롬프트($ # % > ❯ 등)를 못 찾은 줄은 모으지 않는다.
const KEY = 'webxterm.recent.v1';
const MAX = 20;
// 비밀이 들어 있을 법한 줄은 모으지 않는다
const SECRET = /(passw|passwd|token|secret|api[_-]?key|authorization|bearer\s)/i;
// 프롬프트 끝: user@host:~$ , root# , zsh % , PS C:\>, ❯, ➜, λ, »
const PROMPT = /^.*?[$#%>❯➜λ»]\s+/;

let list = (() => {
  try { const v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
  catch { return []; }
})();
const subs = new Set();
const save = () => {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
  for (const f of subs) f();
};

export const getRecent = () => list;
export const subscribeRecent = (f) => { subs.add(f); return () => subs.delete(f); };
export const clearRecent = () => { list = []; save(); };

export function addRecent(cmd) {
  const c = cmd.trim();
  if (c.length < 2 || c.length > 500 || SECRET.test(c)) return;
  list = [c, ...list.filter((x) => x !== c)].slice(0, MAX);
  save();
}

/** 커서가 있는 줄(자동 줄바꿈으로 이어진 줄 포함)에서 프롬프트 뒤 명령을 읽는다. 없으면 null */
export function commandAtCursor(term) {
  const buf = term.buffer.active;
  if (buf.type !== 'normal' || term.modes.mouseTrackingMode !== 'none') return null; // 전체 화면 앱(vim 등)은 제외
  const y = buf.baseY + buf.cursorY;
  let start = y;
  while (start > 0 && buf.getLine(start)?.isWrapped) start--;
  let text = '';
  for (let i = start; i <= y; i++) text += buf.getLine(i)?.translateToString(i === y) ?? '';
  const m = PROMPT.exec(text);
  if (!m) return null;
  const cmd = text.slice(m[0].length).replace(/[\s│┃|]+$/, ''); // 입력 상자 오른쪽 테두리 등
  return cmd.trim() || null;
}

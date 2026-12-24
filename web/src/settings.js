// 사용자 설정 저장소: 서버(api/settings)에 사용자별로 저장해 PC·휴대폰이 같은 설정을 쓴다.
// 모듈 전역 값 + React 훅. 변경은 즉시 화면에 반영하고 서버 저장은 잠깐 모았다가(debounce) 보낸다.
import { useSyncExternalStore } from 'react';
import { api } from './api.js';

// 서버 server/settings.js 의 SCHEMA 기본값과 같게 유지한다
export const DEFAULTS = {
  fontSize: 13,
  fontSizeMobile: 0, // 터치 기기에서 쓰는 글꼴 크기(PC 와 따로). 0 = PC 값을 따름
  fontMobileMin: 8, // 터치 기기 글꼴 크기 범위(핀치·슬라이더)
  fontMobileMax: 24,
  font: 'jetbrains',
  fontCustom: '',
  lineHeight: 1.15,
  cursorStyle: 'block',
  cursorBlink: true,
  theme: 'dark',
  initialLines: 300,
  pageLines: 1000,
  keybar: 'auto',
  pasteConfirm: true,
  swipeSwitch: true,
  defaultCwd: '',
  newTerminalWhere: 'tab',
  maxTerminals: 10,
  gpu: true,
  bgEnabled: false,
  bgVersion: 0, // 서버가 업로드/제거 때 바꾼다. 0 = 이미지 없음
  bgOpacity: 35,
  bgFit: 'cover',
  bgFitMobile: 'width', // 화면 너비 720px 이하에서 쓰는 맞춤
  bgPosition: 'center',
  bgBlur: 0,
  bgDim: 30,
  termOpacity: 100,
  bgScope: 'terminal',
  notifyBell: true, // 터미널 벨(작업 완료·확인 대기) 알림
  notifySound: false, // 화면이 열려 있을 때 알림 소리
  quietEnabled: false, // 집중 시간: 푸시·소리·안내 막대를 막고 초록 표시만 남긴다(판단은 서버)
  quietStart: '22:00',
  quietEnd: '08:00',
  timeZone: '', // 집중 시간을 계산할 시간대(IANA). 집중 시간을 고칠 때 이 기기의 시간대를 넣는다
  commands: [], // 명령 팔레트에 등록한 명령 [{ name, cmd, run, ws }] (run = 바로 실행, 아니면 입력만 · ws = workspace id, '' 기본, '*' 모두)
  workspaces: [], // [{ id, name }] 기본 workspace 는 빼고 (workspace.js)
  sessionOrder: [], // 사이드 패널 터미널 순서(세션 id). 없는 터미널은 만든 순서로 뒤에 붙는다
};

// 사이드 패널 순서: 사용자가 정한 순서(sessionOrder, PC·휴대폰 공유) → 거기 없는 터미널은 만든 순서로 뒤에
export function orderSessions(sessions, sessionOrder) {
  const rank = new Map(sessionOrder.map((id, i) => [id, i]));
  return (sessions || [])
    .map((s, i) => ({ s, k: rank.has(s.id) ? rank.get(s.id) : 1e6 + i }))
    .sort((a, b) => a.k - b.k).map((x) => x.s);
}

// 터치 기기(휴대폰·태블릿)는 PC 와 다른 글꼴 크기를 쓴다(좁은 화면에서 칸 수 확보)
export const isTouch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
// 터치 기기 글꼴 크기 범위 [최소, 최대] (설정값, 거꾸로 넣어도 작은 쪽이 최소)
export const fontMobileRange = (s) => [Math.min(s.fontMobileMin, s.fontMobileMax), Math.max(s.fontMobileMin, s.fontMobileMax)];
export const fontSizeMobileOf = (s) => { const [lo, hi] = fontMobileRange(s); return Math.min(hi, Math.max(lo, s.fontSizeMobile || s.fontSize)); };
export const fontSizeOf = (s) => (isTouch ? fontSizeMobileOf(s) : s.fontSize);

// 이 기기(브라우저)의 시간대. 모르면 ''
export const deviceTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } };

// 배경을 실제로 그릴지 / 이미지 주소(bgVersion 으로 캐시 무효화)
export const bgActive = (s) => s.bgEnabled && s.bgVersion > 0;
export const bgUrl = (s) => `api/settings/background?v=${s.bgVersion}`;
// 가독성 추천값
export const BG_READABLE = { bgOpacity: 60, bgDim: 40, termOpacity: 75, bgBlur: 2 };

// '#rrggbb' + 불투명도(0–100) → rgba()
export function withAlpha(hex, pct) {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.max(0, Math.min(100, pct)) / 100})`;
}

export const FONT_PRESETS = [
  { id: 'jetbrains', label: 'JetBrains Mono', stack: '"JetBrains Mono", "D2Coding", "Cascadia Mono", Consolas, ui-monospace, monospace' },
  { id: 'd2coding', label: 'D2Coding', stack: '"D2Coding", "D2Coding ligature", "JetBrains Mono", Consolas, ui-monospace, monospace' },
  { id: 'cascadia', label: 'Cascadia Mono', stack: '"Cascadia Mono", "Cascadia Code", "D2Coding", Consolas, ui-monospace, monospace' },
  { id: 'consolas', label: 'Consolas', stack: 'Consolas, "D2Coding", ui-monospace, monospace' },
  { id: 'system', label: '시스템 고정폭', stack: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "D2Coding", monospace' },
  { id: 'custom', label: '직접 입력', stack: null },
];

// 설정 → xterm fontFamily 문자열
export function fontFamilyOf(s) {
  const p = FONT_PRESETS.find((x) => x.id === s.font);
  if (p?.stack) return p.stack;
  const names = (s.fontCustom || '').split(',').map((n) => n.replace(/["']/g, '').trim()).filter(Boolean);
  return [...names.map((n) => `"${n}"`), 'ui-monospace', 'monospace'].join(', ');
}

const ANSI_DARK = {
  black: '#18181b', red: '#f87171', green: '#4ade80', yellow: '#facc15', blue: '#60a5fa',
  magenta: '#c084fc', cyan: '#22d3ee', white: '#d4d4d8',
  brightBlack: '#52525b', brightRed: '#fca5a5', brightGreen: '#86efac', brightYellow: '#fde047',
  brightBlue: '#93c5fd', brightMagenta: '#d8b4fe', brightCyan: '#67e8f9', brightWhite: '#fafafa',
};

export const THEMES = {
  dark: {
    label: '기본',
    colors: {
      background: '#0e0e10', foreground: '#e4e4e7', cursor: '#e4e4e7', cursorAccent: '#0e0e10',
      selectionBackground: '#3b5bdbcc', selectionForeground: '#ffffff', selectionInactiveBackground: '#3b5bdb80', ...ANSI_DARK,
    },
  },
  soft: {
    label: '부드러운',
    colors: {
      background: '#1f2329', foreground: '#c9ced6', cursor: '#9fb3ff', cursorAccent: '#1f2329',
      selectionBackground: '#4c6ef5cc', selectionForeground: '#ffffff', selectionInactiveBackground: '#4c6ef580',
      black: '#2a2f37', red: '#e08080', green: '#9cc98a', yellow: '#e3c27a', blue: '#7fa7e8',
      magenta: '#c49ae0', cyan: '#6fc1c9', white: '#c9ced6',
      brightBlack: '#5c6370', brightRed: '#eba3a3', brightGreen: '#b5d9a6', brightYellow: '#ecd39f',
      brightBlue: '#a4c1f0', brightMagenta: '#d6b8ea', brightCyan: '#97d4da', brightWhite: '#eceff4',
    },
  },
  light: {
    label: '밝은',
    colors: {
      background: '#fafafa', foreground: '#27272a', cursor: '#27272a', cursorAccent: '#fafafa',
      selectionBackground: '#60a5facc', selectionForeground: '#0b1220', selectionInactiveBackground: '#93c5fd99',
      black: '#27272a', red: '#c62828', green: '#2e7d32', yellow: '#a16207', blue: '#1d4ed8',
      magenta: '#9333ea', cyan: '#0e7490', white: '#a1a1aa',
      brightBlack: '#71717a', brightRed: '#dc2626', brightGreen: '#16a34a', brightYellow: '#ca8a04',
      brightBlue: '#2563eb', brightMagenta: '#a855f7', brightCyan: '#0891b2', brightWhite: '#3f3f46',
    },
  },
};
export const themeOf = (s) => (THEMES[s.theme] || THEMES.dark).colors;

// 서버 응답을 기본값과 합친다(타입이 다르거나 모르는 키는 무시)
function merge(src) {
  const out = { ...DEFAULTS };
  if (src && typeof src === 'object') for (const k of Object.keys(DEFAULTS)) if (typeof src[k] === typeof DEFAULTS[k] && Array.isArray(src[k]) === Array.isArray(DEFAULTS[k])) out[k] = src[k];
  return out;
}

let current = { ...DEFAULTS };
let status = 'idle'; // idle | saving | saved | error
const subs = new Set();
const notify = () => { for (const f of subs) f(); };
const subscribe = (cb) => { subs.add(cb); return () => subs.delete(cb); };

export const getSettings = () => current;
export const useSettings = () => useSyncExternalStore(subscribe, getSettings);
export const useSaveStatus = () => useSyncExternalStore(subscribe, () => status);
export { subscribe as subscribeSettings };

// 처음 불러오기: 끝나면(실패해도) ready 가 풀린다. 터미널은 이걸 기다린 뒤 첫 snapshot 을 요청한다.
let resolveReady;
export const settingsReady = new Promise((r) => { resolveReady = r; });
let loading = null;
export function loadSettings() {
  loading ??= api.getSettings()
    .then((d) => { current = merge(d); notify(); })
    .catch(() => {}) // 실패하면 기본값 유지
    .finally(() => resolveReady());
  return loading;
}
// 응답이 늦어도 터미널 연결이 무한정 막히지 않도록
setTimeout(() => resolveReady?.(), 4000);

let saveTimer = null;
let dirty = {};
export function updateSettings(patch) {
  current = { ...current, ...patch };
  dirty = { ...dirty, ...patch };
  status = 'saving';
  notify();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 500);
}
async function flush() {
  const body = dirty;
  dirty = {};
  try {
    const saved = await api.saveSettings(body);
    // 저장하는 동안 또 바뀐 값은 유지한다
    current = { ...merge(saved), ...dirty };
    status = Object.keys(dirty).length ? 'saving' : 'saved';
  } catch {
    dirty = { ...body, ...dirty }; // 다음 변경 때 다시 보낸다
    status = 'error';
  }
  notify();
}
// 배경 이미지·등록한 명령·workspace 는 지우지 않는다(bgVersion 은 서버가 관리)
export const resetSettings = () => { const { bgVersion, commands, workspaces, sessionOrder, ...rest } = DEFAULTS; updateSettings(rest); };

// 서버가 돌려준 설정을 받아들인다(아직 안 보낸 변경은 유지)
function adopt(saved) {
  current = { ...merge(saved), ...dirty };
  notify();
}
// 다른 기기가 바꾼 설정을 다시 받는다(모르는 workspace 의 터미널이 나타났을 때)
export const reloadSettings = () => api.getSettings().then(adopt).catch(() => {});
export async function uploadBackground(file) {
  const saved = await api.uploadBackground(file);
  adopt(saved);
  // 처음 켤 때 터미널 배경이 불투명(100)이면 이미지가 안 보이므로 권장값으로
  if (current.termOpacity === 100) updateSettings({ termOpacity: 70 });
}
export async function removeBackground() {
  adopt(await api.removeBackground());
}
// 창을 닫기 전에 남은 변경을 보낸다
window.addEventListener('pagehide', () => {
  if (!Object.keys(dirty).length) return;
  clearTimeout(saveTimer);
  flush();
});

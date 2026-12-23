// 작업 완료 알림(화면 쪽)
// - 지금 보이는 터미널과 조작 여부를 서버에 알린다(보고 있는 터미널은 표시만 하고 알리지 않게)
// - 확인하지 않은 터미널 표시(초록)와 확인(ack), 이 기기의 푸시 구독 켜기·끄기, 알림을 눌러 연 터미널
import { useSyncExternalStore } from 'react';
import { api } from './api.js';

// ---- 보고 있는 터미널 ----
const REPORT_MS = 15_000; // 조작 중에는 이 간격으로만 알린다
const RECENT_MS = 60_000; // 서버 notify.js 의 PRESENT_MS 와 같게
let sock = null;
let visibleIds = [];
let touchedAt = document.hidden ? 0 : Date.now(); // 이 화면을 마지막으로 조작한 시각(연 것도 조작)
let reportedAt = 0;

function report() {
  if (sock?.readyState !== 1) return;
  const active = !document.hidden && Date.now() - touchedAt < RECENT_MS;
  try { sock.send(JSON.stringify({ t: 'view', ids: document.hidden ? [] : visibleIds, active })); } catch {}
  reportedAt = Date.now();
}
export function setViewSocket(ws) {
  sock = ws;
  report();
  const now = Date.now();
  for (const [id, at] of [...acks]) { acks.delete(id); if (now - at < ACK_KEEP_MS) ack(id, at); }
}
// 최근에 확인한 터미널. 휴대폰에서 푸시를 눌러 돌아온 순간에는 소켓이 끊겼거나 죽은 채 열려 있을 수 있어, 다시 연결되면 한 번 더 보낸다
const ACK_KEEP_MS = 30_000;
const acks = new Map(); // id → 확인한 시각
/**
 * 그 터미널을 확인했다고 서버에 알린다(초록 표시가 모든 기기에서 사라진다).
 * 사용자가 그 터미널을 직접 골랐을 때만 부른다: 탭·터미널을 누름, 목록·안내 막대·푸시 알림으로 엶.
 * 마우스 이동, 화면에 보이는 것, 창으로 돌아온 것, 새로고침으로는 부르지 않는다. 입력은 서버가 스스로 확인으로 친다.
 */
export function ack(id, at = Date.now()) {
  if (typeof id !== 'string') return;
  acks.set(id, at);
  if (sock?.readyState !== 1) return;
  try { sock.send(JSON.stringify({ t: 'ack', id, ago: Math.max(0, Date.now() - at) })); } catch {}
}
export function setVisibleTerminals(ids) {
  if (ids.join() === visibleIds.join()) return;
  visibleIds = ids;
  report();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) touchedAt = Date.now(); report(); });
const touched = () => { touchedAt = Date.now(); if (touchedAt - reportedAt >= REPORT_MS) report(); };
for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove']) window.addEventListener(ev, touched, { capture: true, passive: true });

// ---- 확인하지 않은 터미널 ----
const makeStore = (value) => {
  const subs = new Set();
  return {
    get: () => value,
    set: (v) => { value = v; for (const f of [...subs]) f(); },
    sub: (f) => { subs.add(f); return () => subs.delete(f); },
  };
};
const unread = makeStore(new Set());
export const useUnread = () => useSyncExternalStore(unread.sub, unread.get);
export function setUnread(ids) {
  const old = unread.get();
  if (ids.length === old.size && ids.every((id) => old.has(id))) return;
  const next = new Set(ids);
  unread.set(next);
  document.title = next.size ? `(${next.size}) webxterm` : 'webxterm';
  // 확인한 터미널의 휴대폰 알림은 내린다
  for (const id of old) {
    if (!next.has(id)) registration().then((r) => r?.getNotifications({ tag: id })).then((l) => l?.forEach((n) => n.close())).catch(() => {});
  }
}

// 짧은 두 음. 파일 없이 만든다(브라우저는 화면을 한 번 누른 뒤에만 소리를 허용한다)
let audio = null;
export function beep() {
  try {
    audio ??= new AudioContext();
    audio.resume();
    [880, 1175].forEach((hz, i) => {
      const t = audio.currentTime + i * 0.13;
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.12, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      osc.connect(gain).connect(audio.destination);
      osc.start(t); osc.stop(t + 0.13);
    });
  } catch {}
}

// ---- 이 기기의 푸시 ----
// state: loading | unsupported | install(아이폰: 홈 화면 앱에서만) | denied | off | on
const push = makeStore({ state: 'loading', busy: false, error: '' });
export const usePush = () => useSyncExternalStore(push.sub, push.get);
const patch = (p) => push.set({ ...push.get(), ...p });
const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const registration = () => (supported ? navigator.serviceWorker.getRegistration('./') : Promise.resolve(undefined));

function idleState() {
  if (!supported) return /iPhone|iPad/.test(navigator.userAgent) && navigator.standalone !== true && window.isSecureContext ? 'install' : 'unsupported';
  return Notification.permission === 'denied' ? 'denied' : 'off';
}
const keyOf = (sub) => {
  const k = sub.options?.applicationServerKey;
  return k ? btoa(String.fromCharCode(...new Uint8Array(k))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;
};
async function subscribe(reg) {
  const { key } = await api.pushKey();
  let sub = await reg.pushManager.getSubscription();
  if (sub && keyOf(sub) !== key) { await sub.unsubscribe(); sub = null; } // 서버 키가 바뀌었으면 새로
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.pushAdd(sub.toJSON());
}

/** 시작할 때: 이미 켠 기기면 서버에 다시 등록해 둔다(서버 키·구독 파일이 바뀐 경우 복구) */
export async function initPush() {
  try {
    const reg = await registration();
    const sub = Notification.permission === 'granted' && await reg?.pushManager.getSubscription();
    if (sub) { await subscribe(reg); patch({ state: 'on' }); return; }
  } catch (e) { if (supported) patch({ error: e.message }); }
  patch({ state: idleState() });
}
export async function enablePush() {
  patch({ busy: true, error: '' });
  try {
    const permission = await Notification.requestPermission(); // 누른 직후에 물어야 한다
    if (permission !== 'granted') { patch({ state: idleState() }); return; }
    await navigator.serviceWorker.register('./sw.js', { scope: './' });
    await subscribe(await navigator.serviceWorker.ready);
    patch({ state: 'on' });
  } catch (e) { patch({ error: `켜지 못했습니다: ${e.message}` }); } finally { patch({ busy: false }); }
}
export async function disablePush() {
  patch({ busy: true, error: '' });
  try {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (sub) {
      await api.pushRemove(sub.endpoint).catch(() => {}); // 실패해도 구독을 끊으면 서버가 다음 전송 때 지운다
      await sub.unsubscribe();
    }
    patch({ state: idleState() });
  } catch (e) { patch({ error: e.message }); } finally { patch({ busy: false }); }
}
export async function testPush() {
  patch({ busy: true, error: '' });
  try {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (!sub) { patch({ state: idleState() }); return; }
    await api.pushTest(sub.endpoint);
  } catch (e) { patch({ error: e.message }); } finally { patch({ busy: false }); }
}
/** 로그아웃 전: 이 기기로 더는 알리지 않는다(오래 걸리면 기다리지 않는다) */
export const releasePush = () => (push.get().state === 'on'
  ? Promise.race([disablePush(), new Promise((r) => { setTimeout(r, 2000); })]) : Promise.resolve());

// ---- 알림을 눌러 연 터미널 ----
// 주소의 #open=<id>. 로그인을 거치면 주소가 바뀌므로 로그인 페이지가 sessionStorage 에 옮겨 둔다(login.html)
const OPEN_KEY = 'webxterm.open';
let opener = null;
export function takeOpenRequest() {
  let id = /^#open=([0-9a-f-]{36})$/i.exec(location.hash)?.[1];
  if (id) history.replaceState(history.state, '', location.pathname + location.search);
  try { id ||= sessionStorage.getItem(OPEN_KEY); sessionStorage.removeItem(OPEN_KEY); } catch {}
  return id || null;
}
export const setOpener = (f) => { opener = f; };
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'open') opener?.(e.data.id); });
  navigator.serviceWorker.startMessages?.();
}
window.addEventListener('hashchange', () => { const id = takeOpenRequest(); if (id) opener?.(id); });

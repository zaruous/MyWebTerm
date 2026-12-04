// 휴대폰에서 앱으로 돌아온 순간(백그라운드 → 화면 보임), 네트워크가 다시 잡힌 순간(online),
// 뒤로 가기 캐시에서 복원된 순간(pageshow persisted)을 알린다.
// WebSocket 은 백그라운드 동안 조용히 죽어 있을 수 있고, 재연결 대기(최대 10초)가 걸려 있을 수 있으므로
// 이때 연결을 바로 확인·재연결하는 데 쓴다.
const MIN_HIDDEN_MS = 1000; // 잠깐 가렸다 돌아온 것(알림 내리기 등)은 무시

const subs = new Set();
let hiddenAt = typeof document !== 'undefined' && document.hidden ? Date.now() : 0;
const fire = (reason) => { for (const f of [...subs]) { try { f(reason); } catch (e) { console.error(e); } } };

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (away >= MIN_HIDDEN_MS) fire('visible');
  });
  window.addEventListener('online', () => { if (!document.hidden) fire('online'); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) fire('pageshow'); });
}

/** cb(reason) 등록. 해제 함수를 돌려준다. */
export function onWake(cb) {
  subs.add(cb);
  return () => subs.delete(cb);
}

// 살아 있는지 확인(ping → pong)할 때 기다리는 시간. 넘으면 죽은 연결로 보고 새로 연결한다.
export const PROBE_MS = 3000;

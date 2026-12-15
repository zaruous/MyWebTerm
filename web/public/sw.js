// webxterm 서비스 워커: 작업 완료 푸시 알림을 보여 주고, 누르면 그 터미널을 연다.
// 요청 가로채기(fetch)·캐시는 하지 않는다(항상 서버의 최신 화면을 쓴다).
self.addEventListener('install', () => self.skipWaiting());

const appWindows = async () => {
  const scope = new URL(self.registration.scope);
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  // 로그인 페이지 등은 빼고 앱 화면만
  return list.filter((c) => { const u = new URL(c.url); return u.origin === scope.origin && u.pathname === scope.pathname; });
};
// 애플은 푸시를 받고 알림을 띄우지 않으면 구독을 끊으므로 항상 띄운다
const mustShow = /iPhone|iPad|Macintosh.*Version\//.test(self.navigator.userAgent);

self.addEventListener('push', (e) => {
  let m = {};
  try { m = e.data?.json() || {}; } catch {}
  e.waitUntil((async () => {
    // 지금 쓰고 있는 화면이 있으면 그 화면이 안내 막대로 알린다(시험 알림은 항상 띄운다)
    if (!m.test && !mustShow && (await appWindows()).some((c) => c.focused)) return;
    await self.registration.showNotification(String(m.title || 'webxterm'), {
      body: String(m.body || ''), tag: String(m.id || 'webxterm'), renotify: true,
      icon: 'icons/icon-192.png', vibrate: [120, 60, 120], data: { id: m.id },
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const id = e.notification.data?.id;
  e.waitUntil((async () => {
    const win = (await appWindows())[0];
    if (win) {
      if (id) win.postMessage({ type: 'open', id });
      try { await win.focus(); return; } catch {}
    }
    await self.clients.openWindow(new URL(id ? `./#open=${id}` : './', self.registration.scope).href);
  })());
});

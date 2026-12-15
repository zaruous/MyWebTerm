// 작업 완료 알림: 터미널 벨이 울렸을 때 알릴지 판단하고, 화면(이벤트 소켓)과 휴대폰(Web Push)에 알린다.
// 보고 있는 터미널은 알리지 않는다. "보고 있다" = 그 터미널이 보이는 화면이 있고 그 화면을 최근에 조작했다
// (PC 에 띄워 둔 채 자리를 비웠을 때는 휴대폰으로 알려야 하므로, 보이는 것만으로는 부족하다).
import { ownerKey } from './accounts.js';
import { userSettings } from './settings.js';
import { sendPush, publicKey, checkSub, addSub, removeSub } from './push.js';

const ECHO_MS = 1000; // 키 입력 직후의 벨은 입력에 대한 반응(Tab 자동 완성 실패, vi 경고음 등)
const PRESENT_MS = 60_000; // 이 시간 안에 조작한 화면만 '보고 있다'고 친다
const REPEAT_MS = 10_000; // 아직 읽지 않은 터미널이 연달아 울릴 때의 최소 간격

const BODY = '작업이 끝났거나 확인을 기다립니다';

export class Notifier {
  constructor(manager) {
    this.manager = manager;
    this.viewers = new Set(); // 화면(이벤트 소켓)마다 { owner, ids:Set, at }
    manager.on('bell', (s) => this.bell(s).catch((e) => console.error('[notify]', e.message)));
  }

  watching(s, now = Date.now()) {
    for (const v of this.viewers) if (v.owner === s.owner && v.ids.has(s.id) && now - v.at < PRESENT_MS) return true;
    return false;
  }

  async bell(s) {
    const now = Date.now();
    if (now - s.lastInput < ECHO_MS || this.watching(s, now)) return;
    if (s.bellAt && now - s.bellAt < REPEAT_MS) return;
    s.bellAt = now; // 설정을 읽는 사이 또 울려도 한 번만 알리도록 먼저 표시한다
    const user = s.owner === 'local' ? { local: true } : { id: Number(s.owner.slice(1)) };
    const { notifyBell } = await userSettings(user);
    if (!notifyBell) { s.bellAt = 0; return; }
    if (!s.bellAt || !this.manager.get(s.id)) return; // 그사이 읽었거나 닫혔다
    this.manager.notify('update', s);
    this.manager.emit('change', { type: 'bell', owner: s.owner, id: s.id, name: s.name });
    await sendPush(s.owner, { title: s.name, body: BODY, id: s.id }, { topic: s.id.replaceAll('-', '') });
  }

  /** 이벤트 소켓이 연결될 때. 반환값: { view(메시지), close() } */
  attach(owner) {
    const v = { owner, ids: new Set(), at: 0 };
    this.viewers.add(v);
    return {
      view: (m) => {
        if (!Array.isArray(m.ids)) return;
        v.ids = new Set(m.ids.filter((x) => typeof x === 'string').slice(0, 50));
        if (m.active !== true) return;
        v.at = Date.now();
        for (const id of v.ids) {
          const s = this.manager.getOwned(id, owner);
          if (s?.bellAt) { s.bellAt = 0; this.manager.notify('update', s); } // 봤다 → 모든 기기에서 표시를 지운다
        }
      },
      close: () => this.viewers.delete(v),
    };
  }
}

/** /api/push: GET 공개 키, POST 구독, DELETE 해제, POST /api/push/test 시험 알림(그 기기만) */
export async function handlePush(req, res, pathname, user, { json, readBody, sameOrigin }) {
  if (pathname !== '/api/push' && pathname !== '/api/push/test') return false;
  const reply = (status, body) => { json(res, status, body); return true; };
  const owner = ownerKey(user);
  const test = pathname.endsWith('/test');
  if (req.method === 'GET' && !test) return reply(200, { key: await publicKey() });
  if (req.method !== 'POST' && (req.method !== 'DELETE' || test)) return reply(405, { error: 'method not allowed' });
  if (!sameOrigin(req)) return reply(403, { error: 'bad origin' });
  let body; try { body = await readBody(req); } catch { return reply(400, { error: 'bad body' }); }
  if (!body || typeof body !== 'object') return reply(400, { error: 'bad body' });
  if (test || req.method === 'DELETE') {
    if (typeof body.endpoint !== 'string') return reply(400, { error: 'bad body' });
    if (!test) { await removeSub(owner, body.endpoint); return reply(200, { ok: true }); }
    const r = await sendPush(owner, { title: 'webxterm', body: '시험 알림입니다. 이렇게 알려 드립니다.', test: true }, { endpoint: body.endpoint });
    return r.sent ? reply(200, { ok: true }) : reply(502, { error: '푸시 서비스로 보내지 못했습니다. 껐다가 다시 켜 보세요' });
  }
  const sub = checkSub(body);
  if (!sub) return reply(400, { error: '지원하지 않는 푸시 구독입니다' });
  await addSub(owner, sub);
  return reply(200, { ok: true });
}

// 작업 완료 알림: 터미널 벨이 울렸을 때 표시하고, 알릴지 판단해 화면(이벤트 소켓)과 휴대폰(Web Push)에 알린다.
// - 표시(bellAt): 확인하지 않은 벨이 있다는 표시(화면의 초록). 터미널 하나 단위로 사용자가 확인(ack)할 때까지 남는다.
// - 알림(안내 막대·소리·푸시): 보고 있지 않고, 집중 시간이 아니고, 방금 알리지 않았을 때만.
//   "보고 있다" = 그 터미널이 보이는 화면이 있고 그 화면을 최근에 조작했다
//   (PC 에 띄워 둔 채 자리를 비웠을 때는 휴대폰으로 알려야 하므로, 보이는 것만으로는 부족하다).
import { ownerKey } from './accounts.js';
import { userSettings } from './settings.js';
import { sendPush, publicKey, checkSub, addSub, removeSub } from './push.js';

const ECHO_MS = 1000; // 키 입력 직후의 벨은 입력에 대한 반응(Tab 자동 완성 실패, vi 경고음 등)
const PRESENT_MS = 60_000; // 이 시간 안에 조작한 화면만 '보고 있다'고 친다
const REPEAT_MS = 10_000; // 아직 확인하지 않은 터미널이 연달아 울릴 때 다시 알리는 최소 간격

const SKIP_MS = 2000; // 꺼 둠·집중 시간으로 판단한 뒤 이 시간 동안은 벨마다 설정을 다시 읽지 않는다

const BODY = '작업이 끝났거나 확인을 기다립니다';

const minutes = (hhmm) => { const m = /^(\d\d):(\d\d)$/.exec(hhmm); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
/**
 * 집중 시간인지. 서버(컨테이너) 시계의 지역 시간이 아니라 사용자가 저장한 시간대(IANA)의 지금 시각으로 본다.
 * 시작 > 끝이면 자정을 넘는 구간(22:00~08:00), 시작 = 끝이면 하루 종일. 값이 잘못됐으면 집중 시간이 아닌 것으로 친다.
 */
export function inQuiet(st, now = new Date()) {
  if (!st?.quietEnabled) return false;
  const a = minutes(st.quietStart), b = minutes(st.quietEnd);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a >= 1440 || b >= 1440) return false;
  let cur;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: st.timeZone || undefined, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
    const get = (t) => Number(parts.find((p) => p.type === t)?.value);
    cur = get('hour') * 60 + get('minute');
  } catch { return false; } // 모르는 시간대
  if (!Number.isFinite(cur)) return false;
  if (a === b) return true;
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

export class Notifier {
  // push·now 는 시험용으로 바꿔 끼울 수 있다(외부 전송 없이 판단만 확인)
  constructor(manager, { push = sendPush, now = () => new Date() } = {}) {
    this.manager = manager;
    this.push = push;
    this.now = now;
    this.viewers = new Set(); // 화면(이벤트 소켓)마다 { owner, ids:Set, at }
    manager.on('bell', (s) => this.bell(s).catch((e) => console.error('[notify]', e.message)));
    manager.on('input', (s) => this.ack(s)); // 그 터미널에 입력했다 = 확인했다
  }

  watching(s, now = Date.now()) {
    for (const v of this.viewers) if (v.owner === s.owner && v.ids.has(s.id) && now - v.at < PRESENT_MS) return true;
    return false;
  }

  async bell(s) {
    const date = this.now(), now = date.getTime();
    if (now - s.lastInput < ECHO_MS) return;
    // 알릴 후보인지 먼저 정하고 시각을 적어 둔다(설정을 읽는 사이 또 울려도 한 번만 알리도록).
    // 보고 있어서 조용히 표시만 한 벨은 notifiedAt 을 건드리지 않는다 → 자리를 비운 뒤 울린 벨의 알림을 막지 않는다.
    const prev = s.notifiedAt || 0;
    let loud = !this.watching(s, now) && !(prev && now - prev < REPEAT_MS);
    // 바이너리 cat 처럼 벨이 쏟아질 때 벨마다 설정 파일을 읽으면 서버 전체가 느려진다 → 할 일이 없으면 읽기 전에 끝낸다
    if (s.bellBusy || (s.bellAt && !loud) || now < (s.bellSkipUntil || 0)) return;
    if (loud) s.notifiedAt = now;
    const user = s.owner === 'local' ? { local: true } : { id: Number(s.owner.slice(1)) };
    const { ackSeq, lastInput } = s; // 설정을 읽는 사이 확인하거나 입력했는지 본다
    s.bellBusy = true;
    let st;
    try { st = await userSettings(user); } finally { s.bellBusy = false; }
    const undo = () => { if (loud && s.notifiedAt === now) s.notifiedAt = prev; };
    if (!st.notifyBell) { undo(); s.bellSkipUntil = now + SKIP_MS; return; }
    if (!this.manager.get(s.id) || s.ackSeq !== ackSeq || s.lastInput !== lastInput) { undo(); return; } // 닫힘 · 그사이 확인하거나 입력함
    if (!s.bellAt) { s.bellAt = now; this.manager.notify('update', s); } // 표시는 항상 남긴다
    if (loud && inQuiet(st, date)) { undo(); loud = false; s.bellSkipUntil = now + SKIP_MS; } // 집중 시간: 표시만. 끝난 뒤 몰아서 보내지 않는다
    if (!loud) return;
    this.manager.emit('change', { type: 'bell', owner: s.owner, id: s.id, name: s.name });
    await this.push(s.owner, { title: s.name, body: BODY, id: s.id }, { topic: s.id.replaceAll('-', '') });
  }

  /**
   * 그 터미널을 확인했다 → 모든 기기에서 표시를 지운다. ago = 확인한 지 몇 ms 지났나(재연결 때 늦게 온 확인).
   * 늦게 온 확인은 그 뒤에 울린 벨을 남긴다. 방금 한 확인은 시각을 비교하지 않는다(서버 시계가 뒤로 맞춰져도 지워지게).
   */
  ack(s, ago = 0) {
    if (!s) return;
    if (ago >= 1000 && s.bellAt > this.now().getTime() - ago) return;
    s.ackSeq = (s.ackSeq || 0) + 1;
    s.notifiedAt = 0;
    s.bellSkipUntil = 0;
    if (s.bellAt) { s.bellAt = 0; this.manager.notify('update', s); }
  }

  /** 이벤트 소켓이 연결될 때. 반환값: { view(메시지), ack(메시지), close() } */
  attach(owner) {
    const v = { owner, ids: new Set(), at: 0 };
    this.viewers.add(v);
    return {
      // 지금 보이는 터미널과 조작 여부('보고 있다' 판단용). 보이는 것만으로는 확인으로 치지 않는다
      view: (m) => {
        if (!Array.isArray(m.ids)) return;
        v.ids = new Set(m.ids.filter((x) => typeof x === 'string').slice(0, 50));
        if (m.active === true) v.at = Date.now();
      },
      // 사용자가 그 터미널을 직접 골랐다(탭·터미널을 누름, 목록·안내 막대·푸시로 엶). 주인의 터미널만
      // 기기 시계가 달라도 되게 시각 대신 경과 시간(ago)으로 받는다
      ack: (m) => {
        if (typeof m.id !== 'string') return;
        const ago = Number.isFinite(m.ago) ? Math.min(Math.max(m.ago, 0), 60_000) : 0;
        this.ack(this.manager.getOwned(m.id, owner), ago);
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

// Web Push: 작업 완료 알림을 휴대폰·PC 브라우저로 보낸다(브라우저를 닫거나 화면이 꺼져 있어도 온다).
// - 저장: <데이터 폴더>/push/vapid.json(서명 키), <데이터 폴더>/push/<주인 키>.json(구독 목록). 폴더 0700, 파일 0600
// - 암호화: RFC 8291(aes128gcm), 서명: RFC 8292(VAPID, ES256). 외부 패키지 없이 node:crypto 로 한다.
// - 구독 주소는 클라이언트가 준 URL 이라 알려진 푸시 서비스만 받는다(서버가 내부망에 요청을 보내게 하는 SSRF 방지).
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import { dataDir, writeAtomic, serial } from './settings.js';

const MAX_SUBS = 10; // 사용자당 기기 수. 넘으면 오래된 것부터 지운다
const TTL_S = 4 * 3600; // 휴대폰이 꺼져 있을 때 푸시 서비스가 보관하는 시간
const TIMEOUT_MS = 10_000;
const RETRY_MS = 3000;
const HOSTS = [
  /^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];
const b64 = (b) => Buffer.from(b).toString('base64url');
const pushDir = () => path.join(dataDir(), 'push');

// ---- VAPID 키 ----
let vapid = null; // Promise<{ publicKey, privateKey }> (base64url: 65바이트 점, 32바이트 스칼라)
function keys() {
  vapid ??= loadKeys().catch((e) => { vapid = null; throw e; });
  return vapid;
}
async function loadKeys() {
  const file = path.join(pushDir(), 'vapid.json');
  let raw = null;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (raw !== null) {
    // 깨진 키를 조용히 새로 만들면 기존 구독이 모두 무효가 되므로 오류로 알린다
    const k = JSON.parse(raw);
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(k.privateKey, 'base64url'));
    if (b64(ecdh.getPublicKey()) !== k.publicKey) throw new Error(`${file} 의 키 쌍이 맞지 않습니다`);
    return k;
  }
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const priv = Buffer.alloc(32);
  const d = ecdh.getPrivateKey();
  d.copy(priv, 32 - d.length); // 앞자리가 0 이면 짧게 나온다
  const k = { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(priv) };
  await fs.mkdir(pushDir(), { recursive: true, mode: 0o700 });
  await writeAtomic(file, JSON.stringify(k, null, 2));
  return k;
}
export const publicKey = async () => (await keys()).publicKey;

// 푸시 서비스가 문제 있을 때 연락할 곳(푸시 서비스에 그대로 보인다 → 개인 정보 대신 일반 값)
const contact = () => {
  const v = process.env.WEBXTERM_PUSH_CONTACT?.trim();
  return v && /^(mailto:|https:\/\/)/.test(v) ? v : 'mailto:admin@example.com';
};

function vapidHeader(k, endpoint, now = Date.now()) {
  const pub = Buffer.from(k.publicKey, 'base64url');
  const key = createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: k.privateKey, x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33, 65)) },
  });
  const part = (o) => b64(JSON.stringify(o));
  const head = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact() })}`;
  const sig = sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${b64(sig)}, k=${k.publicKey}`;
}

// ---- 암호화(RFC 8291) ---- opts 는 RFC 예제 검증용(salt·임시 키 고정)
export function encrypt(sub, plaintext, { salt = randomBytes(16), privateKey } = {}) {
  const ua = Buffer.from(sub.keys.p256dh, 'base64url');
  const auth = Buffer.from(sub.keys.auth, 'base64url');
  const ecdh = createECDH('prime256v1');
  if (privateKey) ecdh.setPrivateKey(privateKey); else ecdh.generateKeys();
  const as = ecdh.getPublicKey();
  const hkdf = (ikm, s, info, n) => Buffer.from(hkdfSync('sha256', ikm, s, info, n));
  const ikm = hkdf(ecdh.computeSecret(ua), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, body]);
}

// ---- 구독 ----
const subsFile = (owner) => {
  if (!/^(local|u\d+)$/.test(owner)) throw new Error('bad owner');
  return path.join(pushDir(), `${owner}.json`);
};
async function loadSubs(owner) {
  const file = subsFile(owner);
  try { const v = JSON.parse(await fs.readFile(file, 'utf8')); return Array.isArray(v) ? v.filter((s) => checkSub(s)) : []; }
  catch { return []; }
}
async function saveSubs(owner, list) {
  await fs.mkdir(pushDir(), { recursive: true, mode: 0o700 });
  await writeAtomic(subsFile(owner), JSON.stringify(list, null, 2));
}

/** 브라우저가 준 구독을 확인해 필요한 값만 남긴다. 쓸 수 없으면 null */
export function checkSub(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 2000) return null;
  let u; try { u = new URL(s.endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !HOSTS.some((re) => re.test(u.hostname))) return null;
  const { p256dh, auth } = s.keys || {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  const pub = Buffer.from(p256dh, 'base64url');
  if (pub.length !== 65 || pub[0] !== 4 || Buffer.from(auth, 'base64url').length !== 16) return null;
  // 곡선 위의 점이 아니면 보낼 때마다 실패하므로 받을 때 거른다
  try { const e = createECDH('prime256v1'); e.generateKeys(); e.computeSecret(pub); } catch { return null; }
  return { endpoint: u.href, keys: { p256dh, auth } };
}

export const addSub = (owner, sub) => serial(`push:${owner}`, async () => {
  const list = (await loadSubs(owner)).filter((s) => s.endpoint !== sub.endpoint);
  list.push(sub);
  await saveSubs(owner, list.slice(-MAX_SUBS));
}).then(async () => {
  // 같은 브라우저를 다른 사용자가 쓰게 되면 앞 사용자의 알림이 가지 않게 한다
  for (const f of await fs.readdir(pushDir())) {
    const other = /^(local|u\d+)\.json$/.exec(f)?.[1];
    if (other && other !== owner) await removeSub(other, sub.endpoint);
  }
});
export const removeSub = (owner, endpoint) => serial(`push:${owner}`, async () => {
  const list = await loadSubs(owner);
  const rest = list.filter((s) => s.endpoint !== endpoint);
  if (rest.length !== list.length) await saveSubs(owner, rest);
});

// ---- 전송 ----
async function post(k, sub, payload, topic) {
  const r = await fetch(sub.endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Authorization: vapidHeader(k, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(TTL_S), Urgency: 'high', ...(topic ? { Topic: topic } : {}),
    },
    body: encrypt(sub, payload),
  });
  await r.body?.cancel().catch(() => {});
  return r.status;
}

/**
 * 주인의 모든 기기(opts.endpoint 가 있으면 그 기기만)로 보낸다. 만료된 구독(404·410)은 지운다.
 * 결과: { sent, failed, removed }. 예외는 내지 않는다(알림 실패가 터미널에 영향을 주지 않게).
 */
export async function sendPush(owner, msg, { topic, endpoint } = {}) {
  const out = { sent: 0, failed: 0, removed: 0 };
  let k, list;
  try { list = await loadSubs(owner); if (!list.length) return out; k = await keys(); } catch (e) { console.error('[push] 준비 실패:', e.message); out.failed++; return out; }
  if (endpoint) list = list.filter((s) => s.endpoint === endpoint);
  const payload = JSON.stringify(msg);
  await Promise.all(list.map(async (sub) => {
    const host = new URL(sub.endpoint).hostname; // 로그에는 호스트만(주소 전체는 기기 식별자)
    let status = 0;
    try {
      for (let i = 0; i < 2; i++) {
        if (i) await new Promise((r) => { setTimeout(r, RETRY_MS); });
        try { status = await post(k, sub, payload, topic); } catch (e) { status = 0; if (i) throw e; }
        if (status && status !== 429 && status < 500) break;
      }
      if (status >= 200 && status < 300) { out.sent++; return; }
      if (status === 404 || status === 410) { await removeSub(owner, sub.endpoint); out.removed++; console.log(`[push] 만료된 구독을 지웠습니다 (${host})`); return; }
      out.failed++;
      console.warn(`[push] 전송 실패 ${status} (${host})`);
    } catch (e) { out.failed++; console.warn(`[push] 전송 실패 (${host}): ${e.message}`); }
  }));
  return out;
}

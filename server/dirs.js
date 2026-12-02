// 작업 폴더 선택용 디렉터리 탐색: GET /api/dirs?path=...
// - path 파라미터 없음: 홈 폴더
// - path= (빈 값): 최상위(win32 = 드라이브 목록, 그 외 = /)
// 응답: { path, parent, sep, home, entries: [{ name, path, hidden }] } — 폴더만, 이름순, 숨김 폴더는 뒤로
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { insideHome } from './accounts.js';

const MAX_ENTRIES = 2000;
const isWin = process.platform === 'win32';

export function expandHome(p, home = os.homedir()) {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

async function listDrives() {
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  const ok = await Promise.all(letters.map((l) => fs.access(`${l}:\\`).then(() => true, () => false)));
  return letters.filter((_, i) => ok[i]).map((l) => ({ name: `${l}:`, path: `${l}:\\`, hidden: false }));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const LINK_STAT_TIMEOUT_MS = 500;
async function statDirWithTimeout(p) {
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(r, LINK_STAT_TIMEOUT_MS, false); });
  const ok = await Promise.race([fs.stat(p).then((s) => s.isDirectory(), () => false), timeout]);
  clearTimeout(timer);
  return ok;
}

export async function listDirs(input, account) {
  const home = account?.home ?? os.homedir();
  const confined = !!account?.separated; // 분리 계정: 자기 홈 안만 보여 준다
  if (confined && (input == null || input === '')) input = home;
  if (input === '' && isWin) return { path: '', parent: null, sep: path.sep, home, entries: await listDrives() };
  const raw = input == null ? home : input === '' ? '/' : String(input).trim();
  const abs = path.resolve(expandHome(raw, home));
  const st = await fs.stat(abs);
  if (!st.isDirectory()) throw Object.assign(new Error('폴더가 아닙니다'), { code: 'ENOTDIR' });
  if (confined && !(await insideHome(account, abs))) throw Object.assign(new Error('작업 폴더 밖입니다'), { code: 'EACCES' });

  // opendir 로 하나씩 읽어 MAX_ENTRIES 에서 멈춘다(파일이 수십만 개인 폴더도 전부 읽지 않음)
  const dir = await fs.opendir(abs, { bufferSize: 256 });
  const entries = [];
  try {
    for await (const d of dir) {
      const link = d.isSymbolicLink();
      // 심볼릭 링크/정션은 대상이 폴더인지 확인한다(응답 없는 네트워크 경로를 가리켜도 오래 기다리지 않게 시간 제한)
      const isDir = d.isDirectory() || (link && await statDirWithTimeout(path.join(abs, d.name)));
      // win32 의 정션(Application Data 등 호환용 링크)도 숨김 취급해 뒤로 보낸다
      const hidden = d.name.startsWith('.') || d.name.startsWith('$') || (isWin && link);
      if (isDir && confined && link && !(await insideHome(account, path.join(abs, d.name)))) continue; // 홈 밖을 가리키는 링크는 숨김
      if (isDir) entries.push({ name: d.name, path: path.join(abs, d.name), hidden });
      if (entries.length >= MAX_ENTRIES) break;
    }
  } finally {
    await dir.close().catch(() => {}); // break 로 빠져나오면 for await 가 이미 닫았을 수 있다
  }
  entries.sort((a, b) => (a.hidden - b.hidden) || collator.compare(a.name, b.name));

  const up = path.dirname(abs);
  const parent = confined && abs === home ? null : up !== abs ? up : isWin ? '' : null; // 드라이브 루트의 상위 = 드라이브 목록
  return { path: abs, parent, sep: path.sep, home, entries };
}

const MESSAGES = { ENOENT: '폴더가 없습니다', ENOTDIR: '폴더가 아닙니다', EACCES: '접근 권한이 없습니다', EPERM: '접근 권한이 없습니다' };

/**
 * /api/dirs 요청이면 처리하고 true, 아니면 false. 인증은 호출 측(index.js)에서 먼저 끝낸다.
 * pathname: 하위 경로(base)를 뗀 경로, query: URLSearchParams, json: index.js 의 json(res, status, body)
 */
export async function handleDirs(req, res, pathname, query, json, account) {
  if (pathname !== '/api/dirs') return false;
  if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return true; }
  try {
    json(res, 200, await listDirs(query.has('path') ? query.get('path') : null, account));
  } catch (e) {
    json(res, 400, { error: MESSAGES[e.code] || String(e.message || e) });
  }
  return true;
}

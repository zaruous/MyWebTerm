// 터미널 셸 계정: 누구의 권한으로, 어느 작업 공간(홈)에서 셸을 띄울지 정한다.
//
// WEBXTERM_SHELL_USER (Linux 전용, 서버는 root 로 실행)
//   비어 있음        서버와 같은 사용자로 셸을 띄운다(기본, Windows/로컬 개발)
//   term_{id}        로그인한 GitLab 사용자마다 계정을 따로 만든다(예: GitLab id 1 → term_1, uid 10001)
//                    처음 터미널을 열 때 /etc/passwd 와 /home/<이름>(700)을 만든다. uid = 10000 + id 로 고정이라
//                    컨테이너를 새로 만들어도 홈(볼륨) 소유가 그대로 맞는다.
//   term             이미 있는 고정 계정 하나를 모두가 쓴다
// 분리 계정은 서버 환경변수(/proc/<서버>/environ)·설정(/data)·코드(/app)·다른 사용자의 홈을 읽을 수 없고,
// 시작 폴더·폴더 선택은 자기 홈 안으로 제한된다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UID_BASE = 10000;
const NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
let mode = null; // null | { template } | { fixed }
const cache = new Map(); // ownerKey -> account

// 터미널 주인 키: GitLab 사용자는 u<숫자 id>, 로컬 모드는 local
export const ownerKey = (user) => (user?.local ? 'local' : `u${user.id}`);

export function initAccounts() {
  const v = process.env.WEBXTERM_SHELL_USER?.trim();
  if (!v) { mode = null; return null; }
  if (process.platform === 'win32') throw new Error('WEBXTERM_SHELL_USER 는 Linux 에서만 쓸 수 있습니다');
  if (process.getuid() !== 0) throw new Error('WEBXTERM_SHELL_USER 를 쓰려면 서버가 root 로 실행되어야 합니다(셸 사용자 전환)');
  if (v.includes('{id}')) {
    if (!NAME_RE.test(v.replace('{id}', '1'))) throw new Error(`WEBXTERM_SHELL_USER=${v} 이름 형식이 올바르지 않습니다(영소문자·숫자·_·-)`);
    mode = { template: v };
  } else {
    const p = readPasswd().find((e) => e.name === v);
    if (!p) throw new Error(`WEBXTERM_SHELL_USER=${v} 사용자가 없습니다`);
    if (p.uid === 0) throw new Error('WEBXTERM_SHELL_USER 에 root 는 쓸 수 없습니다');
    mode = { fixed: v };
  }
  return mode;
}
export const describeAccounts = () => (!mode ? null : mode.template ? `사용자별 계정 ${mode.template}` : `고정 계정 ${mode.fixed}`);

function readPasswd() {
  return fs.readFileSync('/etc/passwd', 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
    const [name, , uid, gid, , home, shell] = l.split(':');
    return { name, uid: Number(uid), gid: Number(gid), home, shell };
  });
}

// 사용자별 계정이 없으면 만든다(/etc/passwd·/etc/group 추가, 홈 생성·skel 복사·소유권·700)
function ensureAccount(name, uid) {
  const all = readPasswd();
  const byName = all.find((e) => e.name === name);
  if (byName) {
    if (byName.uid !== uid) throw new Error(`계정 ${name} 의 uid 가 예상(${uid})과 다릅니다`);
  } else {
    if (all.some((e) => e.uid === uid)) throw new Error(`uid ${uid} 를 이미 다른 계정이 씁니다`);
    fs.appendFileSync('/etc/group', `${name}:x:${uid}:\n`);
    fs.appendFileSync('/etc/passwd', `${name}:x:${uid}:${uid}::/home/${name}:/bin/bash\n`);
  }
  const home = `/home/${name}`;
  if (!fs.existsSync(home)) {
    fs.mkdirSync(home, { mode: 0o700 });
    fs.chmodSync(home, 0o700); // 소유권을 넘기기 전에(넘긴 뒤엔 CAP_FOWNER 없이 바꿀 수 없다)
    if (fs.existsSync('/etc/skel')) fs.cpSync('/etc/skel', home, { recursive: true });
    const chownAll = (p) => {
      fs.lchownSync(p, uid, uid);
      if (fs.lstatSync(p).isDirectory()) for (const c of fs.readdirSync(p)) chownAll(path.join(p, c));
    };
    chownAll(home);
  } else {
    const st = fs.statSync(home);
    if (st.uid !== uid) throw new Error(`${home} 의 소유자가 ${name} 이(가) 아닙니다`);
    if ((st.mode & 0o077) !== 0) console.warn(`[shell] 경고: ${home} 권한이 ${(st.mode & 0o777).toString(8)} 입니다(700 권장, 사용자가 직접 바꾼 경우)`);
  }
  return { name, uid, gid: uid, home, shell: '/bin/bash' };
}

// 로그인한 사용자의 셸 계정
export function accountFor(user) {
  const key = ownerKey(user);
  if (!mode) return { key, separated: false, home: os.homedir() };
  if (cache.has(key)) return cache.get(key);
  let acc;
  if (mode.fixed) {
    const p = readPasswd().find((e) => e.name === mode.fixed);
    acc = { key, separated: true, name: p.name, uid: p.uid, gid: p.gid, home: path.resolve(p.home), shell: p.shell || '/bin/bash' };
  } else {
    const id = user?.local ? 0 : Number(user?.id);
    if (!Number.isSafeInteger(id) || id < 0 || UID_BASE + id > 2 ** 31 - 2) throw new Error('셸 계정을 만들 수 없는 사용자입니다');
    const name = mode.template.replace('{id}', user?.local ? 'local' : String(id));
    if (!NAME_RE.test(name)) throw new Error('셸 계정 이름이 올바르지 않습니다');
    acc = { key, separated: true, ...ensureAccount(name, UID_BASE + id) };
    console.log(`[shell] 셸 계정 준비: ${name} (uid=${acc.uid}) ← ${key}`);
  }
  cache.set(key, acc);
  return acc;
}

// p 가 그 계정의 작업 공간(홈) 안인지 — 분리 계정만 따지고, 심볼릭 링크는 실제 경로로 따진다
export async function insideHome(account, p) {
  if (!account?.separated) return true;
  const real = await fs.promises.realpath(p).catch(() => null);
  const home = await fs.promises.realpath(account.home).catch(() => account.home);
  return !!real && (real === home || real.startsWith(home + path.sep));
}

// 개발용 서버 실행기: server/ 의 .js 가 바뀌면 서버를 다시 띄운다.
// `node --watch` 를 쓰지 않는 이유: 감시 모드는 모든 worker 에 'watch:require' 메시지를 보내게 하는데,
// node-pty 의 Windows 출력 worker 가 이를 모르는 메시지로 보고 "Unexpected ConoutWorkerMessage" 를 찍는다.
import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --env-file=... 은 node 옵션으로, 나머지는 서버 인자로 넘긴다
const nodeOpts = process.argv.slice(2).filter((a) => a.startsWith('--env-file'));
const args = [...nodeOpts, path.join(root, 'server', 'index.js'), ...process.argv.slice(2).filter((a) => !a.startsWith('--env-file'))];
let child = null, timer = null, stopping = false;

function start() {
  child = spawn(process.execPath, args, { stdio: 'inherit', cwd: root });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    if (!timer) console.log(`[dev] 서버 종료 (code=${code ?? signal}). 파일을 고치면 다시 시작합니다.`);
  });
}

function restart(file) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    console.log(`[dev] ${file} 변경 → 서버 재시작 (열려 있던 터미널은 종료됩니다)`);
    const old = child;
    const go = () => { timer = null; start(); };
    if (old && old.exitCode === null && old.signalCode === null) { old.once('exit', go); old.kill(); } else go();
  }, 150);
}

watch(path.join(root, 'server'), (_event, file) => { if (file && file.endsWith('.js')) restart(file); });
const stop = () => { stopping = true; child?.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
start();

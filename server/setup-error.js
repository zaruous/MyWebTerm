// 설정 오류 모드: 필수 설정이 없거나 잘못되면 터미널 기능은 전혀 열지 않고,
// 콘솔에 설정 가이드를 출력하고 모든 요청에 "설정 필요" 안내 페이지(503)만 보여 준다.
// 값(비밀번호·키)은 절대 출력하지 않고 변수 이름과 설정 여부만 보여 준다.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REQUIRED = [
  ['GITLAB_URL', 'GitLab 주소 (예: https://gitlab.example.com)'],
  ['GITLAB_CLIENT_ID', 'GitLab 애플리케이션 ID'],
  ['GITLAB_CLIENT_SECRET', 'GitLab 애플리케이션 Secret'],
  ['WEBXTERM_PUBLIC_URL', '외부 접속 주소, 하위 경로 포함 (예: https://host.example.com/webxterm/)'],
  ['WEBXTERM_SESSION_SECRET', '쿠키 서명 키 32자 이상 (openssl rand -hex 32)'],
  ['WEBXTERM_ALLOWED_USERS', '로그인 허용 GitLab 사용자명 또는 id:<숫자> (쉼표 구분)'],
];

function status() {
  return REQUIRED.map(([name, desc]) => {
    const v = (process.env[name] || '').trim();
    const placeholder = /^(change-me|your-)/i.test(v);
    return { name, desc, ok: !!v && !placeholder, state: !v ? '없음' : placeholder ? '예시 값' : '설정됨' };
  });
}

function consoleGuide(error) {
  const envFile = path.join(os.homedir(), '.config', 'webxterm', 'server.env');
  const rows = status().map((r) => `   ${r.ok ? '✔' : '✘'} ${r.name.padEnd(24)} ${r.state.padEnd(5)}  ${r.desc}`);
  const line = '='.repeat(78);
  return [
    '', line,
    ' webxterm 설정 오류 — 터미널 기능을 열지 않고 "설정 필요" 안내 페이지만 제공합니다',
    line,
    ` 원인: ${error.message}`,
    '',
    ' 필수 설정 상태:',
    ...rows,
    '',
    ' 해결 방법:',
    `   1) 환경 설정 파일에 값을 채웁니다.`,
    `      - systemd 서비스: ${envFile}  (권한 600)`,
    '      - 직접 실행(npm start): 프로젝트 폴더의 .env (예시는 .env.example 참고)',
    '   2) 로그인 허용 계정: WEBXTERM_ALLOWED_USERS=<본인 GitLab 사용자명>',
    '      사용자명은 바뀔 수 있으므로 숫자 ID 고정을 권장합니다: WEBXTERM_ALLOWED_USERS=id:<숫자 ID>',
    '      숫자 ID 확인: <GITLAB_URL>/api/v4/users?username=<사용자명>  의 "id"',
    '   3) GitLab > 사용자 설정 > 애플리케이션 에서 앱을 등록합니다.',
    '      Redirect URI = <WEBXTERM_PUBLIC_URL>auth/gitlab/callback, Confidential, 스코프 read_user',
    '   4) 다시 시작: systemctl --user restart webxterm   (직접 실행이면 프로세스를 다시 띄움)',
    '',
    ' 로컬에서 인증 없이 개발할 때는: npm run dev:server  (--local, 127.0.0.1 전용)',
    ' 자세한 내용: README.md 의 "환경 변수"·"GitLab 애플리케이션 등록" 절',
    line, '',
  ].join('\n');
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(error) {
  const rows = status().map((r) => `<tr><td class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✔' : '✘'}</td><td><code>${esc(r.name)}</code></td><td>${esc(r.state)}</td><td>${esc(r.desc)}</td></tr>`).join('');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>설정 필요 · webxterm</title>
<style>*{box-sizing:border-box}body{margin:0;font:15px/1.6 system-ui,"Malgun Gothic",sans-serif;background:#f7f7f5;color:#242424;min-height:100vh;display:grid;place-items:center;padding:24px}
main{width:100%;max-width:760px;background:#fff;border:1px solid #e4e4df;border-radius:16px;padding:32px}h1{font-size:22px;margin:0 0 6px}p{color:#5f5f59;margin:6px 0}
.err{background:#fdecec;color:#a12626;border-radius:8px;padding:10px 12px;margin:16px 0;font-size:14px}table{width:100%;border-collapse:collapse;font-size:13.5px;margin:8px 0 16px}
td{padding:7px 6px;border-top:1px solid #eee;vertical-align:top}td:nth-child(-n+3){white-space:nowrap}td.ok{color:#178a3c}td.bad{color:#c22}code{font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
ol{padding-left:20px;font-size:14px}li{margin:4px 0}pre{background:#f1f1ee;border-radius:8px;padding:10px 12px;overflow:auto;font-size:12.5px}
@media(prefers-color-scheme:dark){body{background:#191919;color:#eee}main{background:#242424;border-color:#383838}p{color:#aaa}td{border-color:#333}.err{background:#3a2020;color:#f5a3a3}pre{background:#1c1c1c}}</style></head>
<body><main><h1>webxterm 설정이 필요합니다</h1><p>필수 설정이 없거나 잘못되어 터미널 기능을 열지 않았습니다. 서버 콘솔(로그)에도 같은 안내가 출력됩니다.</p>
<div class="err">${esc(error.message)}</div>
<table>${rows}</table>
<ol><li>서버의 환경 설정 파일(systemd: <code>~/.config/webxterm/server.env</code>)에 위 값을 채웁니다. 예시는 <code>.env.example</code>.</li>
<li>로그인 허용 계정: <code>WEBXTERM_ALLOWED_USERS=&lt;본인 GitLab 사용자명&gt;</code> — 바뀌지 않는 숫자 ID 고정 권장 <code>id:&lt;숫자 ID&gt;</code><br>숫자 ID 확인: <code>&lt;GITLAB_URL&gt;/api/v4/users?username=&lt;사용자명&gt;</code></li>
<li>GitLab 애플리케이션 Redirect URI: <code>&lt;WEBXTERM_PUBLIC_URL&gt;auth/gitlab/callback</code> (Confidential, 스코프 read_user)</li>
<li>서비스를 다시 시작합니다: <code>systemctl --user restart webxterm</code></li></ol>
</main></body></html>`;
}

export function runSetupError({ host, port, error }) {
  console.error(consoleGuide(error));
  const html = page(error);
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
  const server = http.createServer((req, res) => {
    if ((req.url || '').split('?')[0].endsWith('/healthz')) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify({ ok: false, error: 'setup required' }));
      return;
    }
    res.writeHead(503, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      ...headers,
    });
    res.end(html);
  });
  server.on('upgrade', (_req, socket) => { try { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); } catch {} });
  server.on('error', (e) => { console.error(`[server] 시작 실패: ${e.message}`); process.exit(1); });
  server.listen(port, host, () => console.error(`[setup] 설정 안내 페이지: http://${host}:${port}/  (설정을 마친 뒤 다시 시작하세요)`));
  const stop = () => process.exit(0);
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

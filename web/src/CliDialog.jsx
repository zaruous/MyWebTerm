import { useEffect, useState } from 'react';
import { copyText } from './TerminalView.jsx';

// 터미널 CLI(webxterm 명령) 내려받기·설치 안내. 패키지는 이 서버가 내려준다(cli/webxterm-cli.tgz).
function Cmd({ text }) {
  const [done, setDone] = useState('');
  const copy = () => copyText(text).then(() => setDone('복사됨'), () => setDone('복사 실패'));
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(''), 1500); return () => clearTimeout(t); }, [done]);
  return (
    <div className="cli-cmd">
      <code>{text}</code>
      <button className="btn" onClick={copy}>{done || '복사'}</button>
    </div>
  );
}

export default function CliDialog({ onClose }) {
  const [version, setVersion] = useState(null);
  const base = new URL('.', location.href).toString();
  const pkg = new URL('cli/webxterm-cli.tgz', base).toString();

  // 버전은 열 때 한 번만 받는다(onClose 는 App 이 다시 그릴 때마다 새 함수라 아래 효과와 나눈다)
  useEffect(() => {
    fetch(new URL('cli/version.json', base), { cache: 'no-store' }).then((r) => r.json()).then((d) => setVersion(d.version), () => {});
  }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="dlg-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dlg cli-dlg" role="dialog" aria-label="터미널 CLI 다운로드">
        <div className="dlg-head">
          <span>터미널 CLI 다운로드{version && <span className="cli-ver">v{version}</span>}</span>
          <button className="icon-btn" title="닫기" onClick={onClose}>×</button>
        </div>
        <div className="cli-body">
          <p className="cli-intro">
            다른 PC(Windows·Linux)의 터미널 프로그램에서 이 터미널들에 붙어, 휴대폰에서 하던 작업을 그대로 이어 씁니다.
            그 PC 에 <a href="https://nodejs.org/" target="_blank" rel="noreferrer">Node.js</a> 22.4 이상이 있어야 합니다.
          </p>

          <div className="dlg-label">1. 설치 (업데이트도 같은 명령)</div>
          <Cmd text={`npm i -g ${pkg}`} />
          <div className="cli-alt">
            또는 파일로 받아서 설치:
            <a className="btn" href={pkg} download="webxterm-cli.tgz">webxterm-cli.tgz 받기</a>
            <code>npm i -g ./webxterm-cli.tgz</code>
          </div>

          <div className="dlg-label">2. 로그인 (처음 한 번)</div>
          <Cmd text={`webxterm login ${base}`} />
          <p className="cli-hint">브라우저가 열리면 기기 이름을 확인하고 <b>허용</b>을 누르세요. 직접 실행한 경우에만 허용하세요.</p>

          <div className="dlg-label">3. 붙기</div>
          <Cmd text="webxterm attach" />
          <ul className="cli-hint">
            <li>빠져나오기: <b>Ctrl+]</b> — 터미널은 서버에서 계속 실행됩니다.</li>
            <li><code>webxterm ls</code> 목록 · <code>webxterm attach 2</code> 번호·이름으로 바로 · <code>webxterm new 이름</code> 새 터미널 · 짧은 이름 <code>wxt</code></li>
            <li>업데이트: <code>webxterm update</code> (0.1.3 부터. 그 전 버전은 1번 설치 명령을 다시 실행)</li>
            <li>로그인한 기기는 설정 &gt; 터미널 CLI 에서 보고 취소할 수 있습니다.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}

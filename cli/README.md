# webxterm-cli

webxterm 서버의 터미널에 **로컬 터미널 프로그램**(Windows Terminal, PowerShell, Linux 터미널 등)으로 붙는다.
휴대폰·브라우저에서 쓰던 터미널을 그대로 이어서 쓰고, 다시 휴대폰으로 넘어갈 수 있다.

## 설치 / 업데이트 / 제거

Node.js 22.4 이상이 필요하다. 패키지는 webxterm 서버가 직접 내려준다.

```
npm i -g https://<webxterm 주소>/cli/webxterm-cli.tgz   # 설치
webxterm update                                         # 업데이트(0.1.3 부터, 그 전 버전은 위 설치 명령을 다시 실행)
npm rm -g webxterm-cli                                  # 제거
```

## 사용

```
webxterm login https://<webxterm 주소>/   # 처음 한 번: 브라우저가 열리면 '허용'
webxterm ls                               # 내 터미널 목록
webxterm attach                           # 골라서 붙기 (번호·이름·id 앞부분으로 바로: webxterm attach 2)
webxterm new [이름]                       # 새 터미널을 만들고 붙기
webxterm rm <번호|이름>                   # 터미널 종료
webxterm whoami                           # 로그인한 서버·계정
webxterm logout                           # 이 기기의 토큰 취소
webxterm update                           # 서버의 새 버전으로 이 CLI 업데이트
```

- 짧은 이름 `wxt` 도 같다. 인자 없이 `webxterm` 만 치면 `attach` 와 같다.
- 빠져나오기: **Ctrl+]** (터미널은 서버에서 계속 실행된다).
- 붙으면 이 창 크기가 그 터미널의 크기가 된다. 휴대폰·브라우저에서 다시 조작하면 그쪽 크기로 돌아간다.
- 연결이 끊기면 자동으로 다시 붙는다.
- 토큰은 마지막 사용 후 30일(서버 설정)이 지나면 만료된다. 웹 화면 설정 > CLI 기기에서 취소할 수 있다.
- 설정 파일: Windows `%APPDATA%\webxterm\cli.json`, Linux `~/.config/webxterm/cli.json` (토큰 포함, 본인만 읽기)

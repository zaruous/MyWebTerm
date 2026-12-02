# 테스트

화면이 바뀌는 수정은 실제로 띄워서 확인한다. 자동 테스트 코드는 아직 없고, Playwright 로 브라우저를 움직여 검증한다.

## 준비

```bash
npm run check          # 서버 파일 문법 검사
npm run build          # 웹 빌드(dist/)
# 테스트 서버: 실제 설정 폴더를 건드리지 않도록 임시 데이터 폴더를 쓴다
WEBXTERM_DATA_DIR=<임시 폴더> PORT=7699 node server/index.js --local
```

- `--local` 은 루프백 전용 무인증 모드다(테스트용).
- 설정 `gpu: false` 로 두면 xterm 이 DOM 으로 그려서 `.xterm-rows` 에서 줄 내용을 읽을 수 있다(WebGL 이면 캔버스라 못 읽음).
- 여러 기기 동시 접속은 Playwright 에서 브라우저 컨텍스트를 따로 만든다(예: 1280×800 데스크톱 + 390×844 `isMobile, hasTouch`).
- 터치는 CDP `Input.dispatchTouchEvent` 로 보낸다. `Input.synthesizeScrollGesture` 는 touchmove 를 내지 않아 쓸 수 없었다.

## 바꿀 때 다시 확인할 항목

| 영역 | 이런 걸 바꾸면 | 확인 |
|---|---|---|
| 스크롤백 페이징 | `TerminalView.jsx` 의 snapshot→reset→scrollToLine, 휠 차단, 서버 `pending` | 수천 줄 출력 → 새로고침 → 맨 위까지 올리기. 불러오기 경계에서 위치가 튀지 않고 1번 줄까지 도달 |
| 터미널 크기 | `resize`/`claim`/`size` 메시지, `sizeOwner` | 두 화면 동시 접속: 열기만 하면 크기 유지, 조작한 쪽 크기로 바뀜, 두 화면 모두 깨지지 않음, 주인이 닫히면 남은 쪽 크기 |
| 터치 | 터치 핸들러 | 모바일: 끌어 올리기·내리기, 맨 위에서 이전 내용 불러오기, 탭하면 입력 포커스 |
| 출력 밀림 | `LAG_*`, 재동기화 | 소켓을 멈춘 채 대량 출력 → 연결 유지, 따라잡은 뒤 마지막 출력까지 복구 |
| 인증 | `auth.js`, `oauth.js` | 미로그인 → 로그인 페이지, 허용 안 된 계정 거부, 외부 Origin 403, 잘못된 요청에도 서버 생존 |
| 한글 | 입력 처리 | 조합 중 글자는 안 보내고 확정 글자만, 백스페이스 한 글자씩, 새로고침 후 화면 동일 |
| 설정·배경 | `settings.js` | 즉시 반영, 다른 브라우저에서 같은 값, 잘못된 값은 서버가 정리 |

## 기록

수정 건별 검증 결과는 [02.개발](../02.개발/README.md) 의 각 문서에 남긴다.

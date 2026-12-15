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
- 휴대폰 배율은 `deviceScaleFactor` 만으로는 흉내일 뿐이다(`devicePixelRatio` 는 2인데 실제 픽셀 크기는 1배라 WebGL 캔버스가 어긋나 가짜 증상이 난다). 브라우저를 `--force-device-scale-factor=N` 으로 띄우고 컨텍스트도 `deviceScaleFactor: N` 으로 맞춘다.
- 클립보드는 컨텍스트에 `permissions: ['clipboard-read', 'clipboard-write']` 를 주고 `navigator.clipboard.readText()` 로 확인한다.

## 바꿀 때 다시 확인할 항목

| 영역 | 이런 걸 바꾸면 | 확인 |
|---|---|---|
| 스크롤백 페이징 | `TerminalView.jsx` 의 snapshot→reset→scrollToLine, 휠 차단, 서버 `pending` | 수천 줄 출력 → 새로고침 → 맨 위까지 올리기. 불러오기 경계에서 위치가 튀지 않고 1번 줄까지 도달 |
| 터미널 크기 | `resize`/`claim`/`size` 메시지, `sizeOwner` | 두 화면 동시 접속: 열기만 하면 크기 유지, 조작한 쪽 크기로 바뀜, 두 화면 모두 깨지지 않음, 주인이 닫히면 남은 쪽 크기 |
| 터치 | 터치 핸들러 | 모바일: 끌어 올리기·내리기, 맨 위에서 이전 내용 불러오기, 탭하면 입력 포커스 |
| 복사·선택 | 키 처리, 테마 선택 색 | 선택 후 Enter/Ctrl+Shift+C 는 복사(셸로 안 감), Ctrl+C 는 `^C`, 테마별 선택 영역이 보임 |
| 탭으로 커서 | `tapMoveCursor` | 같은 줄 탭 → 커서 이동, 한글 섞인 줄에서 정확한 글자 위치(`가나다라` 에서 `다` 탭 후 입력 → `가나X다라`), 다른 줄·스크롤 중엔 무시 |
| 안드로이드 입력 | 229·`input` 처리, 숨은 입력칸 | CDP 로 229 키다운 + `imeSetComposition`/`insertText`: 공백·한 번에 확정한 단어가 한 번만, 긴 문장(14단어) 그대로, 천지인식 교체, 안드로이드식 백스페이스가 DEL. 데스크톱 한글 입력은 그대로 |
| 핀치 글꼴 | 두 손가락 터치, `fontSizeMobile` | 터치 기기 흉내(CDP 두 점 터치): 오므리면 글꼴·칸 수 변화, 브라우저 확대 배율 1 유지, 값 저장, 한 손가락 스크롤·탭은 그대로. PC 화면 글꼴은 안 바뀜 |
| 복귀 재연결 | `wake.js`, `reconnectNow`, ping/pong | 숨김→보임 흉내(`document.hidden` 덮어쓰고 `visibilitychange`): 살아 있으면 ping/pong 만·새 소켓 없음. 테스트용 TCP 프록시로 끊고 대기를 늘린 뒤 복구 → 보이는 순간 재연결. 연결만 멈춤(TCP 유지) → 3초 뒤 새 연결 |
| 밀어 바꾸기 | 터치 핸들러의 가로 밀기 | 좌우로 밀기 → 목록 순서대로 이동, 끝에서 멈춤, 짧게 밀면 그대로, 세로 스크롤 중에는 안 바뀜 |
| 빠른 명령 | `recent.js`, `QuickBar` | Enter 뒤 최근 명령에 프롬프트 뺀 글만, 칩: 최근 = 입력만, 등록(실행) = 실행, 막대 열면 터미널 영역이 줄어듦 |
| 출력 밀림 | `LAG_*`, 재동기화 | 소켓을 멈춘 채 대량 출력 → 연결 유지, 따라잡은 뒤 마지막 출력까지 복구 |
| 인증 | `auth.js`, `oauth.js` | 미로그인 → 로그인 페이지, 허용 안 된 계정 거부, 외부 Origin 403, 잘못된 요청에도 서버 생존 |
| 웹 미리보기 | `preview.js`, `PreviewView.jsx`, `/api/preview` | `WEBXTERM_PREVIEW_URL=http://127.0.0.1:7682` 로 띄우고 **webxterm 터미널 안에서** 개발 서버 실행: 사이드바에 그 포트만, 링크 클릭 → 오른쪽 미리보기, 파일 저장 → HMR(전체 새로고침 아님), 다른 포트 → 같은 패널 교체. 보안: 미리보기 출처에서 webxterm WS·POST 403, 쿠키 없음·위조·토큰 재사용 401, 남의 포트 404/403, 설정 없으면 `enabled:false` |
| 작업 완료 알림 | `notify.js`(서버·화면), `push.js`, `sw.js`, `onBell`, 이벤트 소켓 `view` | `sleep 3; printf '\a'` 뒤 다른 터미널 보기 → 점·안내 막대, 보는 중·입력 1초 안·10초 안 연속은 조용, 열면 모든 기기에서 점 사라짐. 푸시는 실제 Chrome(`channel: 'chrome'`, 영구 프로필, 알림 허용)으로: 시험 알림, 화면을 닫은 뒤 벨 → 수신, 누르면 그 터미널. 암호화를 고치면 RFC 8291 부록 A 예제와 비교 |
| 한글 | 입력 처리 | 조합 중 글자는 안 보내고 확정 글자만, 백스페이스 한 글자씩, 새로고침 후 화면 동일 |
| 설정·배경 | `settings.js` | 즉시 반영, 다른 브라우저에서 같은 값, 잘못된 값은 서버가 정리 |

## 기록

수정 건별 검증 결과는 [02.개발](../02.개발/README.md) 의 각 문서에 남긴다.

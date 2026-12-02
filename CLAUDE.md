# webxterm 개발 규칙
- 클라이언트는 상대 URL만 쓴다(리버스 프록시 하위 경로 대응, vite `base: './'`).
- `ws`의 `handleUpgrade` 콜백은 `connection` 이벤트를 내지 않으므로 heartbeat는 `heartbeat(ws)`로 직접 등록한다.
- 스크롤백 페이징(`TerminalView.jsx` snapshot→reset→scrollToLine, 로딩 중 휠 차단)과 서버 snapshot 순서 보장(`pending`)은 검증된 로직이니 바꾸면 Playwright로 다시 검증한다.
- 개인 계정명 등 개인 정보는 코드·문서에 쓰지 않는다. GitLab 로그인 허용 계정은 환경변수 `WEBXTERM_ALLOWED_USERS`로만 받고, 비어 있거나 인증 설정이 없으면 시작을 거부한다(무인증은 `--local` 명시 시 루프백만, fail closed).
- 요청 URL·WebSocket 메시지 파싱은 try 안에서 한다(비로그인 요청 하나로 서버 전체가 죽은 전례).
- 출력이 밀린 터미널 클라이언트는 끊지 말고 전송을 멈췄다가 서버가 `snap seq 0`으로 재동기화한다(클라이언트는 seq 0을 항상 받음). snapshot 전에는 `session.flushOutput()`을 먼저 호출한다.
- 터미널은 주인(`ownerKey(user)`)별로 나뉜다. 목록·열기(WebSocket)·이름 변경·종료·폴더 선택은 항상 주인과 그 셸 계정(`accountFor`) 기준으로 확인한다.
- SSH 서버 배포는 로컬 검증 후 사용자 승인 시에만 한다.
- 기록은 기획·개발·운영·테스트로 나눈다: My Notions WEBXTERM 그룹(01.기획·02.개발·03.운영·04.테스트)과 `docs/` 가 같은 구조. 수정은 `docs/02.개발/날짜-제목.md` + My Notions 02.개발 > 00.주요 기능 의 하위 페이지(실측 스크린샷은 My Notions 에만).

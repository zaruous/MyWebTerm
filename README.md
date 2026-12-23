# webxterm

브라우저에서 쓰는 서버 터미널. 서버가 PTY(node-pty)로 셸을 띄우고 헤드리스 xterm 으로 전체 스크롤백을 보관하며,
웹 화면(React + xterm.js + dockview)은 WebSocket 으로 붙는다. 탭/분할, 세션 이름 변경, 작업 폴더 선택, 재접속 시 화면 복원을 지원한다.
외부 공개 시 GitLab OAuth 로그인이 필수이며, 로그인 허용 계정은 `WEBXTERM_ALLOWED_USERS` 로 지정한다.

- 화면 사용법: [docs/사용자-가이드.md](docs/사용자-가이드.md)
- 다른 PC 의 로컬 터미널로 같은 세션 이어 쓰기: `npm i -g <주소>/cli/webxterm-cli.tgz` → `webxterm login <주소>` → `webxterm attach` ([cli/README.md](cli/README.md), [기획](docs/01.기획/터미널-CLI.md))
- 실행·업데이트·백업·사용자 추가·문제 해결·꼭 기억할 것: [docs/03.운영/운영-가이드.md](docs/03.운영/운영-가이드.md)

## 로컬 실행

```bash
npm ci
npm run dev:server   # 서버(무인증 로컬 모드, --local, 127.0.0.1:7681)
npm run dev:web      # vite 개발 서버 http://localhost:5173 (API/WS 는 7681 로 프록시)
```

빌드 결과로 실행: `npm run build && npm run start:local` → http://127.0.0.1:7681

- `--local` 은 루프백 직접 접속만 허용하고 프록시 경유 요청은 거부한다. `WEBXTERM_PUBLIC_URL` 과 함께 쓸 수 없다.
- `npm start`(플래그 없음)는 GitLab 설정이 없으면 시작을 거부한다. 설정 파일로 실행: `node --env-file=.env server/index.js`
- 문법 확인: `npm run check`

## 환경 변수

예시: [`.env.example`](.env.example). 운영에서는 `~/.config/webxterm/server.env`(권한 600)에 둔다.
값에 따옴표·줄 끝 주석을 쓰지 않고, 줄바꿈은 LF 로 둔다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `HOST` | `127.0.0.1` | 수신 주소. 비루프백인데 인증이 없으면 시작 거부 |
| `PORT` | `7681` | 수신 포트 |
| `WEBXTERM_AUTH` | (자동) | `gitlab` 또는 `none`(인증 없음, 운영 금지) |
| `GITLAB_URL` | | 브라우저가 접속하는 GitLab 주소 (필수) |
| `GITLAB_INTERNAL_URL` | `GITLAB_URL` | 서버→GitLab 호출용 내부 주소 |
| `GITLAB_CLIENT_ID` / `GITLAB_CLIENT_SECRET` | | GitLab 애플리케이션 값 (필수) |
| `GITLAB_SCOPES` | `read_user` | 그룹 허용을 쓰면 `read_user read_api` |
| `WEBXTERM_PUBLIC_URL` | | 외부 접속 주소, 하위 경로 포함·`/` 로 끝남 (필수). 예: `https://host/webxterm/` |
| `WEBXTERM_SESSION_SECRET` | (필수) | 쿠키 서명 키, 32자 이상, 없으면 시작 거부 (`openssl rand -hex 32`) |
| `WEBXTERM_ALLOWED_USERS` | (필수) | 허용 GitLab 사용자명 또는 `id:<숫자>` (쉼표). 비어 있거나 예시 값이면 시작 거부 |
| `WEBXTERM_ALLOWED_GROUPS` | | 허용 그룹 경로 (선택, `read_api` 필요) |
| `WEBXTERM_GROUP_MIN_ACCESS` | `30` | 그룹 허용 최소 권한 |
| `WEBXTERM_SESSION_HOURS` | `12` | 로그인 유지 시간 (0 초과 720 이하) |
| `WEBXTERM_TRUST_PROXY` | | `1` 이면 `X-Forwarded-Proto/Host` 를 믿음 (nginx 뒤에서 켬) |
| `WEBXTERM_ALLOWED_ORIGINS` | | Origin 추가 허용 목록 (보통 비움) |
| `WEBXTERM_SHELL` | `$SHELL` 또는 `/bin/bash` | 셸. bash/zsh/sh/fish 등은 로그인 셸(`-l`)로 실행 |
| `WEBXTERM_SCROLLBACK` | `10000` | 세션당 서버 보관 스크롤백 줄 수 (1000~100000, 범위 밖·숫자 아님이면 시작 거부). 꽉 찬 세션 ≈ 35MB(160칸·10000줄) |
| `WEBXTERM_TALL_ROWS` | `100` | 터미널 높이 하한 (0~500). 서버 터미널을 보이는 줄 수보다 크게 잡고 화면은 내용이 있는 아래쪽만 보여 준다. 긴 답을 낸 Claude Code 가 크기 변경 때 내용을 중복으로 남기지 않게 한다. 전체 화면 앱은 보이는 크기 그대로. 0 = 끔 |
| `WEBXTERM_MAX_SESSIONS` | `30` | 서버 전체 최대 터미널 세션 수 (1~200, 범위 밖·숫자 아님이면 시작 거부). 사용자별 상한은 설정의 "최대 터미널 수" |
| `WEBXTERM_SHELL_USER` | (비어 있음) | Linux 전용, 서버는 root. `term_{id}` 면 GitLab 사용자마다 권한 없는 계정(`term_<id>`, uid 10000+id, 홈 `/home/term_<id>` 700)을 만들어 그 권한으로 셸을 띄운다. 고정 이름이면 그 계정 하나를 쓴다. 비우면 서버와 같은 사용자 |
| `WEBXTERM_DATA_DIR` | `~/.config/webxterm` | 사용자 설정·배경 이미지·CLI 토큰 해시(`cli-tokens.json`) 저장 위치 |
| `WEBXTERM_CLI_TOKEN_DAYS` | `30` | 터미널 CLI 토큰 유효 기간: 마지막 사용 후 일 수 (1~90). 계속 써도 발급 후 90일이면 다시 로그인 |

터미널 셸에는 `GITLAB_*`, `WEBXTERM_*`, `HOST`, `PORT`, systemd 내부 변수를 넘기지 않는다.
`LANG` 이 비어 있으면 `C.UTF-8` 로 채운다.

## GitLab 애플리케이션 등록

GitLab → (사용자 또는 관리자) Applications → 새 애플리케이션

- Redirect URI: `WEBXTERM_PUBLIC_URL` + `auth/gitlab/callback` (예: `https://host/webxterm/auth/gitlab/callback`, 정확히 일치)
- Confidential: 체크
- Scopes: `read_user`
- 발급된 Application ID / Secret → `GITLAB_CLIENT_ID` / `GITLAB_CLIENT_SECRET`

브라우저는 `GITLAB_URL` 로 이동하므로 사용자 PC 에서 그 주소에 접속할 수 있어야 한다.

## 로그인 허용 계정과 로그인 세션

허용 계정은 코드에 넣지 않고 **환경변수 `WEBXTERM_ALLOWED_USERS` 로만** 지정한다(필수).

```ini
# 사용자명으로 지정
WEBXTERM_ALLOWED_USERS=<본인 GitLab 사용자명>
# 또는 숫자 ID 로 고정(권장) — 사용자명은 바뀌거나 다른 사람이 가져갈 수 있다
WEBXTERM_ALLOWED_USERS=id:<숫자 ID>
# 여러 명이면 쉼표로
WEBXTERM_ALLOWED_USERS=<사용자명>,id:<숫자 ID>
```

숫자 ID 확인: GitLab 프로필 화면, 또는 `<GITLAB_URL>/api/v4/users?username=<사용자명>` 응답의 `id`.

로그인 처리에 쓰이는 값은 세 가지이며 역할이 다르다.

| 값 | 무엇인가 | 쓰임 |
|---|---|---|
| GitLab 사용자명 | GitLab 계정 이름 | 로그인 허용 판단 (`WEBXTERM_ALLOWED_USERS=<사용자명>`) |
| GitLab 숫자 ID | GitLab 이 계정마다 붙이는 바뀌지 않는 번호 | 로그인 허용 판단(`id:<숫자>`), 사용자 설정 저장 파일 이름(`settings/u<숫자>.json`) |
| `sid` | webxterm 이 로그인 성공 때마다 새로 만드는 무작위 값. 쿠키 `webxterm_sid`(https 루트 배포에서는 `__Host-webxterm_sid`)에 서명과 함께 저장 | "이 브라우저는 로그인했다"는 확인. 로그아웃·만료(기본 12시간)·서버 재시작 시 폐기 |

터미널은 주인(로그인한 GitLab 사용자)별로 나뉜다. 목록에는 자기 터미널만 보이고, 열기·이름 변경·종료도 주인만 할 수 있다.

흐름: GitLab 로그인 → 서버가 GitLab 에서 사용자명·숫자 ID 를 받아 허용 목록과 비교 → 통과하면 새 `sid` 발급 →
이후 요청은 `sid` 로 로그인 여부만 확인한다. `sid` 는 매번 바뀌므로 허용 대상을 정하는 데 쓰지 않는다.

## 설정이 없거나 잘못됐을 때

필수 설정(`GITLAB_*`, `WEBXTERM_PUBLIC_URL`, `WEBXTERM_SESSION_SECRET`, `WEBXTERM_ALLOWED_USERS`)이 없거나
예시 값(`change-me…`, `your-…`)이 남아 있거나 범위를 벗어나면, 서버는 **터미널 기능을 하나도 열지 않고 "설정 안내 모드"** 로 뜬다.

- 콘솔(로그)에 원인, 필수 설정별 상태(✔/✘, 값은 출력하지 않음), 해결 순서를 출력한다.
  systemd 서비스라면 `journalctl --user -u webxterm -n 50` 으로 본다.
- 브라우저로 접속하면 같은 내용의 "webxterm 설정이 필요합니다" 페이지(HTTP 503)를 보여 준다.
- `/healthz`, API, WebSocket 은 모두 503 이다. 그래서 `install.sh` 는 배포 실패로 보고 직전 릴리스로 되돌린다.
- 값을 채운 뒤 `systemctl --user restart webxterm` 으로 다시 시작한다.

## 이 PC의 터미널을 외부에서 쓰기 (Tailscale 컨테이너 + Funnel)

webxterm 은 이 PC에서 직접 실행한다(터미널 = 이 PC의 셸, Windows 면 PowerShell).
Tailscale 만 Docker 컨테이너로 띄워 `https://<이름>.<tailnet>.ts.net` 을 이 PC의 `127.0.0.1:7681` 로 연결한다.
Funnel 을 켜므로 **인터넷에 공개**되며, GitLab 로그인(`WEBXTERM_ALLOWED_USERS`)이 유일한 방어선이다.

1. Tailscale 준비 (한 번)
   - 관리 콘솔 > DNS 에서 MagicDNS·HTTPS 인증서 사용
   - Access controls(정책)에서 이 장치에 Funnel 허용 (`nodeAttrs` 의 `"attr": ["funnel"]`)
   - Settings > Keys > Generate auth key (Reusable·Ephemeral 끔)
2. 키 넣기: `deploy/tailscale/.env.example` → `deploy/tailscale/.env` 로 복사해 `TS_AUTHKEY` 채우기 (git 제외됨)
3. webxterm `.env`
   ```ini
   WEBXTERM_PUBLIC_URL=https://webxterm.<tailnet>.ts.net/
   ```
   GitLab 애플리케이션 Redirect URI 에 `https://webxterm.<tailnet>.ts.net/auth/gitlab/callback` 추가(줄을 바꿔 여러 개 등록 가능)
4. 실행
   ```bash
   npm run build && npm start                     # webxterm (이 PC)
   docker compose -f deploy/tailscale/compose.yaml --env-file deploy/tailscale/.env up -d
   docker logs -f webxterm-tailscale              # 로그인·인증서 상태
   ```
5. 확인: 휴대폰(LTE) 등 외부에서 `https://webxterm.<tailnet>.ts.net` → GitLab 로그인 → 터미널

컨테이너는 `restart: unless-stopped` 라 Docker 가 켜지면 같이 뜬다. webxterm 은 PC 로그인 시 자동 실행을 따로 걸어야 한다.
끄기: `docker compose -f deploy/tailscale/compose.yaml down` (Funnel 공개도 함께 꺼짐).

### 웹 미리보기 (현재 운영에서는 꺼 둠)

웹 미리보기 코드는 배포돼 있지만, 미리보기를 공개할 Tailscale 장치를 붙이지 않아 꺼진 상태다(2026-12-08).

- **왜 장치를 하나 더 붙이나**: 미리보기 iframe 에는 개발 서버 페이지가 그대로 뜨고, 그 스크립트는 webxterm 이 통제하지 못한다.
  webxterm 과 같은 출처면 세션 쿠키로 터미널 WebSocket 에 붙을 수 있으므로, 미리보기는 반드시 **다른 호스트 이름**(`webxterm-preview.<tailnet>.ts.net`)으로 둔다.
  Tailscale 은 호스트 이름 하나가 장치 하나라서 `tailscale-preview` 장치가 따로 필요하다.
- **같은 장치의 다른 포트(8443 등)는 쓰지 않는다**: 쿠키는 포트를 구분하지 않아 미리보기 페이지가 webxterm 세션 쿠키를 덮어쓸 수 있다.
- **켜는 방법** (인증 키 없이도 된다)
  1. `deploy/secrets/webxterm.env` 에 `WEBXTERM_PREVIEW_URL=https://webxterm-preview.<tailnet>.ts.net`
  2. `docker compose -f deploy/docker/compose.yaml --env-file deploy/docker/.env --profile preview up -d`
  3. `TS_PREVIEW_AUTHKEY` 를 비워 두면 `docker logs webxterm-preview-tailscale` 에 로그인 URL 이 나온다 → 한 번 열어 승인(상태는 볼륨에 남음). 키를 쓰려면 `deploy/docker/.env` 에 `TS_PREVIEW_AUTHKEY` 를 넣는다.
  4. `docker logs webxterm` 에 `[preview] listening on …:7682` 확인
- 자세한 절차·끄기: `docs/03.운영/운영-가이드.md`

## 배포 (systemd 사용자 서비스 + nginx)

서버 준비(한 번):

- Node.js 22 이상 (`node -v`)
- node-pty 네이티브 빌드 수단 중 하나 — Linux 용 미리 빌드된 바이너리가 없어 `npm ci` 때 컴파일한다.
  - 빌드 도구 설치: `sudo apt-get install -y build-essential python3` (install.sh 가 그대로 `npm ci --omit=dev`)
  - 또는 빌드 도구 없이 docker 사용: install.sh 가 `node:22-bookworm` 컨테이너 안에서 `npm ci` 한다
    (서버 glibc 가 2.36 이상이어야 함, `WEBXTERM_BUILD=docker` 로 강제 가능)
- `loginctl enable-linger $USER` (로그아웃·재부팅 후에도 서비스 유지)

1. 로컬에서 묶음 만들기 (Git Bash):

   ```bash
   bash deploy/pack.sh      # check + build → deploy/out/webxterm-<버전>-<시각>.tar.gz, deploy/out/install.sh
   ```

2. 서버로 복사하고 설치:

   ```bash
   # 공용 /tmp 는 다른 사용자가 파일을 바꿔치기할 수 있으므로 본인 전용 폴더(700)에 올린다
   ssh <SSH_USER>@<SERVER> 'install -d -m 700 ~/webxterm-incoming'
   scp deploy/out/webxterm-*.tar.gz deploy/out/install.sh <SSH_USER>@<SERVER>:webxterm-incoming/
   # pack.sh 가 출력한 sha256 과 같은지 확인한 뒤 설치
   ssh <SSH_USER>@<SERVER> "sha256sum webxterm-incoming/webxterm-*.tar.gz && bash webxterm-incoming/install.sh webxterm-incoming/webxterm-<버전>-<시각>.tar.gz"
   ```

   처음에는 `~/.config/webxterm/server.env` 가 없으므로 예시를 복사하고 멈춘다. 값을 채운 뒤 같은 명령을 다시 실행한다.
   install.sh 는 `~/.local/share/webxterm/releases/<릴리스>` 에 풀고 의존성 빌드 → node-pty 동작 확인 →
   `~/.config/systemd/user/webxterm.service` 설치 → `current` 링크 교체 → 재시작 → `/healthz` 확인(최대 30초)을 하고,
   실패하면 직전 릴리스로 되돌린다. 릴리스는 최근 3개를 남긴다.

3. nginx: [`deploy/nginx-webxterm.conf`](deploy/nginx-webxterm.conf) 의 `map` 을 http 블록에, `location` 을 server 블록에 넣고
   `sudo nginx -t && sudo systemctl reload nginx`. `proxy_pass http://127.0.0.1:7681/;`(끝에 `/`)로 하위 경로를 떼고 넘긴다.

재시작하면 열려 있던 터미널 세션은 모두 종료된다(세션·로그인은 메모리에만 있음).

## 배포 후 확인

```bash
systemctl --user status webxterm
journalctl --user -u webxterm -f
curl -fsS http://127.0.0.1:7681/healthz            # {"ok":true}
curl -sI https://<호스트>/webxterm/ | head -n 3     # 302 → .../webxterm/login
```

브라우저에서 `https://<호스트>/webxterm/` → GitLab 로그인 → 터미널 열기 → `echo $SHELL; locale` 확인.
허용되지 않은 계정은 로그인 화면에 거부 메시지가 나온다.

## 롤백

```bash
ssh <SSH_USER>@<SERVER> "bash ~/.local/share/webxterm/current/deploy/install.sh rollback"          # 직전 릴리스
ssh <SSH_USER>@<SERVER> "bash ~/.local/share/webxterm/current/deploy/install.sh rollback <릴리스명>"
ssh <SSH_USER>@<SERVER> "bash ~/.local/share/webxterm/current/deploy/install.sh status"
```

서비스 중지: `systemctl --user disable --now webxterm`

## Docker (선택)

[`deploy/Dockerfile`](deploy/Dockerfile) 로 이미지를 만들 수 있다. 다만 컨테이너 안 셸은 호스트와 격리되어
호스트 파일·프로세스·docker·systemctl 을 다룰 수 없다. "서버 호스트를 다루는 터미널"이 목적이면 위의 systemd 방식을 쓰고,
격리된 작업 공간이 목적일 때만 컨테이너를 쓴다. 실행 예시는 Dockerfile 상단 주석 참고(`--init` 필수).

## 보안 메모

- 이 터미널은 **서비스 계정의 셸 전체 권한**이다. 로그인 = 그 계정으로 SSH 접속한 것과 같다.
  가능하면 권한을 줄인 전용 계정(예: `webxterm`, sudo 없음)으로 서비스를 돌리는 것을 권장한다.
  단, 전용 계정이어도 그 계정의 터미널에서는 `server.env` 와 서버 프로세스 환경(`/proc/<pid>/environ`)의
  비밀값(GitLab client secret, 세션 서명 키)을 읽을 수 있다. 로그인 세션 ID 는 서버 메모리의 무작위 값이라
  서명 키가 새어도 로그인 위조는 안 되지만, client secret 이 새면 GitLab 에서 다시 발급한다.
- 서비스 계정을 `docker` 그룹에 넣지 않는다. docker 그룹 = root 와 같아서 웹 터미널이 곧 root 셸이 된다.
- 로그인 허용 계정은 `WEBXTERM_ALLOWED_USERS` 에 적은 계정뿐이다. GitLab 사용자명은 바뀔 수 있으므로
  `id:<숫자ID>` 로 고정하는 편이 안전하다(`<사용자명>,id:<ID>` 대신 `id:<ID>` 만 쓰는 것 등 — **운영자가 결정할 사항**).
  숫자 id: `curl -s "<GITLAB_URL>api/v4/users?username=<사용자명>"` 의 `id`.
- `/webxterm/` 을 다른 앱과 같은 출처(같은 호스트)에 두면 그 앱의 XSS 가 곧 셸 탈취가 된다. 가능하면 전용 서브도메인을 쓴다.
- 백엔드는 `HOST=127.0.0.1` 로 루프백에만 열고 nginx 만 접근하게 한다. https 로 공개한다(앱이 HSTS 를 보냄).
- 인증 설정이 없거나 불완전하면 시작을 거부한다(fail closed). `WEBXTERM_AUTH=none` 은 운영에서 쓰지 않는다.
- 서비스 정지/재시작 시 터미널에서 띄운 프로세스(nohup, tmux 포함)도 함께 정리된다(유닛의 `KillMode=control-group`).

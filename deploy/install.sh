#!/usr/bin/env bash
# 서버(Linux)에서 실행: 배포 묶음을 설치하고 systemd 사용자 서비스를 재시작한다.
#
#   bash install.sh <webxterm-*.tar.gz>   설치 + 재시작 + /healthz 확인 (실패 시 직전 릴리스로 되돌림)
#   bash install.sh rollback [릴리스명]    직전(또는 지정한) 릴리스로 되돌림
#   bash install.sh status                 릴리스 목록과 서비스 상태
#
# 위치
#   릴리스:   ~/.local/share/webxterm/releases/<릴리스명>/ , 현재 = ~/.local/share/webxterm/current (심볼릭 링크)
#   환경 설정: ~/.config/webxterm/server.env (권한 600)
#   유닛:     ~/.config/systemd/user/webxterm.service
#
# node-pty 는 Linux 용 미리 빌드된 바이너리가 없어 설치 때 네이티브 빌드가 필요하다.
#   WEBXTERM_BUILD=native : 서버에 build-essential(make, g++) + python3 가 있으면 그대로 npm ci (기본: 있으면 이 방식)
#   WEBXTERM_BUILD=docker : 빌드 도구 없이 node:22-bookworm 컨테이너 안에서 npm ci (서버에 docker 필요)
set -euo pipefail

APP_HOME="${WEBXTERM_HOME:-$HOME/.local/share/webxterm}"
ENV_FILE="$HOME/.config/webxterm/server.env"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="webxterm.service"
KEEP=3
BUILD_IMAGE="${WEBXTERM_BUILD_IMAGE:-node:22-bookworm}"

say() { echo "[webxterm] $*"; }
die() { echo "[webxterm] 오류: $*" >&2; exit 1; }

env_get() { # server.env 에서 값 읽기 (마지막 값, 따옴표/CR 제거)
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^[[:space:]]*$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '\r"'"'" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

health_url() {
  local host port
  host=$(env_get HOST); port=$(env_get PORT)
  case "${host:-127.0.0.1}" in 0.0.0.0|::|'[::]') host=127.0.0.1 ;; esac
  case "${host:-127.0.0.1}" in *:*) host="[${host}]" ;; esac
  echo "http://${host:-127.0.0.1}:${port:-7681}/healthz"
}

health_check() { # 최대 30초
  local url; url=$(health_url)
  for _ in $(seq 1 30); do
    if systemctl --user is-active --quiet "$UNIT" && \
       node -e "fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" "$url"; then
      say "상태 확인 성공: $url"; return 0
    fi
    sleep 1
  done
  say "상태 확인 실패: $url"
  journalctl --user -u "$UNIT" -n 40 --no-pager 2>/dev/null || true
  return 1
}

switch_to() { # 원자적으로 current 링크 교체
  ln -sfn "releases/$1" "$APP_HOME/current.tmp"
  mv -T "$APP_HOME/current.tmp" "$APP_HOME/current"
}

current_release() { basename "$(readlink "$APP_HOME/current" 2>/dev/null || echo none)"; }

check_node() {
  command -v node >/dev/null || die "node 가 없습니다. Node.js 22 이상을 설치하세요."
  local major; major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 22 ] || die "Node.js 22 이상이 필요합니다 (현재 $(node -v))."
}

install_unit() {
  mkdir -p "$UNIT_DIR"
  [ -f "$1/deploy/webxterm.service" ] || die "유닛 파일이 없습니다: $1/deploy/webxterm.service"
  sed "s#@NODE@#$(command -v node)#" "$1/deploy/webxterm.service" > "$UNIT_DIR/$UNIT.tmp"
  mv -f "$UNIT_DIR/$UNIT.tmp" "$UNIT_DIR/$UNIT"
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT" >/dev/null
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo no)" != "yes" ]; then
    say "경고: linger 가 꺼져 있어 로그아웃/재부팅 시 서비스가 멈춥니다. 'loginctl enable-linger $USER' 를 실행하세요."
  fi
}

build_deps() { # $1 = 릴리스 폴더
  local dir=$1 mode="${WEBXTERM_BUILD:-}"
  if [ -z "$mode" ]; then
    if command -v make >/dev/null && command -v g++ >/dev/null && command -v python3 >/dev/null; then mode=native
    elif command -v docker >/dev/null; then mode=docker
    else die "node-pty 빌드 도구가 없습니다. 'sudo apt-get install -y build-essential python3' 를 설치하거나 docker 를 쓸 수 있게 하세요."
    fi
  fi
  say "의존성 설치 ($mode)"
  case "$mode" in
    native) (cd "$dir" && npm ci --omit=dev --no-audit --no-fund) ;;
    docker)
      docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
        -v "$dir:/app" -w /app "$BUILD_IMAGE" npm ci --omit=dev --no-audit --no-fund
      # 컨테이너(bookworm, glibc 2.36)에서 빌드한 pty.node 는 호스트 glibc 가 그보다 낮으면 로드되지 않는다
      ;;
    *) die "WEBXTERM_BUILD 는 native 또는 docker 입니다." ;;
  esac
  # node-pty 로드 + 실제 PTY 생성 확인
  (cd "$dir" && node -e "
    const pty=require('node-pty');
    const t=pty.spawn('/bin/sh',['-c','echo pty-ok'],{cols:80,rows:24});
    let out=''; t.onData(d=>out+=d);
    t.onExit(()=>{ if(!out.includes('pty-ok')){console.error('PTY 출력 없음');process.exit(1)} console.log('[webxterm] node-pty 확인: pty-ok'); process.exit(0); });
    setTimeout(()=>{console.error('PTY 시간 초과');process.exit(1)},5000);
  ") || die "node-pty 를 불러오지 못했습니다 (빌드 방식/glibc 확인)."
}

check_env() { # $1 = 배포 묶음(.env.example 을 꺼낼 곳)
  if [ ! -f "$ENV_FILE" ]; then
    mkdir -p "$(dirname "$ENV_FILE")"
    (umask 077; tar -xzf "$1" -O .env.example > "$ENV_FILE")
    die "환경 설정이 없어 예시를 복사했습니다: $ENV_FILE  → 값을 채운 뒤 다시 실행하세요."
  fi
  chmod 600 "$ENV_FILE"
  grep -q $'\r' "$ENV_FILE" && die "$ENV_FILE 에 CRLF 줄바꿈이 있습니다. LF 로 바꾸세요 (sed -i 's/\r\$//' $ENV_FILE)."
  grep -Eq '^[[:space:]]*WEBXTERM_ALLOWED_USERS=(your-|$)' "$ENV_FILE" && die "$ENV_FILE 의 WEBXTERM_ALLOWED_USERS 에 본인 GitLab 사용자명을 넣으세요."
  grep -Eq '^[[:space:]]*WEBXTERM_AUTH=none' "$ENV_FILE" && die "$ENV_FILE 에 WEBXTERM_AUTH=none 이 있습니다. 서버 배포는 GitLab 인증만 허용합니다."
  grep -Eq '^[[:space:]]*(GITLAB_CLIENT_ID|GITLAB_CLIENT_SECRET|WEBXTERM_SESSION_SECRET)=change-me' "$ENV_FILE" \
    && die "$ENV_FILE 에 예시 값(change-me)이 남아 있습니다."
  return 0
}

prune() {
  local cur; cur=$(current_release)
  ls -1dt "$APP_HOME"/releases/*/ 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r d; do
    [ "$(basename "$d")" = "$cur" ] && continue
    say "오래된 릴리스 삭제: $(basename "$d")"; rm -rf "$d"
  done
}

valid_name() { case "$1" in ''|.|..|*/*|*[!A-Za-z0-9._-]*) die "잘못된 릴리스 이름: $1" ;; esac; }

cmd_install() {
  local tarball=$1
  [ -f "$tarball" ] || die "파일이 없습니다: $tarball"
  check_node
  local id; id=$(basename "$tarball" .tar.gz)
  valid_name "$id"
  local dir="$APP_HOME/releases/$id"
  [ "$id" = "$(current_release)" ] && die "이미 실행 중인 릴리스입니다: $id"
  check_env "$tarball"
  rm -rf "$dir"   # 이전에 실패한 같은 이름의 설치가 있으면 지우고 다시
  mkdir -p "$dir"
  tar -xzf "$tarball" -C "$dir"
  build_deps "$dir"
  install_unit "$dir"

  local prev; prev=$(current_release)
  switch_to "$id"
  say "현재 릴리스: $id (이전: $prev) — 재시작하면 열려 있는 터미널 세션은 모두 종료됩니다."
  systemctl --user restart "$UNIT"
  if health_check; then prune; say "배포 완료"; return 0; fi

  if [ "$prev" != "none" ] && [ -d "$APP_HOME/releases/$prev" ]; then
    say "직전 릴리스로 되돌립니다: $prev"
    install_unit "$APP_HOME/releases/$prev"
    switch_to "$prev"; systemctl --user restart "$UNIT"; health_check || true
  fi
  die "배포 실패: $id"
}

cmd_rollback() {
  local cur target=${1:-}; cur=$(current_release)
  if [ -z "$target" ]; then # 수정 시각 기준으로 current 바로 다음(더 오래된) 릴리스
    target=$(ls -1dt "$APP_HOME"/releases/*/ | xargs -n1 basename | grep -A1 -xF "$cur" | sed -n 2p || true)
  fi
  [ -n "$target" ] || die "되돌릴 릴리스가 없습니다."
  valid_name "$target"
  [ -d "$APP_HOME/releases/$target" ] || die "되돌릴 릴리스가 없습니다: $target"
  check_node
  install_unit "$APP_HOME/releases/$target"
  switch_to "$target"
  say "되돌림: $cur → $target"
  systemctl --user restart "$UNIT"
  health_check || die "되돌린 릴리스도 상태 확인 실패"
}

cmd_status() {
  say "현재: $(current_release)"
  ls -1dt "$APP_HOME"/releases/*/ 2>/dev/null | xargs -r -n1 basename | sed 's/^/  /'
  systemctl --user --no-pager status "$UNIT" | head -n 12 || true
}

case "${1:-}" in
  rollback) shift; cmd_rollback "${1:-}" ;;
  status)   cmd_status ;;
  ''|-h|--help) sed -n '2,16p' "$0" ;;
  *) cmd_install "$1" ;;
esac

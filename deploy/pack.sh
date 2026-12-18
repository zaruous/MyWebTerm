#!/usr/bin/env bash
# 로컬(Windows Git Bash / Linux / macOS)에서 배포 묶음을 만든다.
#   bash deploy/pack.sh
# 결과: deploy/out/webxterm-<버전>-<시각>.tar.gz 와 deploy/out/install.sh
# node_modules 는 넣지 않는다. node-pty 는 서버(Linux)에서 install.sh 가 빌드한다.
set -euo pipefail
cd "$(dirname "$0")/.."

# CRLF 가 섞이면 Linux 에서 스크립트/유닛/환경 파일이 깨진다
# (Git Bash 는 스크립트 안의 $'\r' 를 빈 문자열로 만들 수 있어 node 로 검사)
crlf=$(node -e "for (const f of process.argv.slice(1)) if (require('fs').readFileSync(f, 'utf8').includes('\r')) console.log(f)" \
  deploy/install.sh deploy/webxterm.service deploy/nginx-webxterm.conf deploy/Dockerfile .env.example)
if [ -n "$crlf" ]; then echo "CRLF 줄바꿈이 있습니다. LF 로 바꾼 뒤 다시 실행하세요:" >&2; echo "$crlf" >&2; exit 1; fi

[ -d node_modules ] || npm ci --no-audit --no-fund
npm run check
npm run build
[ -f dist/index.html ] && [ -f dist/login.html ] || { echo "dist/ 빌드 결과가 없습니다." >&2; exit 1; }

version=$(node -p "require('./package.json').version")
id="webxterm-${version}-$(date +%Y%m%d%H%M%S)"
mkdir -p deploy/out
tar -czf "deploy/out/${id}.tar.gz" \
  package.json package-lock.json .env.example README.md \
  server dist cli \
  deploy/install.sh deploy/webxterm.service deploy/nginx-webxterm.conf deploy/Dockerfile
cp deploy/install.sh deploy/out/install.sh

echo
echo "생성: deploy/out/${id}.tar.gz"
echo "서버 반영(승인 후):"
echo "sha256: $(sha256sum "deploy/out/${id}.tar.gz" | cut -d' ' -f1)"
echo "  ssh <SSH_USER>@<SERVER> 'install -d -m 700 ~/webxterm-incoming'"
echo "  scp deploy/out/${id}.tar.gz deploy/out/install.sh <SSH_USER>@<SERVER>:webxterm-incoming/"
echo "  ssh <SSH_USER>@<SERVER> \"sha256sum webxterm-incoming/${id}.tar.gz && bash webxterm-incoming/install.sh webxterm-incoming/${id}.tar.gz\""

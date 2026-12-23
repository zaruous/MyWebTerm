# webxterm 컨테이너 이미지 (선택 사항)
#
# 주의: 컨테이너 안의 셸은 호스트와 격리된다. 터미널에서 보이는 파일·프로세스·도구는 컨테이너 것이고,
# 호스트의 홈 폴더, docker, systemctl 등은 쓸 수 없다(마운트한 것만 보임).
# "서버 호스트를 다루는 웹 터미널"이 목적이면 systemd 사용자 서비스(README)를 쓴다.
# 격리된 작업 공간/데모가 목적일 때만 이 이미지를 쓴다.
#
# 빌드(저장소 루트에서): docker build -f deploy/Dockerfile -t webxterm:latest .
# 실행:
#   docker run -d --init --name webxterm --restart unless-stopped \
#     --env-file ~/.config/webxterm/server.env -e HOST=0.0.0.0 \
#     -p 127.0.0.1:7681:7681 -v webxterm-home:/home/node webxterm:latest
#   --init: 셸에서 떨어져 나온 고아 프로세스를 거둬 준다(node 가 PID 1 이 되지 않게)
#   HOST=0.0.0.0 이므로 GitLab 인증 설정이 없으면 시작을 거부한다(의도된 동작)
#   docker --env-file 은 따옴표를 벗기지 않으므로 값에 따옴표를 쓰지 않는다

# ---- 빌드 단계: node-pty 네이티브 빌드 + 웹 번들 ----
FROM node:22-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY vite.config.js ./
COPY web ./web
COPY server ./server
RUN npm run build && npm prune --omit=dev

# ---- 실행 단계 ----
FROM node:22-bookworm-slim
# 터미널에서 쓸 최소 도구
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates procps less curl git openssh-client nano \
 && rm -rf /var/lib/apt/lists/*
# 서버 데이터(설정·배경)는 /data(root 700). 터미널은 compose 의 WEBXTERM_SHELL_USER=term_{id} 로
# 로그인한 GitLab 사용자마다 권한 없는 계정(term_<id>, 홈 /home/term_<id> 700)을 만들어 그 권한으로 띄운다.
RUN mkdir -p /data && chmod 700 /data
ENV HOST=0.0.0.0 PORT=7681 SHELL=/bin/bash WEBXTERM_DATA_DIR=/data
WORKDIR /app
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY server ./server
COPY cli ./cli
RUN chmod 700 /app
# 서버는 root 로 실행한다(셸을 term 으로 띄우려면 사용자 전환 권한이 필요). compose 에서 권한(capability)을 최소로 줄인다.
EXPOSE 7681
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7681)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/index.js"]

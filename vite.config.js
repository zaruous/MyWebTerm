import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const target = `http://127.0.0.1:${process.env.PORT || 7681}`;

export default defineConfig({
  root: 'web',
  base: './', // 리버스 프록시 하위 경로(/webxterm/ 등)에서도 동작하도록 상대 경로
  plugins: [react()],
  // 설정 화면 '정보' 항목용
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __BUILD_TIME__: JSON.stringify(Date.now()) },
  build: { outDir: '../dist', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      '/api': { target },
      '/ws': { target, ws: true },
      '/auth': { target },
      '/login': { target },
    },
  },
});

import { useCallback, useEffect, useRef, useState } from 'react';
import { DockviewReact, DockviewDefaultTab, themeDark } from 'dockview-react';
import TerminalView, { terminals } from './TerminalView.jsx';
import PreviewView, { previewHost, usePreviewInfo } from './PreviewView.jsx';
import CommandPalette, { paletteHost, openPalette } from './CommandPalette.jsx';
import { askConfirm, ConfirmHost } from './ConfirmDialog.jsx';
import Sidebar from './Sidebar.jsx';
import NewSessionDialog from './NewSessionDialog.jsx';
import SettingsDialog from './SettingsDialog.jsx';
import CliDialog from './CliDialog.jsx';
import { isTouch, loadSettings, reloadSettings, settingsReady, getSettings, useSettings, bgActive, bgUrl, themeOf, withAlpha, orderSessions } from './settings.js';
import { currentWorkspace, useWorkspace, switchWorkspace, workspaceOf, workspaceName, allWorkspaces, isKnown } from './workspace.js';
import { useKeybar, toggleKeybar } from './KeyBar.jsx';
import { api, wsUrl, rememberCwd, checkAuth, logout } from './api.js';
import { onWake, PROBE_MS } from './wake.js';
import { setViewSocket, setVisibleTerminals, setUnread, useUnread, ack, beep, initPush, releasePush, takeOpenRequest, setOpener } from './notify.js';

const LAYOUT_KEY = 'webxterm.layout.v1';
const layoutKey = (ws) => (ws ? `${LAYOUT_KEY}.${ws}` : LAYOUT_KEY); // workspace 마다 탭·분할 배치를 따로 둔다

// 홈 화면 앱 설치(PWA): 브라우저가 설치할 수 있다고 알려 주면(beforeinstallprompt, 안드로이드 크롬·PC 크롬/엣지)
// 이벤트를 잡아 두었다가 명령 팔레트의 '앱으로 설치'에서 띄운다. 이미 앱으로 열었으면 항목을 숨긴다.
const install = { prompt: null };
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); install.prompt = e; });
window.addEventListener('appinstalled', () => { install.prompt = null; });
const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const DRAG_MIME = 'application/x-webxterm-session';

// 미리보기 패널 id: 'preview:<포트>' (터미널 세션 id 와 겹치지 않게)
const isPreview = (id) => typeof id === 'string' && id.startsWith('preview:');

const dropDirection = { left: 'left', right: 'right', top: 'above', bottom: 'below', center: 'within' };

function useSessions() {
  const [sessions, setSessions] = useState(null); // null = 아직 모름
  const [activity, setActivity] = useState({});
  const [online, setOnline] = useState(false);
  const [me, setMe] = useState(null);

  useEffect(() => { checkAuth().then((d) => { if (d) { setMe(d); initPush(); } }); loadSettings(); }, []);

  useEffect(() => {
    let ws, timer, probe, closed = false, retry = 0;
    const connect = () => {
      const sock = ws = new WebSocket(wsUrl('ws/events'));
      ws.onopen = () => { retry = 0; setOnline(true); setViewSocket(sock); };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'pong') { clearTimeout(probe); probe = null; }
        else if (m.type === 'list') setSessions(m.sessions);
        else if (m.type === 'create') setSessions((l) => [...(l || []).filter((s) => s.id !== m.session.id), m.session]);
        else if (m.type === 'update') setSessions((l) => (l || []).map((s) => (s.id === m.session.id ? m.session : s)));
        else if (m.type === 'remove') setSessions((l) => (l || []).filter((s) => s.id !== m.id));
        else if (m.type === 'activity') setActivity((a) => ({ ...a, [m.id]: m.at }));
        else if (m.type === 'bell') noticeHost.show(m);
      };
      ws.onclose = () => {
        if (ws !== sock) return;
        clearTimeout(probe); probe = null;
        setOnline(false);
        if (!closed) checkAuth(); // 로그아웃/만료로 끊긴 경우 로그인 페이지로
        if (!closed) timer = setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
      };
    };
    // 대기 없이 새로 연결(재연결 대기 중이거나 죽은 연결)
    const reconnectNow = () => {
      clearTimeout(timer); clearTimeout(probe); probe = null;
      const old = ws;
      ws = null;
      if (old) { old.onopen = old.onmessage = old.onclose = null; try { old.close(); } catch {} }
      retry = 0;
      connect();
    };
    // 휴대폰: 앱으로 돌아오면 목록 연결도 바로 확인한다(TerminalView 와 같은 방식)
    const offWake = onWake(() => {
      if (closed) return;
      if (!ws || ws.readyState >= 2) { reconnectNow(); return; }
      if (ws.readyState !== 1 || probe) return;
      try { ws.send(JSON.stringify({ t: 'ping' })); } catch {}
      probe = setTimeout(() => { probe = null; checkAuth(); reconnectNow(); }, PROBE_MS);
    });
    connect();
    return () => { closed = true; offWake(); clearTimeout(timer); clearTimeout(probe); ws?.close(); };
  }, []);

  return { sessions, activity, online, me };
}

// 작업 완료 안내 막대(App 아래 NoticeBar 가 채운다)
const noticeHost = { show: () => {} };
function NoticeBar({ onOpen }) {
  const [n, setN] = useState(null);
  useEffect(() => {
    noticeHost.show = (m) => {
      if (document.hidden) return; // 안 보이는 화면은 푸시와 초록 표시로
      setN({ id: m.id, name: m.name, key: Date.now() });
      navigator.vibrate?.([80, 60, 80]);
      if (getSettings().notifySound) beep();
    };
    return () => { noticeHost.show = () => {}; };
  }, []);
  useEffect(() => { if (!n) return undefined; const t = setTimeout(() => setN(null), 7000); return () => clearTimeout(t); }, [n]);
  if (!n) return null;
  return (
    <div className="notice" role="status">
      <button className="notice-main" onClick={() => { setN(null); onOpen(n.id); }}>
        <span className="bell-mark" /><b>{n.name}</b><span>작업이 끝났거나 확인을 기다립니다</span>
      </button>
      <button className="icon-btn" title="닫기" onClick={() => setN(null)}>×</button>
    </div>
  );
}

// dockview 패널 → 세션 정보는 context 대신 ref 로 전달(패널 params 는 직렬화되므로 id 만 둔다)
const sessionsRef = { current: [] };
const focusRef = { current: () => {} };
const pickRef = { current: () => {} }; // 폴더 선택 대화상자 열기
// 한 번에 새 터미널(사이드바 '새 터미널', 빈 화면 버튼): 설정의 기본 작업 폴더·열 위치를 따른다
const quickNew = () => {
  const st = getSettings();
  return focusRef.current({ cwd: st.defaultCwd || undefined, direction: st.newTerminalWhere === 'split' ? 'right' : undefined });
};

// 좌우로 밀어 터미널 바꾸기: 사이드 패널 순서대로 이전·다음 터미널(App 이 open 을 채운다)
const swipeHost = {
  target: (fromId, dir) => {
    const ws = currentWorkspace();
    const list = orderSessions(sessionsRef.current.filter((x) => workspaceOf(x) === ws), getSettings().sessionOrder);
    const i = list.findIndex((x) => x.id === fromId);
    return i < 0 ? null : list[i + dir] || null;
  },
  open: () => {},
};

function TerminalPanel({ params, api: panelApi }) {
  const s = sessionsRef.current.find((x) => x.id === params.sessionId);
  return <TerminalView sessionId={params.sessionId} exited={s?.exited} onFocus={() => panelApi.setActive()} swipe={swipeHost} />;
}

function PreviewPanel({ params, api: panelApi }) {
  return (
    <PreviewView
      target={params.target} port={params.port} path={params.path}
      onParams={(p) => panelApi.updateParameters({ ...params, ...p })}
      onFocus={() => panelApi.setActive()}
    />
  );
}

// 그룹에서 보이는 세션의 시작 폴더(새 탭/분할이 이어받는다)
const groupCwd = (group) => sessionsRef.current.find((s) => s.id === group.activePanel?.id)?.cwd;

function GroupActions({ group, containerApi }) {
  const keys = useKeybar();
  return (
    <div className="group-actions">
      <button title="새 탭" onClick={() => focusRef.current({ group, cwd: groupCwd(group) })}>+</button>
      <button title="오른쪽으로 분할" onClick={() => focusRef.current({ group, direction: 'right', cwd: groupCwd(group) })}>
        <svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M8 2.5v11" /></svg>
      </button>
      <button title="아래로 분할" onClick={() => focusRef.current({ group, direction: 'below', cwd: groupCwd(group) })}>
        <svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M1.5 8h13" /></svg>
      </button>
      <button title="명령 팔레트 (Ctrl+Shift+P)" onClick={openPalette}>
        <svg viewBox="0 0 16 16"><path d="M5.5 5.5h5v5h-5zM5.5 5.5H4a1.5 1.5 0 1 1 1.5-1.5zM10.5 5.5V4A1.5 1.5 0 1 1 12 5.5zM10.5 10.5H12a1.5 1.5 0 1 1-1.5 1.5zM5.5 10.5V12A1.5 1.5 0 1 1 4 10.5z" /></svg>
      </button>
      <button className={keys ? 'on' : ''} title={keys ? '화면 키 숨기기' : '화면 키 보이기 (Esc·Tab·Ctrl·방향키)'} onClick={toggleKeybar}>
        <svg viewBox="0 0 16 16"><rect x="1.5" y="4" width="13" height="8.5" rx="1.5" /><path d="M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 10h6" /></svg>
      </button>
      {containerApi.groups.length > 1 && (
        <button title={group.api.location.type === 'floating' ? '도킹' : '띄우기'} onClick={() => {
          if (group.api.location.type === 'floating') group.api.moveTo({ position: 'right' });
          else containerApi.addFloatingGroup(group);
        }}>
          <svg viewBox="0 0 16 16"><rect x="4.5" y="1.5" width="10" height="8" rx="1.5" /><path d="M11.5 12.5v1a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h1" /></svg>
        </button>
      )}
    </div>
  );
}

function Watermark() {
  return (
    <div className="watermark">
      <div className="wm-title">열린 터미널이 없습니다</div>
      <div className="wm-sub">왼쪽 목록에서 세션을 클릭하거나 끌어다 놓으세요.</div>
      <div className="wm-btns">
        <button className="btn" onClick={quickNew}>새 터미널</button>
        <button className="btn" onClick={() => pickRef.current({})}>폴더 선택…</button>
      </div>
    </div>
  );
}

const components = { terminal: TerminalPanel, preview: PreviewPanel };

// 탭 더블클릭 → 그 자리에서 이름 변경 (Enter 저장, Esc 취소, 포커스 잃으면 저장)
function TerminalTab(props) {
  const bell = useUnread().has(props.api.id);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const done = useRef(false);
  const start = (e) => { e.stopPropagation(); done.current = false; setValue(props.api.title || ''); setEditing(true); };
  const finish = (save) => {
    if (done.current) return;
    done.current = true;
    setEditing(false);
    const name = value.trim().slice(0, 80);
    if (save && name && name !== props.api.title) {
      props.api.setTitle(name); // 바로 보이게, 서버 반영 후 목록 이벤트로 확정
      api.rename(props.params?.sessionId || props.api.id, name).catch(() => props.api.setTitle(sessionsRef.current.find((x) => x.id === props.api.id)?.name || name));
    }
  };
  const askClose = async () => {
    const name = props.api.title || '터미널';
    const choice = await askConfirm({
      title: `'${name}' 터미널을 닫으시겠습니까?`,
      body: '탭만 닫으면 터미널은 계속 실행되고 왼쪽 목록에서 다시 열 수 있습니다. 터미널 종료는 실행 중인 작업까지 모두 끝냅니다.',
      buttons: [
        { key: 'cancel', label: '취소' },
        { key: 'hide', label: '탭만 닫기' },
        { key: 'kill', label: '터미널 종료', kind: 'danger' },
      ],
      defaultKey: 'hide',
    });
    if (choice === 'hide') props.api.close();
    else if (choice === 'kill') api.remove(props.params?.sessionId || props.api.id).catch((e) => alert(`종료하지 못했습니다: ${e.message}`));
  };
  if (isPreview(props.api.id)) return <DockviewDefaultTab {...props} />; // 미리보기 탭: 이름 변경·종료 확인 없음
  // 탭을 누르면 그 터미널을 확인한 것으로 친다(닫기 버튼은 빼고)
  const onClick = (e) => { if (!e.target.closest?.('.dv-default-tab-action')) ack(props.api.id); };
  if (!editing) return <DockviewDefaultTab {...props} onClick={onClick} onDoubleClick={start} closeActionOverride={askClose} data-bell={bell || undefined} title={bell ? '확인할 내용이 있습니다 · 더블클릭: 이름 변경' : '더블클릭: 이름 변경'} />;
  return (
    <div className="dv-default-tab tab-rename" onMouseDown={(e) => e.stopPropagation()} onDragStart={(e) => e.preventDefault()}>
      <input
        autoFocus value={value} maxLength={80} draggable={false} spellCheck={false}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); }}
        onBlur={() => finish(true)}
      />
    </div>
  );
}

// 배경 이미지 레이어: 앱 전체(또는 도킹 영역)에 한 번만 그린다(탭마다 중복하지 않음).
// 이미지(불투명도·흐림) 위에 테마 배경색 덮개를 얹어 글자 가독성을 맞춘다.
const BG_SIZE = { cover: 'cover', contain: 'contain', width: '100% auto', tile: 'auto', center: 'auto' };
const MOBILE_MQ = '(max-width: 720px)';
function useMobile() {
  const [m, setM] = useState(() => window.matchMedia?.(MOBILE_MQ).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(MOBILE_MQ);
    if (!mq) return undefined;
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return m;
}
function Backdrop({ s }) {
  const t = themeOf(s);
  const blur = s.bgBlur;
  const fit = useMobile() ? s.bgFitMobile : s.bgFit;
  return (
    <div className="bg-layer" aria-hidden="true" style={{ background: t.background }}>
      <div
        className="bg-img"
        style={{
          backgroundImage: `url("${bgUrl(s)}")`, backgroundSize: BG_SIZE[fit] ?? 'cover', backgroundRepeat: fit === 'tile' ? 'repeat' : 'no-repeat',
          backgroundPosition: s.bgPosition, opacity: s.bgOpacity / 100,
          // 흐림 가장자리가 비치지 않도록 조금 크게
          ...(blur ? { filter: `blur(${blur}px)`, inset: `${-blur * 2}px` } : null),
        }}
      />
      <div className="bg-dim" style={{ background: withAlpha(t.background, s.bgDim) }} />
    </div>
  );
}

// 목록이 닫혀 있을 때 각 그룹 탭 바 왼쪽에 '목록 열기' 버튼 (터미널 내용을 가리지 않도록)
const sidebarStore = { open: true, set: () => {}, subs: new Set() };
function SidebarToggleHeader() {
  const [open, setOpen] = useState(sidebarStore.open);
  useEffect(() => { sidebarStore.subs.add(setOpen); return () => sidebarStore.subs.delete(setOpen); }, []);
  const bell = useUnread().size > 0;
  if (open) return null;
  return (
    <div className="group-actions prefix">
      <button title={bell ? '목록 열기 (확인할 터미널 있음)' : '목록 열기'} data-bell={bell || undefined} onClick={() => sidebarStore.set(true)}>
        <svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M6 2.5v11" /></svg>
      </button>
    </div>
  );
}

const signOut = () => releasePush().finally(logout);

export default function App() {
  const { sessions, activity, online, me } = useSessions();
  const [dock, setDock] = useState(null);
  const [activeId, setActiveId] = useState(null);
  const [openIds, setOpenIds] = useState([]);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 720);
  const [picker, setPicker] = useState(null); // 새 터미널 대화상자: { where, cwd } | null
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cliOpen, setCliOpen] = useState(false); // 터미널 CLI 다운로드 팝업
  const [paletteOpen, setPaletteOpen] = useState(false);
  paletteHost.open = (opts) => setPaletteOpen(opts?.edit ? opts : true); // { edit } = 명령 등록 양식으로 열기
  const activeIdRef = useRef(null);
  activeIdRef.current = activeId;
  const keys = useKeybar();
  const st = useSettings();
  const bgOn = bgActive(st);
  const ws = useWorkspace();
  const shownWs = useRef(null); // 도킹 영역에 지금 펼쳐 둔 workspace(null = 아직 복원 전이거나 바꾸는 중)
  const pendingOpen = useRef(null); // 다른 workspace 의 터미널을 열 때: 전환이 끝나면 열 세션 id
  const [ready, setReady] = useState(false); // 설정(workspace 목록)을 받은 뒤에 복원한다
  useEffect(() => { settingsReady.then(() => setReady(true)); }, []);
  sidebarStore.set = setSidebarOpen;
  useEffect(() => { sidebarStore.open = sidebarOpen; for (const f of sidebarStore.subs) f(sidebarOpen); }, [sidebarOpen]);
  sessionsRef.current = sessions || [];

  const syncOpen = useCallback((d) => {
    setOpenIds(d.panels.map((p) => p.id));
    setActiveId(d.activePanel?.id ?? null);
    // 패널의 보임 여부는 이 이벤트 뒤에 바뀔 수 있어 한 박자 뒤에 읽는다
    setTimeout(() => setVisibleTerminals(d.panels.filter((p) => !isPreview(p.id) && p.api.isVisible).map((p) => p.id)));
  }, []);

  const onReady = useCallback((e) => {
    const d = e.api;
    setDock(d);
    d.onDidLayoutChange(() => {
      if (shownWs.current !== null) localStorage.setItem(layoutKey(shownWs.current), JSON.stringify(d.toJSON()));
      syncOpen(d);
    });
    d.onDidActivePanelChange(() => syncOpen(d));
    // 사이드바 항목을 도킹 영역에 끌어다 놓기
    d.onUnhandledDragOver((ev) => {
      if (ev.nativeEvent instanceof DragEvent && ev.nativeEvent.dataTransfer?.types.includes(DRAG_MIME)) ev.accept();
    });
  }, [syncOpen]);

  // 사용자가 터미널을 골라 여는 길(목록·안내 막대·푸시 알림·밀기·팔레트)은 모두 여기를 지난다 → 그 터미널만 확인 처리.
  // 새로고침 때의 레이아웃 복원은 여기를 지나지 않는다
  const openSession = useCallback((id, where = {}) => {
    if (!dock) return;
    ack(id);
    const s = sessionsRef.current.find((x) => x.id === id);
    // 다른 workspace 의 터미널(알림·푸시로 엶)이면 그 workspace 로 바꾼 뒤 연다
    if (s && workspaceOf(s) !== shownWs.current) { pendingOpen.current = id; switchWorkspace(workspaceOf(s)); return; }
    const existing = dock.getPanel(id);
    if (existing && !where.direction && !where.group) { existing.api.setActive(); return; }
    if (existing) existing.api.close();
    let position;
    if (where.group && where.direction) position = { referenceGroup: where.group, direction: where.direction };
    else if (where.group) position = { referenceGroup: where.group, direction: 'within' };
    else if (dock.activeGroup) position = { referenceGroup: dock.activeGroup, direction: where.direction || 'within' };
    dock.addPanel({ id, component: 'terminal', title: s?.name || '터미널', params: { sessionId: id }, renderer: 'always', position });
  }, [dock]);

  const createSession = useCallback(async (where = {}) => {
    let s;
    try { s = await api.create({ cwd: where.cwd, name: where.name, workspace: currentWorkspace() }); }
    catch (e) { alert(`터미널을 만들지 못했습니다: ${e.message}`); return; }
    // 이벤트 소켓보다 먼저 도착할 수 있으므로 직접 반영
    sessionsRef.current = [...sessionsRef.current.filter((x) => x.id !== s.id), s];
    openSession(s.id, where);
  }, [openSession]);
  focusRef.current = createSession;

  // 웹 미리보기 열기: 같은 포트 패널이 있으면 그걸 보이고, 없으면 오른쪽에 분할(휴대폰은 탭으로).
  // 미리보기 출처 하나에 쿠키도 하나라서 브라우저당 대상은 하나 → 다른 포트 미리보기는 그 자리에서 바꾼다
  const openPreview = useCallback(({ target = 'auto', port, path = '/' }) => {
    if (!dock || !port) return;
    const id = `preview:${port}`;
    const existing = dock.getPanel(id);
    if (existing) { existing.api.setActive(); return; }
    const old = dock.panels.find((p) => isPreview(p.id));
    const mobile = window.innerWidth <= 720;
    let position = dock.activeGroup ? { referenceGroup: dock.activeGroup, direction: mobile ? 'within' : 'right' } : undefined;
    if (old) { position = { referenceGroup: old.group, direction: 'within' }; }
    dock.addPanel({ id, component: 'preview', title: `미리보기 :${port}`, params: { target, port, path }, renderer: 'always', position });
    old?.api.close();
  }, [dock]);
  previewHost.open = openPreview;
  const preview = usePreviewInfo();
  swipeHost.open = (id, focus) => {
    openSession(id);
    if (focus) requestAnimationFrame(() => terminals.get(id)?.focus());
  };
  // 휴대폰 뒤로 가기(가장자리 밀기·시스템 제스처·뒤로 버튼)는 페이지가 막을 수 없으므로(#8) 히스토리에 한 칸을 깔아 두고
  // popstate 가 오면 페이지를 떠나는 대신 이전 터미널로 바꾼다. 첫 터미널이면 다시 깔지 않아 한 번 더 뒤로 가면 나간다.
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: coarse)').matches) return undefined;
    const GUARD = 'webxterm-back';
    const arm = () => { if (history.state?.[GUARD] !== true) history.pushState({ ...history.state, [GUARD]: true }, ''); };
    const onPop = () => {
      if (!getSettings().swipeSwitch) return;
      const prev = activeIdRef.current && swipeHost.target(activeIdRef.current, -1);
      if (!prev) return;
      arm();
      swipeHost.open(prev.id, false);
    };
    // 사용자 조작 없이 넣은 항목은 브라우저가 건너뛸 수 있으므로(Chrome) 첫 터치 뒤에 깐다
    const onFirst = () => { if (getSettings().swipeSwitch) arm(); };
    window.addEventListener('popstate', onPop);
    window.addEventListener('pointerdown', onFirst, { capture: true });
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('pointerdown', onFirst, { capture: true });
    };
  }, []);
  pickRef.current = (where = {}) => setPicker({ where, cwd: where.group ? groupCwd(where.group) : undefined });

  // 단축키: Ctrl+Shift+P 명령 팔레트, Ctrl+Shift+F 활성 터미널에서 찾기 (터미널보다 먼저 가로챈다)
  useEffect(() => {
    const onKey = (e) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === 'p') { e.preventDefault(); e.stopPropagation(); setPaletteOpen(true); }
      else if (k === 'f') {
        const t = terminals.get(activeIdRef.current);
        if (!t) return;
        e.preventDefault(); e.stopPropagation(); t.openSearch();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const moveSession = (id, to) => {
    const s = sessionsRef.current.find((x) => x.id === id);
    if (!s || workspaceOf(s) === to) return;
    api.move(id, to).catch((e) => alert(`옮기지 못했습니다: ${e.message}`));
  };

  // 팔레트의 앱 동작과 터미널 목록
  const paletteActions = () => {
    const group = dock?.activeGroup;
    const active = terminals.get(activeId);
    const mobile = window.innerWidth <= 720;
    const done = (f) => () => { setPaletteOpen(false); f(); };
    const list = [];
    if (active) list.push({ id: 'find', label: '터미널 출력에서 찾기', keys: 'Ctrl+Shift+F', keywords: 'search find 검색 스크롤백', run: done(() => active.openSearch()) });
    list.push(
      { id: 'new', label: '새 터미널', keywords: 'new terminal', run: done(() => { quickNew(); if (mobile) setSidebarOpen(false); }) },
      { id: 'new-at', label: '폴더 골라 새 터미널…', keywords: 'folder cwd', run: done(() => setPicker({ where: {} })) },
    );
    if (group) {
      list.push(
        { id: 'split-r', label: '오른쪽으로 분할', keywords: 'split right', run: done(() => focusRef.current({ group, direction: 'right', cwd: groupCwd(group) })) },
        { id: 'split-b', label: '아래로 분할', keywords: 'split down below', run: done(() => focusRef.current({ group, direction: 'below', cwd: groupCwd(group) })) },
      );
    }
    list.push(
      { id: 'sidebar', label: sidebarOpen ? '목록 닫기' : '목록 열기', keywords: 'sidebar list', run: done(() => setSidebarOpen(!sidebarOpen)) },
      { id: 'keys', label: keys ? '화면 키 숨기기' : '화면 키 보이기', keywords: 'keybar keyboard', run: done(toggleKeybar) },
      { id: 'settings', label: '설정', keywords: 'settings preferences', run: done(() => setSettingsOpen(true)) },
      { id: 'cli', label: '터미널 CLI 다운로드', keywords: 'cli download install 설치 다운로드 webxterm attach', run: done(() => setCliOpen(true)) },
    );
    if (install.prompt && !standalone()) {
      list.push({ id: 'install', label: '앱으로 설치 (홈 화면)', keywords: 'install pwa app home 설치', run: done(() => {
        const p = install.prompt;
        install.prompt = null; // 한 번만 띄울 수 있다
        p.prompt().catch(() => {});
      }) });
    }
    if (preview.enabled) {
      for (const p of preview.ports || []) {
        list.push({ id: `pv-${p.port}`, label: `미리보기 열기: localhost:${p.port}`, hint: '내 터미널에서 실행 중인 개발 서버', keywords: 'preview 미리보기 web port 웹', run: done(() => openPreview(p)) });
      }
    }
    const activeSession = sessionsRef.current.find((s) => s.id === activeId);
    for (const w of allWorkspaces()) {
      if (w.id === ws) continue;
      list.push({ id: `ws-${w.id}`, label: `workspace 전환: ${w.name}`, keywords: 'workspace switch 워크스페이스 전환', run: done(() => switchWorkspace(w.id)) });
      if (activeSession) list.push({ id: `mv-${w.id}`, label: `이 터미널을 workspace로 옮기기: ${w.name}`, hint: activeSession.name, keywords: 'workspace move 워크스페이스 이동', run: done(() => moveSession(activeId, w.id)) });
    }
    for (const s of sessionsRef.current) {
      if (s.id === activeId || workspaceOf(s) !== ws) continue;
      list.push({ id: `open-${s.id}`, label: `터미널로 이동: ${s.name}`, hint: s.cwd, keywords: 'open switch terminal', run: done(() => openSession(s.id)) });
    }
    return list;
  };

  // 모바일: 화면 키보드가 올라오면 보이는 영역(visualViewport)에 맞춰 앱 높이를 줄인다 → 터미널 refit
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    // --vvt: 키보드가 올라오며 보이는 영역이 아래로 밀린 만큼(offsetTop). 대화상자 배경을 보이는 영역에 붙인다
    const apply = () => {
      const root = document.documentElement.style;
      root.setProperty('--vvh', `${Math.round(vv.height)}px`);
      if (window.scrollY) window.scrollTo(0, 0);
      root.setProperty('--vvt', `${Math.max(0, Math.round(vv.offsetTop))}px`);
    };
    apply();
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    return () => { vv.removeEventListener('resize', apply); vv.removeEventListener('scroll', apply); };
  }, []);

  // workspace 의 탭 배치 펼치기: 처음 복원(세션 목록·설정을 받은 뒤)과 workspace 전환이 같은 길을 쓴다
  useEffect(() => {
    if (!dock || !sessions || !ready || shownWs.current === ws) return;
    const first = shownWs.current === null;
    if (!first && isKnown(shownWs.current)) localStorage.setItem(layoutKey(shownWs.current), JSON.stringify(dock.toJSON()));
    shownWs.current = null; // 바꾸는 동안의 중간 배치는 저장하지 않는다
    const ids = new Set(sessions.filter((s) => workspaceOf(s) === ws).map((s) => s.id));
    try {
      const saved = JSON.parse(localStorage.getItem(layoutKey(ws)) || 'null');
      if (saved) {
        dock.fromJSON(saved);
        for (const p of [...dock.panels]) if (!ids.has(p.id) && !isPreview(p.id)) p.api.close();
        for (const p of dock.panels.filter((x) => isPreview(x.id)).slice(1)) p.api.close(); // 미리보기는 하나만
      } else if (!first) dock.clear();
    } catch { dock.clear(); }
    shownWs.current = ws;
    syncOpen(dock);
    const next = pendingOpen.current;
    pendingOpen.current = null;
    if (next) openSession(next);
    if (!first) {
      // PC: 전환하면 바로 입력할 수 있게(터치 기기는 키보드가 올라오므로 하지 않는다)
      if (!isTouch) setTimeout(() => terminals.get(dock.activePanel?.id)?.focus(), 50);
      return;
    }
    // 알림을 눌러 들어왔으면 그 터미널을 연다
    const open = (id) => { if (sessionsRef.current.some((s) => s.id === id)) openSession(id); };
    setOpener(open);
    const wanted = takeOpenRequest();
    if (wanted) open(wanted);
  }, [dock, sessions, ready, ws, syncOpen, openSession]);

  // 다른 기기에서 만든 workspace 의 터미널이 나타나면 workspace 목록을 다시 받는다(id 마다 한 번)
  const askedWs = useRef(new Set());
  useEffect(() => {
    if (!ready) return;
    const unknown = (sessions || []).map((s) => s.workspace).filter((id) => !isKnown(id) && !askedWs.current.has(id));
    if (!unknown.length) return;
    for (const id of unknown) askedWs.current.add(id);
    reloadSettings();
  }, [sessions, ready]);

  useEffect(() => { if (sessions) setUnread(sessions.filter((s) => s.bellAt).map((s) => s.id)); }, [sessions]);

  // 이름 변경 반영 / 사라졌거나 다른 workspace 로 옮긴 세션 패널 닫기
  useEffect(() => {
    if (!dock || !sessions || shownWs.current !== ws) return;
    const byId = new Map(sessions.map((s) => [s.id, s]));
    for (const p of [...dock.panels]) {
      if (isPreview(p.id)) continue;
      const s = byId.get(p.id);
      if (!s || workspaceOf(s) !== ws) p.api.close();
      else if (p.title !== s.name) p.api.setTitle(s.name);
    }
  }, [dock, sessions, ws, st.workspaces]);

  const onDidDrop = useCallback((e) => {
    const id = e.nativeEvent instanceof DragEvent ? e.nativeEvent.dataTransfer?.getData(DRAG_MIME) : null;
    if (!id) return;
    openSession(id, { group: e.group, direction: e.group ? dropDirection[e.position] : undefined });
  }, [openSession]);

  return (
    <div className={`app ${sidebarOpen ? '' : 'sidebar-closed'} ${keys ? 'keys-on' : ''} ${bgOn ? `bg-on bg-${st.bgScope}` : ''}`}>
      {bgOn && st.bgScope === 'app' && <Backdrop s={st} />}
      <Sidebar
        sessions={sessions}
        workspace={ws}
        onMove={moveSession}
        activity={activity}
        online={online}
        user={me?.authEnabled ? me.user : null}
        onLogout={signOut}
        activeId={activeId}
        openIds={openIds}
        dragMime={DRAG_MIME}
        onOpen={(id) => { openSession(id); if (window.innerWidth <= 720) setSidebarOpen(false); }}
        onCreate={() => { quickNew(); if (window.innerWidth <= 720) setSidebarOpen(false); }}
        onSettings={() => setSettingsOpen(true)}
        onDownload={() => setCliOpen(true)}
        onCreateAt={() => setPicker({ where: {} })}
        onRename={(id, name) => api.rename(id, name)}
        onKill={async (id) => {
          const name = sessionsRef.current.find((x) => x.id === id)?.name || '터미널';
          const ok = await askConfirm({
            title: `'${name}' 터미널을 정말 종료하시겠습니까?`,
            body: '실행 중인 작업이 모두 끝나고 되돌릴 수 없습니다.',
            buttons: [{ key: 'cancel', label: '취소' }, { key: 'kill', label: '종료', kind: 'danger' }],
            defaultKey: 'cancel',
          });
          if (ok === 'kill') api.remove(id).catch((e) => alert(`종료하지 못했습니다: ${e.message}`));
        }}
        onClose={() => setSidebarOpen(false)}
        preview={preview}
        onOpenPreview={(p) => { openPreview(p); if (window.innerWidth <= 720) setSidebarOpen(false); }}
      />
      {sidebarOpen && <div className="sb-backdrop" onClick={() => setSidebarOpen(false)} />}
      <main className="main">
        {bgOn && st.bgScope === 'terminal' && <Backdrop s={st} />}
        {!sidebarOpen && openIds.length === 0 && (
          <button className="sidebar-toggle" title="목록 열기" onClick={() => setSidebarOpen(true)}>
            <svg viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M6 2.5v11" /></svg>
          </button>
        )}
        <DockviewReact
          defaultTabComponent={TerminalTab}
          className="dock"
          theme={themeDark}
          components={components}
          rightHeaderActionsComponent={GroupActions}
          prefixHeaderActionsComponent={SidebarToggleHeader}
          watermarkComponent={Watermark}
          onReady={onReady}
          onDidDrop={onDidDrop}
        />
      </main>
      {settingsOpen && <SettingsDialog me={me} onClose={() => setSettingsOpen(false)} onLogout={signOut} />}
      {cliOpen && <CliDialog onClose={() => setCliOpen(false)} />}
      {picker && (
        <NewSessionDialog
          initialCwd={picker.cwd}
          onCancel={() => setPicker(null)}
          onCreate={async ({ cwd, name }) => {
            rememberCwd(cwd);
            setPicker(null);
            if (window.innerWidth <= 720) setSidebarOpen(false);
            await createSession({ ...picker.where, cwd, name });
          }}
        />
      )}
      {paletteOpen && (
        <CommandPalette actions={paletteActions()} terminal={terminals.get(activeId) || null} onClose={() => setPaletteOpen(false)} initialEdit={paletteOpen.edit} />
      )}
      <NoticeBar onOpen={openSession} />
      <ConfirmHost />
    </div>
  );
}

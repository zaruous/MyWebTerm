// workspace: 터미널 목록·탭 배치·등록한 명령을 통째로 나누는 단위.
// - 목록(workspaces)과 명령의 소속(commands[].ws)은 서버 설정에 있어 PC·휴대폰이 함께 쓴다
// - 터미널의 소속은 서버 세션(session.workspace)에 있다
// - 지금 보는 workspace 와 탭 배치는 이 기기(localStorage)에만 둔다
// 기본 workspace 의 id 는 ''. 지워졌거나 모르는 id 는 기본으로 본다(터미널·명령이 어디에도 안 보이는 일이 없게)
import { useSyncExternalStore } from 'react';
import { getSettings, updateSettings, subscribeSettings } from './settings.js';

const KEY = 'webxterm.workspace.v1';
export const ALL = '*'; // 명령만: 모든 workspace 에서 보임
export const MAX_WORKSPACES = 20;

let chosen = '';
try { chosen = localStorage.getItem(KEY) || ''; } catch {}
const subs = new Set();
const subscribe = (f) => { subs.add(f); const off = subscribeSettings(f); return () => { subs.delete(f); off(); }; };

const resolve = (id) => (getSettings().workspaces.some((w) => w.id === id) ? id : '');

export const currentWorkspace = () => resolve(chosen);
export const useWorkspace = () => useSyncExternalStore(subscribe, currentWorkspace);
export function switchWorkspace(id) {
  chosen = id;
  try { localStorage.setItem(KEY, id); } catch {}
  for (const f of subs) f();
}

export const allWorkspaces = (st = getSettings()) => [{ id: '', name: '기본' }, ...st.workspaces];
export const workspaceName = (id) => allWorkspaces().find((w) => w.id === id)?.name || '기본';
export const workspaceOf = (session) => resolve(session?.workspace || '');
export const isKnown = (id) => !id || resolve(id) === id;
export const commandWorkspace = (c) => (c.ws === ALL ? ALL : resolve(c.ws || ''));
export const commandIn = (c, ws) => { const w = commandWorkspace(c); return w === ALL || w === ws; };

export function addWorkspace(name) {
  const { workspaces } = getSettings();
  if (workspaces.length >= MAX_WORKSPACES) return null;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join('');
  updateSettings({ workspaces: [...workspaces, { id, name }] });
  return id;
}
export const renameWorkspace = (id, name) => updateSettings({ workspaces: getSettings().workspaces.map((w) => (w.id === id ? { ...w, name } : w)) });
// 터미널은 끝내지 않는다: 터미널과 명령은 기본 workspace 로 돌아간다
export function removeWorkspace(id) {
  const { workspaces, commands } = getSettings();
  updateSettings({
    workspaces: workspaces.filter((w) => w.id !== id),
    commands: commands.map((c) => (c.ws === id ? { ...c, ws: '' } : c)),
  });
}

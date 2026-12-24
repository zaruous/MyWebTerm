import { useEffect, useRef, useState } from 'react';
import {
  useSettings, useSaveStatus, updateSettings, resetSettings, FONT_PRESETS, THEMES,
  bgUrl, uploadBackground, removeBackground, BG_READABLE, isTouch, fontSizeMobileOf, fontMobileRange, deviceTimeZone,
} from './settings.js';
import { clearKeybarOverride, keybarOverridden, useKeybar } from './KeyBar.jsx';
import { usePush, enablePush, disablePush, testPush, beep } from './notify.js';
import { api } from './api.js';

/* global __APP_VERSION__, __BUILD_TIME__ */

// 버튼 묶음(하나 고르기)
function Seg({ value, options, onChange }) {
  return (
    <div className="seg" role="radiogroup">
      {options.map(([v, label]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>{label}</button>
      ))}
    </div>
  );
}

function Toggle({ checked, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`toggle ${checked ? 'on' : ''}`} onClick={() => onChange(!checked)}>
      <span />
    </button>
  );
}

function Row({ label, hint, children, wide, disabled }) {
  return (
    <div className={`set-row ${wide ? 'wide' : ''} ${disabled ? 'disabled' : ''}`}>
      <div className="set-label">
        <div>{label}</div>
        {hint && <div className="set-hint">{hint}</div>}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  );
}

// 숫자 입력: 입력 중에는 자유롭게, 포커스를 잃거나 Enter 일 때 범위로 맞춰 저장
function NumberInput({ value, min, max, step = 1, onCommit }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const n = Number(text);
    const v = Number.isFinite(n) && text.trim() !== '' ? Math.max(min, Math.min(max, Math.round(n / step) * step)) : value;
    setText(String(v));
    if (v !== value) onCommit(v);
  };
  return (
    <input
      className="dlg-input num" type="number" inputMode="numeric" min={min} max={max} step={step} value={text}
      onChange={(e) => setText(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
    />
  );
}

// 슬라이더 한 줄
function Slider({ label, hint, value, min, max, step = 1, unit = '', onChange, disabled }) {
  return (
    <Row label={label} hint={hint} disabled={disabled}>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label} />
      <span className="set-val">{value}{unit}</span>
    </Row>
  );
}

const MAX_BG = 8 * 1024 * 1024;
const BG_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// 배경 이미지: 올리기(파일 선택·끌어다 놓기)/바꾸기/제거 + 표시 방법
const BG_FITS = [['cover', '채우기'], ['contain', '맞추기'], ['width', '너비'], ['tile', '바둑판'], ['center', '가운데']];
function BackgroundSection({ s, set }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [over, setOver] = useState(false);
  const has = s.bgVersion > 0;
  const off = !has || !s.bgEnabled;

  const upload = async (file) => {
    if (!file) return;
    setErr('');
    if (file.type && !BG_TYPES.includes(file.type)) { setErr('PNG·JPEG·WebP·GIF 이미지만 쓸 수 있습니다'); return; }
    if (file.size > MAX_BG) { setErr('이미지는 8MB 까지 올릴 수 있습니다'); return; }
    setBusy(true);
    try { await uploadBackground(file); } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  const remove = async () => {
    setBusy(true); setErr('');
    try { await removeBackground(); } catch (e) { setErr(e.message); }
    setBusy(false);
  };

  return (
    <section>
      <div
        className={`bg-drop ${over ? 'over' : ''}`}
        onDragOver={(e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); setOver(true); } }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); upload(e.dataTransfer.files?.[0]); }}
      >
        <div className="bg-thumb" style={has ? { backgroundImage: `url("${bgUrl(s)}")` } : undefined}>{has ? '' : '이미지 없음'}</div>
        <div className="bg-drop-side">
          <div className="bg-drop-btns">
            <button className="btn" disabled={busy} onClick={() => fileRef.current?.click()}>{busy ? '올리는 중…' : has ? '바꾸기' : '이미지 올리기'}</button>
            {has && <button className="btn" disabled={busy} onClick={remove}>제거</button>}
          </div>
          <div className="set-hint">PNG·JPEG·WebP·GIF, 8MB 까지. 여기에 끌어다 놓아도 됩니다.</div>
          {err && <div className="bg-err">{err}</div>}
        </div>
        <input
          ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden
          onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }}
        />
      </div>
      <Row label="배경 사용" disabled={!has}>
        <Toggle label="배경 사용" checked={has && s.bgEnabled} onChange={(v) => set({ bgEnabled: v, ...(v && s.termOpacity === 100 ? { termOpacity: 70 } : null) })} />
      </Row>
      <Slider label="이미지 불투명도" value={s.bgOpacity} min={0} max={100} unit="%" onChange={(v) => set({ bgOpacity: v })} disabled={off} />
      <Slider label="덮개" hint="이미지 위를 테마 배경색으로 덮어 글자를 잘 보이게" value={s.bgDim} min={0} max={80} unit="%" onChange={(v) => set({ bgDim: v })} disabled={off} />
      <Slider label="흐림" value={s.bgBlur} min={0} max={20} unit="px" onChange={(v) => set({ bgBlur: v })} disabled={off} />
      <Slider label="터미널 배경 불투명도" hint="낮을수록 이미지가 잘 보입니다" value={s.termOpacity} min={0} max={100} unit="%" onChange={(v) => set({ termOpacity: v })} disabled={off} />
      <Row label="맞춤" disabled={off}>
        <Seg value={s.bgFit} onChange={(v) => set({ bgFit: v })} options={BG_FITS} />
      </Row>
      <Row label="모바일 맞춤" hint="폭 720px 이하" disabled={off}>
        <Seg value={s.bgFitMobile} onChange={(v) => set({ bgFitMobile: v })} options={BG_FITS} />
      </Row>
      <Row label="위치" disabled={off}>
        <select className="dlg-input" value={s.bgPosition} onChange={(e) => set({ bgPosition: e.target.value })} aria-label="배경 위치">
          {[['center', '가운데'], ['top', '위'], ['bottom', '아래'], ['left', '왼쪽'], ['right', '오른쪽']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </Row>
      <Row label="적용 범위" disabled={off}>
        <Seg value={s.bgScope} onChange={(v) => set({ bgScope: v })} options={[['terminal', '터미널 영역'], ['app', '전체']]} />
      </Row>
      <Row label="" disabled={off}>
        <button className="btn" onClick={() => set(BG_READABLE)}>가독성 추천값</button>
      </Row>
    </section>
  );
}

// 이 기기의 푸시 상태별 안내
const PUSH_HINT = {
  loading: '확인하는 중…',
  unsupported: '이 브라우저나 접속 주소에서는 쓸 수 없습니다(https 필요)',
  install: '아이폰은 Safari 공유 > 홈 화면에 추가한 앱에서 켤 수 있습니다',
  denied: '브라우저에서 알림이 차단되어 있습니다. 주소창의 사이트 설정에서 알림을 허용하세요',
  off: '화면이 꺼져 있거나 앱을 닫아도 알림을 받습니다',
  on: '화면이 꺼져 있거나 앱을 닫아도 알림을 받습니다',
};
function NotifySection({ s, set }) {
  const p = usePush();
  const can = p.state === 'on' || p.state === 'off';
  // 집중 시간은 서버가 저장된 시간대로 계산한다. 값을 고칠 때마다 이 기기의 시간대를 함께 넣는다
  const tz = deviceTimeZone();
  const setQuiet = (patch) => set({ ...patch, ...(tz ? { timeZone: tz } : null) });
  const time = (v, key) => { if (/^\d\d:\d\d$/.test(v)) setQuiet({ [key]: v }); };
  const zone = s.timeZone || '서버 시간대';
  const quietHint = `이 시간에는 푸시·소리·안내 막대 없이 초록 표시만 남깁니다${s.quietStart === s.quietEnd ? ' · 시작과 끝이 같으면 하루 종일' : s.quietStart > s.quietEnd ? ' · 다음 날까지' : ''}`
    + (s.quietEnabled ? ` · 기준 ${zone}` : '');
  return (
    <section>
      <Row label="작업 완료 알림" hint="터미널이 벨을 울리면(작업 끝, 확인 대기) 그 터미널을 초록으로 표시합니다. 탭이나 터미널을 누르거나 입력하면 지워집니다. 보고 있는 터미널은 표시만 합니다. 예: npm run build; printf '\a'">
        <Toggle label="작업 완료 알림" checked={s.notifyBell} onChange={(v) => set({ notifyBell: v })} />
      </Row>
      <Row label="이 기기에서 푸시 받기" hint={PUSH_HINT[p.state]} disabled={!can || !s.notifyBell}>
        {p.state === 'on' && <button className="btn" disabled={p.busy} onClick={testPush}>시험</button>}
        <Toggle label="이 기기에서 푸시 받기" checked={p.state === 'on'} onChange={(v) => { if (can && !p.busy) (v ? enablePush : disablePush)(); }} />
      </Row>
      {p.error && <div className="bg-err">{p.error}</div>}
      <Row label="집중 시간" hint={quietHint} disabled={!s.notifyBell}>
        <input className="dlg-input time" type="time" aria-label="집중 시간 시작" value={s.quietStart} disabled={!s.quietEnabled} onChange={(e) => time(e.target.value, 'quietStart')} />
        <span className="quiet-sep">~</span>
        <input className="dlg-input time" type="time" aria-label="집중 시간 끝" value={s.quietEnd} disabled={!s.quietEnabled} onChange={(e) => time(e.target.value, 'quietEnd')} />
        <Toggle label="집중 시간" checked={s.quietEnabled} onChange={(v) => setQuiet({ quietEnabled: v })} />
      </Row>
      {s.quietEnabled && tz && s.timeZone && s.timeZone !== tz && (
        <Row label="" hint={`이 기기의 시간대는 ${tz} 입니다`}>
          <button className="btn" onClick={() => set({ timeZone: tz })}>이 기기 시간대로</button>
        </Row>
      )}
      <Row label="알림 소리" hint="화면이 열려 있을 때(안내 막대와 함께)" disabled={!s.notifyBell}>
        <Toggle label="알림 소리" checked={s.notifySound} onChange={(v) => { if (v) beep(); set({ notifySound: v }); }} />
      </Row>
    </section>
  );
}

// 설정 탭. 마지막에 본 탭은 창을 다시 열어도 유지한다(새로고침하면 처음으로)
const TABS = [['look', '화면'], ['bg', '배경'], ['term', '터미널'], ['input', '입력'], ['notify', '알림'], ['account', '계정']];
let lastTab = 'look';

function Tabs({ tab, onChange }) {
  const ref = useRef(null);
  // 좁은 화면에서 탭 줄이 넘치면 고른 탭이 보이게 옮긴다
  useEffect(() => { ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [tab]);
  const onKeyDown = (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return; // 브라우저 단축키(Alt+← 등)는 건드리지 않는다
    const i = TABS.findIndex(([id]) => id === tab);
    const n = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (n === undefined) return;
    e.preventDefault();
    const next = TABS[(n + TABS.length) % TABS.length][0];
    onChange(next);
    requestAnimationFrame(() => ref.current?.querySelector(`#set-tab-${next}`)?.focus());
  };
  return (
    <div className="set-tabs" role="tablist" aria-label="설정 분류" ref={ref} onKeyDown={onKeyDown}>
      {TABS.map(([id, label]) => (
        <button key={id} id={`set-tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls="set-panel" tabIndex={tab === id ? 0 : -1} className={tab === id ? 'on' : ''} onClick={() => onChange(id)}>{label}</button>
      ))}
    </div>
  );
}

const fmtTime = (t) => new Date(t).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });

export default function SettingsDialog({ me, onClose, onLogout }) {
  const s = useSettings();
  const saveStatus = useSaveStatus();
  const keysOn = useKeybar(); // 덮어쓰기 여부 표시를 위해 구독
  const set = (patch) => updateSettings(patch);
  const [tab, setTabState] = useState(lastTab);
  const bodyRef = useRef(null);
  const setTab = (id) => { lastTab = id; setTabState(id); if (bodyRef.current) bodyRef.current.scrollTop = 0; };

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const user = me?.authEnabled ? me.user : null;

  return (
    <div className="dlg-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dlg settings" role="dialog" aria-label="설정">
        <div className="dlg-head">
          <span>설정</span>
          <span className="save-status">
            {saveStatus === 'saving' && '저장 중…'}
            {saveStatus === 'saved' && '저장됨'}
            {saveStatus === 'error' && <span className="err">저장 실패 · 다음 변경 때 다시 시도</span>}
          </span>
          <button className="icon-btn" title="닫기" onClick={onClose}>×</button>
        </div>

        <Tabs tab={tab} onChange={setTab} />

        {/* 탭을 바꿔도 구역은 그대로 둔다(숨기기만): 올리는 중·오류 표시, 입력 중인 값이 사라지지 않게 */}
        <div className="set-body" id="set-panel" role="tabpanel" aria-labelledby={`set-tab-${tab}`} ref={bodyRef}>
          <div hidden={tab !== 'look'}>
          <section>
            <Row label={isTouch ? '글꼴 크기 (PC)' : '글꼴 크기'}>
              <input type="range" min={10} max={24} step={1} value={s.fontSize} onChange={(e) => set({ fontSize: Number(e.target.value) })} aria-label="글꼴 크기" />
              <span className="set-val">{s.fontSize}px</span>
            </Row>
            <Row label="글꼴 크기 (휴대폰·태블릿)">
              <input type="range" min={fontMobileRange(s)[0]} max={fontMobileRange(s)[1]} step={1} value={fontSizeMobileOf(s)} onChange={(e) => set({ fontSizeMobile: Number(e.target.value) })} aria-label="글꼴 크기 (휴대폰·태블릿)" />
              <span className="set-val">{fontSizeMobileOf(s)}px{s.fontSizeMobile ? '' : ' (PC와 같음)'}</span>
            </Row>
            <Row label="휴대폰 글꼴 최소 (핀치)">
              <input type="range" min={6} max={20} step={1} value={s.fontMobileMin} onChange={(e) => set({ fontMobileMin: Number(e.target.value) })} aria-label="휴대폰 글꼴 최소" />
              <span className="set-val">{s.fontMobileMin}px</span>
            </Row>
            <Row label="휴대폰 글꼴 최대 (핀치)">
              <input type="range" min={12} max={40} step={1} value={s.fontMobileMax} onChange={(e) => set({ fontMobileMax: Number(e.target.value) })} aria-label="휴대폰 글꼴 최대" />
              <span className="set-val">{s.fontMobileMax}px</span>
            </Row>
            <Row label="글꼴" wide>
              <select className="dlg-input" value={s.font} onChange={(e) => set({ font: e.target.value })} aria-label="글꼴">
                {FONT_PRESETS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
              </select>
              {s.font === 'custom' && (
                <input
                  className="dlg-input mono" value={s.fontCustom} maxLength={100} placeholder="예: Fira Code, D2Coding"
                  spellCheck={false} autoCapitalize="off" autoCorrect="off" aria-label="글꼴 이름"
                  onChange={(e) => set({ fontCustom: e.target.value.replace(/[^\p{L}\p{N} _.,'"-]/gu, '') })}
                />
              )}
            </Row>
            <Row label="줄 간격">
              <input type="range" min={1} max={1.6} step={0.05} value={s.lineHeight} onChange={(e) => set({ lineHeight: Number(Number(e.target.value).toFixed(2)) })} aria-label="줄 간격" />
              <span className="set-val">{s.lineHeight.toFixed(2)}</span>
            </Row>
            <Row label="커서 모양">
              <Seg value={s.cursorStyle} onChange={(v) => set({ cursorStyle: v })} options={[['block', '블록'], ['bar', '막대'], ['underline', '밑줄']]} />
            </Row>
            <Row label="커서 깜빡임">
              <Toggle label="커서 깜빡임" checked={s.cursorBlink} onChange={(v) => set({ cursorBlink: v })} />
            </Row>
            <Row label="색 테마" wide>
              <div className="theme-pick">
                {Object.entries(THEMES).map(([id, t]) => (
                  <button key={id} type="button" className={`theme-card ${s.theme === id ? 'on' : ''}`} onClick={() => set({ theme: id })} aria-pressed={s.theme === id}>
                    <span className="theme-swatch" style={{ background: t.colors.background, color: t.colors.foreground }}>
                      <span style={{ color: t.colors.green }}>$</span> ls<span className="sw-cur" style={{ background: t.colors.cursor }} />
                      <span className="sw-dots">
                        {['red', 'green', 'yellow', 'blue', 'magenta'].map((c) => <i key={c} style={{ background: t.colors[c] }} />)}
                      </span>
                    </span>
                    <span className="theme-name">{t.label}</span>
                  </button>
                ))}
              </div>
            </Row>
          </section>
          </div>

          <div hidden={tab !== 'bg'}><BackgroundSection s={s} set={set} /></div>

          <div hidden={tab !== 'term'}>
          <section>
            <h3>새 터미널</h3>
            <Row label="기본 작업 폴더" hint="'새 터미널' 버튼에 쓰입니다. 비우면 홈 폴더, 없는 폴더도 홈 폴더" wide>
              <input
                className="dlg-input mono" value={s.defaultCwd} maxLength={1024} placeholder="홈 폴더 (~)"
                spellCheck={false} autoCapitalize="off" autoCorrect="off" aria-label="기본 작업 폴더"
                onChange={(e) => set({ defaultCwd: e.target.value })}
              />
            </Row>
            <Row label="새 터미널을 열 위치">
              <Seg value={s.newTerminalWhere} onChange={(v) => set({ newTerminalWhere: v })} options={[['tab', '현재 그룹 탭'], ['split', '오른쪽 분할']]} />
            </Row>
            <Row label="최대 터미널 수" hint="동시에 열어 둘 수 있는 터미널 개수 (1–30)">
              <NumberInput value={s.maxTerminals} min={1} max={30} onCommit={(v) => set({ maxTerminals: v })} />
            </Row>
          </section>

          <section>
            <h3>스크롤백</h3>
            <Row label="처음 불러올 줄 수" hint="터미널을 열 때 가져오는 이전 출력 (100–2000)">
              <NumberInput value={s.initialLines} min={100} max={2000} step={10} onCommit={(v) => set({ initialLines: v })} />
            </Row>
            <Row label="위로 스크롤 시 더 불러올 줄 수" hint="맨 위에서 더 올릴 때 한 번에 가져오는 양 (200–5000)">
              <NumberInput value={s.pageLines} min={200} max={5000} step={10} onCommit={(v) => set({ pageLines: v })} />
            </Row>
          </section>

          <section>
            <h3>성능</h3>
            <Row label="GPU 가속 (WebGL)" hint="출력이 많을 때 더 빠르게 그립니다. 지원하지 않거나 터미널이 많아 GPU가 모자라면 자동으로 기본 방식">
              <Toggle label="GPU 가속" checked={s.gpu} onChange={(v) => set({ gpu: v })} />
            </Row>
          </section>
          </div>

          <div hidden={tab !== 'input'}>
          <section>
            <Row label="모바일 키 바" hint={keybarOverridden() ? `이 기기에서 직접 ${keysOn ? '켬' : '끔'} — 설정을 고르면 설정을 따릅니다` : 'Esc·Tab·Ctrl·방향키 막대. 자동 = 터치 기기에서만'}>
              <Seg value={s.keybar} onChange={(v) => { clearKeybarOverride(); set({ keybar: v }); }} options={[['auto', '자동'], ['always', '항상'], ['hidden', '숨김']]} />
            </Row>
            <Row label="밀어서 터미널 바꾸기" hint="터치 기기: 터미널 화면을 좌우로 밀면 목록 순서대로 이전·다음 터미널로">
              <Toggle label="밀어서 터미널 바꾸기" checked={s.swipeSwitch} onChange={(v) => set({ swipeSwitch: v })} />
            </Row>
            <Row label="여러 줄 붙여넣기 확인" hint="줄바꿈이 든 텍스트를 붙여넣으면 보내기 전에 묻습니다">
              <Toggle label="여러 줄 붙여넣기 확인" checked={s.pasteConfirm} onChange={(v) => set({ pasteConfirm: v })} />
            </Row>
          </section>
          </div>

          <div hidden={tab !== 'notify'}><NotifySection s={s} set={set} /></div>

          <div hidden={tab !== 'account'}>
          <CliSection />

          <section>
            <h3>계정</h3>
            {user ? (
              <>
                <Row label="사용자">
                  <span className="set-text">{user.name && user.name !== user.username ? `${user.name} (${user.username})` : user.username}</span>
                </Row>
                {me.expiresAt && (
                  <Row label="로그인 만료">
                    <span className="set-text">{fmtTime(me.expiresAt)}</span>
                  </Row>
                )}
                <Row label="">
                  <button className="btn" onClick={onLogout}>로그아웃</button>
                </Row>
              </>
            ) : (
              <Row label="인증"><span className="set-text">로컬 모드(인증 없음)</span></Row>
            )}
          </section>

          <section>
            <h3>정보</h3>
            <Row label="버전"><span className="set-text">webxterm {__APP_VERSION__}</span></Row>
            <Row label="빌드"><span className="set-text">{fmtTime(__BUILD_TIME__)}</span></Row>
            <Row label="">
              <ConfirmButton label="기본값으로 되돌리기" confirmLabel="한 번 더 누르면 되돌립니다" onConfirm={resetSettings} />
            </Row>
          </section>
          </div>
        </div>
      </div>
    </div>
  );
}

// 터미널 CLI: 로그인한 기기 목록(취소). 설치 안내는 다운로드 팝업(CliDialog)
function CliSection() {
  const [list, setList] = useState(null);
  const [err, setErr] = useState('');
  const load = () => api.cliTokens().then((d) => { setList(d.tokens || []); setErr(''); }, (e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  return (
    <section>
      <h3>터미널 CLI</h3>
      <Row label="로그인한 기기" hint="webxterm 명령으로 로그인한 다른 PC. 모르는 기기는 취소하세요. 설치는 왼쪽 아래 다운로드 버튼">
        <span className="set-text">{list ? `${list.length}대` : ''}</span>
      </Row>
      {err && <Row label="기기"><span className="set-text err">{err}</span></Row>}
      {list?.map((t) => (
        <Row key={t.id} label={t.name} hint={`${t.platform} · 마지막 사용 ${fmtTime(t.lastUsedAt)} · 만료 ${fmtTime(t.expiresAt)}`}>
          <ConfirmButton label="취소" confirmLabel="한 번 더 누르면 취소" onConfirm={() => api.revokeCliToken(t.id).then(load, (e) => setErr(e.message))} />
        </Row>
      ))}
    </section>
  );
}

// 두 번 눌러야 실행하는 버튼(창 대화상자 대신 버튼 문구로 확인, 3초 지나면 원래대로)
function ConfirmButton({ label, confirmLabel, onConfirm }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 3000); return () => clearTimeout(t); }, [armed]);
  return (
    <button className={`btn ${armed ? 'danger' : ''}`} onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}>
      {armed ? confirmLabel : label}
    </button>
  );
}

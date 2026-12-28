// 原生壳 JS 回归自测（pre-commit 必跑）：native-bridge.js + native-alarm.js（对接原生 WBAlarm 插件）。
// 对齐 ADR-0012 / ADR-0013 与荣耀 100 真机注入结构：window.Capacitor.Plugins.<名>（没有 registerPlugin）。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgeCode = fs.readFileSync(path.join(here, '../src/native-bridge.js'), 'utf8');
const alarmCode = fs.readFileSync(path.join(here, '../src/native-alarm.js'), 'utf8');
const domainCode = fs.readFileSync(path.join(here, '../../app/lib/domain.js'), 'utf8');

let passed = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1); }
  passed++;
  console.log('PASS:', msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeResponse {
  constructor(body, init) {
    this._body = body;
    this.status = (init && init.status) || 200;
    this.ok = this.status >= 200 && this.status < 300;
  }
  async json() { return JSON.parse(this._body); }
}

function matchSel(el, sel) {
  let s = sel.trim();
  let notRact = null;
  const notMatch = s.match(/:not\(\[data-ract="([^"]+)"\]\)/);
  if (notMatch) { notRact = notMatch[1]; s = s.replace(notMatch[0], ''); }
  let ok = true;
  if (s.startsWith('#')) ok = el.id === s.slice(1);
  else if (s.startsWith('.')) ok = (el.className || '').split(/\s+/).includes(s.slice(1));
  else if (s.startsWith('[data-ract=')) {
    const r = s.match(/\[data-ract="([^"]+)"\]/)[1];
    ok = el.dataset && el.dataset.ract === r;
  }
  if (ok && notRact) ok = !(el.dataset && el.dataset.ract === notRact);
  return ok;
}

/** 构建一套隔离沙箱，支持注入自定义 fetch 行为与插件开关，跑新模块初始化 */
function createSandbox(opts = {}) {
  const state = {
    perm: opts.perm || { display: 'granted', exact_alarm: 'granted', full_screen: 'granted', battery_unrestricted: true },
    fetchBehavior: opts.fetchBehavior || null,
    startRingsReject: false,
    getRingStateCalls: 0,
    activeRingsStore: [],
    firedSet: new Set(),
    setAlarmsCalls: [],
    setAlarmsReject: false,
    ringActions: [],
    openSettingsCalls: [],
    guardCalls: 0,
    testCalls: [],
    startRingsCalls: [],
    legacyCancelled: [],
    legacyDeletedChannels: [],
    legacyPending: opts.legacyPending || [{ id: 111 }, { id: 222 }],
    wbListeners: {},
    appListeners: {},
    docListeners: {},
    removedDelivered: [],
    changeExactCalls: 0,
    minimized: 0,
    overlaysCalls: [],
    ringQueueSynced: [],
    firedKeysMarked: [],
    flushWritesCalls: 0,
    refreshFeedCalls: 0,
    localFeed: { items: [], plan: [] },
    scheduleSyncCalls: [],
    barText: { textContent: '', className: '' },
    permBtn: { hidden: true, textContent: '' },
    barEl: null,
    headerBarEl: { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; } },
    __dlg: null,
  };

  function fakeHttpFetch(url, init) {
    if (state.fetchBehavior) return state.fetchBehavior(url, init);
    if (String(url).includes('/api/alarms')) {
      return Promise.resolve(new FakeResponse(JSON.stringify({ items: state.items || [], plan: state.plan || [] }), { status: 200 }));
    }
    return Promise.resolve(new FakeResponse('{"ok":true}', { status: 200 }));
  }

  function mockBarEl() {
    const handlers = {};
    return {
      className: '', innerHTML: '', parentNode: null,
      addEventListener(ev, cb) { handlers[ev] = cb; },
      _fire(act) { if (handlers.click) handlers.click({ target: { closest: () => ({ getAttribute: () => act }) } }); },
      querySelector(sel) {
        if (sel === '.nab-text') return state.barText;
        if (sel.includes('perm')) return state.permBtn;
        return { hidden: true };
      },
    };
  }

  const lsStore = Object.assign({}, opts.localStorageSeed !== undefined ? opts.localStorageSeed : { wb_fsi_prompted_v1: '1' });
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
    URL, Date, Math, JSON, Promise, Object, Array, String, Number, Error, DOMException, Response: FakeResponse, Map, Set,
    MutationObserver: class { observe() {} },
    KeyboardEvent: class { constructor(type, init) { Object.assign(this, init); this.type = type; } },
    BroadcastChannel: class { constructor() {} postMessage() {} },
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
      setItem: (k, v) => { lsStore[k] = String(v); },
      removeItem: (k) => { delete lsStore[k]; },
    },
    document: {
      readyState: 'complete', hidden: false,
      documentElement: { classList: { add() {} }, dataset: { theme: 'day' } },
      body: { appendChild(el) { el.parentNode = this; } },
      getElementById: () => null,
      createElement: () => { const el = mockBarEl(); state.barEl = el; return el; },
      querySelector: (sel) => {
        if (sel === 'header.bar') return state.headerBarEl;
        if (sel === 'dialog[open]') return state.__dlg;
        return null;
      },
      querySelectorAll: () => (state.__dlg ? [state.__dlg] : []),
      addEventListener(ev, cb) { state.docListeners[ev] = cb; },
      removeEventListener() {},
      dispatchEvent() { return true; },
    },
    location: { href: 'https://localhost/index.html', origin: 'https://localhost', hostname: 'localhost' },
    fetch: fakeHttpFetch,
    WBAlarm: {
      getFeedSnapshot: () => ({ items: state.localFeed.items.slice(), plan: state.localFeed.plan.slice() }),
      flushPendingWrites: () => { state.flushWritesCalls++; },
      syncRingQueue: (items) => { state.ringQueueSynced.push(items); },
      markFiredKeys: (keys) => { state.firedKeysMarked.push(...keys); },
      refreshFeedNow: async () => { state.refreshFeedCalls++; },
    },
  };
  sandbox.window = sandbox;

  const wbPluginMock = {
    setAlarms: async (arg) => {
      if (state.setAlarmsReject) throw new Error('native write failed');
      state.setAlarmsCalls.push(arg.alarms.map((a) => ({ ...a })));
      return { count: arg.alarms.length };
    },
    getRingState: async () => {
      state.getRingStateCalls++;
      return { ringing: state.activeRingsStore.length > 0, rings: state.activeRingsStore.map((r) => ({ ...r })), firedKeys: [...state.firedSet], permissions: state.perm };
    },
    checkPermissions: async () => state.perm,
    requestPermissions: async () => state.perm,
    scheduleTestRing: async (arg) => { state.testCalls.push(arg); return { ok: true }; },
    showGuardDialog: async () => { state.guardCalls++; return { shown: true }; },
    openSettings: async (arg) => { state.openSettingsCalls.push(arg.target); return { opened: true }; },
    ringAction: async (arg) => {
      state.ringActions.push({ ...arg });
      return { ringing: false, rings: opts.ringsAfterAction || [], firedKeys: [] };
    },
    startRings: async (arg) => {
      if (state.startRingsReject) throw new Error('native service unavailable');
      state.startRingsCalls.push(arg.rings);
      let started = 0;
      for (const r of arg.rings) {
        // 模拟真实插件：同步写入 active_rings，fired 去重命中时不重复计数但 active_rings 里已有该项
        const exists = state.activeRingsStore.some((x) => x.ikey === r.ikey);
        if (!state.firedSet.has(r.ikey) && !exists) {
          state.activeRingsStore.push({ ...r });
          started++;
        }
        state.firedSet.add(r.ikey);
      }
      return { started, rings: state.activeRingsStore.map((r) => ({ ...r })), firedKeys: [...state.firedSet] };
    },
    addListener: (ev, cb) => { state.wbListeners[ev] = cb; return Promise.resolve({ remove() {} }); },
  };

  sandbox.window.Capacitor = {
    DEBUG: false,
    Plugins: {
      WBAlarm: opts.noNativePlugin ? undefined : wbPluginMock,
      LocalNotifications: {
        getPending: async () => ({ notifications: state.legacyPending.map((x) => ({ ...x })) }),
        cancel: async ({ notifications }) => { state.legacyCancelled.push(...notifications.map((n) => n.id)); },
        deleteChannel: async ({ id }) => { state.legacyDeletedChannels.push(id); },
        checkPermissions: async () => ({ display: state.perm.display }),
        changeExactNotificationSetting: async () => { state.changeExactCalls++; },
        removeDeliveredNotifications: async ({ notifications }) => { state.removedDelivered.push(...notifications.map((n) => n.id)); },
        addListener() {},
      },
      App: {
        addListener: (ev, cb) => { state.appListeners[ev] = cb; },
        minimizeApp: () => { state.minimized++; },
      },
      StatusBar: {
        setOverlaysWebView: async (arg) => { state.overlaysCalls.push(arg); },
        setBackgroundColor: async () => {},
        setStyle: async () => {},
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(domainCode, sandbox);
  vm.runInContext(bridgeCode, sandbox);
  if (!opts.skipAlarmModule) {
    // 不自动跑 init（由测试显式触发，避免顶层 DOMContentLoaded 时序干扰断言）
    const manualCode = alarmCode.replace('if (document.readyState === \'loading\') {', 'if (false) {');
    vm.runInContext(manualCode, sandbox);
  }
  return { sandbox, state };
}

/* ---------------- 1. 网络桥、返回键、生命周期 ---------------- */
{
  const { sandbox, state } = createSandbox();
  sandbox.WBNativeAlarm.scheduleSync = (d) => state.scheduleSyncCalls.push(d);

  const r1 = await sandbox.fetch('api/items?from=2026-12-28', { method: 'GET' });
  assert(r1.ok && (await r1.json()).ok === true, '同源相对 api 改写为生产 HTTPS 并返回标准 Response');

  await sandbox.fetch('api/items/i1', { method: 'PATCH', body: '{"alarm":{"time":"10:00"}}' });
  assert(state.scheduleSyncCalls.includes(0) && !state.scheduleSyncCalls.includes(1500), '写请求成功后立即 scheduleSync(0) 同步原生排程（不再延迟 1.5s 丢首段窗口）');

  state.appListeners.backButton();
  assert(state.minimized === 1, '无弹框时返回键最小化 App（minimize 后台退出仍可收原生闹钟）');

  const btnClicks = [];
  const snoozeBtn = { className: 'btn ghost', dataset: { ract: 'snooze' }, click() { btnClicks.push('snooze'); } };
  const okBtn = { className: 'btn primary', dataset: { ract: 'ok' }, click() { btnClicks.push('ok'); } };
  state.__dlg = {
    id: 'ringDialog',
    querySelector(sel) {
      for (const s of sel.split(',').map((x) => x.trim())) {
        if (matchSel(okBtn, s)) return okBtn;
        if (matchSel(snoozeBtn, s)) return snoozeBtn;
      }
      return null;
    },
    close() { btnClicks.push('close'); },
  };
  state.appListeners.backButton();
  assert(btnClicks.join(',') === 'ok', '响铃卡打开时返回键点「知道了」而不是「10 分钟后再响」');
}

/* ---------------- 2. 排程纯函数与即时同步（问题 1：设完退出不丢） ---------------- */
const now = new Date(2026, 11, 28, 10, 0, 0).getTime(); // 2026-12-28 10:00 本地
{
  const { sandbox } = createSandbox({ skipAlarmModule: false });
  sandbox.WBNativeAlarm.init();
  await sleep(20);
  const internal = sandbox.WBNativeAlarm._internal;

  let domainCalls = 0;
  const origDue = sandbox.WBDomain.alarmDueMs;
  sandbox.WBDomain.alarmDueMs = function (k, r) { domainCalls++; return origDue(k, r); };
  const items = [
    { id: 'a1', date: '2026-12-28', slot: 'pm', title: '未来提醒', alarm: { time: '10:30' } },
    { id: 'a2', date: '2026-12-28', slot: 'pm', title: '刚过期', alarm: { time: '09:59' } },
    { id: 'a3', date: '2026-12-28', slot: 'pm', title: '已完成', alarm: { time: '11:00' }, doneAt: '2026-12-28T09:00:00Z' },
  ];
  const p1 = internal.computeSchedulePlan({ items, plan: [] }, now);
  assert(domainCalls === 2 && p1.totalValid === 1, '只排未来未完成项，到期毫秒复用 WBDomain.alarmDueMs');
  const n0 = p1.notifications[0];
  assert(n0.ikey === 'i:a1@' + new Date(2026, 11, 28, 10, 30, 0).getTime() && n0.bid === 'i:a1', 'ikey 与 ADR-0011 bid@毫秒 格式一致，bid 单独携带供推迟重排');
  assert(n0.triggerAt === new Date(2026, 11, 28, 10, 30, 0).getTime() && n0.recId === 'a1' && n0.sub.includes('的安排') && !('id' in n0), '原生载荷包含 triggerAt/recId/sub 且无冗余遗留 id 字段');
  const later = internal.computeSchedulePlan({ items: [items[0]], plan: [] }, now + 60000);
  assert(later.notifications[0].ikey === n0.ikey, '同一闹钟多次同步 ikey 恒定不变');
}

{
  // 慢网络下本地编辑也立即进原生：onLocalChange 不等 fetch('/api/alarms')
  let releaseFetch;
  const gate = new Promise((r) => { releaseFetch = r; });
  const { sandbox, state } = createSandbox({
    fetchBehavior: async (url) => {
      if (String(url).includes('/api/alarms')) {
        await gate;
        return new FakeResponse('{"items":[],"plan":[]}', { status: 200 });
      }
      return new FakeResponse('{"ok":true}');
    },
  });
  state.localFeed = { items: [{ id: 'fast1', date: '2027-01-05', slot: 'am', title: '设完马上退出的卡', alarm: { time: '08:00' } }], plan: [] };
  sandbox.WBNativeAlarm.onLocalChange();
  await sleep(20);
  assert(state.setAlarmsCalls.length === 1 && state.setAlarmsCalls[0][0].ikey.startsWith('i:fast1@'), '本地新增/改时刻立即调用原生 setAlarms，不被慢网络阻塞');

  // App pause 触发 flushBeforeLeave：冲刷防抖写 + 再推一次原生
  sandbox.WBNativeAlarm.init();
  await sleep(10);
  state.appListeners.pause && state.appListeners.pause();
  assert(state.flushWritesCalls >= 1, 'App 切后台（pause）时先冲刷防抖写再同步原生闹钟');

  state.appListeners.resume && state.appListeners.resume();
  await sleep(20);
  releaseFetch();
  await sleep(20);
}

{
  // 冷启动断网且本地 feed 尚未拉到：绝不拿空列表清空原生已持久化排程
  const { sandbox, state } = createSandbox({
    fetchBehavior: async () => new FakeResponse('{"error":"boom"}', { status: 503 }),
  });
  sandbox.WBNativeAlarm.init();
  await sleep(40);
  assert(state.setAlarmsCalls.length === 0, '冷启动未拉到 feed 且网络失败时，绝不向原生推送空列表清掉已持久化闹钟');
  assert(state.barText.textContent.includes('请检查网络后点刷新') && !state.barText.textContent.includes('503'), '冷启动网络失败提示说明怎么办且不含状态码');

  // 首拉未完成按 Home / 切后台：getFeedSnapshot 返回初始 {items:[],plan:[]}（非 null），同样绝不清原生排程
  state.appListeners.pause && state.appListeners.pause();
  sandbox.document.hidden = true;
  state.docListeners.visibilitychange && state.docListeners.visibilitychange();
  await sleep(20);
  assert(state.setAlarmsCalls.length === 0 && state.flushWritesCalls >= 1, '冷启动首拉未完成即切后台，flushBeforeLeave 冲刷写请求但绝不推空列表清掉原生持久化排程');

  // 用户真实编辑后删光提醒再退出：feedReady=true，允许推空列表让原生撤销已排闹钟
  state.localFeed = { items: [{ id: 'w9', date: '2027-01-06', slot: 'am', title: '临时加又删', alarm: { time: '09:00' } }], plan: [] };
  sandbox.WBNativeAlarm.onLocalChange();
  await sleep(10);
  state.localFeed = { items: [], plan: [] };
  state.appListeners.pause && state.appListeners.pause();
  await sleep(10);
  const lastAlarms = state.setAlarmsCalls[state.setAlarmsCalls.length - 1];
  assert(state.setAlarmsCalls.length > 0 && Array.isArray(lastAlarms) && lastAlarms.length === 0, '用户真实编辑后清空提醒再退出，允许推空列表撤销原生已排闹钟');

  // 原生 setAlarms 写入失败显示可操作建议
  state.setAlarmsReject = true;
  state.localFeed = { items: [{ id: 'w1', date: '2027-01-05', slot: 'am', title: '写失败', alarm: { time: '08:00' } }], plan: [] };
  sandbox.WBNativeAlarm.onLocalChange();
  await sleep(20);
  assert(state.barText.textContent === '部分闹钟未写入系统，请检查精确闹钟权限后点刷新', '原生写入失败时状态条明确提示检查权限与刷新，不谎报成功');
}

{
  // 并发序号锁：慢旧 fetch 不能覆盖快新结果
  const { sandbox, state } = createSandbox();
  await sandbox.WBNativeAlarm.syncNow();
  state.setAlarmsCalls.length = 0;
  let callIdx = 0, releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  state.fetchBehavior = async (url) => {
    if (!String(url).includes('/api/alarms')) return new FakeResponse('{"ok":true}');
    callIdx++;
    if (callIdx === 1) {
      await slowGate;
      return new FakeResponse(JSON.stringify({ items: [{ id: 'old', date: '2027-01-05', slot: 'am', title: '旧响应', alarm: { time: '09:00' } }], plan: [] }), { status: 200 });
    }
    return new FakeResponse(JSON.stringify({ items: [{ id: 'new', date: '2027-01-05', slot: 'am', title: '新响应', alarm: { time: '10:00' } }], plan: [] }), { status: 200 });
  };
  const pSlow = sandbox.WBNativeAlarm.syncNow();
  await sleep(10);
  const pFast = sandbox.WBNativeAlarm.syncNow();
  await pFast;
  releaseSlow();
  await pSlow;
  const lastBatch = state.setAlarmsCalls[state.setAlarmsCalls.length - 1];
  assert(lastBatch.some((a) => a.title === '新响应') && !lastBatch.some((a) => a.title === '旧响应'), '并发同步序号锁：过期慢响应被丢弃');
}

/* ---------------- 3. 权限、渠道迁移、缺失插件 ---------------- */
{
  const perm = { display: 'granted', exact_alarm: 'denied', full_screen: 'granted', battery_unrestricted: false };
  const { sandbox, state } = createSandbox({ perm, legacyPending: [{ id: 999 }] });
  sandbox.WBNativeAlarm.init();
  await sleep(40);
  assert(state.legacyCancelled.includes(999) && state.legacyDeletedChannels.includes('wb-alarm') && state.legacyDeletedChannels.includes('wb-alarm-v2'), '启动自动清理旧版 LocalNotifications pending 与旧渠道');

  assert(state.barText.textContent.includes('精确闹钟权限未开启') && state.permBtn.textContent === '开精确闹钟', '精确闹钟权限被拒给出明确状态与按钮');
  state.barEl._fire('perm');
  await sleep(20);
  assert(state.openSettingsCalls.includes('exact'), '点「开精确闹钟」跳系统精确闹钟设置页');

  perm.exact_alarm = 'granted';
  perm.full_screen = 'denied';
  await sandbox.WBNativeAlarm.syncNow();
  assert(state.barText.textContent.includes('全屏提醒权限未开启') && state.permBtn.textContent === '开全屏权限', '全屏提醒权限被拒给出息屏弹窗提示');
  state.barEl._fire('perm');
  await sleep(20);
  assert(state.openSettingsCalls.includes('fullscreen'), '点「开全屏权限」跳系统全屏提醒设置页');

  assert(typeof sandbox.window.Capacitor.registerPlugin === 'undefined', '真机插件结构不含 registerPlugin，测试 mock 与真机一致');
}

{
  // 通知权限未授予：先请求系统弹窗，仍拒则跳通知设置
  const perm = { display: 'prompt', exact_alarm: 'granted', full_screen: 'granted', battery_unrestricted: true };
  const { sandbox, state } = createSandbox({ perm });
  sandbox.WBNativeAlarm.init();
  await sleep(40);
  assert(state.barText.textContent.includes('通知权限未开启') && state.permBtn.textContent === '去开启', '通知权限未授予时明确提示闹钟不会弹窗');
  state.barEl._fire('perm');
  await sleep(30);
  assert(state.openSettingsCalls.includes('notifications'), '系统弹窗未授予后自动引导到通知设置页手动开启');
}

{
  const { sandbox, state } = createSandbox({ noNativePlugin: true });
  await sandbox.WBNativeAlarm.syncNow();
  assert(state.barText.textContent.includes('原生闹钟组件未就绪'), '原生 WBAlarm 插件缺失时显示明确错误，不卡在「正在同步」');
}

/* ---------------- 4. 响铃状态回流与动作回调映射 ---------------- */
{
  const { sandbox, state } = createSandbox();
  await sandbox.WBNativeAlarm.init();
  await sleep(20);

  const planRing = { ikey: 'p:p1@1735500000000', kind: 'plan', recId: 'p1', title: '规划条目甲', timeText: '20:00', dateStr: '2026-12-30', sub: '本周规划', week: '2026-W01' };
  sandbox.WBNativeAlarm._internal.applyNativeState({ rings: [planRing], firedKeys: ['i:done1@1'] });
  assert(state.firedKeysMarked.includes('i:done1@1'), '原生 firedKeys 同步进网页去重集合（markFiredKeys 而非关闭卡广播）');
  const lastSync = state.ringQueueSynced[state.ringQueueSynced.length - 1];
  assert(lastSync.length === 1 && lastSync[0].key === 'p:p1@1735500000000' && lastSync[0].alarmDate === '2026-12-30' && lastSync[0].date === '' && lastSync[0].week === '2026-W01', '规划原生响铃项映射为网页响铃卡结构（alarmDate/week/date 字段不混）');

  const syncCountBefore = state.ringQueueSynced.length;
  sandbox.document.hidden = true;
  sandbox.WBNativeAlarm._internal.applyNativeState({ rings: [planRing], firedKeys: ['i:hidden@1'] });
  sandbox.document.hidden = false;
  assert(state.ringQueueSynced.length === syncCountBefore && state.firedKeysMarked.includes('i:hidden@1'), '网页不可见时只标 fired 不重建响铃 DOM，回前台再同步');

  await sandbox.WBNativeAlarm.ringAction({ action: 'dismiss', ikey: 'i:x@1', fromWeb: true });
  assert(state.ringActions.length === 1 && state.ringActions[0].action === 'dismiss' && state.ringActions[0].ikey === 'i:x@1', 'ringAction 透传到原生插件');

  const rOk = await sandbox.WBNativeAlarm.startRingsFromWeb([{ ikey: 'i:w@1', kind: 'item', recId: 'w', title: '网页捕获补响' }]);
  assert(rOk === true && state.startRingsCalls.length === 1, '网页定时器捕获 15 分钟内补响项时转交原生 startRings 并确认在响');

  // 去重命中但原生已在响（started=0）仍判成功，绝不误判失败叠网页铃声
  const rDup = await sandbox.WBNativeAlarm.startRingsFromWeb([{ ikey: 'i:w@1', kind: 'item', recId: 'w', title: '网页捕获补响' }]);
  assert(rDup === true, '去重命中但原生 active_rings 已含该项时 startRingsFromWeb 返回 true 防叠响');

  // 原生返回成功状态但 rings 不含该项或抛异常 → 返回 false 供网页兜底发声
  state.startRingsReject = true;
  const rFail = await sandbox.WBNativeAlarm.startRingsFromWeb([{ ikey: 'i:fail@1', kind: 'item', recId: 'f', title: '原生失败' }]);
  assert(rFail === false, '原生 startRings 抛异常时返回 false 触发网页兜底铃声与弹窗');
  state.startRingsReject = false;

  const getCallsBefore = state.getRingStateCalls;
  sandbox.WBNativeAlarm.init();
  await sleep(20);
  assert(state.getRingStateCalls > getCallsBefore, 'init 启动即 pullRingState 拉取原生正在响铃状态，不漏早期事件');

  // 状态条试听与保活按钮（通过权限 granted 分支触发原生插件）
  await sandbox.WBNativeAlarm.syncNow();
  state.barEl._fire('test');
  await sleep(20);
  assert(state.testCalls.length === 1 && state.testCalls[0].delaySeconds === 5, '「试听」按钮排 5 秒后原生真闹钟链路测试');
  state.barEl._fire('guard');
  await sleep(20);
  assert(state.guardCalls === 1, '「保活」按钮打开原生保活设置菜单');

  assert(state.headerBarEl.children.includes(state.barEl), '状态条挂载在 header.bar 内（继承吸顶与点外排除白名单）');
}

{
  // 首启一次性自动跳全屏提醒设置（FSI 权限在 Android 14/15 默认收回），之后只保留常驻按钮不再反复拉人出 App
  const perm = { display: 'granted', exact_alarm: 'granted', full_screen: 'denied', battery_unrestricted: true };
  const { sandbox, state } = createSandbox({ perm, localStorageSeed: {} });
  sandbox.WBNativeAlarm.init();
  await sleep(60);
  assert(state.openSettingsCalls.filter((t) => t === 'fullscreen').length === 1, '首启检测到 FSI 权限未授予时自动打开一次全屏提醒设置页');
  await sandbox.WBNativeAlarm.syncNow();
  await sleep(20);
  assert(state.openSettingsCalls.filter((t) => t === 'fullscreen').length === 1, '非首次同步不重复强跳设置页，由常驻「开全屏权限」按钮引导');
}

/* ---------------- 5. 原生工程与清单静态契约 ---------------- */
const css = fs.readFileSync(path.join(here, '../src/native.css'), 'utf8');
assert(css.includes('order: 4') && css.includes('env(safe-area-inset-top'), '状态条 order:4 排在品牌行之后且让开顶部安全区');
assert(/header\.bar\s*\{[^}]*top:\s*env\(safe-area-inset-top/.test(css), '吸顶顶栏 top 让开系统状态栏');

const cfg = JSON.parse(fs.readFileSync(path.join(here, '../capacitor.config.json'), 'utf8'));
assert(cfg.android && cfg.android.adjustMarginsForEdgeToEdge === 'auto' && cfg.plugins.StatusBar.overlaysWebView === false, 'edge-to-edge 自动边距且状态栏不覆盖 WebView');

const manifest = fs.readFileSync(path.join(here, '../android/app/src/main/AndroidManifest.xml'), 'utf8');
for (const p of ['POST_NOTIFICATIONS', 'SCHEDULE_EXACT_ALARM', 'USE_EXACT_ALARM', 'USE_FULL_SCREEN_INTENT', 'WAKE_LOCK', 'VIBRATE', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_MEDIA_PLAYBACK', 'RECEIVE_BOOT_COMPLETED', 'SYSTEM_ALERT_WINDOW']) {
  assert(manifest.includes('android.permission.' + p), 'Manifest 声明权限 ' + p);
}
assert(manifest.includes('android:foregroundServiceType="mediaPlayback"') && manifest.includes('android:stopWithTask="false"'), '响铃服务声明 mediaPlayback 且划掉后台不停止');
assert(manifest.includes('android:showWhenLocked="true"') && manifest.includes('android:turnScreenOn="true"'), '原生到点窗声明锁屏显示与息屏点亮');
assert(manifest.includes('android:taskAffinity="com.zhenyou.workbench.alarmring"'), 'AlarmActivity 使用独立 taskAffinity，不复用 MainActivity 后台任务栈导致不弹窗');

const mainAct = fs.readFileSync(path.join(here, '../android/app/src/main/java/com/zhenyou/workbench/MainActivity.java'), 'utf8');
const regIdx = mainAct.indexOf('registerPlugin(WBAlarmPlugin.class)');
const supIdx = mainAct.indexOf('super.onCreate(savedInstanceState)');
assert(regIdx > -1 && supIdx > -1 && regIdx < supIdx, 'MainActivity 在 super.onCreate 之前注册 WBAlarmPlugin（真机 JS 注入前提）');

const aarBridge = fs.readFileSync(path.join(here, '../node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js'), 'utf8');
assert(/\bregisterPlugin\b/.test(aarBridge) === false, 'AAR native-bridge.js 确认无 registerPlugin（与单测 mock 结构机械一致）');

const pkgJson = JSON.parse(fs.readFileSync(path.join(here, '../package.json'), 'utf8'));
assert(pkgJson.scripts.icons.includes('apply-icon.mjs') && !fs.existsSync(path.join(here, 'make-icons.mjs')), 'icons 入口唯一指向 apply-icon.mjs');
assert(pkgJson.scripts['test:native'].includes('test-native.mjs'), 'package.json 提供 test:native 原生 Robolectric 测试脚本');

console.log(`\n全部通过：共 ${passed} 项断言`);
// VM 沙箱内 native-alarm 注册了长轮询 setTimeout，断言跑完后显式退出，避免 npm test / pre-commit 挂住不退出
process.exit(0);

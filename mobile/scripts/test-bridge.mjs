// 原生壳回归自测：覆盖 native-bridge.js 与 native-alarm.js，对齐 code-review 全部修复项。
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

/* ---------------- 可控测试环境 ---------------- */
const state = {
  fetchBehavior: null, // 可覆盖 (url, opts) => Promise
  perm: 'granted',
  exact: 'granted',
  pendingStore: new Map(),
  channelCreated: [],
  channelDeleted: [],
  cancelCalls: [],
  scheduleCalls: [],
  removedDelivered: [],
  changeExactCalls: 0,
  refreshFeedCalls: 0,
  getPendingFail: false,
  overlaysCalls: [],
  broadcastPosted: [],
  lnListeners: {},
  appListeners: {},
  minimized: 0,
  barText: { textContent: '', className: '' },
  permBtn: { hidden: true, textContent: '' },
  barEl: null,
  headerBarEl: { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; } },
  __dlg: null
};

function fakeHttpFetch(url, opts) {
  if (state.fetchBehavior) return state.fetchBehavior(url, opts);
  if (String(url).includes('/api/alarms')) return Promise.resolve(new FakeResponse(JSON.stringify({ items: state.items || [], plan: state.plan || [] }), { status: 200 }));
  return Promise.resolve(new FakeResponse('{"ok":true}', { status: 200 }));
}

function mockBarEl() {
  const handlers = {};
  return {
    className: '', innerHTML: '', parentNode: null,
    addEventListener(ev, cb) { handlers[ev] = cb; },
    _fire(act) { handlers.click({ target: { closest: () => ({ getAttribute: () => act }) } }); },
    querySelector(sel) {
      if (sel === '.nab-text') return state.barText;
      if (sel.includes('perm')) return state.permBtn;
      return { hidden: true };
    }
  };
}

// 迷你 CSS 列表选择器匹配：仅支持本测试用到的标签/class/#id/[data-ract] 组合，用于真实检验返回键命中哪个按钮
function matchSel(el, sel) {
  const m = sel.match(/^([^.#\[]*)#([^.\[]+)|^\.([\w-]+)|^\[([^\]]+)\]/);
  void m;
  let s = sel.trim();
  // 处理 :not([data-ract="snooze"])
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

const sandbox = {
  console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  URL, Date, Math, JSON, Promise, Object, Array, String, Number, Error, DOMException, Response: FakeResponse, Map, Set,
  MutationObserver: class { observe() {} },
  KeyboardEvent: class { constructor(type, init) { Object.assign(this, init); this.type = type; } },
  BroadcastChannel: class {
    constructor(name) { this.name = name; }
    postMessage(msg) { state.broadcastPosted.push(msg); }
  },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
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
    querySelectorAll: (sel) => (sel === 'dialog[open]' && sandbox.document ? (state.__dlg ? [state.__dlg] : []) : []),
    addEventListener() {}, removeEventListener() {},
    dispatchEvent() { return true; }
  },
  location: { href: 'https://localhost/index.html', origin: 'https://localhost', hostname: 'localhost' },
  fetch: fakeHttpFetch,
  WBAlarm: { refreshFeedNow: async () => { state.refreshFeedCalls++; } },
  __dlg: null
};

sandbox.window = sandbox;
// 真机 Capacitor Android 注入结构：window.Capacitor.Plugins.<名>（没有 registerPlugin！）
sandbox.window.Capacitor = {
  DEBUG: false,
  Plugins: {
    LocalNotifications: {
      checkPermissions: async () => ({ display: state.perm }),
      requestPermissions: async () => ({ display: state.perm }),
      checkExactNotificationSetting: async () => ({ exact_alarm: state.exact }),
      changeExactNotificationSetting: async () => { state.changeExactCalls++; state.exact = 'granted'; return { exact_alarm: 'granted' }; },
      createChannel: async (ch) => { state.channelCreated.push(ch); },
      deleteChannel: async (arg) => { state.channelDeleted.push(arg.id); },
      cancel: async ({ notifications }) => {
        state.cancelCalls.push(notifications.map((n) => n.id));
        notifications.forEach((n) => state.pendingStore.delete(Number(n.id)));
      },
      schedule: async ({ notifications }) => {
        state.scheduleCalls.push(notifications.map((n) => ({ ...n })));
        notifications.forEach((n) => state.pendingStore.set(n.id, JSON.parse(JSON.stringify({ ...n, schedule: { ...n.schedule, at: n.schedule.at.toISOString() } }))));
      },
      getPending: async () => {
        if (state.getPendingFail) throw new Error('pending fail');
        return { notifications: Array.from(state.pendingStore.values()).map((n) => JSON.parse(JSON.stringify(n))) };
      },
      removeDeliveredNotifications: async ({ notifications }) => { state.removedDelivered.push(...notifications.map((n) => n.id)); },
      addListener: (ev, cb) => { state.lnListeners[ev] = cb; }
    },
    App: {
      addListener: (ev, cb) => { state.appListeners[ev] = cb; },
      minimizeApp: () => { state.minimized++; }
    },
    StatusBar: {
      setOverlaysWebView: async (arg) => { state.overlaysCalls.push(arg); },
      setBackgroundColor: async () => {},
      setStyle: async () => {}
    }
  }
};

vm.createContext(sandbox);
vm.runInContext(domainCode, sandbox);   // 加载真实 domain.js（含 WBDomain.alarmDueMs）
vm.runInContext(bridgeCode, sandbox);
vm.runInContext(alarmCode, sandbox);
await sleep(60);

/* ---------------- 1. 网络桥与按键 ---------------- */
const r1 = await sandbox.fetch('api/items?from=2026-12-21', { method: 'GET' });
assert(r1.ok && (await r1.json()).ok === true, '同源相对 api 改写为生产 HTTPS 并返回标准 Response');

await listenersAppBack();
async function listenersAppBack() { return state.appListeners.backButton(); }
assert(state.minimized === 1, '无弹框时返回键最小化 App');

// ringDialog：含 snooze(.btn.ghost) 与 ok(.btn.primary data-ract=ok)
const btnClicks = [];
const snoozeBtn = { className: 'btn ghost', dataset: { ract: 'snooze' }, click() { btnClicks.push('snooze'); } };
const okBtn = { className: 'btn primary', dataset: { ract: 'ok' }, click() { btnClicks.push('ok'); } };
state.__dlg = {
  id: 'ringDialog',
  querySelector(sel) {
    const list = sel.split(',').map((x) => x.trim());
    for (const s of list) {
      if (matchSel(okBtn, s)) return okBtn;
      if (matchSel(snoozeBtn, s)) return snoozeBtn;
    }
    return null;
  },
  close() { btnClicks.push('close'); }
};
state.appListeners.backButton();
assert(btnClicks.join(',') === 'ok', '响铃卡打开时返回键点「知道了」(data-ract=ok) 而不是「10 分钟后再响」');
state.__dlg = null;

/* ---------------- 2. 排程纯函数与增量 diff ---------------- */
const internal = sandbox.WBNativeAlarm._internal;
// 包装 domain.alarmDueMs 验证复用而非重写
const origDue = sandbox.WBDomain.alarmDueMs;
let domainCalls = 0;
sandbox.WBDomain.alarmDueMs = function (k, r) { domainCalls++; return origDue(k, r); };

const now = new Date(2026, 11, 26, 10, 0, 0).getTime(); // 2026-12-26 10:00 本地
const items = [
  { id: 'a1', date: '2026-12-26', title: '未来提醒', alarm: { time: '10:30' } },
  { id: 'a2', date: '2026-12-25', title: '昨天跨午夜', alarm: { time: '09:59' } },
  { id: 'a3', date: '2026-12-26', title: '3分钟前刚响过', alarm: { time: '09:57' } },
  { id: 'a4', date: '2026-12-26', title: '已完成', alarm: { time: '11:00' }, doneAt: '2026-12-26T09:00:00Z' }
];
const p1 = internal.computeSchedulePlan({ items, plan: [] }, now);
assert(domainCalls === 3, '到期毫秒计算复用 WBDomain.alarmDueMs（doneAt 已完成项提前跳过，其余 3 条均走领域函数）');
assert(p1.totalValid === 1 && p1.notifications.length === 1 && p1.notifications[0].id === internal.hashId('item:a1:2026-12-26:10:30'), '只排未来项：昨天/刚过期的项不由系统重复补响（交给网页 fired 去重引擎）');
assert(p1.notifications[0].extra.ikey === 'i:a1@' + new Date(2026, 11, 26, 10, 30, 0).getTime(), 'extra.ikey 与 ADR-0011 的 bid@毫秒 格式一致');
const pLater = internal.computeSchedulePlan({ items: [items[0]], plan: [] }, now + 60000);
assert(pLater.notifications[0].id === p1.notifications[0].id, '同一闹钟不同时间同步计算出的通知 id 恒定不变');

// 增量 diff
const desired = p1.notifications;
const pend = [{ ...desired[0], schedule: { ...desired[0].schedule, at: desired[0].schedule.at.toISOString() } }];
const dSame = internal.planPendingDiff(desired, pend);
assert(dSame.cancelIds.length === 0 && dSame.scheduleList.length === 0, '未变化的 pending 项完全不动（不 cancel、不重排，不掐断逼近的提醒）');

const testPend = [{ id: internal.TEST_NOTIF_ID, title: '测试闹钟 · 铃声正常', body: '', schedule: { at: new Date(now + 5000).toISOString() } }];
const dKeepTest = internal.planPendingDiff([], testPend);
assert(dKeepTest.cancelIds.length === 0, '试听测试通知不在 desired 中也不会被业务 diff 误取消');
const dOrphan = internal.planPendingDiff([], pend);
assert(dOrphan.cancelIds.length === 1 && dOrphan.cancelIds[0] === desired[0].id, '已删除/改期的业务闹钟残留 pending 被精准清理');

/* ---------------- 3. 同步集成：增量不重复 cancel + 并发序号锁 ---------------- */
state.items = [items[0]];
await sandbox.WBNativeAlarm.syncNow();
assert(state.pendingStore.size === 1 && state.scheduleCalls.length >= 1, '首次同步将未来提醒排入系统');
const cancelsBefore = state.cancelCalls.length, schedulesBefore = state.scheduleCalls.length;
await sandbox.WBNativeAlarm.syncNow();
assert(state.cancelCalls.length === cancelsBefore && state.scheduleCalls.length === schedulesBefore, '再次同步无变更：不发起任何 cancel/schedule 调用');

// 报错文案不含状态码
state.fetchBehavior = async () => new FakeResponse('{"error":"boom"}', { status: 503 });
await sandbox.WBNativeAlarm.syncNow();
assert(state.barText.textContent.includes('请检查网络后点刷新') && !state.barText.textContent.includes('503') && !state.barText.textContent.includes('HTTP'), '拉取失败文案不展示状态码、说明怎么办');
state.fetchBehavior = null;

// 并发序号锁：慢的旧响应不能覆盖快的新响应
let releaseSlow;
const slowGate = new Promise((r) => { releaseSlow = r; });
let callIdx = 0;
state.fetchBehavior = async (url) => {
  if (!String(url).includes('/api/alarms')) return new FakeResponse('{"ok":true}');
  callIdx++;
  if (callIdx === 1) { await slowGate; return new FakeResponse(JSON.stringify({ items: [], plan: [] }), { status: 200 }); }
  return new FakeResponse(JSON.stringify({ items: state.items, plan: [] }), { status: 200 });
};
const slowP = sandbox.WBNativeAlarm.syncNow();
await sleep(10);
const fastP = sandbox.WBNativeAlarm.syncNow();
await fastP;
releaseSlow();
await slowP;
assert(state.barText.textContent.includes('已排 1 条'), '并发同步序号锁：慢的旧响应被丢弃，最终状态以新请求为准');
state.fetchBehavior = null;

/* ---------------- 4. 前台与点通知协同 ---------------- */
state.broadcastPosted.length = 0; state.removedDelivered.length = 0; state.refreshFeedCalls = 0;
const bizNotif = { id: desired[0].id, extra: desired[0].extra };
sandbox.document.hidden = false;
state.lnListeners.localNotificationReceived(bizNotif);
await sleep(10);
assert(state.removedDelivered.includes(bizNotif.id) && state.refreshFeedCalls === 1 && state.broadcastPosted.length === 0, '前台收到业务系统通知：撤系统通知停声 + 强制刷新网页 feed 接棒响铃，且不发 fired 抑制网页');

state.lnListeners.localNotificationReceived({ id: internal.TEST_NOTIF_ID, extra: { test: true } });
await sleep(10);
assert(!state.removedDelivered.includes(internal.TEST_NOTIF_ID), '前台收到试听通知：不撤系统通知，保留真实系统铃声试听');

sandbox.document.hidden = true;
state.lnListeners.localNotificationReceived({ id: 777001, extra: {} });
await sleep(10);
assert(!state.removedDelivered.includes(777001), '后台/锁屏收到通知：保留系统通知播放 24 秒铃声');
sandbox.document.hidden = false;

state.lnListeners.localNotificationActionPerformed({ notification: { id: bizNotif.id, extra: { ikey: bizNotif.extra.ikey } } });
await sleep(10);
assert(state.broadcastPosted.some((m) => m.type === 'fired' && m.key === bizNotif.extra.ikey), '点击系统通知进入：通过既有 BroadcastChannel 广播 fired，网页标记已响不再重播');

/* ---------------- 5. 精确闹钟权限与状态条挂载 ---------------- */
assert(state.headerBarEl.children.includes(state.barEl), '状态条挂载在 header.bar 内部（继承 .bar 吸顶与 onTapOutside 白名单）');
state.exact = 'denied';
await sandbox.WBNativeAlarm.syncNow();
assert(state.barText.textContent.includes('精确闹钟权限未开启') && state.permBtn.hidden === false && state.permBtn.textContent === '开精确闹钟', '精确闹钟权限被拒时状态条给出明确提示与入口');
state.barEl._fire('perm');
await sleep(20);
assert(state.changeExactCalls === 1 && state.exact === 'granted', '点击「开精确闹钟」调用插件 changeExactNotificationSetting 跳系统授权');

assert(typeof sandbox.window.Capacitor.registerPlugin === 'undefined' && state.overlaysCalls.some((a) => a && a.overlay === false), '真机结构（无 registerPlugin）可取到插件，并调用 setOverlaysWebView 关闭内容覆盖状态栏');

const savedLn = sandbox.window.Capacitor.Plugins.LocalNotifications;
sandbox.window.Capacitor.Plugins.LocalNotifications = undefined;
await sandbox.WBNativeAlarm.syncNow();
assert(state.barText.textContent.includes('原生通知组件未就绪') && !state.barText.textContent.includes('（点右侧刷新重试）') && !state.barText.textContent.includes('正在同步'), '原生组件缺失时状态条给明确错误且不追加矛盾后缀，不再卡在「正在同步」');
sandbox.window.Capacitor.Plugins.LocalNotifications = savedLn;

assert(typeof sandbox.WBPlugin === 'function' && sandbox.WBPlugin('LocalNotifications') === sandbox.window.Capacitor.Plugins.LocalNotifications, '桥导出的 WBPlugin 统一供闹钟模块复用取插件');

const schedBeforePendingFail = state.scheduleCalls.length;
state.getPendingFail = true;
await sandbox.WBNativeAlarm.syncNow();
state.getPendingFail = false;
assert(state.scheduleCalls.length === schedBeforePendingFail && state.barText.textContent.includes('读取系统闹钟失败') && !state.barText.textContent.includes('pending fail'), 'getPending 失败走中文错误提示，不把空列表当 pending 全量重排');

// 窄屏顶栏 order 与安全区位（防状态条排到品牌行前面、压住系统状态栏；吸顶栏同样让开状态栏）
const css = fs.readFileSync(path.join(here, '../src/native.css'), 'utf8');
assert(css.includes('order: 4') && css.includes('env(safe-area-inset-top'), '状态条 order:4 排在品牌行之后，且 body 有顶部安全区');
assert(/header\.bar\s*\{[^}]*top:\s*env\(safe-area-inset-top/.test(css), '吸顶顶栏 top 也让开系统状态栏（滚动后不钻回时钟下）');
const cfg = JSON.parse(fs.readFileSync(path.join(here, '../capacitor.config.json'), 'utf8'));
assert(cfg.android && cfg.android.adjustMarginsForEdgeToEdge === 'auto' && cfg.plugins && cfg.plugins.StatusBar && cfg.plugins.StatusBar.overlaysWebView === false, 'Capacitor 配置开启 edge-to-edge 自动边距且状态栏不覆盖 WebView');

// 机械护栏：单测 mock 的 Capacitor 结构必须跟随 AAR 真实注入脚本，禁止臆造 API 掩盖真机失效
const aarBridge = fs.readFileSync(path.join(here, '../node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js'), 'utf8');
const aarHasRegisterPlugin = /\bregisterPlugin\b/.test(aarBridge);
assert(aarHasRegisterPlugin === (typeof sandbox.window.Capacitor.registerPlugin === 'function'), '单测 mock 的 Capacitor 插件结构与 AAR 源码一致（源码无 registerPlugin，mock 亦无）');

// 图标与打包脚本静态约束检查
const pkgJson = JSON.parse(fs.readFileSync(path.join(here, '../package.json'), 'utf8'));
assert(pkgJson.scripts.icons.includes('apply-icon.mjs') && !fs.existsSync(path.join(here, 'make-icons.mjs')), 'icons 入口唯一指向 apply-icon.mjs，废弃旧图标脚本已删除');

console.log(`\n全部通过：共 ${passed} 项断言`);

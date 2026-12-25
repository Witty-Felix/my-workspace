// 原生桥自测：在 Node VM 里模拟 window / Capacitor 插件，验证请求重写、返回键、排程规则与前台防双响。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, '../src/native-bridge.js'), 'utf8');

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1); }
  console.log('PASS:', msg);
}

const fetchCalls = [];
let minimized = 0;
let cancelClicked = 0;
const listeners = {};
const lnListeners = {};
const removedDelivered = [];
const barText = { textContent: '', className: '' };
const permBtn = { hidden: true };

class FakeResponse {
  constructor(body, init) {
    this._body = body;
    this.status = (init && init.status) || 200;
    this.ok = this.status >= 200 && this.status < 300;
  }
  async json() { return JSON.parse(this._body); }
}

const origFetch = async (url, opts) => {
  fetchCalls.push({ url: String(url), opts });
  if (String(url).includes('/api/alarms')) return new FakeResponse('{"items":[],"plan":[]}', { status: 200 });
  return new FakeResponse('{"ok":true}', { status: 200 });
};

const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  URL, Date, Math, JSON, Promise, Object, Array, String, Number, Error, DOMException, Response: FakeResponse,
  MutationObserver: class { observe() {} },
  KeyboardEvent: class { constructor(type, init) { Object.assign(this, init); this.type = type; } },
  localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
  document: {
    readyState: 'complete',
    hidden: false,
    documentElement: { classList: { add() {} }, dataset: { theme: 'day' } },
    body: { insertBefore() {}, firstChild: null },
    getElementById: () => null,
    createElement: () => ({
      className: '', innerHTML: '',
      addEventListener() {},
      parentNode: { removeChild() {} },
      querySelector: (sel) => (sel === '.nab-text' ? barText : sel.includes('perm') ? permBtn : { hidden: true })
    }),
    querySelector: (sel) => (sel === 'dialog[open]' ? sandbox.__dlg : null),
    querySelectorAll: (sel) => (sel === 'dialog[open]' && sandbox.__dlg ? [sandbox.__dlg] : []),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; }
  },
  location: { href: 'https://localhost/index.html', origin: 'https://localhost', hostname: 'localhost' },
  fetch: origFetch,
  __dlg: null
};

sandbox.window = sandbox;
sandbox.window.Capacitor = {
  registerPlugin(name) {
    if (name === 'LocalNotifications') {
      return {
        checkPermissions: async () => ({ display: 'granted' }),
        requestPermissions: async () => ({ display: 'granted' }),
        createChannel: async () => {},
        deleteChannel: async () => {},
        cancel: async () => {},
        schedule: async () => {},
        addListener: (ev, cb) => { lnListeners[ev] = cb; },
        removeDeliveredNotifications: async (arg) => { removedDelivered.push(arg.notifications[0].id); }
      };
    }
    if (name === 'App') {
      return {
        addListener: (ev, cb) => { listeners[ev] = cb; },
        minimizeApp: () => { minimized++; }
      };
    }
    if (name === 'StatusBar') {
      return { setBackgroundColor: async () => {}, setStyle: async () => {} };
    }
    return {};
  }
};

vm.createContext(sandbox);
vm.runInContext(code, sandbox);
await new Promise((r) => setTimeout(r, 80));

const r1 = await sandbox.fetch('api/items?from=2026-12-21', { method: 'GET' });
assert(r1.status === 200 && (await r1.json()).ok === true, '相对 api 路径返回标准 Response 并可解析 JSON');
assert(fetchCalls[0].url === 'https://my-workspace.324614917.xyz/api/items?from=2026-12-21', 'fetch 指向生产 HTTPS 域名且路径正确');

await sandbox.fetch('api/items/x1', { method: 'PATCH', body: '{"done":true}' });
assert(fetchCalls[1].url === 'https://my-workspace.324614917.xyz/api/items/x1' && fetchCalls[1].opts.method === 'PATCH', 'PATCH 方法与 body 原样透传给原生 fetch');

const r2 = await sandbox.fetch('https://example.com/other.js');
assert(fetchCalls[2].url === 'https://example.com/other.js' && r2.ok, '非本站 API 请求原样走 fetch');

await listeners.backButton();
assert(minimized === 1, '无浮层时返回键退到后台（最小化）');

sandbox.__dlg = { querySelector: (sel) => (sel.includes('#cancelBtn') ? { click() { cancelClicked++; } } : null), close() {} };
listeners.backButton();
assert(cancelClicked === 1 && minimized === 1, '弹框打开时返回键点击取消而不是退到后台');
sandbox.__dlg = null;

// ---------- 闹钟排程规则 ----------
const planFn = sandbox.__WB_ALARM_TEST__.computeSchedulePlan;
const now = new Date(2026, 11, 26, 0, 28, 0).getTime(); // 12-26 00:28:00

const crossMidnight = planFn({
  items: [{ id: 'a', date: '2026-12-25', title: '招生工作汇报', alarm: { time: '00:29' } }], plan: []
}, now);
assert(crossMidnight.totalValid === 0 && crossMidnight.expiredCount === 1, '跨午夜：12-25 的 00:29 在 12-26 00:28 判定为昨日过期（记入提示，不错误排程）');

const future = planFn({
  items: [{ id: 'b', date: '2026-12-26', title: '测试2分钟后', alarm: { time: '00:30' } }], plan: []
}, now);
assert(future.totalValid === 1 && future.notifications[0].schedule.at.getTime() === now + 120000, '未来 2 分钟提醒：精确排到 00:30 对应毫秒时间戳');
assert(future.notifications[0].channelId === 'wb-alarm-v2' && future.notifications[0].sound === 'wb_ringtone', '通知绑定新 HIGH 铃声渠道与连续铃声资源');

const grace = planFn({
  items: [{ id: 'c', date: '2026-12-26', title: '8分钟前', alarm: { time: '00:20' } }], plan: []
}, now);
assert(grace.totalValid === 1 && grace.notifications[0].body.indexOf('补提醒') === 0, '15 分钟宽限内过期：2 秒后补响（与网页规则一致）');

const stale = planFn({
  items: [
    { id: 'd', date: '2026-12-26', title: '18分钟前', alarm: { time: '00:10' } },
    { id: 'e', date: '2026-12-26', title: '已完成', alarm: { time: '09:00' }, doneAt: '2026-12-26T00:00:00Z' }
  ], plan: []
}, now);
assert(stale.totalValid === 0 && stale.expiredCount === 1, '超 15 分钟过期项与已完成项不排系统通知');

const pPlan = planFn({
  items: [],
  plan: [{ id: 'p1', title: '周规划汇报', alarm: { date: '2026-12-26', time: '09:00' } }]
}, now);
assert(pPlan.totalValid === 1 && pPlan.notifications[0].body.indexOf('规划 · ') !== -1, '周规划按 alarm.date 排到具体日期');

// ---------- 前台防双响 ----------
lnListeners.localNotificationReceived({ id: 12345 });
await new Promise((r) => setTimeout(r, 10));
assert(removedDelivered.includes(12345), 'App 前台可见时：撤掉刚弹出的系统通知，交给网页响铃卡发声');

sandbox.document.hidden = true;
lnListeners.localNotificationReceived({ id: 67890 });
await new Promise((r) => setTimeout(r, 10));
assert(!removedDelivered.includes(67890), 'App 在后台/锁屏时：保留系统通知播放连续铃声');

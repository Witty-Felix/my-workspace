/* 领域常量与排序规则 —— 浏览器与服务端共用同一份真相。
   放在 lib/ 而不是 public/：public/ 只留浏览器直接要的静态资源，
   这个文件由 server.js 用一条显式路由 /domain.js 送出去。
   用法：浏览器 <script src="domain.js"> 拿 window.WBDomain；服务端 require('./lib/domain')。 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WBDomain = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 「时段」：一条安排所属的半天档位，只取上午 / 下午 / 晚上三值（见 GLOSSARY.md）
  const SLOTS = ['am', 'pm', 'eve'];
  const SLOT_LABELS = { am: '上午', pm: '下午', eve: '晚上' };

  // 同一时段分组：同一天 + 同一档位 = 同组
  const groupKey = (a) => a.date + '|' + a.slot;

  // 组内先后
  const byOrder = (a, b) => (a.order || 0) - (b.order || 0);

  // 全局先后：日期 → 时段 → 组内先后
  const compareArrangements = (a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const sa = SLOTS.indexOf(a.slot), sb = SLOTS.indexOf(b.slot);
    if (sa !== sb) return sa - sb;
    return byOrder(a, b);
  };

  // 按钟点选默认时段：12 点前上午，18 点前下午，其余晚上
  const slotForHour = (h) => (h < 12 ? SLOTS[0] : h < 18 ? SLOTS[1] : SLOTS[2]);

  // 同组内重新编号：order 连续排到 0..n-1
  const normalizeOrder = (items) => {
    const groups = new Map();
    for (const it of items) {
      const k = groupKey(it);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    }
    for (const list of groups.values()) {
      list.sort(byOrder);
      list.forEach((it, i) => { it.order = i; });
    }
  };

  // 落位：把一条安排挪到 date/slot 那一组的第 index 位，两组的 order 各自重编号。
  // 拖拽是唯一的使用者；服务端与浏览器共用这一份，免得两边算法漂移。
  const placeItem = (items, id, date, slot, index) => {
    const it = items.find((x) => x.id === id);
    if (!it) return false;

    const fromKey = groupKey(it);
    const fromList = items.filter((x) => groupKey(x) === fromKey && x !== it).sort(byOrder);

    it.date = date;
    it.slot = slot;

    const toKey = groupKey(it);
    const toList = items.filter((x) => groupKey(x) === toKey && x !== it).sort(byOrder);
    const at = Math.max(0, Math.min(Math.trunc(index) || 0, toList.length));
    toList.splice(at, 0, it);
    toList.forEach((x, i) => { x.order = i; });
    if (toKey !== fromKey) fromList.forEach((x, i) => { x.order = i; });

    return true;
  };

  // 本地日期字符串 YYYY-MM-DD 与 Date 互转（浏览器本地时区；闹钟与界面共用）
  const pad2 = (n) => String(n).padStart(2, '0');
  const ymdOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

  // 严格日期串：格式 YYYY-MM-DD 且是真实存在的日历日（服务端校验与浏览器共用）
  const isYmd = (s) => {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };

  // 「闹钟」时刻：24 小时制 HH:mm 字符串，不允许 24:00 或 9:30 这类缺前导零写法
  const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const isTimeHHmm = (v) => typeof v === 'string' && TIME_HHMM_RE.test(v);

  // 闹钟原定触发时刻的毫秒时间戳：安排的触发日取安排日期，规划取闹钟自带日期。
  // 用浏览器本地时区构造（服务端只校验与存储，不在服务端算到点）
  const alarmDueMs = (kind, rec) => {
    if (!rec || !rec.alarm || !isTimeHHmm(rec.alarm.time)) return NaN;
    const dstr = kind === 'item' ? rec.date : rec.alarm.date;
    if (!isYmd(dstr)) return NaN;
    const [y, m, d] = dstr.split('-').map(Number);
    const [hh, mm] = rec.alarm.time.split(':').map(Number);
    const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return NaN;
    return dt.getTime();
  };

  // 闹钟调度源的轻摘要：服务端 /api/alarms 与浏览器本地 feed 同步共用同一形状，
  // 可选字段稀疏（没有就不写键），避免两边各写一份后漂移
  const alarmFeedEntry = (kind, rec) => {
    const o = kind === 'item'
      ? { id: rec.id, date: rec.date, slot: rec.slot, title: rec.title, alarm: { time: rec.alarm.time } }
      : { id: rec.id, week: rec.week, title: rec.title, alarm: { date: rec.alarm.date, time: rec.alarm.time } };
    if (rec.note) o.note = rec.note;
    if (rec.doneAt) o.doneAt = rec.doneAt;
    return o;
  };

  // 按内容单位与时段给的快捷时刻（kind 与 slot 分开传：规划条目没有时段）
  const alarmPresets = (kind, slot) =>
    kind === 'plan' ? ['09:00', '14:00', '20:00']
      : slot === 'pm' ? ['13:30', '14:00', '15:30']
        : slot === 'eve' ? ['19:30', '20:00', '21:00']
          : ['08:30', '09:30', '10:30'];

  return {
    SLOTS, SLOT_LABELS, groupKey, byOrder,
    compareArrangements, slotForHour, normalizeOrder, placeItem,
    ymdOf, parseYmd, isYmd, isTimeHHmm, alarmDueMs, alarmFeedEntry, alarmPresets,
  };
});

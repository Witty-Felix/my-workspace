/* 闹钟提醒端到端自检：真服务、真浏览器、真触屏。
   覆盖三层：
     A. 接口契约与校验（400 不半写、404 优先、稀疏清除、跨周聚合、导出）
     B. 电脑端 1440（鼠标）：A 内联拨时带、防抖写、拖拽隔离、规划行内联与周几、顶部横幅与推迟不改设定
     C. 手机端 390（真触屏）：B 卡片零常驻闹钟钮、编辑框开关保存、就地编辑开关不退出、原生 dialog 叠放不丢草稿、顺手划掉跨日可见
   跑法：npm run smoke:alarm */
import { startHarness } from './lib/harness.mjs';
import { layoutCheck } from './lib/layout-check.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (m) => { console.log('  ✓ ' + m); pass++; };
const bad = (m) => { console.log('  ✗ ' + m); fail++; };
const check = (cond, m) => { if (cond) ok(m); else bad(m); };

const pad2 = (n) => String(n).padStart(2, '0');
function ymdOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function pastHHmm(secAgo = 60) {
  const d = new Date(Date.now() - secAgo * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
// 距当前至少 3 小时的时刻（落在未来 3 小时或过去 ~21 小时），避开测试运行窗口内真触发
function safePlanHHmm() {
  const d = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function isoWeekOf(date) {
  const t = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  t.setDate(t.getDate() + 3 - ((t.getDay() + 6) % 7));
  const week1 = new Date(t.getFullYear(), 0, 4);
  const w = 1 + Math.round(((t - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
  return `${t.getFullYear()}-W${pad2(w)}`;
}

const todayStr = ymdOffset(0);

async function apiJ(base, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { st: res.status, body: await res.json() };
}

function normExpr(expr) {
  const t = expr.trim();
  return (t.startsWith('.') || t.startsWith('#') || t.startsWith('['))
    ? `document.querySelector(${JSON.stringify(t)})` : expr;
}

async function clickMouse(h, rawExpr) {
  const expr = normExpr(rawExpr);
  const r = await h.js(`(() => {
    const el = ${expr};
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height };
  })()`);
  if (!r || r.w < 1) throw new Error('鼠标点击目标不可见: ' + rawExpr);
  await sleep(40);
  await h.mouse('mouseMoved', r.x, r.y, 0);
  await h.mouse('mousePressed', r.x, r.y, 1);
  await sleep(30);
  await h.mouse('mouseReleased', r.x, r.y, 0);
  await sleep(80);
  return true;
}

async function tapTouch(h, rawExpr) {
  const expr = normExpr(rawExpr);
  const r = await h.js(`(() => {
    const el = ${expr};
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height };
  })()`);
  if (!r || r.w < 1) throw new Error('触屏点击目标不可见: ' + rawExpr);
  await sleep(40);
  await h.touch('touchStart', r.x, r.y);
  await sleep(35);
  await h.touch('touchEnd', r.x, r.y);
  await sleep(110);
  return true;
}

/* ================= A. 接口与契约 ================= */
console.log('== A. 闹钟接口契约与校验 ==');
const hApi = await startHarness({ work: '.alarm-api-smoke', port: 8201, fixture: false, emptyData: true, emulate: { width: 1440, height: 900, mobile: false } });
try {
  await hApi.ready();
  const B = hApi.BASE;
  const r1 = await apiJ(B, 'POST', '/api/items', { date: todayStr, slot: 'pm', title: '接口闹钟卡', alarm: { time: '14:00' } });
  check(r1.st === 201 && r1.body.item.alarm?.time === '14:00', 'POST /api/items 带 alarm 创建成功');
  const iid = r1.body.item.id;
  const r2 = await apiJ(B, 'PATCH', `/api/items/${iid}`, { title: '半写测试名', alarm: { time: '9:99' } });
  const afterBad = await apiJ(B, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  const rowAfter = afterBad.body.items.find((x) => x.id === iid);
  check(r2.st === 400 && rowAfter.title === '接口闹钟卡' && rowAfter.alarm?.time === '14:00', '坏时间返回 400 且同请求标题未被半写');

  const r404 = await apiJ(B, 'PATCH', '/api/items/not-exist', { alarm: { time: 'bad' } });
  check(r404.st === 404, '不存在对象先回 404 再谈字段校验');

  await apiJ(B, 'PATCH', `/api/items/${iid}`, { title: '只改标题' });
  const afterTitle = await apiJ(B, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(afterTitle.body.items.find((x) => x.id === iid).alarm?.time === '14:00', 'PATCH 不传 alarm 时保留原闹钟');

  await apiJ(B, 'PATCH', `/api/items/${iid}`, { alarm: null });
  const afterNull = await apiJ(B, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  const exp = await apiJ(B, 'GET', '/api/export');
  check(!('alarm' in afterNull.body.items.find((x) => x.id === iid)) && !('alarm' in exp.body.items.find((x) => x.id === iid)), 'alarm:null 稀疏清除，导出文件不带 null 残留');

  const rpBad = await apiJ(B, 'POST', '/api/plan', { week: '2026-W52', title: '坏规划闹钟', alarm: { time: '20:00' } });
  const rpOk = await apiJ(B, 'POST', '/api/plan', { week: '2026-W52', title: '好规划闹钟', alarm: { date: todayStr, time: '20:30' } });
  check(rpBad.st === 400 && rpOk.st === 201 && rpOk.body.plan.alarm.date === todayStr, '规划闹钟强制 date 合法（YYYY-MM-DD）+ time');

  const p2 = await apiJ(B, 'POST', '/api/plan', { week: '2099-W10', title: '远期规划闹钟', alarm: { date: '2099-03-05', time: '08:00' } });
  const ag = await apiJ(B, 'GET', '/api/alarms');
  check(ag.body.plan.some((x) => x.id === p2.body.plan.id) && ag.body.items.length === 0 && ag.body.plan.every((x) => x.alarm), 'GET /api/alarms 跨周聚合返回全部带闹钟记录');
  check(hApi.errors.length === 0, '接口阶段无浏览器异常');
} finally {
  await hApi.stop();
}

/* ================= B. 电脑端 1440 A 方案 ================= */
console.log('\n== B. 电脑端（1440×900，鼠标）方案 A ==');
const hD = await startHarness({ work: '.alarm-d-smoke', port: 8202, fixture: false, emptyData: true, emulate: { width: 1440, height: 900, mobile: false } });
try {
  // 先造数据再进页面：两张本周卡（含今天）+ 两条规划
  const c1 = await apiJ(hD.BASE, 'POST', '/api/items', { date: todayStr, slot: 'am', title: '晨间安排甲' });
  const c2 = await apiJ(hD.BASE, 'POST', '/api/items', { date: todayStr, slot: 'pm', title: '午后安排乙' });
  const isoW = isoWeekOf(new Date());
  const pl1 = await apiJ(hD.BASE, 'POST', '/api/plan', { week: isoW, title: '本周重点规划一' });
  const planId = pl1.body.plan.id;

  await hD.ready();

  check(await hD.js(`document.querySelectorAll('#week .card > .alm-btn').length >= 2`), '桌面卡片有常驻「定闹钟」入口按钮');
  check(await hD.js(`!document.getElementById('editor').open`), '初始未打开编辑弹框');

  await clickMouse(hD, `document.querySelector('#week .card .alm-btn')`);
  check(await hD.js(`!!document.querySelector('#week .card .alm-inline') && !document.getElementById('editor').open`), '点卡片定闹钟按钮就地展开拨时带，不弹编辑框');

  const beforeT = await hD.js(`document.querySelector('#week .alm-inline .alm-val').textContent`);
  await clickMouse(hD, `document.querySelector('#week .alm-inline [data-d="15"]')`);
  await clickMouse(hD, `document.querySelector('#week .alm-inline [data-d="15"]')`);
  const afterT = await hD.js(`document.querySelector('#week .alm-inline .alm-val').textContent`);
  check(beforeT !== afterT, `步进器连点更新时刻文字（${beforeT} → ${afterT}）且内联面板不被重建销毁`);
  await sleep(650);
  const listAfterStep = await apiJ(hD.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(listAfterStep.body.items.some((x) => x.alarm && x.alarm.time === afterT), '300ms 防抖合并后 PATCH 落盘成功');

  await clickMouse(hD, `document.querySelector('#week .alm-inline .alm-preset')`);
  await sleep(350);
  const presetVal = await hD.js(`document.querySelector('#week .alm-inline .alm-val').textContent`);
  const listAfterPreset = await apiJ(hD.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(listAfterPreset.body.items.some((x) => x.alarm?.time === presetVal), '点快捷时刻立即保存到服务端');
  check(await hD.js(`!!document.querySelector('#week .alm-btn.open')`), '内联拨时带展开时卡片按钮带 open 状态');

  // 拖拽隔离：在闹钟按钮上 pointerdown + 移动不应进入拖拽
  await hD.js(`(() => {
    const b = document.querySelector('#week .alm-btn');
    const r = b.getBoundingClientRect();
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 77, clientX: r.x + 4, clientY: r.y + 4, pointerType: 'mouse', button: 0 }));
    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 77, clientX: r.x + 60, clientY: r.y + 40, pointerType: 'mouse', buttons: 1 }));
    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 77, clientX: r.x + 60, clientY: r.y + 40, pointerType: 'mouse', button: 0 }));
  })()`);
  await sleep(150);
  check(await hD.js(`!document.body.classList.contains('dragging')`), '在闹钟按钮上按下并滑动不会误触卡片拖拽');

  // 点卡片空白处收起内联，再开规划浮窗试规划铃铛
  await clickMouse(hD, `document.querySelector('.day-head')`);
  await clickMouse(hD, `document.getElementById('planBtn')`);
  check(await hD.js(`!!document.querySelector('.pw .pw-alm-btn')`), '规划浮窗行内常显闹钟小铃按钮');
  await clickMouse(hD, `document.querySelector('.pw .pw-alm-btn')`);
  check(await hD.js(`!!document.querySelector('.pw .pw-content > .alm-inline')`), '点规划行铃铛在 .pw 内就地展开拨时带（不被当成点外关闭浮窗）');
  check(await hD.js(`!!document.querySelector('.pw')`), '内联展开时规划浮窗保持打开');

  // 选周几（周三 index 2）与预设
  await clickMouse(hD, `document.querySelector('.pw .alm-inline .alm-day[data-day="2"]')`);
  await clickMouse(hD, `document.querySelector('.pw .alm-inline .alm-preset[data-time="14:00"]')`);
  await sleep(350);
  const plAfter = await apiJ(hD.BASE, 'GET', `/api/plan?week=${isoW}`);
  const pr = plAfter.body.plan.find((x) => x.id === planId);
  check(pr && pr.alarm && pr.alarm.time === '14:00' && /^\d{4}-\d{2}-\d{2}$/.test(pr.alarm.date), `规划闹钟写入具体日期与时刻（${pr?.alarm?.date} ${pr?.alarm?.time}）`);
  // 验证选周几对应的日期确实落在周三
  const wd = new Date(pr.alarm.date + 'T00:00:00').getDay();
  check(wd === 3, '所选周几「三」换算成日期后确实是星期三');
  check(await hD.js(`!!document.querySelector('.pw-row .pw-al-tag')`), '规划首次设闹钟后行内出现时刻签');

  // 点第二下铃铛收起
  await clickMouse(hD, `document.querySelector('.pw .pw-alm-btn')`);
  check(await hD.js(`!document.querySelector('.pw .alm-inline')`), '再点一次铃铛收起内联拨时带');

  // 规划「取消闹钟」：高亮与时刻签一起移除，服务端字段清掉
  await clickMouse(hD, `document.querySelector('.pw .pw-alm-btn')`);
  await clickMouse(hD, `document.querySelector('.pw .alm-clear')`);
  await sleep(350);
  const planCleared = await apiJ(hD.BASE, 'GET', `/api/plan?week=${isoW}`);
  check(await hD.js(`!document.querySelector('.pw-row .pw-al-tag') && !document.querySelector('.pw-alm-btn.has')`)
    && !planCleared.body.plan.find((x) => x.id === planId).alarm, '规划「取消闹钟」后高亮与时刻签移除且服务端字段清掉');

  // 安排「取消闹钟」：按钮回到未设态，面板与高亮类都收掉
  // 先收起规划浮窗：测试卡放在「今天」列，周五/周六靠右会被 .pw 浮窗盖住按钮，按坐标点鼠标会点在浮窗上
  if (await hD.js(`!!document.querySelector('.pw')`)) {
    await clickMouse(hD, `document.getElementById('planBtn')`);
    await sleep(150);
  }
  const c2Expr = (sel) => `Array.from(document.querySelectorAll('#week .card')).find((c) => c.querySelector('.title')?.textContent === '午后安排乙').querySelector('${sel}')`;
  await clickMouse(hD, c2Expr('.alm-btn'));
  await clickMouse(hD, c2Expr('.alm-inline .alm-preset'));
  await sleep(350);
  check(await hD.js(`(${c2Expr('.alm-btn')}).classList.contains('has')`), '安排设闹钟后按钮变高亮黄底');
  await clickMouse(hD, c2Expr('.alm-inline .alm-clear'));
  await sleep(350);
  const c2After = await apiJ(hD.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(await hD.js(`(() => { const b = ${c2Expr('.alm-btn')}; return !b.classList.contains('has') && !b.classList.contains('open') && !document.querySelector('#week .alm-inline'); })()`)
    && !c2After.body.items.find((x) => x.id === c2.body.item.id).alarm, '安排「取消闹钟」后面板收起、按钮回未设态且服务端字段清掉');

  // 桌面编辑弹框不含闹钟分区（方案 B 仅手机），保存标题不能清掉原有闹钟
  await clickMouse(hD, `document.querySelector('#week .card .title')`);
  check(await hD.js(`document.getElementById('editor').open && !document.getElementById('almEdBox')`), '桌面编辑弹框不插入闹钟分区（仅手机方案 B）');
  await clickMouse(hD, `document.querySelector('#editor .btn.primary')`);
  await sleep(450);
  const afterDeskEd = await apiJ(hD.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(afterDeskEd.body.items.find((x) => x.id === c1.body.item.id).alarm?.time === presetVal, '桌面编辑弹框保存后原有闹钟保留（PATCH 不带 alarm）');

  // 超过 15 分钟的旧点静默跳过，不弹横幅
  await apiJ(hD.BASE, 'POST', '/api/items', { date: todayStr, slot: 'eve', title: '超时已久安排', alarm: { time: pastHHmm(1800) } });
  await hD.js(`WBAlarm.refreshFeedNow()`);
  await sleep(450);
  check(await hD.js(`!Array.from(document.querySelectorAll('.alm-banner')).some((b) => b.textContent.includes('超时已久安排'))`), '超过 15 分钟的旧闹钟静默跳过不弹横幅');

  // 多标签去重：另一个标签先报 fired 的同一实例，本页不再重复响
  const dupTime = pastHHmm(50);
  const dup = await apiJ(hD.BASE, 'POST', '/api/items', { date: todayStr, slot: 'eve', title: '别标签已响过', alarm: { time: dupTime } });
  const dupId = dup.body.item.id;
  await hD.js(`(() => {
    const at = WBDomain.alarmDueMs('item', { date: '${todayStr}', alarm: { time: '${dupTime}' } });
    const bc = new BroadcastChannel('wb-alarm');
    bc.postMessage({ type: 'fired', key: 'i:${dupId}@' + at });
    bc.close();
  })()`);
  await sleep(150);
  await hD.js(`WBAlarm.refreshFeedNow()`);
  await sleep(500);
  check(await hD.js(`!Array.from(document.querySelectorAll('.alm-banner')).some((b) => b.textContent.includes('别标签已响过'))`), 'BroadcastChannel 已响过的同一实例本页不再重复响');

  // 触发真实到点：把时间设在 60 秒前（处于 15 分钟补响窗口内），重拉 feed 立即触发顶部横幅
  await apiJ(hD.BASE, 'PATCH', `/api/items/${c1.body.item.id}`, { alarm: { time: pastHHmm(60) } });
  await hD.js(`WBAlarm.refreshFeedNow()`);
  await sleep(500);
  check(await hD.js(`!!document.querySelector('.alm-banner') && document.querySelector('.alm-b-title')?.textContent === '晨间安排甲'`), '到点触发电脑端顶部便利贴横幅（内容对应、非模态）');
  check(await hD.js(`!document.getElementById('ringDialog') || !document.getElementById('ringDialog').open`), '电脑端到点不弹手机模态响铃框');

  // 推迟：点「10 分钟后再响」关闭横幅且服务端 alarm.time 不被篡改
  await clickMouse(hD, `.alm-banner [data-ract="snooze"]`);
  const afterSnoozeApi = await apiJ(hD.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  const c1AfterSnooze = afterSnoozeApi.body.items.find((x) => x.id === c1.body.item.id);
  check(!(await hD.js(`!!document.querySelector('.alm-banner')`)) && c1AfterSnooze.alarm.time === pastHHmm(60) && !c1AfterSnooze.doneAt, '「10 分钟后再响」关闭横幅，不篡改设定时刻、不标完成');

  // 推迟期间勾完成再取消：改名/改完成态不清临时推迟，不因原定时刻已过立刻又响
  await clickMouse(hD, `document.querySelector('#week .card .tick')`);
  await sleep(350);
  await clickMouse(hD, `document.querySelector('#week .card .tick')`);
  await sleep(350);
  await hD.js(`WBAlarm.refreshFeedNow()`);
  await sleep(500);
  check(await hD.js(`!document.querySelector('.alm-banner')`), '临时推迟不因勾选/取消完成或刷新调度源被清掉而重复响');

  // 布局体检（桌面）
  const badLayout = await layoutCheck(hD.js, ['#week .alm-btn', '.pw .pw-alm-btn']);
  check(badLayout.length === 0, '桌面图标尺寸/命中区/容器高度体检全部达标' + (badLayout.length ? JSON.stringify(badLayout) : ''));
  check(hD.errors.length === 0, '电脑端全流程无 JS 未捕获异常');
} finally {
  await hD.stop();
}

/* ================= C. 手机端 390 B 方案（真触屏） ================= */
console.log('\n== C. 手机端（390×844，真触屏 touchFor）方案 B ==');
const hM = await startHarness({ work: '.alarm-m-smoke', port: 8203, fixture: false, emptyData: true, emulate: { width: 390, height: 844, mobile: true } });
try {
  const cm = await apiJ(hM.BASE, 'POST', '/api/items', { date: todayStr, slot: 'pm', title: '手机卡片测试' });
  const mItemId = cm.body.item.id;
  await hM.ready();

  // 切到手机「当天」页（默认 phonePage='plan'）
  await tapTouch(hM, `document.getElementById('mtabWeek')`);
  check(await hM.js(`!document.getElementById('phone').hidden`), '手机切到「当天」标签显示当天安排列表');
  check(await hM.js(`!!document.querySelector('#pList .card') && !document.querySelector('#pList .alm-btn')`), '手机卡片无常驻定闹钟按钮（纸面干净，方案 B）');

  // 点卡片进编辑框设闹钟
  await tapTouch(hM, `document.querySelector('#pList .card .title')`);
  check(await hM.js(`document.getElementById('editor').open && !!document.getElementById('almEdBox')`), '点卡片打开编辑弹框且包含闹钟分区（运行时插入）');
  await tapTouch(hM, `document.querySelector('#almEdBox [data-alact="sw"]')`);
  await tapTouch(hM, `document.querySelector('#almEdBox [data-time="15:30"]')`);
  check(await hM.js(`document.querySelector('#almEdBox .ed-al-time').value === '15:30'`), '编辑框内点预设时刻填入输入框');
  await tapTouch(hM, `document.querySelector('#editor .btn.primary')`);
  await sleep(700);
  const savedM = await apiJ(hM.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(savedM.body.items.find((x) => x.id === mItemId).alarm?.time === '15:30', '手机编辑框保存后闹钟落盘');
  check(await hM.js(`document.querySelector('#pList .card .alm-mark')?.textContent.includes('15:30')`), '已设闹钟的手机卡片底部显示「15:30 响」小时刻签');

  // 编辑框清空时刻不静默取消闹钟：回落最后合法时刻
  await tapTouch(hM, `document.querySelector('#pList .card .title')`);
  await sleep(250);
  await hM.js(`(() => { const i = document.querySelector('#almEdBox .ed-al-time'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await tapTouch(hM, `document.querySelector('#editor .btn.primary')`);
  await sleep(700);
  const blankEdM = await apiJ(hM.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(blankEdM.body.items.find((x) => x.id === mItemId).alarm?.time === '15:30', '编辑框清空时刻不静默取消闹钟，回落最后合法时刻');

  // 编辑框再打开关掉闹钟
  await tapTouch(hM, `document.querySelector('#pList .card .title')`);
  await tapTouch(hM, `document.querySelector('#almEdBox [data-alact="sw"]')`);
  await tapTouch(hM, `document.querySelector('#editor .btn.primary')`);
  await sleep(700);
  const clearedM = await apiJ(hM.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(!('alarm' in clearedM.body.items.find((x) => x.id === mItemId)), '手机编辑框关闭开关保存后闹钟稀疏删除');

  // 规划就地编辑：点开关不退出编辑，选周几 + 自定义时刻，点外部提交
  const curIso = isoWeekOf(new Date());
  const mp = await apiJ(hM.BASE, 'POST', '/api/plan', { week: curIso, title: '手机规划条目甲' });
  const mpId = mp.body.plan.id;
  await hM.js(`location.reload()`);
  await sleep(1100);

  await tapTouch(hM, `document.querySelector('.mrow[data-id="${mpId}"] .mrt')`);
  check(await hM.js(`!!document.querySelector('.mrow .medit .m-al-box')`), '手机规划点行进就地编辑并包含闹钟块');
  await tapTouch(hM, `document.querySelector('.mrow .m-al-box [data-ma="sw"]')`);
  await sleep(200);
  check(await hM.js(`!!document.querySelector('.mrow .medit')`), '触屏点闹钟开关不会退出就地编辑（焦点保护生效）');
  await tapTouch(hM, `document.querySelector('.mrow .m-al-box [data-mday="4"]')`);
  const planTime = safePlanHHmm();
  await hM.js(`(() => { const i = document.querySelector('.mrow .m-al-time'); i.value = '${planTime}'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await tapTouch(hM, `document.querySelector('#mPlan .pw-card-head')`);
  await sleep(500);
  const mpAfter = await apiJ(hM.BASE, 'GET', `/api/plan?week=${curIso}`);
  const mpSaved = mpAfter.body.plan.find((x) => x.id === mpId);
  check(mpSaved && mpSaved.alarm?.time === planTime && new Date(mpSaved.alarm.date + 'T00:00:00').getDay() === 5, `点外部自动保存闹钟与周五日期（实际 ${mpSaved?.alarm?.date} ${mpSaved?.alarm?.time}）`);
  check(await hM.js(`document.querySelector('.mrow[data-id="${mpId}"] .alm-m-tag')?.textContent.includes('${planTime}')`), `手机规划行下方显示「周五 ${planTime} 提醒」时刻签`);

  // 规划就地编辑清空时刻也不静默取消：回落最后合法时刻
  await tapTouch(hM, `document.querySelector('.mrow[data-id="${mpId}"] .mrt')`);
  await sleep(250);
  await hM.js(`(() => { const i = document.querySelector('.mrow .m-al-box .m-al-time'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await tapTouch(hM, `document.querySelector('#mPlan .pw-card-head')`);
  await sleep(500);
  const mpAfterBlank = await apiJ(hM.BASE, 'GET', `/api/plan?week=${curIso}`);
  check(mpAfterBlank.body.plan.find((x) => x.id === mpId).alarm?.time === planTime, '手机规划清空时刻不静默取消闹钟，回落最后合法时刻');

  // 响铃模态框叠放在编辑框之上且不丢未保存草稿
  await tapTouch(hM, `document.getElementById('mtabWeek')`);
  await tapTouch(hM, `document.querySelector('#pList .card .title')`);
  await hM.js(`document.getElementById('fTitle').value = '草稿还没保存别丢'`);
  await apiJ(hM.BASE, 'PATCH', `/api/items/${mItemId}`, { alarm: { time: pastHHmm(45) } });
  await hM.js(`WBAlarm.refreshFeedNow()`);
  await sleep(600);
  check(await hM.js(`document.getElementById('ringDialog') && document.getElementById('ringDialog').open`), '手机到点弹出原生 <dialog> 响铃卡');
  check(await hM.js(`document.getElementById('editor').open && document.getElementById('fTitle').value === '草稿还没保存别丢'`), '响铃模态叠加在编辑框上方，未保存文字草稿原样保留');
  const badRingLayout = await layoutCheck(hM.js, ['#ringDialog .ring-actions .btn', '#ringDialog .ring-done-btn']);
  check(badRingLayout.length === 0, '手机响铃弹窗图标尺寸与按钮命中区达标' + (badRingLayout.length ? JSON.stringify(badRingLayout) : ''));
  await tapTouch(hM, `#ringDialog [data-ract="ok"]`);
  check(await hM.js(`!document.getElementById('ringDialog').open && document.getElementById('editor').open`), '点「知道了」只关响铃卡，底下编辑框继续保留');
  await tapTouch(hM, `document.getElementById('cancelBtn')`);
  await sleep(250);

  // 跨日「顺手划掉完成」：用户先看别的天，给「今天」的安排定已到时刻 → 划掉后自动切回今天并把该卡滚进屏幕显示划线
  const crossDay = await apiJ(hM.BASE, 'POST', '/api/items', { date: todayStr, slot: 'eve', title: '跨日切换验证卡' });
  const cdId = crossDay.body.item.id;
  const chipsCount = await hM.js(`document.querySelectorAll('#pStrip .chip').length`);
  const curDayIdx = await hM.js(`Array.from(document.querySelectorAll('#pStrip .chip')).findIndex((c) => c.getAttribute('aria-current') === 'date')`);
  const otherChipIdx = (curDayIdx + 1) % chipsCount;
  await tapTouch(hM, `document.querySelectorAll('#pStrip .chip')[${otherChipIdx}]`);
  check(await hM.js(`!document.getElementById('pList').textContent.includes('跨日切换验证卡')`), '前置：手机当天页正显示别天，目标卡不在屏上');

  await apiJ(hM.BASE, 'PATCH', `/api/items/${cdId}`, { alarm: { time: pastHHmm(50) } });
  await hM.js(`WBAlarm.refreshFeedNow()`);
  await sleep(600);
  check(await hM.js(`document.getElementById('ringDialog')?.open && document.querySelector('#ringDialog .ring-title')?.textContent === '跨日切换验证卡'`), '今天的安排到点在手机上弹出响铃卡（即使正在看别天）');
  await tapTouch(hM, `#ringDialog [data-ract="done"]`);
  await sleep(1100);
  const cdServer = await apiJ(hM.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  const cdRow = cdServer.body.items.find((x) => x.id === cdId);
  const cdDom = await hM.js(`(() => {
    const card = Array.from(document.querySelectorAll('#pList .card')).find((c) => c.querySelector('.title')?.textContent === '跨日切换验证卡');
    if (!card) return null;
    const r = card.getBoundingClientRect();
    return { doneCls: card.classList.contains('done'), deco: getComputedStyle(card.querySelector('.title')).textDecorationLine, inView: r.top >= 0 && r.bottom <= window.innerHeight, dayText: document.getElementById('pDay').textContent };
  })()`);
  const cdOk = !!(cdRow && cdRow.doneAt) && !!(cdDom && cdDom.doneCls && cdDom.deco.includes('line-through') && cdDom.inView);
  if (!cdOk) {
    const dbgState = await hM.js(`({ phoneDate, phonePage, today: TODAY, phoneHidden: document.getElementById('phone').hidden, pDay: document.getElementById('pDay').textContent, titles: Array.from(document.querySelectorAll('#pList .title')).map(x=>x.textContent), itemsCount: items.length, ringOpen: document.getElementById('ringDialog')?.open })`);
    console.log('  [debug cd]', JSON.stringify({ serverDone: cdRow && cdRow.doneAt, cdDom, dbgState }));
  }
  check(cdOk, `「顺手划掉完成」自动切回该卡日期：落盘 + 划线 + 可视区内（${cdDom?.dayText}）`);

  // 跨周划掉完成：用户翻到下一周查看，本周另一张卡闹钟到点 → 划掉后自动切回本周
  const crossWeek = await apiJ(hM.BASE, 'POST', '/api/items', { date: todayStr, slot: 'am', title: '跨周切回验证卡' });
  const cwId = crossWeek.body.item.id;
  await tapTouch(hM, `document.getElementById('pNextW')`);
  check(await hM.js(`!document.getElementById('pList').textContent.includes('跨周切回验证卡')`), '前置：手机已翻到下一周，本周目标卡不在屏上');

  await apiJ(hM.BASE, 'PATCH', `/api/items/${cwId}`, { alarm: { time: pastHHmm(40) } });
  await hM.js(`WBAlarm.refreshFeedNow()`);
  await sleep(600);
  await tapTouch(hM, `#ringDialog [data-ract="done"]`);
  await sleep(1200);
  const cwServer = await apiJ(hM.BASE, 'GET', `/api/items?from=${todayStr}&to=${todayStr}`);
  check(!!cwServer.body.items.find((x) => x.id === cwId)?.doneAt && await hM.js(`document.getElementById('pList').textContent.includes('跨周切回验证卡')`), '跨周响铃「顺手划掉完成」自动切回本周且落盘成功');

  // 规划条目到点响铃「顺手划掉完成」：翻到别周也能定位并切回手机规划页显示划线
  const rpWeek = isoWeekOf(new Date());
  const rp = await apiJ(hM.BASE, 'POST', '/api/plan', { week: rpWeek, title: '规划响铃划掉卡', alarm: { date: todayStr, time: pastHHmm(45) } });
  const rpId = rp.body.plan.id;
  await tapTouch(hM, `document.getElementById('pNextW')`);
  await hM.js(`WBAlarm.refreshFeedNow()`);
  await sleep(600);
  check(await hM.js(`document.getElementById('ringDialog')?.open && document.querySelector('#ringDialog .ring-title')?.textContent === '规划响铃划掉卡'`), '规划条目到点在手机弹出响铃卡');
  await tapTouch(hM, `#ringDialog [data-ract="done"]`);
  await sleep(1200);
  const rpAfter = await apiJ(hM.BASE, 'GET', `/api/plan?week=${rpWeek}`);
  const rpRow = rpAfter.body.plan.find((x) => x.id === rpId);
  check(!!rpRow?.doneAt && await hM.js(`document.querySelector('.mrow[data-id="${rpId}"]')?.classList.contains('done') && document.getElementById('mPlanList').textContent.includes('规划响铃划掉卡')`), '规划响铃「顺手划掉完成」切回规划页并落盘划线');

  check(hM.errors.length === 0, '手机端全流程无 JS 未捕获异常');
} finally {
  await hM.stop();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

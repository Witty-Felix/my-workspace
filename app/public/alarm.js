/* 「闹钟」前端模块：桌面 A 内联拨时带 + 顶部横幅；手机 B 编辑框/就地编辑集中设 + 原生 <dialog> 响铃卡。
   通过 WBAlarm.init(deps) 注入依赖，不反向引用 app.js 内部变量。
   数据存记录内嵌可选字段 alarm：安排 { time }；规划 { date, time }（稀疏，无闹钟无此字段）。 */
(function () {
  'use strict';

  const D = window.WBDomain;
  let deps = null;
  let inited = false;

  /* ---------------- 模块内状态 ---------------- */
  let feed = { items: [], plan: [] };        // 跨周调度源（独立于当前查看周）
  let feedSeq = 0;
  let timer = 0;
  const fired = new Set();                   // 已触发实例键，防同刻重响
  const snooze = new Map();                  // bid -> 临时推迟到的毫秒（不改 alarm.time）
  const ringQueue = [];                      // 正在响铃队列
  let ringDlg = null;
  let bannerHost = null;
  let openInline = null;                     // { kind:'item'|'plan', id }
  const pendingWrites = new Map();           // 防抖合并中的内联写：key -> { kind, rec, timer }
  let audioCtx = null;
  let webRingTimer = 0;                      // 循环铃音定时器（纯网页或原生启动失败兜底时使用）
  let channel = null;
  let lastAlarmCtrlDown = 0;
  let edDraft = null;                        // 手机编辑弹框里的闹钟草稿 { on, time }

  /* ---------------- 小工具 ---------------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const DOW_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const DOW_C = ['一', '二', '三', '四', '五', '六', '日'];

  function bellSvg(size, cls) {
    const s = size || 14;
    return `<svg class="alm-ico ${cls || ''}" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/></svg>`;
  }

  function shiftTime(hm, delta) {
    const [h, m] = (D.isTimeHHmm(hm) ? hm : '09:30').split(':').map(Number);
    const total = (((h * 60 + m + delta) % 1440) + 1440) % 1440;
    return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
  }

  function defaultTimeFor(kind, rec) {
    return D.alarmPresets(kind, rec.slot)[1];
  }

  function planDayLabel(dateStr) {
    if (!dateStr) return '';
    return DOW_SHORT[D.parseYmd(dateStr).getDay()];
  }

  function dayIdxOfDate(dateStr, baseMonday) {
    if (!dateStr || !baseMonday) return -1;
    return Math.round((D.parseYmd(dateStr) - baseMonday) / 86400000);
  }

  function todayIdxOf(baseMonday) {
    if (!baseMonday) return -1;
    return Math.round((D.parseYmd(D.ymdOf(new Date())) - baseMonday) / 86400000);
  }

  function bidOf(kind, id) { return (kind === 'item' ? 'i:' : 'p:') + id; }

  /* ---------------- 跨周调度源 feed ---------------- */
  async function refreshFeed() {
    if (!deps) return;
    const seq = ++feedSeq;
    try {
      const data = await deps.api('/api/alarms', { cache: 'no-store' });
      if (seq !== feedSeq) return;   // 已被更新的一次请求顶掉，丢弃旧响应
      feed = { items: data.items || [], plan: data.plan || [] };
      armTimer();
      // 原生壳内：服务端最新 feed 一到手立即同步原生排程（覆盖编辑框保存走 refreshFeedNow 的路径）
      if (window.WBNativeAlarm && typeof window.WBNativeAlarm.onLocalChange === 'function') {
        window.WBNativeAlarm.onLocalChange();
      }
    } catch (_) {
      // 拉取失败静默：保留现有 feed 继续本地定时，不打断界面
    }
  }

  // 本地模型变化立即同步进 feed（权威即时生效，不依赖盲定时 GET，避开与在途写请求的竞态）
  function notifyLocalChange(kind, rec, idHint) {
    const list = kind === 'item' ? feed.items : feed.plan;
    const id = rec ? rec.id : idHint;
    if (!id) return;
    const idx = list.findIndex((x) => x.id === id);
    const prev = idx >= 0 ? list[idx] : null;
    if (!rec || !rec.alarm) {
      if (idx >= 0) list.splice(idx, 1);
    } else {
      const snap = D.alarmFeedEntry(kind, rec);
      if (kind === 'plan' && !rec.week) delete snap.week;
      if (idx >= 0) list[idx] = snap; else list.push(snap);
    }
    const bid = bidOf(kind, id);
    if (!rec || !rec.alarm) snooze.delete(bid);
    else if (prev && prev.alarm && (prev.alarm.time !== rec.alarm.time || (prev.alarm.date || '') !== (rec.alarm.date || ''))) snooze.delete(bid);
    if (!rec || !rec.alarm || rec.doneAt) {
      let removed = false;
      for (let i = ringQueue.length - 1; i >= 0; i--) {
        if (ringQueue[i].bid === bid) { ringQueue.splice(i, 1); removed = true; }
      }
      if (removed) renderRings();
    }
    armTimer();
    // 原生壳内：本地改动立即同步进原生 AlarmManager + 持久存储，不等 300ms 写防抖或网络返回
    if (window.WBNativeAlarm && typeof window.WBNativeAlarm.onLocalChange === 'function') {
      window.WBNativeAlarm.onLocalChange();
    }
  }

  /* ---------------- 写回服务端（乐观本地 + enqueueWrite 串行） ---------------- */
  function persistAlarm(kind, rec, immediate) {
    const k = bidOf(kind, rec.id);
    const prev = pendingWrites.get(k);
    if (prev) clearTimeout(prev.timer);
    if (rec.id.startsWith('tmp-')) {
      pendingWrites.delete(k);
      notifyLocalChange(kind, rec);
      deps.savePlanRow(rec, false);
      return;
    }
    if (!immediate) {
      const t = setTimeout(() => flushPending(k), 300);
      pendingWrites.set(k, { kind, rec, timer: t });
      return;
    }
    pendingWrites.delete(k);
    sendAlarmPatch(kind, rec);
  }

  function flushPending(k) {
    const p = pendingWrites.get(k);
    if (!p) return;
    clearTimeout(p.timer);
    pendingWrites.delete(k);
    sendAlarmPatch(p.kind, p.rec);
  }

  function flushAllPending() {
    for (const k of Array.from(pendingWrites.keys())) flushPending(k);
  }

  function sendAlarmPatch(kind, rec) {
    const snapshot = rec.alarm ? { ...rec.alarm } : null;
    notifyLocalChange(kind, rec);   // 本地 feed 立即更新（含移除取消项与已划掉项）
    deps.enqueueWrite(async () => {
      const url = kind === 'item' ? `/api/items/${rec.id}` : `/api/plan/${rec.id}`;
      await deps.api(url, { method: 'PATCH', body: JSON.stringify({ alarm: snapshot }) });
      deps.clearPrefetch();
    });
  }

  /* ---------------- 桌面 A：卡片内联拨时带 ---------------- */
  function closeCardInlines(exceptCard) {
    document.querySelectorAll('.card > .alm-inline').forEach((el) => {
      if (el.parentElement !== exceptCard) el.remove();
    });
    document.querySelectorAll('.alm-btn.open').forEach((b) => {
      if (!exceptCard || !exceptCard.contains(b)) b.classList.remove('open');
    });
  }

  function paintCardBtn(btn, item) {
    const isOpen = !!(openInline && openInline.kind === 'item' && openInline.id === item.id);
    btn.classList.toggle('has', !!item.alarm);
    btn.classList.toggle('open', isOpen);
    btn.setAttribute('aria-expanded', String(isOpen));
    btn.title = item.alarm ? `闹钟 ${item.alarm.time}（点击修改）` : '定闹钟';
    btn.innerHTML = bellSvg(13) + (item.alarm
      ? `<span class="alm-t">${item.alarm.time}</span>` : '<span>定闹钟</span>');
  }

  function decorateCard(card, item, isMobile) {
    if (!inited) return;
    if (isMobile) {
      if (item.alarm) {
        const p = document.createElement('p');
        p.className = 'alm-mark';
        p.innerHTML = bellSvg(12) + `<span>${item.alarm.time} 响</span>`;
        card.appendChild(p);
      }
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'alm-btn';
    paintCardBtn(btn, item);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      toggleCardInline(card, item, btn);
    });
    card.appendChild(btn);

    if (openInline && openInline.kind === 'item' && openInline.id === item.id) {
      card.appendChild(buildInlinePanel('item', item, btn));
    }
  }

  function toggleCardInline(card, item, btn) {
    const existing = card.querySelector(':scope > .alm-inline');
    if (existing) {
      existing.remove();
      openInline = null;
      flushAllPending();
      paintCardBtn(btn, item);
      return;
    }
    flushAllPending();
    closeCardInlines(card);
    closePlanInlines();
    openInline = { kind: 'item', id: item.id };
    if (!card.querySelector(':scope > .alm-inline')) {
      card.appendChild(buildInlinePanel('item', item, btn));
    }
    paintCardBtn(btn, item);
  }

  function closePlanInlines() {
    document.querySelectorAll('.pw-content > .alm-inline').forEach((el) => el.remove());
    document.querySelectorAll('.pw-alm-btn.open').forEach((b) => {
      b.classList.remove('open');
      b.setAttribute('aria-expanded', 'false');
    });
  }

  function closeInline() {
    if (!openInline && !document.querySelector('.alm-inline')) return;
    flushAllPending();
    openInline = null;
    closeCardInlines(null);
    closePlanInlines();
  }

  function buildInlinePanel(kind, rec, btnEl) {
    const box = document.createElement('div');
    box.className = 'alm-inline';
    box.dataset.almPart = 'inline';
    box.addEventListener('click', (e) => e.stopPropagation());

    const baseMonday = kind === 'plan' ? deps.getWeekStart() : null;
    let dayIdx = 0;
    if (kind === 'plan') {
      const existingIdx = rec.alarm ? dayIdxOfDate(rec.alarm.date, baseMonday) : -1;
      const tIdx = todayIdxOf(baseMonday);
      dayIdx = existingIdx >= 0 && existingIdx < 7 ? existingIdx : (tIdx >= 0 && tIdx < 7 ? tIdx : 0);
    }

    box.innerHTML =
      `<div class="alm-in-head">${kind === 'plan' ? '周几 + 几点（虚线圈今天）' : '几点响铃 · 点完即存'}</div>` +
      (kind === 'plan' ? `<div class="alm-days">${DOW_C.map((d, i) => {
        const todayMark = i === todayIdxOf(baseMonday) ? ' today' : '';
        const on = i === dayIdx ? ' on' : '';
        return `<button type="button" class="alm-day${on}${todayMark}" data-day="${i}" aria-label="周${d}">${d}</button>`;
      }).join('')}</div>` : '') +
      `<div class="alm-stepper">` +
        `<button type="button" class="alm-step" data-d="-15" aria-label="提前 15 分钟">−</button>` +
        `<span class="alm-val">${rec.alarm ? rec.alarm.time : defaultTimeFor(kind, rec)}</span>` +
        `<button type="button" class="alm-step" data-d="15" aria-label="延后 15 分钟">＋</button>` +
      `</div>` +
      `<div class="alm-qp">${D.alarmPresets(kind, rec.slot).map((t) =>
        `<button type="button" class="alm-mini alm-preset" data-time="${t}">${t}</button>`).join('')}</div>` +
      `<div class="alm-in-foot">` +
        `<input type="time" class="alm-time-in" value="${rec.alarm ? rec.alarm.time : defaultTimeFor(kind, rec)}" aria-label="自定义时刻">` +
        `<button type="button" class="alm-link alm-clear" ${rec.alarm ? '' : 'hidden'}>取消闹钟</button>` +
      `</div>`;

    const valEl = box.querySelector('.alm-val');
    const timeIn = box.querySelector('.alm-time-in');
    const clearBtn = box.querySelector('.alm-clear');


    const syncView = () => {
      const cur = rec.alarm ? rec.alarm.time : defaultTimeFor(kind, rec);
      valEl.textContent = cur;
      if (document.activeElement !== timeIn) timeIn.value = cur;
      box.querySelectorAll('.alm-preset').forEach((b) => b.classList.toggle('on', !!(rec.alarm && rec.alarm.time === b.dataset.time)));
      clearBtn.hidden = !rec.alarm;
      if (kind === 'plan') {
        box.querySelectorAll('.alm-day').forEach((b) => b.classList.toggle('on', Number(b.dataset.day) === dayIdx));
        paintPlanAlarmUI(rec);
      } else if (btnEl) {
        paintCardBtn(btnEl, rec);
      }
    };

    const commitTime = (newTime, immediate) => {
      const payload = { time: newTime };
      if (kind === 'plan') {
        const d = new Date(baseMonday.getTime());
        d.setDate(d.getDate() + dayIdx);
        payload.date = D.ymdOf(d);
      }
      rec.alarm = payload;
      persistAlarm(kind, rec, immediate);
      syncView();
    };

    box.querySelectorAll('.alm-step').forEach((b) => {
      b.addEventListener('click', () => {
        const cur = rec.alarm ? rec.alarm.time : defaultTimeFor(kind, rec);
        commitTime(shiftTime(cur, Number(b.dataset.d)), false);
      });
    });
    box.querySelectorAll('.alm-preset').forEach((b) => {
      b.addEventListener('click', () => commitTime(b.dataset.time, true));
    });
    box.querySelectorAll('.alm-day').forEach((b) => {
      b.addEventListener('click', () => {
        dayIdx = Number(b.dataset.day);
        if (rec.alarm) commitTime(rec.alarm.time, true);
        else syncView();
      });
    });
    timeIn.addEventListener('change', () => {
      if (D.isTimeHHmm(timeIn.value)) commitTime(timeIn.value, true);
    });
    clearBtn.addEventListener('click', () => {
      const keepBtn = btnEl;
      delete rec.alarm;
      persistAlarm(kind, rec, true);
      if (kind === 'item' && keepBtn) {
        const panel = box;
        panel.remove();
        openInline = null;
        paintCardBtn(keepBtn, rec);
      } else {
        closeInline();
        paintPlanAlarmUI(rec);
      }
    });
    return box;
  }

  /* ---------------- 规划行铃铛与时刻签 ---------------- */
  function planAlarmLabel(alarm) {
    return `${planDayLabel(alarm.date)} ${alarm.time}`;
  }

  function planAlarmTitle(alarm) {
    return `闹钟 ${planAlarmLabel(alarm)}`;
  }

  function makePlanTag(tagName, cls, alarm, suffix) {
    const tag = document.createElement(tagName);
    tag.className = cls;
    tag.innerHTML = bellSvg(11);
    const span = document.createElement('span');
    span.textContent = planAlarmLabel(alarm) + (suffix || '');
    tag.appendChild(span);
    return tag;
  }

  function decoratePlanRow(wrap, p) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-alm-btn';
    btn.title = p.alarm ? planAlarmTitle(p.alarm) : '定闹钟';
    btn.setAttribute('aria-label', '定闹钟');
    btn.innerHTML = bellSvg(14);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.pw-row');
      const content = row ? row.querySelector('.pw-content') : null;
      if (!content) return;
      deps.flushPlanEdit();
      const wasOpen = openInline && openInline.kind === 'plan' && openInline.id === p.id;
      closeInline();
      if (!wasOpen) {
        openInline = { kind: 'plan', id: p.id };
        paintPlanRow(wrap, content, p);
      }
    });
    const del = wrap.querySelector('.pw-del');
    if (del) wrap.insertBefore(btn, del); else wrap.appendChild(btn);
    btn.classList.toggle('has', !!p.alarm);
  }

  // 桌面规划行外观：铃铛提示 + 时刻签（首次设、改时刻、取消都走这里；不碰内联拨时带）
  function paintDesktopPlanRow(row, p) {
    const btn = row.querySelector('.pw-alm-btn');
    if (btn) {
      btn.classList.toggle('has', !!p.alarm);
      btn.title = p.alarm ? planAlarmTitle(p.alarm) : '定闹钟';
    }
    const content = row.querySelector('.pw-content');
    if (!content) return;
    content.querySelectorAll('.pw-al-tag').forEach((el) => el.remove());
    if (p.alarm && !content.querySelector('.pw-edit')) {
      const rc = content.querySelector('.pw-rc') || content;
      rc.appendChild(makePlanTag('div', 'pw-al-tag', p.alarm));
    }
  }

  function paintPhonePlanTag(content, p) {
    if (!inited || !content) return;
    content.querySelectorAll('.alm-m-tag').forEach((el) => el.remove());
    if (!p.alarm || content.querySelector('.medit')) return;
    content.appendChild(makePlanTag('p', 'alm-m-tag', p.alarm, ' 提醒'));
  }

  // 规划数据同时渲染在桌面浮窗与手机整页：写操作后统一重画这两处
  function paintPlanAlarmUI(p) {
    if (!inited) return;
    document.querySelectorAll('.pw-row').forEach((row) => {
      if (row.dataset.id === p.id) paintDesktopPlanRow(row, p);
    });
    document.querySelectorAll('.mrow').forEach((row) => {
      if (row.dataset.id !== p.id) return;
      const content = row.querySelector('.mrc');
      if (content) paintPhonePlanTag(content, p);
    });
  }

  function paintPlanRow(wrap, content, p) {
    if (!inited || !wrap || !content) return;
    const isOpen = !!(openInline && openInline.kind === 'plan' && openInline.id === p.id && !content.querySelector('.pw-edit'));
    content.querySelectorAll('.alm-inline').forEach((el) => el.remove());
    const btn = wrap.querySelector('.pw-alm-btn');
    if (btn) {
      btn.classList.toggle('open', isOpen);
      btn.setAttribute('aria-expanded', String(isOpen));
    }
    paintDesktopPlanRow(wrap, p);
    if (isOpen) content.appendChild(buildInlinePanel('plan', p, null));
  }

  /* ---------------- 手机 B：编辑弹框里的闹钟分区 ---------------- */
  const ED_PRESETS = ['08:30', '09:30', '12:30', '14:00', '15:30', '20:00'];

  function mountEditorBox(item) {
    if (!inited) return;
    const seg = document.getElementById('seg');
    if (!seg) return;
    let box = document.getElementById('almEdBox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'almEdBox';
      box.className = 'ed-alarm-box';
      seg.insertAdjacentElement('afterend', box);
      bindEditorBoxEvents(box);
    }
    const initial = item && item.alarm ? item.alarm.time : '14:00';
    edDraft = {
      on: !!(item && item.alarm),
      time: initial,
      validTime: D.isTimeHHmm(initial) ? initial : '14:00',
    };
    paintEditorBox(box);
    deps.fitEditorSoon();
  }

  function bindEditorBoxEvents(box) {
    box.addEventListener('click', (e) => {
      const t = e.target.closest('[data-alact]');
      if (!t || !edDraft) return;
      if (t.dataset.alact === 'sw') {
        edDraft.on = !edDraft.on;
        paintEditorBox(box);
      } else if (t.dataset.alact === 'preset') {
        edDraft.on = true;
        edDraft.time = t.dataset.time;
        edDraft.validTime = t.dataset.time;
        paintEditorBox(box);
      }
    });
    box.addEventListener('input', (e) => {
      if (!e.target.classList.contains('ed-al-time') || !edDraft) return;
      edDraft.time = e.target.value;
      if (D.isTimeHHmm(e.target.value)) edDraft.validTime = e.target.value;
    });
  }

  function paintEditorBox(box) {
    if (!edDraft) return;
    box.innerHTML =
      `<div class="ed-al-top">${bellSvg(15)}<b>定闹钟提醒</b><span class="sp"></span>` +
      `<span class="ed-al-state">${edDraft.on ? '已开启' : '已关闭'}</span>` +
      `<button type="button" class="alm-switch ${edDraft.on ? 'on' : ''}" data-alact="sw" role="switch" aria-checked="${edDraft.on}" aria-label="定闹钟提醒开关"><i></i></button></div>` +
      `<div class="ed-al-body" ${edDraft.on ? '' : 'hidden'}>` +
        `<input type="time" class="in ed-al-time" value="${edDraft.time}" aria-label="闹钟时刻">` +
        `<div class="ed-al-presets">${ED_PRESETS.map((t) =>
          `<button type="button" class="${edDraft.time === t ? 'on' : ''}" data-alact="preset" data-time="${t}">${t}</button>`).join('')}</div>` +
      `</div>`;
  }

  function readEditorDraft() {
    // 编辑框里的闹钟分区只属于手机 B；桌面端 PATCH/POST 不带 alarm 字段
    if (!inited || !deps.isNarrow()) return undefined;
    if (!edDraft || !edDraft.on) return null;
    // 输入框被清空等无效时刻不静默取消，回落到最后一次合法时刻
    const t = D.isTimeHHmm(edDraft.time) ? edDraft.time : edDraft.validTime;
    return { time: t };
  }

  /* ---------------- 手机 B：规划就地编辑里的闹钟块 ---------------- */
  function sameAlarm(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.time === b.time && (a.date || '') === (b.date || '');
  }

  function buildPlanEditor(p) {
    const box = document.createElement('div');
    box.className = 'm-al-box';
    const initialTime = p.alarm ? p.alarm.time : '20:00';
    let time = initialTime;
    let validTime = D.isTimeHHmm(initialTime) ? initialTime : '20:00';
    const baseMonday = deps.getWeekStart();
    let dayIdx = Math.max(0, todayIdxOf(baseMonday));
    if (p.alarm) {
      const idx = dayIdxOfDate(p.alarm.date, baseMonday);
      dayIdx = idx >= 0 && idx < 7 ? idx : dayIdx;
    }
    if (dayIdx < 0 || dayIdx > 6) dayIdx = 0;
    let on = !!p.alarm;

    // 只在非输入控件 pointerdown 阻止焦点转移，避免 iOS 点按钮 relatedTarget=null 误触发外层 focusout；
    // 点击动作仍全部在 click 执行
    box.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) {
        lastAlarmCtrlDown = Date.now();
        e.preventDefault();
      }
    });

    const paint = () => {
      box.innerHTML =
        `<div class="m-al-top"><span>${bellSvg(13)} 定闹钟</span>` +
        `<button type="button" class="alm-switch ${on ? 'on' : ''}" data-ma="sw" role="switch" aria-checked="${on}" aria-label="定闹钟开关"><i></i></button></div>` +
        `<div class="m-al-body" ${on ? '' : 'hidden'}>` +
          `<input type="time" class="m-al-time" value="${time}" aria-label="提醒时刻">` +
          `<div class="alm-days">${DOW_C.map((d, i) => {
            const todayMark = i === todayIdxOf(baseMonday) ? ' today' : '';
            return `<button type="button" class="alm-day${i === dayIdx ? ' on' : ''}${todayMark}" data-mday="${i}">${d}</button>`;
          }).join('')}</div>` +
        `</div>`;
    };

    box.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.ma === 'sw') {
        on = !on;
        paint();
      } else if (b.dataset.mday !== undefined) {
        dayIdx = Number(b.dataset.mday);
        paint();
      }
    });
    box.addEventListener('input', (e) => {
      if (!e.target.classList.contains('m-al-time')) return;
      time = e.target.value;
      if (D.isTimeHHmm(time)) validTime = time;
    });
    paint();

    const api = {
      el: box,
      read() {
        if (!on) return null;
        const d = new Date(baseMonday.getTime());
        d.setDate(d.getDate() + dayIdx);
        return { date: D.ymdOf(d), time: D.isTimeHHmm(time) ? time : validTime };
      },
    };
    api.sameAs = (orig) => sameAlarm(orig, api.read());
    return api;
  }

  /* ---------------- 定时引擎 ---------------- */
  function armTimer() {
    if (!inited) return;
    clearTimeout(timer);
    const now = Date.now();
    const dueNow = [];
    let nearest = Infinity;

    const scan = (kind, list) => list.forEach((rec) => {
      if (!rec.alarm || rec.doneAt) return;
      const bid = bidOf(kind, rec.id);
      const origMs = D.alarmDueMs(kind, rec);
      const at = snooze.has(bid) ? snooze.get(bid) : origMs;
      if (Number.isNaN(at)) return;
      const ikey = bid + '@' + at;
      if (fired.has(ikey)) return;
      if (now - at > 15 * 60 * 1000) { fired.add(ikey); return; }   // 超 15 分钟的旧点静默跳过
      if (at <= now) dueNow.push({ key: ikey, bid, kind, rec });
      else if (at < nearest) nearest = at;
    });

    scan('item', feed.items);
    scan('plan', feed.plan);
    if (dueNow.length) onFire(dueNow);
    const wait = nearest === Infinity ? 30000 : Math.max(250, Math.min(nearest - Date.now(), 30000));
    timer = setTimeout(armTimer, wait);
  }

  function pushWebRingEntries(list) {
    list.forEach((x) => {
      if (!ringQueue.some((r) => r.key === x.key)) {
        ringQueue.push({
          key: x.key, bid: x.bid, kind: x.kind, id: x.rec.id,
          title: x.rec.title || '未命名', note: x.rec.note || '',
          time: x.rec.alarm.time,
          sub: x.kind === 'item' ? `${D.SLOT_LABELS[x.rec.slot] || ''}的安排` : '本周规划',
          // 顺手划掉要切回记录所在的周与日期：生成时就把定位信息带上，别回调里反查私有 feed
          date: x.kind === 'item' ? x.rec.date : '',
          week: x.kind === 'plan' ? (x.rec.week || '') : '',
          alarmDate: x.kind === 'plan' ? x.rec.alarm.date : '',
        });
      }
      if (channel) { try { channel.postMessage({ type: 'fired', key: x.key }); } catch (_) {} }
    });
  }

  function onFire(list) {
    list.forEach((x) => {
      fired.add(x.key);
      snooze.delete(x.bid);
    });
    // 原生壳内默认交原生服务循环发声；若原生桥返回失败则回退网页循环铃声 + 网页响铃卡，保证绝不静默
    if (window.WBNativeAlarm && typeof window.WBNativeAlarm.startRingsFromWeb === 'function' && typeof window.WBNativeAlarm.buildRingPayload === 'function') {
      const payloads = list.map((x) => window.WBNativeAlarm.buildRingPayload(x.kind, x.rec, Date.now(), { ikey: x.key }));
      Promise.resolve(window.WBNativeAlarm.startRingsFromWeb(payloads)).then((ok) => {
        if (!ok) {
          pushWebRingEntries(list);
          playRingSound(true);
          vibrateNow(true);
          renderRings();
        }
      }).catch(() => {
        pushWebRingEntries(list);
        playRingSound(true);
        vibrateNow(true);
        renderRings();
      });
      return;
    }
    pushWebRingEntries(list);
    playRingSound(false);
    vibrateNow(false);
    renderRings();
  }

  // 只有用户可见字段（渲染内容）变了才重画响铃界面；未变时绝不重建节点，防按住松手之间点击被吞
  function ringSigOf(list) {
    return (list || []).map((r) => [r.key, r.title, r.note || '', r.time, r.sub].join(' ')).join(' | ');
  }

  function syncRingQueue(nativeItems) {
    if (!deps || !Array.isArray(nativeItems)) return;
    nativeItems.forEach((item) => { fired.add(item.key); });
    if (ringSigOf(ringQueue) === ringSigOf(nativeItems)) return;
    ringQueue.splice(0, ringQueue.length, ...nativeItems.map((item) => ({ ...item })));
    renderRings();
  }

  /* ---------------- 响铃反馈（铃声 + 震动 + 两端界面） ---------------- */
  function ensureAudioUnlocked() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (_) {}
  }

  function playMelodyOnce() {
    if (!audioCtx) return;
    try {
      const t0 = audioCtx.currentTime + 0.02;
      for (let round = 0; round < 3; round++) {
        const base = t0 + round * 0.65;
        [880, 1174.66, 880, 1318.5].forEach((f, i) => {
          const osc = audioCtx.createOscillator();
          const g = audioCtx.createGain();
          osc.type = 'triangle';
          osc.frequency.value = f;
          const st = base + i * 0.12;
          g.gain.setValueAtTime(0.0001, st);
          g.gain.exponentialRampToValueAtTime(0.2, st + 0.015);
          g.gain.exponentialRampToValueAtTime(0.0001, st + 0.3);
          osc.connect(g);
          g.connect(audioCtx.destination);
          osc.start(st);
          osc.stop(st + 0.33);
        });
      }
    } catch (_) {}
  }

  function playRingSound(forceWeb) {
    // 原生壳内默认由 AlarmRingService 循环发声；forceWeb=true 仅在原生启动失败兜底时启用网页铃声
    if (window.WBNativeAlarm && !forceWeb) return;
    ensureAudioUnlocked();
    if (webRingTimer || !audioCtx) return;
    playMelodyOnce();
    webRingTimer = setInterval(() => {
      if (!ringQueue.length) { stopRingSound(); return; }
      playMelodyOnce();
      vibrateNow(true);
    }, 2100);
  }

  function stopRingSound() {
    if (webRingTimer) { clearInterval(webRingTimer); webRingTimer = 0; }
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (_) {}
  }

  function vibrateNow(force) {
    try { if (navigator.vibrate && (force || !window.WBNativeAlarm)) navigator.vibrate([260, 120, 260, 120, 420]); } catch (_) {}
  }

  function removeRing(key, nativeAction) {
    const i = ringQueue.findIndex((r) => r.key === key);
    if (i >= 0) ringQueue.splice(i, 1);
    if (window.WBNativeAlarm && typeof window.WBNativeAlarm.ringAction === 'function') {
      window.WBNativeAlarm.ringAction({ action: nativeAction || 'dismiss', ikey: key, fromWeb: true });
    }
    renderRings();
  }

  function renderRings() {
    if (!deps) return;
    if (!ringQueue.length) stopRingSound();
    if (!deps.isNarrow()) {
      if (ringDlg && ringDlg.open) ringDlg.close();
      renderBanners();
    } else {
      if (bannerHost) bannerHost.remove();
      bannerHost = null;
      renderMobileDialog();
    }
  }

  function renderBanners() {
    if (!ringQueue.length) {
      if (bannerHost) bannerHost.remove();
      bannerHost = null;
      return;
    }
    if (!bannerHost || !bannerHost.isConnected) {
      bannerHost = document.createElement('div');
      bannerHost.className = 'alm-bhost';
      document.body.appendChild(bannerHost);
    }
    const sig = ringSigOf(ringQueue);
    if (bannerHost.dataset.rsig === sig && bannerHost.childElementCount === ringQueue.length) return;
    bannerHost.textContent = '';
    bannerHost.dataset.rsig = sig;
    ringQueue.forEach((r) => {
      const el = document.createElement('div');
      el.className = 'alm-banner';
      el.innerHTML =
        `<div class="alm-b-ico">${bellSvg(20, 'alm-ring-ico')}</div>` +
        `<div class="alm-b-main"><div class="alm-b-top"><span class="alm-b-time">${r.time}</span>` +
        `<span class="alm-b-title"></span></div><div class="alm-b-sub"></div></div>` +
        `<div class="alm-b-btns">` +
        `<button type="button" class="alm-mini" data-ract="snooze">10 分钟后再响</button>` +
        `<button type="button" class="alm-mini alm-btn-primary" data-ract="ok">知道了</button>` +
        `</div>`;
      el.querySelector('.alm-b-title').textContent = r.title;
      el.querySelector('.alm-b-sub').textContent = r.sub + (r.note ? ' · ' + r.note : '');
      el.querySelector('[data-ract="snooze"]').addEventListener('click', () => snoozeRing(r.key));
      el.querySelector('[data-ract="ok"]').addEventListener('click', () => removeRing(r.key, 'dismiss'));
      bannerHost.appendChild(el);
    });
  }

  function ensureRingDialog() {
    if (ringDlg && ringDlg.isConnected) return ringDlg;
    ringDlg = document.createElement('dialog');
    ringDlg.id = 'ringDialog';
    ringDlg.className = 'editor ring-dialog';
    ringDlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      if (ringQueue.length) removeRing(ringQueue[0].key, 'dismiss');
    });
    document.body.appendChild(ringDlg);
    return ringDlg;
  }

  function renderMobileDialog() {
    if (!ringQueue.length) {
      if (ringDlg && ringDlg.open) ringDlg.close();
      return;
    }
    const dlg = ensureRingDialog();
    const sig = ringSigOf(ringQueue);
    if (dlg.open && dlg.dataset.rsig === sig) return;
    const r = ringQueue[0];
    dlg.dataset.rsig = sig;
    dlg.innerHTML =
      `<div class="ring-body">` +
        `<div class="ring-badge">${bellSvg(28, 'alm-ring-ico')}</div>` +
        `<p class="ring-kicker">闹钟时间到</p>` +
        `<p class="ring-time">${r.time}</p>` +
        `<p class="ring-title"></p>` +
        `<p class="ring-sub"></p>` +
        (ringQueue.length > 1 ? `<p class="ring-more">还有 ${ringQueue.length - 1} 条提醒，处理完这条接着看</p>` : '') +
        `<div class="ring-actions">` +
          `<button type="button" class="btn ghost" data-ract="snooze">10 分钟后再响</button>` +
          `<button type="button" class="btn primary" data-ract="ok">知道了</button>` +
        `</div>` +
        (r.kind === 'test' ? '' : `<button type="button" class="ring-done-btn" data-ract="done">✓ 顺手划掉完成</button>`) +
      `</div>`;
    dlg.querySelector('.ring-title').textContent = r.title;
    dlg.querySelector('.ring-sub').textContent = r.sub + (r.note ? ' · ' + r.note : '');
    dlg.querySelector('[data-ract="snooze"]').addEventListener('click', () => snoozeRing(r.key));
    dlg.querySelector('[data-ract="ok"]').addEventListener('click', () => removeRing(r.key, 'dismiss'));
    const doneBtn = dlg.querySelector('[data-ract="done"]');
    if (doneBtn) doneBtn.addEventListener('click', () => {
      removeRing(r.key, 'dismiss');
      deps.completeFromRing(r);
    });
    if (!dlg.open) dlg.showModal();
  }

  function snoozeRing(key) {
    const r = ringQueue.find((x) => x.key === key);
    if (!r) return;
    if (window.WBNativeAlarm && typeof window.WBNativeAlarm.ringAction === 'function') {
      // 原生壳内推迟交给原生 AlarmManager：退出 App 或划掉后台后 10 分钟照样响
      removeRing(key, 'snooze');
      const tn = new Date(Date.now() + 10 * 60 * 1000);
      armTimer();
      deps.toast(`已推迟到 ${pad2(tn.getHours())}:${pad2(tn.getMinutes())} 再响`);
      return;
    }
    const until = Date.now() + 10 * 60 * 1000;
    snooze.set(r.bid, until);
    const t = new Date(until);
    removeRing(key);
    armTimer();
    deps.toast(`已推迟到 ${pad2(t.getHours())}:${pad2(t.getMinutes())} 再响`);
  }

  /* ---------------- 初始化与对外接口 ---------------- */
  function init(d) {
    if (inited) return;
    deps = d;
    inited = true;

    document.addEventListener('pointerdown', () => ensureAudioUnlocked(), { once: true, capture: true });

    // 点内联面板外收起面板（click 在松手后触发，不打断按压）
    document.addEventListener('click', (e) => {
      if (!openInline) return;
      const t = e.target;
      if (t.closest('.alm-inline') || t.closest('.alm-btn') || t.closest('.pw-alm-btn')) return;
      closeInline();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        refreshFeed();
        armTimer();
      }
    });

    window.addEventListener('resize', () => { renderRings(); });

    if ('BroadcastChannel' in window) {
      try {
        channel = new BroadcastChannel('wb-alarm');
        channel.onmessage = (e) => {
          const key = e.data && e.data.type === 'fired' ? e.data.key : null;
          if (!key) return;
          fired.add(key);
          if (ringQueue.some((r) => r.key === key)) removeRing(key);
          armTimer();
        };
      } catch (_) { channel = null; }
    }

    refreshFeed();
    armTimer();
  }

  window.WBAlarm = {
    init,
    decorateCard,
    decoratePlanRow,
    paintPlanRow,
    paintPhonePlanTag,
    closeInline,
    mountEditorBox,
    readEditorDraft,
    buildPlanEditor,
    sameAlarm,
    notifyLocalChange,
    forgetDeleted: (kind, id) => notifyLocalChange(kind, null, id),
    refreshFeedNow: refreshFeed,
    recentAlarmControlDown: () => Date.now() - lastAlarmCtrlDown < 350,
    // 以下供原生壳桥接调用；纯网页行为与静止态 DOM 不受影响
    getFeedSnapshot: () => ({ items: feed.items.slice(), plan: feed.plan.slice() }),
    flushPendingWrites: () => { flushAllPending(); },
    syncRingQueue,
    markFiredKeys: (keys) => { if (Array.isArray(keys)) keys.forEach((k) => { if (k) fired.add(k); }); },
    isSounding: () => !!webRingTimer,
  };
})();

/*
 * App 内「原生闹钟引擎」桥接模块（只在 Android 壳内加载，网页版不加载）。
 * 架构（ADR-0013）：
 * - 排程：调用 Capacitor 插件 WBAlarm.setAlarms，原生 Java 直接用 AlarmManager.setAlarmClock 排程并
 *   同步 commit 到 SharedPreferences；App 进程被杀/划后台后由系统拉起 AlarmReceiver → AlarmRingService，
 *   不依赖 WebView 存活、不依赖到点时联网。
 * - 声音：统一由原生 AlarmRingService 的 MediaPlayer（USAGE_ALARM + setLooping(true)）持续循环响铃，
 *   直到「知道了 / 10 分钟后再响 / ✓ 顺手划掉完成」（持续响到用户处理，不设自动停上限）；通知渠道 wb-alarm-v3 无声（只带短震动保证非静默以触发 FSI）。
 * - 弹窗：App 前台可见 → 网页响铃卡（syncRingQueue 与原生队列镜像同步）；后台/退出/锁屏/息屏 →
 *   原生 AlarmActivity 全屏窗（fullScreenIntent + showWhenLocked + turnScreenOn）。
 */
(function () {
  'use strict';

  if (window.WBNativeAlarm) return;

  var API_BASE = 'https://my-workspace.324614917.xyz';
  var MAX_AHEAD_MS = 14 * 86400000;
  var MAX_NOTIFS = 40;

  function nativePlugin() {
    return window.WBPlugin ? window.WBPlugin('WBAlarm') : null;
  }

  function legacyPlugin() {
    return window.WBPlugin ? window.WBPlugin('LocalNotifications') : null;
  }

  function dateStrOf(kind, rec) {
    return kind === 'item' ? rec.date : (rec.alarm && rec.alarm.date);
  }

  function ikeyOf(kind, rec, ms) {
    return (kind === 'item' ? 'i:' : 'p:') + rec.id + '@' + ms;
  }

  /**
   * 闹钟载荷唯一 DTO 构造处（JS 排程、JS 网页捕获补响、原生 Java 存储与 Activity 回显共用同一字段集）：
   * { ikey, bid, kind, recId, title, note, timeText, dateStr, week, sub, triggerAt, snooze }
   */
  function buildRingPayload(kind, rec, triggerAtMs, overrides) {
    var domain = window.WBDomain || {};
    var ds = dateStrOf(kind, rec) || '';
    var base = {
      ikey: ikeyOf(kind, rec, triggerAtMs),
      bid: (kind === 'item' ? 'i:' : 'p:') + rec.id,
      kind: kind,
      recId: String(rec.id),
      title: String(rec.title || '工作台提醒').slice(0, 40),
      note: String(rec.note || '').slice(0, 200),
      timeText: rec.alarm && rec.alarm.time ? rec.alarm.time : '',
      dateStr: ds,
      week: rec.week || '',
      sub: kind === 'plan' ? '本周规划' : (((domain.SLOT_LABELS && domain.SLOT_LABELS[rec.slot]) || '') + '的安排'),
      triggerAt: triggerAtMs,
      snooze: false
    };
    if (overrides) {
      Object.keys(overrides).forEach(function (k) {
        if (overrides[k] !== undefined) base[k] = overrides[k];
      });
    }
    return base;
  }

  // 纯函数：从跨周 feed 计算未来 14 天原生排程载荷（原生 Java 按 triggerAt / ikey 排程与持久化）
  function computeSchedulePlan(input, nowMs) {
    var domain = window.WBDomain || {};
    var items = (input && input.items) || [];
    var plan = (input && input.plan) || [];
    nowMs = typeof nowMs === 'number' ? nowMs : Date.now();
    var upcoming = [];

    function visit(kind, rec) {
      if (!rec || !rec.alarm || !rec.alarm.time || rec.doneAt) return;
      var ms = domain.alarmDueMs ? domain.alarmDueMs(kind, rec) : NaN;
      if (isNaN(ms) || ms <= nowMs || ms > nowMs + MAX_AHEAD_MS) return;
      upcoming.push({ rec: rec, kind: kind, ms: ms });
    }

    items.forEach(function (r) { visit('item', r); });
    plan.forEach(function (r) { visit('plan', r); });
    upcoming.sort(function (a, b) { return a.ms - b.ms; });

    var totalValid = upcoming.length;
    var picked = upcoming.slice(0, MAX_NOTIFS).map(function (u) {
      return buildRingPayload(u.kind, u.rec, u.ms);
    });

    var next = totalValid ? upcoming[0] : null;
    return {
      notifications: picked,
      totalValid: totalValid,
      nextInfo: next ? { title: next.rec.title || '工作台提醒', dateStr: dateStrOf(next.kind, next.rec), time: next.rec.alarm.time } : null
    };
  }

  /* ---------------- 状态与状态条 ---------------- */

  var lastStatus = {
    permission: 'unknown', exact: 'unknown', fullScreen: 'unknown',
    scheduled: 0, nextInfo: null, error: null, nativeOk: false
  };
  var lastFeed = null;
  var feedReady = false; // 已从服务端拉到过一次 feed 或发生过本地编辑：区分「未加载的空壳」与「用户确实删光提醒」
  var barEl = null;
  var barDismissed = false;
  var transientMsg = '';
  var transientTimer = 0;

  function flashBar(msg, ms) {
    transientMsg = msg;
    clearTimeout(transientTimer);
    transientTimer = setTimeout(function () { transientMsg = ''; renderBar(); }, ms || 8000);
    renderBar();
  }

  function fmtDayLabel(dateStr) {
    var now = new Date();
    var ymd = now.getFullYear() + '-' + (now.getMonth() + 1 < 10 ? '0' : '') + (now.getMonth() + 1) + '-' + (now.getDate() < 10 ? '0' : '') + now.getDate();
    var tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    var tmrStr = tmr.getFullYear() + '-' + (tmr.getMonth() + 1 < 10 ? '0' : '') + (tmr.getMonth() + 1) + '-' + (tmr.getDate() < 10 ? '0' : '') + tmr.getDate();
    if (dateStr === ymd) return '今天';
    if (dateStr === tmrStr) return '明天';
    return String(dateStr || '').slice(5).replace('-', '/');
  }

  function renderBar() {
    if (!barEl || barDismissed || !document.body) return;
    var textNode = barEl.querySelector('.nab-text');
    var permBtn = barEl.querySelector('[data-nab="perm"]');
    if (!textNode || !permBtn) return;

    if (lastStatus.permission !== 'granted' && lastStatus.permission !== 'unknown') {
      textNode.textContent = '通知权限未开启，闹钟到点不会弹窗';
      textNode.className = 'nab-text nab-warn';
      permBtn.hidden = false;
      permBtn.textContent = '去开启';
      return;
    }
    if (lastStatus.exact === 'denied') {
      textNode.textContent = '精确闹钟权限未开启，提醒可能不准时';
      textNode.className = 'nab-text nab-warn';
      permBtn.hidden = false;
      permBtn.textContent = '开精确闹钟';
      return;
    }
    if (lastStatus.fullScreen === 'denied') {
      textNode.textContent = '全屏提醒权限未开启，息屏可能不弹窗';
      textNode.className = 'nab-text nab-warn';
      permBtn.hidden = false;
      permBtn.textContent = '开全屏权限';
      return;
    }
    permBtn.hidden = true;
    textNode.className = 'nab-text' + (lastStatus.error ? ' nab-warn' : '');
    if (transientMsg) { textNode.textContent = transientMsg; return; }
    if (lastStatus.error) { textNode.textContent = lastStatus.error; return; }
    if (lastStatus.permission === 'unknown') { textNode.textContent = '正在同步系统闹钟…'; return; }

    var parts = ['已排 ' + lastStatus.scheduled + ' 条'];
    if (lastStatus.nextInfo) {
      var n = lastStatus.nextInfo;
      parts.push('下一条：' + fmtDayLabel(n.dateStr) + ' ' + n.time + ' · ' + String(n.title).slice(0, 8));
    } else {
      parts.push('未来 14 天暂无提醒');
    }
    textNode.textContent = parts.join(' ｜ ');
  }

  function mountBar() {
    if (barEl || !document.body) return;
    barEl = document.createElement('div');
    barEl.className = 'native-alarm-bar';
    barEl.innerHTML =
      '<span class="nab-icon">铃</span>' +
      '<span class="nab-text">正在同步系统闹钟…</span>' +
      '<button type="button" class="nab-btn" data-nab="perm" hidden>去开启</button>' +
      '<button type="button" class="nab-btn nab-test" data-nab="test">试听</button>' +
      '<button type="button" class="nab-btn" data-nab="guard">保活</button>' +
      '<button type="button" class="nab-btn" data-nab="refresh">刷新</button>' +
      '<button type="button" class="nab-close" data-nab="close" aria-label="收起状态条">×</button>';
    var bar = document.querySelector('header.bar');
    if (bar) bar.appendChild(barEl);
    else document.body.appendChild(barEl);

    barEl.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-nab]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-nab');
      var wb = nativePlugin();
      if (act === 'perm') {
        handlePermButton();
      } else if (act === 'test') {
        if (!wb || !wb.scheduleTestRing) { flashBar('原生闹钟插件未就绪，请重启 App', 8000); return; }
        ensurePermissions().then(function (ok) {
          if (!ok) { flashBar('请先允许通知权限再试听', 8000); return; }
          wb.scheduleTestRing({ delaySeconds: 5 }).then(function () {
            flashBar('已排 5 秒后试听：走原生闹钟链路，现在可立刻退出 App 或息屏验证', 12000);
          }).catch(function () {
            flashBar('排试听失败，请检查精确闹钟权限后重试', 8000);
          });
        });
      } else if (act === 'guard') {
        if (!wb) { flashBar('原生闹钟插件未就绪', 8000); return; }
        if (wb.showGuardDialog) {
          wb.showGuardDialog().catch(function () { if (wb.openSettings) wb.openSettings({ target: 'app' }); });
        } else if (wb.openSettings) {
          wb.openSettings({ target: 'app' });
        }
      } else if (act === 'refresh') {
        flashBar('正在重新同步闹钟…', 5000);
        syncNotifications().then(function () {
          if (lastStatus.permission === 'granted' && !lastStatus.error) flashBar('同步完成：已排 ' + lastStatus.scheduled + ' 条系统闹钟', 5000);
        });
      } else if (act === 'close') {
        barDismissed = true;
        if (barEl && barEl.parentNode) barEl.parentNode.removeChild(barEl);
        barEl = null;
      }
    });
    renderBar();
  }

  function handlePermButton() {
    var wb = nativePlugin();
    if (lastStatus.permission !== 'granted') {
      requestNotifyPermission().then(function (ok) {
        if (!ok && wb && wb.openSettings) wb.openSettings({ target: 'notifications' }).catch(function () {});
        syncNotifications();
      });
      return;
    }
    var target = lastStatus.exact === 'denied' ? 'exact' : (lastStatus.fullScreen === 'denied' ? 'fullscreen' : 'app');
    if (wb && wb.openSettings) wb.openSettings({ target: target }).catch(function () {});
  }

  /* ---------------- 权限与旧版通知清理 ---------------- */

  function applyPermResult(p) {
    if (!p) return;
    if (p.display) lastStatus.permission = p.display;
    if (p.exact_alarm) lastStatus.exact = p.exact_alarm;
    if (p.full_screen) lastStatus.fullScreen = p.full_screen;
  }

  // 首启一次性自动跳到系统全屏提醒设置页（Android 14+ 对非时钟/电话应用默认收回 FSI 权限），之后由常驻按钮引导
  function maybeGuideFullScreenPermission() {
    var wb = nativePlugin();
    if (!wb || !wb.openSettings) return;
    if (lastStatus.permission !== 'granted' || lastStatus.fullScreen !== 'denied') return;
    var seen = '';
    try { seen = window.localStorage ? localStorage.getItem('wb_fsi_prompted_v1') : ''; } catch (_) {}
    if (seen === '1') return;
    flashBar('请开启「全屏提醒 / 锁屏显示」开关后返回，息屏才能弹出闹钟窗', 15000);
    // 跳转成功后才记一次性标记；失败下次同步可再试，防假标记
    Promise.resolve(wb.openSettings({ target: 'fullscreen' })).then(function () {
      try { if (window.localStorage) localStorage.setItem('wb_fsi_prompted_v1', '1'); } catch (_) {}
    }).catch(function () {});
  }

  function requestNotifyPermission() {
    var wb = nativePlugin();
    if (!wb || !wb.requestPermissions) return Promise.resolve(false);
    return Promise.resolve(wb.requestPermissions()).then(function (p) {
      applyPermResult(p);
      renderBar();
      return lastStatus.permission === 'granted';
    }).catch(function () { return false; });
  }

  function ensurePermissions() {
    var wb = nativePlugin();
    if (!wb || !wb.checkPermissions) return requestNotifyPermission();
    return Promise.resolve(wb.checkPermissions()).then(function (p) {
      applyPermResult(p);
      renderBar();
      if (lastStatus.permission === 'granted') return true;
      return requestNotifyPermission();
    }).catch(function () { return false; });
  }

  // 清理旧版 @capacitor/local-notifications 排过的通知与渠道，防升级后新旧两套同时响
  var legacyCleaned = false;
  function cleanupLegacyNotifications() {
    if (legacyCleaned) return;
    legacyCleaned = true;
    var ln = legacyPlugin();
    if (!ln) return;
    try {
      if (ln.getPending && ln.cancel) {
        ln.getPending().then(function (res) {
          var list = (res && res.notifications) || [];
          if (!list.length) return null;
          return ln.cancel({ notifications: list.map(function (n) { return { id: n.id }; }) });
        }).catch(function () {});
      }
      if (ln.deleteChannel) {
        ln.deleteChannel({ id: 'wb-alarm' }).catch(function () {});
        ln.deleteChannel({ id: 'wb-alarm-v2' }).catch(function () {});
      }
    } catch (_) {}
  }

  /* ---------------- 排程同步（本地即时 + 网络对账） ---------------- */

  function pushPlanToNative(built) {
    var wb = nativePlugin();
    if (!wb || !wb.setAlarms) {
      lastStatus.error = '原生闹钟组件未就绪，请重启 App';
      renderBar();
      return Promise.resolve(false);
    }
    return Promise.resolve(wb.setAlarms({ alarms: built.notifications })).then(function (res) {
      var count = res && typeof res.count === 'number' ? res.count : built.totalValid;
      lastStatus.scheduled = count;
      lastStatus.nextInfo = built.nextInfo;
      lastStatus.error = null;
      lastStatus.nativeOk = true;
      renderBar();
      return true;
    }).catch(function (err) {
      try { console.warn('[alarm] setAlarms failed', err); } catch (_) {}
      lastStatus.error = '部分闹钟未写入系统，请检查精确闹钟权限后点刷新';
      renderBar();
      return false;
    });
  }

  function readLocalFeed() {
    if (window.WBAlarm && typeof window.WBAlarm.getFeedSnapshot === 'function') {
      try { return window.WBAlarm.getFeedSnapshot(); } catch (_) {}
    }
    return lastFeed;
  }

  function pushLocalFeedNow() {
    var feed = readLocalFeed();
    if (!feed) return Promise.resolve(false);
    return pushPlanToNative(computeSchedulePlan(feed, Date.now()));
  }

  // 本地编辑（含未防抖落库的内联拨时）立即推到原生层：设完马上退出也不丢
  function onLocalChange() {
    feedReady = true;
    pushLocalFeedNow();
  }

  // 离开 App（按 Home / 返回最小化 / 划后台）前：先冲刷防抖中的写请求，再立即推一次原生排程
  function flushBeforeLeave() {
    if (window.WBAlarm && typeof window.WBAlarm.flushPendingWrites === 'function') {
      try { window.WBAlarm.flushPendingWrites(); } catch (_) {}
    }
    var localFeed = readLocalFeed();
    // 冷启动首拉未完成时 getFeedSnapshot 返回初始 {items:[],plan:[]} 而非 null：绝不能把空列表推给原生清掉持久化排程；
    // 只有确认拉过服务端 feed 或有过本地编辑（feedReady=true）后，空列表才是用户「确实清空」，允许推原生撤销。
    if (!feedReady && (!localFeed || (!localFeed.items.length && !localFeed.plan.length))) return;
    pushLocalFeedNow();
  }

  var syncSeq = 0;
  var syncTimer = 0;

  function syncNotifications() {
    var wb = nativePlugin();
    if (!wb) {
      lastStatus.error = '原生闹钟组件未就绪，请重启 App';
      lastStatus.permission = 'unknown';
      renderBar();
      return Promise.resolve(false);
    }
    var seq = ++syncSeq;
    bindListeners(wb);

    var permP = wb.checkPermissions ? Promise.resolve(wb.checkPermissions()).then(function (p) {
      if (seq !== syncSeq) return;
      applyPermResult(p);
      renderBar();
      maybeGuideFullScreenPermission();
    }).catch(function () {}) : Promise.resolve();

    // 本地立即先推一次已知的非空 feed（若本地还没有拉取结果则不推，绝不拿空列表误清已持久化的原生排程）
    var localFeed = readLocalFeed();
    var immediateP = localFeed && (localFeed.items.length || localFeed.plan.length) ? pushLocalFeedNow() : Promise.resolve(false);

    return Promise.all([permP, immediateP]).then(function () {
      if (seq !== syncSeq) return false;
      return fetch(API_BASE + '/api/alarms', { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('fetch failed');
        return r.json();
      }).then(function (data) {
        if (seq !== syncSeq) return false; // 并发序号锁：慢的旧响应直接丢弃
        lastFeed = { items: data.items || [], plan: data.plan || [] };
        feedReady = true;
        return pushPlanToNative(computeSchedulePlan(lastFeed, Date.now()));
      }).catch(function (err) {
        try { console.warn('[alarm] fetch failed', err); } catch (_) {}
        if (seq !== syncSeq) return false;
        // 网络失败不清空原生已有排程（本地持久化闹钟照常生效）
        if (!lastStatus.nativeOk) {
          lastStatus.error = '拉取提醒失败，请检查网络后点刷新';
          renderBar();
        }
        return false;
      });
    });
  }

  function scheduleSync(delay) {
    if (!nativePlugin()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncNotifications(); }, typeof delay === 'number' ? delay : 0);
  }

  /* ---------------- 响铃状态双向同步 ---------------- */

  function mapNativeRingToWeb(r) {
    var kind = r.kind || 'item';
    var ikey = String(r.ikey || '');
    var bid = r.bid || ((kind === 'item' ? 'i:' : 'p:') + String(r.recId || ''));
    var dateStr = r.dateStr || '';
    return {
      key: ikey,
      bid: bid,
      kind: kind,
      id: String(r.recId || ''),
      title: r.title || '工作台提醒',
      note: r.note || '',
      time: r.timeText || '',
      sub: r.sub || (kind === 'plan' ? '本周规划' : '到点提醒'),
      date: kind === 'item' ? dateStr : '',
      week: r.week || '',
      alarmDate: kind === 'plan' ? dateStr : ''
    };
  }

  function applyNativeState(state) {
    if (!state || !window.WBAlarm) return;
    if (typeof window.WBAlarm.markFiredKeys === 'function') {
      window.WBAlarm.markFiredKeys(state.firedKeys || []);
    }
    // 网页不可见（如原生全屏窗正盖在上面）时只记 fired 不改网页 DOM，避免后台重绘与动画空转；回前台 pullRingState 再同步
    if (document.hidden) return;
    if (typeof window.WBAlarm.syncRingQueue === 'function') {
      var rings = Array.isArray(state.rings) ? state.rings : [];
      window.WBAlarm.syncRingQueue(rings.map(mapNativeRingToWeb));
    }
  }

  function pullRingState() {
    var wb = nativePlugin();
    if (!wb || !wb.getRingState) return Promise.resolve(null);
    return Promise.resolve(wb.getRingState()).then(function (st) {
      applyNativeState(st);
      return st;
    }).catch(function () { return null; });
  }

  // 网页响铃卡点击后通知原生执行对应动作（dismiss / snooze），停止原生循环铃声与震动
  function ringAction(payload) {
    var wb = nativePlugin();
    if (!wb || !wb.ringAction || !payload) return Promise.resolve(false);
    return Promise.resolve(wb.ringAction(payload)).then(function (st) {
      applyNativeState(st);
      return true;
    }).catch(function () { return false; });
  }

  function startRingsFromWeb(list) {
    var wb = nativePlugin();
    if (!wb || !wb.startRings || !list || !list.length) return Promise.resolve(false);
    var wanted = {};
    list.forEach(function (r) { if (r && r.ikey) wanted[r.ikey] = true; });
    return Promise.resolve(wb.startRings({ rings: list })).then(function (st) {
      applyNativeState(st);
      // 原生已在响（去重命中 started=0 但 rings 非空）同样算成功，绝不误判失败去叠网页铃声
      var active = (st && Array.isArray(st.rings)) ? st.rings : [];
      return active.some(function (r) { return r && wanted[r.ikey]; });
    }).catch(function () { return false; });
  }

  var listenersBound = false;
  function bindListeners(wb) {
    if (listenersBound || !wb || !wb.addListener) return;
    listenersBound = true;
    try {
      wb.addListener('nativeRingStateChanged', function (st) { applyNativeState(st); });
      wb.addListener('nativeFeedChanged', function () {
        if (window.WBAlarm && window.WBAlarm.refreshFeedNow) {
          Promise.resolve(window.WBAlarm.refreshFeedNow()).then(function () { pushLocalFeedNow(); });
        }
      });
    } catch (_) {}
  }

  /* ---------------- 生命周期 ---------------- */

  function init() {
    mountBar();
    cleanupLegacyNotifications();

    var app = window.WBPlugin ? window.WBPlugin('App') : null;
    if (app && app.addListener) {
      app.addListener('pause', function () { flushBeforeLeave(); });
      app.addListener('resume', function () {
        scheduleSync(0);
        pullRingState();
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) flushBeforeLeave();
      else { pullRingState(); scheduleSync(0); }
    });

    bindListeners(nativePlugin());
    pullRingState(); // 启动即拉一次原生正在响铃状态，不依赖 retain 事件，防启动窗口期丢响铃卡
    syncNotifications();
    setInterval(function () {
      scheduleSync(0);
    }, 45000);
    setInterval(function () {
      if (!document.hidden) pullRingState();
    }, 4000);

    var onceTap = function () {
      document.removeEventListener('pointerdown', onceTap, true);
      ensurePermissions().then(function (ok) { if (ok) scheduleSync(0); });
    };
    document.addEventListener('pointerdown', onceTap, true);
  }

  window.WBNativeAlarm = {
    init: init,
    scheduleSync: scheduleSync,
    syncNow: syncNotifications,
    onLocalChange: onLocalChange,
    flushBeforeLeave: flushBeforeLeave,
    ringAction: ringAction,
    startRingsFromWeb: startRingsFromWeb,
    buildRingPayload: buildRingPayload,
    pullRingState: pullRingState,
    _internal: {
      computeSchedulePlan: computeSchedulePlan,
      buildRingPayload: buildRingPayload,
      applyNativeState: applyNativeState,
      mapNativeRingToWeb: mapNativeRingToWeb,
      maybeGuideFullScreenPermission: maybeGuideFullScreenPermission
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

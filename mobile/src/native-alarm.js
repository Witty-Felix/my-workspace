/*
 * App 内「系统本地闹钟」模块（只在 Android 壳内加载，网页版不加载）。
 * 分工原则：
 * - 桥只把「未来时刻」的提醒排进系统闹钟（id 固定、按 getPending() 增量 diff、并发序号锁），
 *   绝不反复重排已过期/已响过的提醒；
 * - 过期 15 分钟内的补响由网页 alarm.js 自带引擎负责（它有 fired 集合去重，只响一次）；
 * - App 前台可见时撤掉刚弹出的系统通知、立即刷新网页闹钟 feed 让网页响铃卡接棒发声；
 *   点系统通知进 App 时通过既有 BroadcastChannel('wb-alarm') 广播 fired，防止网页补响重播。
 */
(function () {
  'use strict';

  if (window.WBNativeAlarm) return;

  var API_BASE = 'https://my-workspace.324614917.xyz';
  // Android 渠道一旦创建就锁死声音与重要性，改参数必须换渠道 id
  var CHANNEL_ID = 'wb-alarm-v2';
  var LEGACY_CHANNEL_ID = 'wb-alarm';
  var RINGTONE = 'wb_ringtone';
  var MAX_AHEAD_MS = 14 * 86400000;
  var MAX_NOTIFS = 40;
  var BIZ_ID_LIMIT = 1900000000; // 业务通知 hash id 落在 (0, BIZ_ID_LIMIT) 内
  var TEST_NOTIF_ID = 1999999001; // 试听测试通知 id 在业务区间之外，增量 diff 不会误清它

  function plugin() {
    return window.WBPlugin ? window.WBPlugin('LocalNotifications') : null;
  }

  function hashId(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % BIZ_ID_LIMIT + 1;
  }

  function toMs(v) {
    if (v == null) return NaN;
    if (v instanceof Date) return v.getTime();
    return new Date(v).getTime();
  }

  function dateStrOf(kind, rec) {
    return kind === 'item' ? rec.date : (rec.alarm && rec.alarm.date);
  }

  function ikeyOf(kind, rec, ms) {
    return (kind === 'item' ? 'i:' : 'p:') + rec.id + '@' + ms;
  }

  // 只排未来时刻；过期补响交给网页 alarm.js 的 fired 去重引擎，杜绝轮询循环重响
  function computeSchedulePlan(input, nowMs) {
    var domain = window.WBDomain;
    var items = (input && input.items) || [];
    var plan = (input && input.plan) || [];
    nowMs = typeof nowMs === 'number' ? nowMs : Date.now();
    var upcoming = [];

    function visit(kind, rec) {
      if (!rec || !rec.alarm || !rec.alarm.time || rec.doneAt) return;
      var ms = domain.alarmDueMs(kind, rec);
      if (isNaN(ms) || ms <= nowMs || ms > nowMs + MAX_AHEAD_MS) return;
      upcoming.push({ rec: rec, kind: kind, ms: ms });
    }

    items.forEach(function (r) { visit('item', r); });
    plan.forEach(function (r) { visit('plan', r); });
    upcoming.sort(function (a, b) { return a.ms - b.ms; });

    var totalValid = upcoming.length;
    var picked = upcoming.slice(0, MAX_NOTIFS).map(function (u) {
      var ds = dateStrOf(u.kind, u.rec);
      return {
        id: hashId(u.kind + ':' + u.rec.id + ':' + ds + ':' + u.rec.alarm.time),
        title: String(u.rec.title || '工作台提醒').slice(0, 40),
        body: (u.kind === 'plan' ? '规划 · ' : '') + ds.slice(5).replace('-', '/') + ' ' + u.rec.alarm.time,
        schedule: { at: new Date(u.ms), allowWhileIdle: true },
        channelId: CHANNEL_ID,
        sound: RINGTONE,
        autoCancel: true,
        extra: { kind: u.kind, recId: u.rec.id, ikey: ikeyOf(u.kind, u.rec, u.ms) }
      };
    });

    var next = totalValid ? upcoming[0] : null;
    return {
      notifications: picked,
      totalValid: totalValid,
      nextInfo: next ? { title: next.rec.title || '工作台提醒', dateStr: dateStrOf(next.kind, next.rec), time: next.rec.alarm.time } : null
    };
  }

  // 增量 diff：未变化的 pending 一律不动（不 cancel 正在逼近/正在响的通知）；
  // 只取消「已不在目标里且属于业务区间」的 pending，以及同 id 需要更新的旧项。
  function planPendingDiff(desired, pending) {
    pending = Array.isArray(pending) ? pending : [];
    var pendingMap = {};
    pending.forEach(function (p) {
      if (p && p.id !== undefined && p.id !== null) pendingMap[String(p.id)] = p;
    });

    var desiredIds = {};
    var cancelSet = {};
    var scheduleList = [];

    desired.forEach(function (n) {
      desiredIds[String(n.id)] = true;
      var cur = pendingMap[String(n.id)];
      if (!cur) { scheduleList.push(n); return; }
      var curAt = toMs(cur.schedule && cur.schedule.at);
      var same = curAt === n.schedule.at.getTime()
        && String(cur.title || '') === n.title
        && String(cur.body || '') === n.body;
      if (same) return; // 未变化：保留原样
      cancelSet[n.id] = true;
      scheduleList.push(n);
    });

    pending.forEach(function (p) {
      if (!p || p.id === undefined || p.id === null) return;
      var id = Number(p.id);
      if (Number.isInteger(id) && id > 0 && id < BIZ_ID_LIMIT && !desiredIds[String(id)]) {
        cancelSet[id] = true;
      }
    });

    return {
      cancelIds: Object.keys(cancelSet).map(Number),
      scheduleList: scheduleList
    };
  }

  /* ---------------- 状态与状态条 ---------------- */

  var lastStatus = { permission: 'unknown', exact: 'unknown', scheduled: 0, nextInfo: null, error: null };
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
    return dateStr.slice(5).replace('-', '/');
  }

  function renderBar() {
    if (!barEl || barDismissed || !document.body) return;
    var textNode = barEl.querySelector('.nab-text');
    var permBtn = barEl.querySelector('[data-nab="perm"]');
    if (lastStatus.permission !== 'granted' && lastStatus.permission !== 'unknown') {
      textNode.textContent = '通知权限未开启，闹钟到点不会响';
      textNode.className = 'nab-text nab-warn';
      permBtn.hidden = false;
      permBtn.textContent = '去开启';
      return;
    }
    if (lastStatus.exact === 'denied') {
      textNode.textContent = '精确闹钟权限未开启，提醒可能延迟';
      textNode.className = 'nab-text nab-warn';
      permBtn.hidden = false;
      permBtn.textContent = '开精确闹钟';
      return;
    }
    permBtn.hidden = true;
    textNode.className = 'nab-text' + (lastStatus.error ? ' nab-warn' : '');
    if (transientMsg) { textNode.textContent = transientMsg; return; }
    if (lastStatus.error) {
      textNode.textContent = lastStatus.error;
      return;
    }
    if (!lastStatus.permission || lastStatus.permission === 'unknown') {
      textNode.textContent = '正在同步系统闹钟…';
      return;
    }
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
      '<button type="button" class="nab-btn" data-nab="refresh">刷新</button>' +
      '<button type="button" class="nab-close" data-nab="close" aria-label="收起状态条">×</button>';
    // 挂进顶栏 header.bar 内部：继承 .bar 吸顶定位与 onTapOutside('.bar') 排除白名单
    var bar = document.querySelector('header.bar');
    if (bar) bar.appendChild(barEl);
    else document.body.appendChild(barEl);

    barEl.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-nab]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-nab');
      if (act === 'perm') {
        handlePermButton();
      } else if (act === 'test') {
        ensurePermissions().then(function (ok) { if (ok) scheduleTestRing(); });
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
    if (lastStatus.permission !== 'granted') {
      requestNotifyPermission().then(function (ok) {
        if (!ok) flashBar('系统未再弹窗：请到 手机设置 → 应用管理 → 周工作台 → 通知 手动打开', 12000);
        syncNotifications();
      });
      return;
    }
    var ln = plugin();
    if (ln && ln.changeExactNotificationSetting) {
      ln.changeExactNotificationSetting().then(function () {
        return refreshExactPermission();
      }).then(function () {
        renderBar();
        scheduleSync(300);
      }).catch(function () {});
    }
  }

  /* ---------------- 权限与渠道 ---------------- */

  function requestNotifyPermission() {
    var ln = plugin();
    if (!ln) return Promise.resolve(false);
    return ln.checkPermissions().then(function (p) {
      if (p.display !== 'granted') return ln.requestPermissions();
      return p;
    }).then(function (p) {
      if (p && p.display) lastStatus.permission = p.display;
      renderBar();
      return lastStatus.permission === 'granted';
    }).catch(function () { return false; });
  }

  function refreshExactPermission() {
    var ln = plugin();
    if (!ln || !ln.checkExactNotificationSetting) return Promise.resolve();
    return ln.checkExactNotificationSetting().then(function (res) {
      lastStatus.exact = (res && res.exact_alarm) || 'unknown';
    }).catch(function () { lastStatus.exact = 'unknown'; });
  }

  function ensurePermissions() {
    return requestNotifyPermission().then(function (ok) {
      if (!ok) { renderBar(); return false; }
      return refreshExactPermission().then(function () {
        renderBar();
        return true;
      });
    });
  }

  function setupNotificationChannel() {
    var ln = plugin();
    if (!ln) return Promise.resolve();
    var chain = Promise.resolve();
    if (ln.deleteChannel) {
      chain = ln.deleteChannel({ id: LEGACY_CHANNEL_ID }).catch(function () {});
    }
    return chain.then(function () {
      if (!ln.createChannel) return null;
      return ln.createChannel({
        id: CHANNEL_ID,
        name: '工作台闹钟响铃',
        description: '安排与周规划的到点连续响铃提醒（24 秒铃音 + 震动）',
        importance: 4,
        visibility: 1,
        sound: RINGTONE + '.mp3',
        vibration: true,
        lights: true,
        lightColor: '#F5C518'
      });
    }).catch(function () {});
  }

  /* ---------------- 增量同步 ---------------- */

  function failNoPlugin() {
    lastStatus.error = '原生通知组件未就绪，请重启 App';
    renderBar();
  }

  var listenersBound = false;
  function bindListeners(ln) {
    if (listenersBound || !ln || !ln.addListener) return;
    listenersBound = true;
    ln.addListener('localNotificationReceived', onSystemNotificationReceived);
    ln.addListener('localNotificationActionPerformed', onNotificationAction);
  }

  var syncSeq = 0;
  function syncNotifications() {
    var ln = plugin();
    if (!ln) {
      failNoPlugin();
      return Promise.resolve();
    }
    var seq = ++syncSeq;
    bindListeners(ln);
    var timeout = setTimeout(function () {
      if (seq !== syncSeq) return;
      lastStatus.error = '系统通知响应超时，请点刷新重试';
      renderBar();
    }, 8000);

    return refreshExactPermission().then(function () {
      return ln.checkPermissions();
    }).then(function (p) {
      if (seq !== syncSeq) { clearTimeout(timeout); return null; }
      lastStatus.permission = p.display;
      renderBar();
      if (p.display !== 'granted') { clearTimeout(timeout); return null; }
      return Promise.all([
        fetch(API_BASE + '/api/alarms', { cache: 'no-store' }).then(function (r) {
          if (!r.ok) {
            try { console.warn('[alarm] fetch status', r.status); } catch (_) {}
            throw new Error('拉取提醒失败，请检查网络后点刷新');
          }
          return r.json();
        }),
        // 不能用「失败当空列表」兜底：pending 未知时重排会把全部未变提醒都当新增，破坏增量 diff
        ln.getPending().catch(function (e) {
          try { console.warn('[alarm] getPending failed', e); } catch (_) {}
          throw new Error('读取系统闹钟失败，请点刷新重试');
        })
      ]).then(function (pair) {
        if (seq !== syncSeq) return; // 已有更新的同步请求顶掉本次，丢弃过期慢结果
        var built = computeSchedulePlan(pair[0], Date.now());
        var pending = (pair[1] && pair[1].notifications) || [];
        var diff = planPendingDiff(built.notifications, pending);

        var step = diff.cancelIds.length
          ? ln.cancel({ notifications: diff.cancelIds.map(function (id) { return { id: id }; }) })
          : Promise.resolve();
        return step.then(function () {
          if (seq !== syncSeq) return;
          return diff.scheduleList.length ? ln.schedule({ notifications: diff.scheduleList }) : null;
        }).then(function () {
          clearTimeout(timeout);
          if (seq !== syncSeq) return;
          lastStatus.scheduled = built.totalValid;
          lastStatus.nextInfo = built.nextInfo;
          lastStatus.error = null;
          renderBar();
        });
      });
    }).catch(function (err) {
      clearTimeout(timeout);
      if (seq !== syncSeq) return;
      lastStatus.error = (err && err.message) ? err.message : '闹钟同步失败，请点刷新重试';
      renderBar();
    });
  }

  function scheduleTestRing() {
    var ln = plugin();
    if (!ln) return;
    ln.schedule({
      notifications: [{
        id: TEST_NOTIF_ID,
        title: '测试闹钟 · 铃声正常',
        body: '这是系统闹钟测试提醒，听到连续铃声说明后台提醒没问题。',
        schedule: { at: new Date(Date.now() + 5000), allowWhileIdle: true },
        channelId: CHANNEL_ID,
        sound: RINGTONE,
        autoCancel: true,
        extra: { test: true }
      }]
    }).then(function () {
      flashBar('已排 5 秒后测试响铃：现在锁屏等 5 秒（测后台就把 App 切到后台）', 10000);
    }).catch(function () {
      flashBar('排测试失败，请检查通知权限后重试', 8000);
    });
  }

  /* ---------------- 与网页响铃引擎协同 ---------------- */

  var bc = null;
  function getBroadcast() {
    if (bc) return bc;
    if (typeof BroadcastChannel === 'function') {
      try { bc = new BroadcastChannel('wb-alarm'); } catch (_) { bc = null; }
    }
    return bc;
  }

  function onSystemNotificationReceived(notif) {
    if (!notif || document.hidden) return;
    // 「试听」通知在任何状态都走系统铃声，方便真实验证系统渠道
    if (notif.extra && notif.extra.test) return;

    var ln = plugin();
    // 1. 立即撤掉刚弹出的系统通知（同时停掉系统铃声），避免持续双响
    if (ln && ln.removeDeliveredNotifications) {
      ln.removeDeliveredNotifications({ notifications: [{ id: notif.id }] }).catch(function () {});
    }
    // 2. 强制刷新网页闹钟 feed（含电脑端刚新增的闹钟），交给网页响铃卡接棒响铃（保留 fired 去重与 snooze 交互）
    if (window.WBAlarm && typeof window.WBAlarm.refreshFeedNow === 'function') {
      try { Promise.resolve(window.WBAlarm.refreshFeedNow()).catch(function () {}); } catch (_) {}
    }
  }

  function onNotificationAction(ev) {
    var notif = (ev && ev.notification) || {};
    var key = (notif.extra && notif.extra.ikey) || null;
    if (key) {
      // 复用 ADR-0011 已有的 fired 广播协议：网页收到后标记已响并关闭对应响铃卡，不再补响
      var ch = getBroadcast();
      if (ch) { try { ch.postMessage({ type: 'fired', key: key }); } catch (_) {} }
    }
    scheduleSync(800);
  }

  /* ---------------- 生命周期 ---------------- */

  var syncTimer = 0;
  function scheduleSync(delay) {
    if (!plugin()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncNotifications(); }, delay || 1500);
  }

  function init() {
    mountBar();
    setupNotificationChannel().then(function () {
      scheduleSync(600);
      setInterval(function () { scheduleSync(0); }, 45000);

      bindListeners(plugin());

      var onceTap = function () {
        document.removeEventListener('pointerdown', onceTap, true);
        ensurePermissions().then(function (ok) { if (ok) scheduleSync(300); });
      };
      document.addEventListener('pointerdown', onceTap, true);
    });
  }

  window.WBNativeAlarm = {
    init: init,
    scheduleSync: scheduleSync,
    syncNow: syncNotifications,
    _internal: {
      computeSchedulePlan: computeSchedulePlan,
      planPendingDiff: planPendingDiff,
      onSystemNotificationReceived: onSystemNotificationReceived,
      onNotificationAction: onNotificationAction,
      hashId: hashId,
      CHANNEL_ID: CHANNEL_ID,
      TEST_NOTIF_ID: TEST_NOTIF_ID
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

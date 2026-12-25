/*
 * 周工作台 Android 原生桥（只在 App 的 WebView 里加载，网页版 index.html 不引用它）。
 * 1. 同源 api/* 改写到生产域名，走 WebView 原生 fetch（支持 PATCH / AbortSignal，CORS 见 ADR-0012）；
 * 2. 系统本地通知：24 秒连续铃音 + 标准 HIGH 渠道 + 与网页一致的 15 分钟补响规则，杀后台也能响；
 *    App 在前台时撤掉系统通知改由网页自带响铃卡发声，避免双响；
 * 3. App 顶部「闹钟状态条」（仅 App 内动态插入）：显示已排条数 / 下一条 / 过期未响条数 / 权限状态，
 *    带「试听」（5 秒后真响测试）与「刷新」按钮；
 * 4. 安卓返回键 + 状态栏跟色 + 防长按菜单。
 */
(function () {
  'use strict';

  if (window.__WB_NATIVE_BRIDGE__) return;
  window.__WB_NATIVE_BRIDGE__ = true;

  var API_BASE = 'https://my-workspace.324614917.xyz';
  // 渠道 id 必须换新版：Android 一旦创建渠道就锁死声音与重要性，改参数不会生效
  var CHANNEL_ID = 'wb-alarm-v2';
  var LEGACY_CHANNEL_ID = 'wb-alarm';
  var RINGTONE = 'wb_ringtone';
  var ID_STORE_KEY = 'wb.native.notifIds.v2';
  var LEGACY_ID_STORE_KEY = 'wb.native.notifIds';
  var MAX_AHEAD_MS = 14 * 86400000;
  var GRACE_PAST_MS = 15 * 60 * 1000; // 与网页 alarm.js 的 15 分钟补响一致
  var MAX_NOTIFS = 40;
  var TEST_NOTIF_ID = 1999999001;

  document.documentElement.classList.add('native-app');

  var origFetch = window.fetch.bind(window);

  window.fetch = function (input, init) {
    var raw = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input);
    var u = null;
    try { u = new URL(raw, location.href); } catch (_) { u = null; }
    if (!u || u.origin !== location.origin || u.pathname.indexOf('/api/') !== 0) {
      return origFetch(input, init);
    }
    var opts = init || {};
    if (input && typeof input !== 'string' && input.method && !opts.method) opts.method = input.method;
    return origFetch(API_BASE + u.pathname + u.search, opts);
  };

  var pluginCache = {};
  function plugin(name) {
    if (pluginCache[name]) return pluginCache[name];
    var p = null;
    try {
      if (window.Capacitor && typeof window.Capacitor.registerPlugin === 'function') {
        p = window.Capacitor.registerPlugin(name);
      } else if (window.Capacitor && window.Capacitor.Plugins) {
        p = window.Capacitor.Plugins[name];
      }
    } catch (_) { p = null; }
    pluginCache[name] = p;
    return p;
  }

  /* ---------------- 纯计算：排程计划（供 Node 单测直接调用） ---------------- */

  function dueMsOf(kind, rec) {
    if (!rec || !rec.alarm || !rec.alarm.time || rec.alarm.time.indexOf(':') < 0) return NaN;
    var dateStr = kind === 'item' ? rec.date : (rec.alarm.date || rec.date);
    if (!dateStr) return NaN;
    var dp = dateStr.split('-').map(Number);
    var tp = rec.alarm.time.split(':').map(Number);
    if (dp.length !== 3 || isNaN(dp[0]) || isNaN(tp[0])) return NaN;
    var dt = new Date(dp[0], dp[1] - 1, dp[2], tp[0], tp[1], 0, 0);
    return dt.getTime();
  }

  function hashId(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 1900000000 + 1;
  }

  function computeSchedulePlan(input, nowMs) {
    var items = (input && input.items) || [];
    var plan = (input && input.plan) || [];
    nowMs = nowMs || Date.now();
    var upcoming = [];
    var expired = [];

    function visit(kind, rec) {
      if (!rec || !rec.alarm || !rec.alarm.time || rec.doneAt) return;
      var dateStr = kind === 'item' ? rec.date : (rec.alarm.date || rec.date);
      var ms = dueMsOf(kind, rec);
      if (isNaN(ms)) return;
      if (ms > nowMs) {
        if (ms <= nowMs + MAX_AHEAD_MS) upcoming.push({ rec: rec, kind: kind, dateStr: dateStr, atMs: ms, missed: false });
      } else if (nowMs - ms <= GRACE_PAST_MS) {
        upcoming.push({ rec: rec, kind: kind, dateStr: dateStr, atMs: nowMs + 2000, missed: true });
      } else {
        expired.push({ title: rec.title || '未命名', dateStr: dateStr, time: rec.alarm.time });
      }
    }

    items.forEach(function (r) { visit('item', r); });
    plan.forEach(function (r) { visit('plan', r); });

    upcoming.sort(function (a, b) { return a.atMs - b.atMs; });
    var totalValid = upcoming.length;
    var picked = upcoming.slice(0, MAX_NOTIFS).map(function (u) {
      var key = u.kind + ':' + u.rec.id + ':' + u.dateStr + ':' + u.rec.alarm.time + ':' + Math.round(u.atMs / 60000);
      var body = (u.missed ? '补提醒 · ' : '') + (u.kind === 'plan' ? '规划 · ' : '') + u.dateStr.slice(5).replace('-', '/') + ' ' + u.rec.alarm.time;
      return {
        id: hashId(key),
        title: String(u.rec.title || '工作台提醒').slice(0, 40),
        body: body,
        schedule: { at: new Date(u.atMs), allowWhileIdle: true },
        channelId: CHANNEL_ID,
        sound: RINGTONE,
        autoCancel: true,
        extra: { kind: u.kind, recId: u.rec.id, key: key }
      };
    });

    var next = totalValid ? upcoming[0] : null;
    return {
      notifications: picked,
      totalValid: totalValid,
      nextInfo: next ? { title: next.rec.title || '工作台提醒', dateStr: next.dateStr, time: next.rec.alarm.time, missed: next.missed } : null,
      expiredCount: expired.length,
      expiredSample: expired.slice(0, 3)
    };
  }

  /* ---------------- 通知权限与渠道 ---------------- */

  var lastStatus = { permission: 'unknown', scheduled: 0, expiredCount: 0, expiredSample: [], nextInfo: null, error: null, lastSync: null };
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

  function requestNotifyPermission() {
    var ln = plugin('LocalNotifications');
    if (!ln) return Promise.resolve(false);
    return ln.checkPermissions().then(function (p) {
      if (p.display !== 'granted') return ln.requestPermissions();
      return p;
    }).then(function (p) {
      if (p && p.display) {
        lastStatus.permission = p.display;
        renderBar();
      }
      return lastStatus.permission === 'granted';
    }).catch(function () { return false; });
  }

  function setupNotificationChannel() {
    var ln = plugin('LocalNotifications');
    if (!ln) return Promise.resolve();
    return ln.checkPermissions().then(function (st) {
      lastStatus.permission = st.display;
      renderBar();
      if (st.display !== 'granted') return ln.requestPermissions();
      return st;
    }).then(function (st) {
      if (st && st.display) {
        lastStatus.permission = st.display;
        renderBar();
      }
      var chain = Promise.resolve();
      if (ln.deleteChannel) {
        chain = chain.then(function () {
          return ln.deleteChannel({ id: LEGACY_CHANNEL_ID }).catch(function () {});
        });
      }
      return chain.then(function () {
        if (ln.createChannel) {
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
        }
        return null;
      });
    }).catch(function (e) {
      lastStatus.error = '通知初始化失败：' + (e && e.message ? e.message : String(e));
      renderBar();
    });
  }

  function syncNotifications() {
    var ln = plugin('LocalNotifications');
    if (!ln) return Promise.resolve();
    return ln.checkPermissions().then(function (p) {
      lastStatus.permission = p.display;
      renderBar();
      if (p.display !== 'granted') return null;
      return origFetch(API_BASE + '/api/alarms', { cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) throw new Error('拉取提醒列表失败（HTTP ' + r.status + '）');
          return r.json();
        })
        .then(function (data) {
          var now = Date.now();
          var built = computeSchedulePlan(data, now);
          var next = built.notifications;
          var prevIds = [];
          try {
            prevIds = (JSON.parse(localStorage.getItem(ID_STORE_KEY) || '[]') || [])
              .concat(JSON.parse(localStorage.getItem(LEGACY_ID_STORE_KEY) || '[]') || []);
          } catch (_) { prevIds = []; }
          var cancelSet = {};
          prevIds.forEach(function (id) { cancelSet[id] = true; });
          next.forEach(function (n) { cancelSet[n.id] = true; });
          var idsToCancel = Object.keys(cancelSet).map(Number);

          var chain = idsToCancel.length
            ? ln.cancel({ notifications: idsToCancel.map(function (id) { return { id: id }; }) })
            : Promise.resolve();
          return chain.then(function () {
            return next.length ? ln.schedule({ notifications: next }) : null;
          }).then(function () {
            try {
              localStorage.setItem(ID_STORE_KEY, JSON.stringify(next.map(function (n) { return n.id; })));
              localStorage.removeItem(LEGACY_ID_STORE_KEY);
            } catch (_) {}
            lastStatus.scheduled = built.totalValid;
            lastStatus.expiredCount = built.expiredCount;
            lastStatus.expiredSample = built.expiredSample;
            lastStatus.nextInfo = built.nextInfo;
            lastStatus.error = null;
            lastStatus.lastSync = new Date();
            renderBar();
          });
        });
    }).catch(function (err) {
      lastStatus.error = (err && err.message) ? err.message : String(err);
      renderBar();
    });
  }

  function scheduleTestRing() {
    var ln = plugin('LocalNotifications');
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
    }).catch(function (e) {
      flashBar('排测试失败：' + (e && e.message ? e.message : String(e)), 8000);
    });
  }

  /* ---------------- App 内状态条（不进网页 DOM） ---------------- */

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
      return;
    }
    permBtn.hidden = true;
    textNode.className = 'nab-text' + (lastStatus.expiredCount > 0 || lastStatus.error ? ' nab-warn' : '');
    if (transientMsg) {
      textNode.textContent = transientMsg;
      return;
    }
    if (lastStatus.error) {
      textNode.textContent = '闹钟同步异常：' + lastStatus.error + '（点右侧刷新重试）';
      return;
    }
    if (lastStatus.permission === 'unknown' && !lastStatus.lastSync) {
      textNode.textContent = '正在同步系统闹钟…';
      return;
    }
    var parts = ['已排 ' + lastStatus.scheduled + ' 条'];
    if (lastStatus.nextInfo) {
      var n = lastStatus.nextInfo;
      parts.push('下一条：' + (n.missed ? '补响 ' : '') + fmtDayLabel(n.dateStr) + ' ' + n.time + ' · ' + String(n.title).slice(0, 8));
    } else {
      parts.push('未来 14 天暂无提醒');
    }
    if (lastStatus.expiredCount > 0) {
      var s = lastStatus.expiredSample[0];
      parts.push(lastStatus.expiredCount + ' 条时刻已过未响（' + s.dateStr.slice(5).replace('-', '/') + ' ' + s.time + '）');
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
    var bar = document.querySelector('header.bar');
    if (bar && bar.parentNode) bar.parentNode.insertBefore(barEl, bar.nextSibling);
    else document.body.insertBefore(barEl, document.body.firstChild);

    barEl.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-nab]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-nab');
      if (act === 'perm') {
        requestNotifyPermission().then(function (ok) {
          if (!ok) flashBar('系统未再弹窗：请到 手机设置 → 应用管理 → 周工作台 → 通知 手动打开', 12000);
          syncNotifications();
        });
      } else if (act === 'test') {
        if (lastStatus.permission !== 'granted') {
          requestNotifyPermission().then(function (ok) { if (ok) scheduleTestRing(); });
        } else {
          scheduleTestRing();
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

  /* ---------------- 定时同步与生命周期 ---------------- */

  var syncTimer = 0;
  function scheduleNotifSync(delay) {
    if (!plugin('LocalNotifications')) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncNotifications(); }, delay || 1500);
  }

  function wrapWriteSync() {
    var inner = window.fetch;
    window.fetch = function (input, init) {
      var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      return inner(input, init).then(function (res) {
        if (method !== 'GET' && method !== 'HEAD' && res.status >= 200 && res.status < 300) scheduleNotifSync(1500);
        return res;
      });
    };
  }

  function initNativeFeatures() {
    wrapWriteSync();
    mountBar();

    setupNotificationChannel().then(function () {
      scheduleNotifSync(600);
      setInterval(function () { scheduleNotifSync(0); }, 45000);

      var onceTap = function () {
        document.removeEventListener('pointerdown', onceTap, true);
        requestNotifyPermission();
      };
      document.addEventListener('pointerdown', onceTap, true);
    });

    var ln = plugin('LocalNotifications');
    if (ln && ln.addListener) {
      // App 在前台可见时：撤掉刚弹出的系统通知（同时停掉系统铃声），交给网页响铃卡发声与交互，避免双响
      ln.addListener('localNotificationReceived', function (notif) {
        try {
          if (!document.hidden && notif && typeof notif.id !== 'undefined' && ln.removeDeliveredNotifications) {
            ln.removeDeliveredNotifications({ notifications: [{ id: notif.id }] }).catch(function () {});
          }
        } catch (_) {}
      });
    }

    var app = plugin('App');
    if (app && app.addListener) {
      app.addListener('resume', function () { scheduleNotifSync(500); });

      app.addListener('backButton', function () {
        var dlg = document.querySelector('dialog[open]');
        if (dlg) {
          var btn = dlg.querySelector('#cancelBtn, .btn.ghost, [data-close], .close, .ring-close');
          if (btn && btn !== dlg.querySelector('#delBtn')) btn.click();
          else dlg.close();
          return;
        }
        var openCountBefore = document.querySelectorAll('dialog[open]').length;
        var evt = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
        var notPrevented = document.dispatchEvent(evt);
        if (!notPrevented || document.querySelectorAll('dialog[open]').length !== openCountBefore) return;
        if (app.minimizeApp) app.minimizeApp();
      });
    }

    var sb = plugin('StatusBar');
    function syncStatusBar() {
      if (!sb) return;
      var dark = document.documentElement.dataset.theme === 'dark';
      var meta = document.getElementById('metaTheme');
      var bg = meta && meta.getAttribute('content') ? meta.getAttribute('content') : (dark ? '#1E1E1C' : '#E4E2DB');
      try {
        sb.setBackgroundColor({ color: bg }).catch(function () {});
        sb.setStyle({ style: dark ? 'DARK' : 'LIGHT' }).catch(function () {});
      } catch (_) {}
    }
    var metaTheme = document.getElementById('metaTheme');
    if (metaTheme && window.MutationObserver) {
      new MutationObserver(syncStatusBar).observe(metaTheme, { attributes: true });
    }
    if (window.MutationObserver) {
      new MutationObserver(syncStatusBar).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }
    syncStatusBar();

    document.addEventListener('contextmenu', function (e) {
      var t = e.target;
      var tag = t && t.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') e.preventDefault();
    }, false);

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) scheduleNotifSync(300);
    });
  }

  window.__WB_ALARM_TEST__ = { computeSchedulePlan: computeSchedulePlan, dueMsOf: dueMsOf };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initNativeFeatures);
  } else {
    initNativeFeatures();
  }
})();

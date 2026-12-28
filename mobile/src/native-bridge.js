/*
 * 周工作台 Android 环境桥（只在 App 的 WebView 的 head 里加载，网页版 index.html 不引用它）。
 * 职责单一：把同源 api/* 请求改写到生产 HTTPS 域名（走 WebView 原生 fetch，CORS 见 ADR-0012），
 * 写操作成功后通知 WBNativeAlarm 增量同步系统闹钟；另处理安卓返回键与状态栏跟色。
 * 系统闹钟逻辑见 native-alarm.js。
 */
(function () {
  'use strict';

  if (window.__WB_NATIVE_BRIDGE__) return;
  window.__WB_NATIVE_BRIDGE__ = true;

  var API_BASE = 'https://my-workspace.324614917.xyz';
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
    var method = (opts.method || 'GET').toUpperCase();

    return origFetch(API_BASE + u.pathname + u.search, opts).then(function (res) {
      if (method !== 'GET' && method !== 'HEAD' && res.status >= 200 && res.status < 300 && window.WBNativeAlarm) {
        // 写成功后立即排程（本地改动已在 onLocalChange 零延迟推过一次，这里是服务端确认后的兜底对齐）
        window.WBNativeAlarm.scheduleSync(0);
      }
      return res;
    });
  };

  // Capacitor Android 真机把插件挂在 window.Capacitor.Plugins.<名>，并不提供 registerPlugin；
  // 导出为 WBPlugin 供 native-alarm.js 共用，避免两处各维护一套取插件逻辑
  function plugin(name) {
    try {
      var cap = window.Capacitor;
      if (cap && cap.Plugins && cap.Plugins[name]) return cap.Plugins[name];
    } catch (_) {}
    return null;
  }
  window.WBPlugin = plugin;

  function initChrome() {
    var app = plugin('App');
    if (app && app.addListener) {
      app.addListener('backButton', function () {
        var dlg = document.querySelector('dialog[open]');
        if (dlg) {
          // 优先「知道了」/「取消」，绝不误点「10 分钟后再响」（ADR-0011：返回=cancel）
          var btn = dlg.querySelector('#cancelBtn, [data-ract="ok"], [data-close], .ring-close, .close, .btn.ghost:not([data-ract="snooze"])');
          if (btn) btn.click();
          else dlg.close();
          return;
        }
        var openCountBefore = document.querySelectorAll('dialog[open]').length;
        var evt = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
        var notPrevented = document.dispatchEvent(evt);
        if (!notPrevented || document.querySelectorAll('dialog[open]').length !== openCountBefore) return;
        if (app.minimizeApp) app.minimizeApp();
      });

      // 从后台切回 App 时顺带同步一次系统闹钟（捕捉在别处/网页上改过的提醒）
      app.addListener('resume', function () {
        if (window.WBNativeAlarm) window.WBNativeAlarm.scheduleSync(0);
      });
    }

    var sb = plugin('StatusBar');
    // 让 WebView 内容区退出系统状态栏区域（与 native.css 的 env(safe-area-inset-top) 双保险）
    if (sb && sb.setOverlaysWebView) {
      sb.setOverlaysWebView({ overlay: false }).catch(function () {});
    }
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
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChrome);
  } else {
    initChrome();
  }
})();

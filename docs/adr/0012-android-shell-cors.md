---
status: active
date: 2026-12-25
---

# Android 套壳（Capacitor）与跨源白名单

## Context

工作台打包为荣耀100（MagicOS，底层 Android）上的 APK：用 Capacitor 本地打包 `app/public` 副本，数据仍走线上 `https://my-workspace.324614917.xyz`，服务端数据与鉴权模式不变（见 ADR-0004 免登录现状）。

App 内页面源是 `https://localhost`，请求生产域名属于跨源。原考虑用 `CapacitorHttp` 原生网络层绕过 CORS，但实测 Capacitor 7 Android 实现直接调 `HttpURLConnection.setRequestMethod`，而安卓 `HttpURLConnection` 方法白名单不含 `PATCH`，本工作台改闹钟 / 完成态 / 周规划大量依赖 `PATCH`。

## Decision

- 新增独立 `mobile/` 目录（Capacitor 7 精确版本），`npm run build:web` 原样拷贝 `app/public` 与 `app/lib/domain.js` 到 `mobile/dist/` 并注入 `native-bridge.js`，**不修改 `app/public` 静止态 DOM**。
- 桥接脚本把同源 `api/*` 的 `fetch` 改写到 `https://my-workspace.324614917.xyz` 后仍走 WebView 原生 `fetch`（完整支持 `PATCH`/`DELETE`/`AbortSignal`）。
- 服务端仅对 `Origin` 为 `https://localhost` 或 `http://localhost` 的请求回 `Access-Control-Allow-*` 头；OPTIONS 预检在鉴权中间件之前匿名返回 204（不含数据）；同源请求响应完全不变。
- 闹钟在 App 内额外由 `@capacitor/local-notifications` 同步为系统本地通知（渠道 `wb-alarm`），替代网页退后台即停的 `setTimeout` 响铃。

## Consequences

- 线上只多两组针对特定 Origin 的响应头，鉴权默认（`AUTH=off`）与数据文件格式未变，不触发 ADR 事实漂移。
- 现网 `AUTH=off` 意味着任何拿到 URL 的人都能读写数据，该既有风险不变（ADR-0004 已记录）；APK 仅供本人侧载安装，不公开分发，也不上架应用市场（上架需软著与 App 备案）。

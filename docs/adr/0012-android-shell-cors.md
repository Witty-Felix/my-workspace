---
status: active
date: 2026-12-25
---

# Android 套壳（Capacitor）与跨源白名单

> **修订说明（2026-12-28，ADR-0013）**：本节「系统本地闹钟（`native-alarm.js`）」中基于 `@capacitor/local-notifications` 排程、`wb-alarm-v2` 响铃渠道、前台撤通知交网页 Web Audio 接棒响铃的机制已被 **ADR-0013 原生闹钟引擎**取代（改用原生 `setAlarmClock` + 前台服务 `MediaPlayer` 循环响铃 + `AlarmActivity` 全屏窗）；「10 分钟推迟只存内存」一条在原生壳内也已改为原生持久排程（纯网页仍只存内存）。网络桥、CORS 白名单、注入方式、状态栏安全区、返回键规则继续有效。

## Context

工作台打包为荣耀100（MagicOS，底层 Android）上的 APK：用 Capacitor 本地打包 `app/public` 副本，数据仍走线上 `https://my-workspace.324614917.xyz`，服务端数据与鉴权模式不变（见 ADR-0004 免登录现状）。

App 内页面源是 `https://localhost`，请求生产域名属于跨源。原考虑用 `CapacitorHttp` 原生网络层绕过 CORS，但实测 Capacitor 7 Android 实现直接调 `HttpURLConnection.setRequestMethod`，而安卓 `HttpURLConnection` 方法白名单不含 `PATCH`，本工作台改闹钟 / 完成态 / 周规划大量依赖 `PATCH`。

## Decision

- **壳与注入**：独立 `mobile/` 目录（Capacitor 7 精确版本）。`scripts/build-web.mjs` 原样拷贝 `app/public` 与 `app/lib/domain.js` 到 `mobile/dist/`，在 `<head>` 预取脚本前注入 `native.css` 与 `native-bridge.js`，在 `app.js` 后注入 `native-alarm.js`。**`app/public` 保持零字节改动，网页静止态 DOM 基线不变**。
- **请求**：`native-bridge.js` 把同源 `api/*` 的 `fetch` 改写到 `https://my-workspace.324614917.xyz` 后走 WebView 原生 `fetch`（完整支持 `PATCH`/`DELETE`/`AbortSignal`），写成功后在同一处包装内调 `WBNativeAlarm.scheduleSync`（不二次包装）。
- **CORS**：服务端仅对 `Origin` 为 `https://localhost` 或 `http://localhost` 的请求回 `Access-Control-Allow-*` 头；OPTIONS 预检在鉴权中间件之前匿名返回 204（不含数据）；同源请求响应完全不变。
- **系统本地闹钟（`native-alarm.js`）**：通过 `@capacitor/local-notifications` 排系统提醒，与网页 `alarm.js` 分工如下：
  - 通知渠道用 `wb-alarm-v2`（`importance: 4` 标准 HIGH、`sound: wb_ringtone.mp3` 24 秒连续铃音、震动+呼吸灯；旧渠道 `wb-alarm` 主动 `deleteChannel`，因 Android 渠道创建后锁死声音与重要性不可改参数）。
  - **只排未来时刻**（未来 14 天、未完成、`alarmDueMs` 计算到期毫秒），通知 `id` 由 `kind:recId:dateStr:time` 哈希恒定不变；过期 15 分钟内的补响统一交给网页 `alarm.js` 引擎（带 `fired` 集合去重，只响一次，杜绝桥轮询循环重响）。
  - **增量 diff + 并发锁**：用 `ln.getPending()` 取系统真实待触发列表做 diff，未变化项绝不 cancel/重排（不掐断在播铃声、不在 cancel→schedule 间隙漏响）；只清理业务 id 区间 `1..1900000000` 内已不在目标列表的 pending，试听测试通知（`1999999001`）不受影响；同步序号 `syncSeq` 丢弃过期慢响应；`getPending()` 失败不兜底为空列表（避免全量重排），走错误提示。
  - **插件取用与容错**：Capacitor Android 真机注入的是 `window.Capacitor.Plugins.<名>`（`JSExport.getGlobalJS/getPluginJS` 生成，**没有 `registerPlugin`**，单测 mock 必须照真机结构）；桥导出 `WBPlugin(name)` 供两模块共用。同步 8 秒超时、缺原生组件都落到可见错误文案并可在刷新后自愈，不再静默卡在「正在同步」；通知监听在拿到插件后幂等绑定。
  - **前台分工**：App 可见（非 `document.hidden`）收到普通业务 `localNotificationReceived` 时，立即 `removeDeliveredNotifications` 撤系统通知停系统音，并调 `WBAlarm.refreshFeedNow()` 拉线上最新 feed（覆盖别端刚设的闹钟），让网页响铃卡接棒响铃（保留「10 分钟后再响 / 知道了」交互）；试听通知（`extra.test`）在前台也保留系统铃声，方便真实验证。
  - **点通知去重**：`localNotificationActionPerformed` 取 `extra.ikey`（格式与 ADR-0011 `bid@毫秒` 一致），经既有 `BroadcastChannel('wb-alarm')` 发 `{ type: 'fired', key }`，网页收到后标记 `fired` 并关闭响铃卡，不再重响。
  - **权限**：除 `POST_NOTIFICATIONS` 外，调插件 `checkExactNotificationSetting` 检测精确闹钟权限；被拒时状态条给出「开精确闹钟」按钮调 `changeExactNotificationSetting` 跳系统设置授权。
  - **状态条与按键**：App 内动态插入 `.native-alarm-bar` 作为 `header.bar` 的子元素（继承 `.bar` 吸顶），窄屏 `order: 4` 独占第二行（`.brand`/`.hs`/`.mdaily-btn` 排 1~2，不设 order 会因默认 0 挤到第一行）；含「试听 / 刷新 / 去开启 / 收起」。`app/public/app.js` 两处 `onTapOutside` 白名单追加 `.native-alarm-bar`（网页中不存在该类节点，网页端行为与 DOM 完全不变），确保 App 内点状态条既不误关未置顶规划浮窗，也不触发手机规划行提前保存退出编辑。安卓返回键遇弹框优先点 `#cancelBtn` / `[data-ract="ok"]`（「知道了」），显式排除 `[data-ract="snooze"]`（ADR-0011 返回=cancel 语义）。
  - **状态栏安全区**：`body` 与吸顶 `header.bar` 的 `top` 都留 `env(safe-area-inset-top)`（只给 body 留时，滚动后 sticky 顶栏会重新钻到时钟下）；叠加初始化调用 `StatusBar.setOverlaysWebView({ overlay: false })`、`capacitor.config.json` 的 `plugins.StatusBar.overlaysWebView: false` 与 `android.adjustMarginsForEdgeToEdge: "auto"`，覆盖 Android 15 强制 edge-to-edge 与首帧覆盖两种场景。
  - **不改动 snooze 存储**：维持 ADR-0011「snooze 只存内存、不改 `alarm.time`、关闭失效」的既定取舍；原时刻系统通知触发后不再重排，10 分钟后的 snooze 由前台网页响铃卡负责。

## Consequences

- 线上只多两组针对特定 Origin 的响应头，鉴权默认（`AUTH=off`）与数据文件格式未变，不触发 ADR 事实漂移。
- 现网 `AUTH=off` 意味着任何拿到 URL 的人都能读写数据，该既有风险不变（ADR-0004 已记录）；APK 仅供本人侧载安装，不公开分发与公开 Release，也不上架应用市场（上架需软著与 App 备案）。
- **随附工程修正归属**：`app/scripts/check.sh` 第 3 项行尾检查排除 `-text` 二进制文件——本壳引入 PNG 图标与 MP3 铃声后，原 awk 会把二进制误判为非 LF 阻断 pre-commit；修正后只约束文本行尾，二进制不属行尾概念。
- 图标用 `scripts/apply-icon.mjs` 一套生成（`npm run icons`），自适应前景缩至中央 80% 落入 66/108 安全圆；`scripts/build-apk.mjs` 缺 `keystore.properties` 或 `apksigner verify` 失败时拒绝交付。

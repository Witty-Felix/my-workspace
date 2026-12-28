---
status: active
date: 2026-12-28
---

# Android 原生闹钟引擎：退出/后台/息屏到点持续循环响铃并弹出到点提醒窗

## Context

Android 壳（ADR-0012）上线后在荣耀 100（MagicOS，Android 15）真机暴露四个问题：

1. **软件退出后闹钟失效**：旧实现靠 WebView 内的 JS 定时器与 45s 轮询拉 `/api/alarms`，再调 `@capacitor/local-notifications` 排系统通知；写请求有 300ms 防抖、桥同步再延迟 1500ms，设完闹钟 1.8s 内退出直接没排进系统。排程与声音触发都依赖 WebView 存活与 MagicOS 后台放行。
2. **铃声只响几秒就不响**：App 在前台时收到系统通知立即 `removeDeliveredNotifications` 撤掉系统通知停掉铃声，交给网页 `alarm.js` Web Audio 播 3 轮 4 音（约 **1.95 秒**）后永远停止；后台系统通知音只是一段 24s MP3 播一遍（渠道走 `USAGE_NOTIFICATION`，不循环，且国产 ROM 常截断通知提示音）。
3. **不在 App 界面不弹到点提醒窗**：旧 `onSystemNotificationReceived` 遇到 `document.hidden` 直接 `return`，只留一条普通通知栏消息，没有任何窗口拉起逻辑。
4. **息屏不弹窗**：未使用 `setFullScreenIntent`，Activity 未配置 `showWhenLocked` / `turnScreenOn`，普通通知不会点亮屏幕也不会覆盖锁屏。

## Decision

在 `mobile/android/app/src/main/java/com/zhenyou/workbench/` 内建原生闹钟引擎（自研 Capacitor 插件 `WBAlarm` + 纯框架 Receiver / Foreground Service / Activity，零新增第三方依赖、不改 `capacitor.settings.gradle`）：

- **插件注册与真机调用**：`MainActivity` 在 `super.onCreate(savedInstanceState)` **之前**调用 `registerPlugin(WBAlarmPlugin.class)`（`BridgeActivity` 在 `super.onCreate` 里构建 `Bridge` 并生成插件注入 JS，晚于它就注入不到 `window.Capacitor.Plugins.WBAlarm`）。真机经 `window.WBPlugin('WBAlarm')`（即 `window.Capacitor.Plugins.WBAlarm`）访问，与 ADR-0012 真机注入事实一致。
- **排程：AlarmManager.setAlarmClock + SharedPreferences 同步落盘**：
  - 业务闹钟（未来 14 天、未完成、最多 40 条）由 JS `computeSchedulePlan` 经唯一 DTO 构造器 `buildRingPayload`（产出 `{ ikey, bid, kind, recId, title, note, timeText, dateStr, week, sub, triggerAt, snooze }`）复用 `WBDomain.alarmDueMs` 计算 `triggerAt`，交给原生 `WBAlarm.setAlarms`。
  - 原生 `AlarmScheduler` 优先 **`setAlarmClock`**（真闹钟级别，Doze 深睡无配额延迟，MagicOS 与系统时钟 App 同级放行）；精确闹钟权限被拒或抛异常时依次降级 `setExactAndAllowWhileIdle` / `setAndAllowWhileIdle`。**若某条降级链全部失败，先保住本地 SharedPreferences 持久化再抛异常，插件 `setAlarms` 明确 `reject` 并提示「部分闹钟未写入系统，请检查精确闹钟权限后点刷新」，绝不谎报「已排 N 条」**。
  - `SharedPreferences`（`AlarmStore`）写入全部 `.commit()` **同步落盘**，且**所有公开方法 `synchronized`**（Capacitor 插件线程与主线程 Receiver/Service/Activity 并发读写不丢数据）。`PendingIntent` 用唯一 `data` URI（`wbworkbench://fire/<ikey>`）区分实例；**增量 diff 跳过只看 `registered_v1`（已确认成功写入 AlarmManager 的列表），失败项不在其中，下次同步/点刷新必定重试**，不会把「写失败但进了期望列表」误判成「未变化」而假报成功。
  - **独立 `one_shot_extra` 列表**存放 10 分钟推迟、试听与重启补响（`catchUp=true`），**业务同步 diff 绝不触碰**。
  - **原生自恢复**：`BootAlarmReceiver` 监听 `BOOT_COMPLETED`、`MY_PACKAGE_REPLACED`、`TIME_SET`、`TIMEZONE_CHANGED`，纯读本地持久化重排（**不依赖 WebView 也不依赖开机联网**）。未来业务项留在 `scheduled_v1` 按原时刻重排（与下次 JS 业务 diff 1:1 对齐）；15 分钟窗口内错过的业务项转成 `catchUp` 副本存入 `one_shot_extra`（**保留原 `ikey`**、触发时刻排 `now+1.5s`），下次业务同步不会把它撤掉；超 15 分钟旧点丢弃。触发后实例统一由 `AlarmStore.removeFiredInstance` 从待触发列表摘除，并配合 `fired_keys`（24h 过期）去重双保险，防止重启重排或迟到 PendingIntent 重响。
  - **JS 即时推送与冷启动保护**：本地 `alarm.js` `notifyLocalChange` 与 `refreshFeed()` 成功时立即调 `WBNativeAlarm.onLocalChange()` 推 `setAlarms`；`native-bridge.js` 写成功后 `scheduleSync(0)`；`App` `pause` 与 `visibilitychange` 隐藏时先 `flushPendingWrites()` 冲刷防抖写再推本地 feed。**冷启动保护**：`feedReady` 区分「首拉未完成」与「用户真实清空」——首拉未完成/失败时即使 `getFeedSnapshot()` 返回初始空数组，`syncNotifications` 与切后台 `flushBeforeLeave` 也绝不向原生推空列表清掉已持久化排程；确认拉过 feed 或本地编辑过（`feedReady=true`）后删光提醒再退出，仍允许推空列表撤销。
  - **旧版迁移清理**：App 启动一次性调旧 `LocalNotifications.getPending/cancel` 取消全部旧 pending，并删除旧渠道 `wb-alarm`、`wb-alarm-v2`。
- **持续循环响铃直到用户处理（无自动停上限）**：
  - `AlarmRingService`（`foregroundServiceType="mediaPlayback"`、`android:stopWithTask="false"`、`START_STICKY`、持 `PARTIAL_WAKE_LOCK`）统一播放 `R.raw.wb_ringtone`：`AudioAttributes.USAGE_ALARM` 闹钟音量流 + `setLooping(true)` + 循环震动（`VibrationEffect` repeat=0）。**只有用户主动「知道了 / 10 分钟后再响 / ✓ 顺手划掉完成」才停止，不设 5 分钟或任意分钟数的自动停上限**（响铃本身不需要时钟计时，天然不受修改系统时间影响）。
  - 再加一道 `OnCompletionListener` 再保险：若极端机型未按循环处理回调了完成，只要 `active_rings` 非空就重头 `seekTo(0); start()`；重播用 `elapsedRealtime()` 做最小 1s 节流，防异常瞬时完成资源造成自旋。
  - **停止线程收敛**：`MediaPlayer` 创建/停止/释放与震动取消全部在主线程执行（`stopRingSelf()` 非主线程调用时 post 到主线程 Handler）。
  - **双通知解耦（Android 15 模拟器实测结论）**：
    - FGS 常驻通知 `FG_NOTIF_ID = 900001` 走独立 **`IMPORTANCE_LOW` 渠道 `wb-alarm-fgs-low`**（`sound=null`、震动关），只安静待在通知栏带「10 分钟后再响 / 知道了」按钮，**永不弹悬浮横幅遮挡闹钟窗大号时间**。
    - 全屏拉起通知 `FSI_NOTIF_ID = 900003` 单独走 **`IMPORTANCE_HIGH` 渠道 `wb-alarm-v3`**：`sound=null`（长铃声 100% 归 MediaPlayer，防双声源），但**保留 `{0, 120}` 极短震动使系统判定 `isNoisy=true`**——Android 14/15 对无声无震的「静默通知」会压制自动全屏意图（FSI），这是实测踩出的系统规则。一旦 `AlarmActivity` 显示到屏幕（`onResume` 调 `onAlarmWindowShown`），立即撤销 `FSI_NOTIF_ID`（并在 450ms 后再撤一次防晚到横幅），界面只剩干净闹钟窗；响铃结束时两个 ID 一并清理。
- **防静默双兜底**：
  - 原生层：`startWithRing` 若 `startForegroundService` 与 `startService` 均抛异常失败，立即把该项写入 `active_rings` 并直接拉起 `AlarmActivity`；`AlarmActivity` 自带本地兜底 `MediaPlayer`（服务未运行或播放停止时经 600ms `serviceGuard` 检测自动播 `USAGE_ALARM` 循环音，退出即停）。
  - 网页层：网页定时器 `onFire` 在原生壳内调 `startRingsFromWeb`；原生插件 `startRings` **先同步 `addActiveRing` 再异步启服务**，当次 `getRingState/buildStateJson` 返回的 `rings` 就含新项（网页不会闪清空卡）。JS 判断成功看返回的 `rings` 是否包含该项（去重命中 `started=0` 但原生已在响同样算成功，绝不误判去叠音）；**若原生返回不含或 reject，网页立即回退 Web Audio 循环铃声 + 网页响铃卡**，保证绝不无声无窗。
- **App 内 vs App 外/息屏判定与窗口拉起**：
  - 原生 `SharedPreferences` 的 `active_rings` 是正在响铃的唯一事实源；JS `init()` 立即 `pullRingState()`，并监听 `nativeRingStateChanged` + 可见时每 4s 拉一次 `getRingState` 兜底同步。
  - **可见判定**：`isMainAppVisible(ctx) = MainActivity.isForegroundVisible && PowerManager.isInteractive(ctx)`。`isForegroundVisible` 用 **`onStart` / `onStop`** 维护（半透明权限弹窗只触发 `onPause` 不触发 `onStop`，不会误判成后台去叠弹原生窗）；息屏时 `isInteractive()` 立即为 false，确保走后台/锁屏弹窗链路。
  - **App 可见界面**：不拉原生 Activity，通知用 `FG_NOTIF_ID` 不挂 `fullScreenIntent`；通过 `notifyListeners('nativeRingStateChanged', …)` 推给 `native-alarm.js`，经 `WBAlarm.syncRingQueue` 镜像渲染网页 `<dialog id="ringDialog">`。
    - **节点不重画保护**：`syncRingQueue` 比较渲染字段签名（`key/title/note/time/sub`），未变化直接返回不重画；`renderMobileDialog` / `renderBanners` 自身也按签名守卫（`dataset.rsig`），`resize` 或轮询推送在内容不变时绝不重建按钮节点（遵循 `CODING_STANDARDS`「按下与松手之间不重建节点」）。
  - **后台 / 进程被杀 / 锁屏 / 息屏**：`AlarmReceiver` **先同步写入 `active_rings` 与 `fired_keys`** 再拉起服务；**不提前抢点亮 WakeLock**（实测提前点亮会让 SystemUI 评估 FSI 时屏幕已亮而不走息屏 FSI 路径），点亮交给系统 FSI 与 `AlarmActivity` 的 `turnScreenOn` 原生完成。服务发出带 `fullScreenIntent` 的 `FSI_NOTIF_ID` 通知，并同时经 `AlarmActivity.launch` 用 `PendingIntent.send` 拉起窗口。
  - **Android 14/15 BAL 拉窗通道（实测关键）**：后台普通 `context.startActivity()` 会被系统 `BAL_BLOCK`（`balDontBringExistingBackgroundTaskStackToFg` / `Background activity launch blocked`）；`AlarmActivity.launch` 改用 `PendingIntent.getActivity`（创建端 `setPendingIntentCreatorBackgroundActivityStartMode(MODE_BACKGROUND_ACTIVITY_START_ALLOWED)`）+ `PendingIntent.send`（发送端 `setPendingIntentBackgroundActivityStartMode(MODE_BACKGROUND_ACTIVITY_START_ALLOWED)`）发送；再叠加 **`SYSTEM_ALERT_WINDOW`（悬浮窗 / 后台弹出界面权限，用户在保活菜单或 appops 开启）**，即可在亮屏的其他应用上方直接弹出窗口（Android 15 模拟器实测通过）。未开悬浮窗且亮屏在别的应用时，Android 14/15 系统设计对第三方 FSI 只展示头顶强提醒横幅（持续响铃不停），息屏/锁屏仍走系统 FSI 直接弹窗。
  - **前台转后台补齐拉起**：响铃后用户切走应用（`MainActivity.onStop`，而非 `onPause`）时调 `AlarmRingService.promoteToBackground`：立即发 `FSI_NOTIF_ID` 全屏意图通知并调 `AlarmActivity.launch` 拉原生窗；`AlarmActivity` 上屏后 `onAlarmWindowShown` 自动撤掉该 FSI 通知，不留遮挡横幅。
- **原生全屏到点提醒窗 `AlarmActivity`**：
  - 继承框架 `android.app.Activity`（不依赖 WebView / AppCompat 启动链），`singleTask`、`excludeFromRecents`、**独立 `taskAffinity=".alarmring"`**（不挂进 `MainActivity` 的后台任务栈——实测同 affinity 时 FSI 创建了 Activity 却因「后台任务栈拒绝整体提到前台」而不置顶），`AlarmActivityTheme` 全屏暖色。
  - Manifest `showWhenLocked="true"`、`turnScreenOn="true"` + Window flags（`SHOW_WHEN_LOCKED | TURN_SCREEN_ON | KEEP_SCREEN_ON | DISMISS_KEYGUARD | FULLSCREEN`）+ `setShowWhenLocked(true)` / `setTurnScreenOn(true)` + `requestDismissKeyguard`（无密码锁屏直接解锁露出，有密码锁屏也在锁屏上层显示）。
  - 三个动作与网页响铃卡完全一致（试听项不显示划掉按钮），按钮统一直调 `RingActions.execute`：
    - 「知道了」：移除并标 `fired`，队列空则停服务释放铃声/震动/WakeLock。
    - 「10 分钟后再响」：原生排 10 分钟后一次性提醒（存 `one_shot_extra`，退出 App 也不丢）并停当前声。
    - 「✓ 顺手划掉完成」（GLOSSARY「到点提醒」三标准动作之一，原生窗独立于 WebView 显示时必须可用）：移除并停声，`DoneSyncer` 用 JDK **`SSLSocket` 写标准 HTTPS `PATCH`** `/api/items/:id` 或 `/api/plan/:id`（`{"done":true}`）。绕过安卓 `HttpURLConnection` 无 `PATCH` 白名单限制（ADR-0012），零第三方库；`configureTls` 显式开启 **`SSLParameters.setEndpointIdentificationAlgorithm("HTTPS")` 主机名校验**；失败进 `pending_done` 离线补发队列，`404` 视为已删除正常出队。若网页响铃卡触发「划掉」，由网页既有 `enqueueWrite` 发 PATCH（`fromWeb: true` 原生不重复发）。
  - **返回键语义**：`AlarmActivity.onBackPressed()` 等价「知道了」（停声关窗，遵循 ADR-0011 cancel 语义，绝不只 finish 留铃声空响）；网页返回键仍走 `native-bridge.js` 点击 `data-ract="ok"`。
- **权限与 MagicOS 保活引导**：
  - Manifest 补齐 `POST_NOTIFICATIONS`、`SCHEDULE_EXACT_ALARM`、`USE_EXACT_ALARM`、`USE_FULL_SCREEN_INTENT`、`SYSTEM_ALERT_WINDOW`、`WAKE_LOCK`、`VIBRATE`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`RECEIVE_BOOT_COMPLETED`。
  - Android 14/15 对非时钟/电话类应用默认收回 `USE_FULL_SCREEN_INTENT`：首启检测到 `full_screen === 'denied'` 时**自动打开一次系统全屏提醒设置页**（`localStorage` 标记 `wb_fsi_prompted_v1` 防每次启动强跳打扰），并在状态条常驻「开全屏权限」提示直到授予。通知权限、精确闹钟权限同理给明确设置入口。
  - 状态条「保活」按钮弹原生菜单直达 MagicOS/安卓关键开关：自启动/应用启动管理（荣耀/华为组件尝试 + 应用详情兜底）、电池优化设置列表、通知设置、精确闹钟设置、全屏提醒设置、悬浮窗/后台弹出界面设置。这是针对荣耀 100「软件退出后闹钟失效」根因（自启动与后台管控）的必要引导。
- **纯网页版行为**：`app/public/alarm.js` 在非原生环境把 Web Audio 三音改为每 2.1s 循环重播直到响铃队列清空（同样不设自动停上限）；静态 DOM 结构与类名零改动，`smoke` 逐字 DOM 基线不变。
- **已知系统边界（如实告知）**：系统设置里的「强行停止（Force Stop）」是 Android 内核级安全指令，会清空该包全部闹钟并停用组件，任何非 Root 应用都无法绕过；返回最小化、划掉最近任务、系统杀进程、息屏均有效。荣耀 100 真机首次安装后，需在状态条「保活」中开启：自启动、电池不限制、全屏提醒、**悬浮窗/后台弹出界面**（亮屏在别的应用里直接弹原生窗需要它；不开时亮屏切后台仍有强提醒横幅与持续铃声，息屏/锁屏由 FSI 直接弹窗）。持续响铃不设自动停，需用户手动处理。

## Considered Options

- **继续只用 `@capacitor/local-notifications`**：不支持 `fullScreenIntent` 自定义、`showWhenLocked` 窗口、自管理循环 `MediaPlayer` 与原生前台服务，通知音由系统只播一次且锁渠道参数；无法满足四点验收。放弃，仅清理其旧排程防双响。
- **5 分钟自动停保护上限**：评审指出违背用户「后面不会持续响 → 要持续响」的核心诉求，已移除，改为完全由用户控制停止（「知道了 / 10 分钟后再响 / 顺手划掉完成」）。
- **用前台常驻 WebView 轮询替代原生排程**：进程被 MagicOS 杀掉后 WebView 必死。放弃。
- **引入第三方保活库**：违反仓库零新增第三方依赖约束。放弃。
- **原生 PATCH 用 `HttpURLConnection` + 重写方法头**：服务端不支持该方法覆盖头；`SSLSocket` 直写 HTTPS PATCH 配合主机名校验既标准又零依赖。

## Consequences

- **五层自检体系**：
  - 原生 JVM 行为测试 `cd mobile && npm run test:native`（Robolectric 4.14，20 项）：覆盖 `setAlarmClock` 与同步落盘、无 Activity/WebView 冷启动拉起、并发 `synchronized` 不丢项、排程全失败抛异常保留期望持久化且恢复后重试真正写入、补响独立存放不被业务 diff 撤销、连续 15 分钟仍响直到手动 dismiss（无自动停）、完成兜底节流重播、真 `MediaPlayer` `USAGE_ALARM`+`isLooping` 验证、`wb-alarm-v3` 无声短震动高优渠道与 `wb-alarm-fgs-low` LOW 常驻渠道、`SYSTEM_ALERT_WINDOW`/`taskAffinity` 清单断言、独立 `fullScreenIntent` 通知 `FSI_NOTIF_ID` 与 `onAlarmWindowShown` 立即与序号守卫延迟撤销（含 `onNewIntent`）、前台不叠原生窗、切后台 `promoteToBackground` FSI 通知与拉窗、返回键即停声、Activity 本地兜底铃声、10 分钟推迟重响、原生 HTTPS PATCH/离线补发/TLS 主机名校验、息屏锁屏 Window 标记与无常亮竞态 WakeLock、保活跳转。脚本复用 `scripts/lib/android-stage.mjs`（与 `build-apk.mjs` 共用镜像同步逻辑），编译失败或失败用例均输出精确断言栈，绝不误读旧 XML。
  - 原生壳 JS 单测 `cd mobile && npm test`（Node VM，58 断言，pre-commit 必跑，末尾显式 `process.exit(0)` 防沙箱长轮询定时器挂住提交）：网络桥、`scheduleSync(0)`、返回键、纯函数 DTO 载荷、慢网络本地立即推原生、冷启动不推空列表、并发序号锁、权限引导（含首启一次性 FSI 自动跳转、跳转成功才写已引导标记）、旧排程清理、`startRings` 去重命中防叠音与失败返回 false 兜底、`init` 拉取状态、页面不可见不更新网页响铃 DOM、静态 Manifest/注册顺序断言。
  - 浏览器 E2E `cd app && npm run smoke:alarm`（81 项）：纯网页循环 >2.3s 仍在响与推迟即停、原生桥 mock 与真实 DOM `ringDialog` 双向同步、轮询与 resize 不重建按钮节点、`firedKeys` 不误关当前卡、去重命中不叠音、原生故障时网页兜底铃声与弹窗等。
  - **真实 Android 15 OS 级验收** `cd mobile && npm run test:emulator`（Android 35 x86_64 模拟器 `emulator-5554`，**30 项全过**）：只操作 `emulator-*` 设备、只用本地「试听」链路（绝不写线上业务数据），每段前 `pm clear` 隔离现场。WebView 按钮走 CDP 点击，原生按钮用 `dumpsys activity top` 视图树算屏幕坐标真实 `input tap`（避开页面背景 CSS 无限动画导致的 `uiautomator could not get idle state`）。实测证据：
    - **验收 1（退出/杀进程）**：`HOME` 后 1.5s `am kill` 后 `pidof` 为空，5s 到点由系统冷启动全新 PID，拉起 `AlarmActivity` 并循环响铃，点「知道了」停声；
    - **验收 2（持续响铃）**：`dumpsys audio` 确认本进程 `USAGE_ALARM` `state:started` 持续 >35s 不停，点「知道了」后音频与前台服务立即停止；
    - **验收 3（其他应用界面弹窗）**：用户在系统设置页（`SettingsHomepageActivity`）时到点，`topResumedActivity` 变为 `AlarmActivity` 且响铃，点原生「知道了」停声关窗；
    - **验收 4（息屏弹窗）**：`mWakefulness=Asleep` 时到点自动点亮为 `Awake`，`AlarmActivity` 覆盖锁屏位于顶层并响铃，点「知道了」停声关窗。截图留存在 gitignored 的 `mobile/out/evidence/`。
- **打包防残留**：`scripts/lib/android-stage.mjs` 对 `app/src` 统一用 `robocopy /MIR` 镜像同步，`build-apk.mjs` 与 `test-native.mjs` 共用，删除或改名的 Java 类/资源不在构建缓存残留。
- **版本号**：`versionCode 5`、`versionName "1.4"`，签名与旧版一致，可直接覆盖安装升级。
- **ADR 关系**：取代 ADR-0012 中 `native-alarm.js` 排程/渠道/前台撤通知接棒部分；ADR-0012 的网络桥、CORS 白名单、状态栏安全区、返回键规则继续有效。ADR-0011 的 `alarm` 数据格式、15 分钟补响窗口、API 契约与网页端交互形态继续有效；原生壳内的推迟持久化与持续铃声以本 ADR 为准。

## 真机与模拟器调试排障速查

以下每条都在本项目 Android 15 真系统调试中实际踩过并定位到根因，排障先对照这张表，不要重走试错弯路：

| 现象 / 误区 | 真正根因 | 正确做法 |
| --- | --- | --- |
| `uiautomator dump` 卡 11s 报 `ERROR: could not get idle state.`、输出 0 字节 XML，导致后续坐标点击全部落空 | `app/public/style.css` 背景层有 `twinkle 1s infinite`、`rays 14s infinite` 与 `.alm-ring-ico` 摇摆动画，Chromium 无障碍树持续发事件；原生 `AlarmActivity` 在 WebView 之上时也会被后台 WebView 拖累 | 不依赖 `uiautomator`：WebView 按钮走 **CDP**（`adb forward tcp:0 localabstract:webview_devtools_remote_<pid>` 拿 `/json/list` 后 `Runtime.evaluate` 点击真实 DOM），原生按钮用 **`dumpsys activity top`** 按 `View Hierarchy:` 缩进累加 `left,top` 算屏幕中心再 `input tap`（0.6s 返回，不等 idle）。现成实现见 `mobile/scripts/test-emulator.mjs` |
| 息屏/锁屏不弹全屏窗，`dumpsys notification` 里通知记录 `isNoisy=false`、`fullscreenIntent` 明明非空 | Android 14/15 对无声且无震的「静默通知」压制自动 `fullScreenIntent` 与强提醒 | 提醒渠道 `wb-alarm-v3` 保留 `sound=null`（铃声归 MediaPlayer 防双声源），但**开 `{0, 120}` 极短震动**让系统判 `isNoisy=true` |
| `AlarmActivity` 被创建了（`dumpsys` 能看到实例）却不在最顶层，还叠在其他应用后面 | 默认 `taskAffinity` 与 `MainActivity` 相同，被塞进 `MainActivity` 的后台任务栈，系统拒绝把整个后台任务栈提前台（`balDontBringExistingBackgroundTaskStackToFg`） | Manifest 给 `AlarmActivity` 配独立 **`taskAffinity=".alarmring"`** + `singleTask` |
| 后台/FGS 里 `context.startActivity()` 被 `BAL_BLOCK`（`Background activity launch blocked`）；`PendingIntent.send` 同 uid 直发也判 `BAL_BLOCK` | Android 10+/14+ 后台拉窗限制对普通进程直拉与无授权 PI 发送默认拒绝 | 窗口显示用 **`PendingIntent` 双端 BAL 授权**（creator `setPendingIntentCreatorBackgroundActivityStartMode` + sender `setPendingIntentBackgroundActivityStartMode`）并配合 **`SYSTEM_ALERT_WINDOW`（悬浮窗/后台弹出界面）**；息屏/锁屏优先靠系统 FSI（由 SystemUI 特权发送）。提前开 WakeLock 点亮屏幕反而会让 SystemUI 评估 FSI 时屏幕已亮而不走息屏 FSI |
| `am kill <pkg>` 后进程没死（模拟器杀后台测试误失败） | `HOME` 后仅 0.2s 进程仍处于前台/可感知重要级，`am kill` 只杀 cached 进程（另有前台服务 `isForeground=true` 时也杀不掉） | `HOME` 后等 **~1.5s** 让 Activity `onStop` 进入 cached，确认无前台服务残留再 `am kill`，并用 `pidof` 前后对比 + 重启后 PID 变化验证冷启动拉起 |
| Windows 上 `sdkmanager.bat "system-images;android-35;..."` 报四个包找不到；`npm test` 全过了但 shell 一直不退出 | ① Git Bash 调 `.bat` 经 cmd 参数解析把分号拆成多个参数；② Node VM 沙箱里注册的 `setInterval` / 长 `setTimeout` 挂住事件循环，管道 `tail` 一直等 EOF | ① `sdkmanager` 用 `--package_file=<每行一个包的 txt>`，`avdmanager` 用 PowerShell 内嵌双引号 `'"system-images;..."'` 传参；② 测试脚本末尾显式 `process.exit(...)`（`test-bridge.mjs` 已加），长链路命令把日志写文件再 `cat`，避免后台子进程持有管道句柄 |

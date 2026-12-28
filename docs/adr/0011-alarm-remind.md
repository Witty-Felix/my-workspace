---
status: active
date: 2026-12-25
---

# 闹钟提醒：内嵌可选字段 `alarm`，桌面内联快设（A）、手机编辑态集中设（B）

> **补充（2026-12-28）**：铃声已改为持续循环播放直到用户处理（不再只响约 2 秒，也不设自动停上限）；Android 套壳 App 内到点响铃与推迟（10 分钟）由原生引擎执行（退出 App / 后台 / 息屏弹原生全屏到点窗），详见 **ADR-0013**。`alarm` 字段格式、接口契约、15 分钟补响窗口与网页端交互形态仍按本 ADR。

用户要给「安排」（周轴上的安排卡片）与「规划条目」定闹钟。原型对比了 4 个方案后，用户按端选定不同形态：**电脑端选 A（内联拨时带 + 顶部横幅），手机端选 B（编辑框开关 + 原生模态响铃卡）**。

原因：电脑上停留久、常边打字边看周轴，闹钟要「点一下原地改、响铃不打断」；手机上屏幕小、误触代价大，纸面要干净（无额外常驻按钮），进入编辑态一次设好，到点模态弹窗不漏看、且能一键划掉完成。这遵循 `CODING_STANDARDS`《两端》允许的「两端都写但不同形」（先例见 ADR-0010）。

## 决定

- **闹钟是内嵌在记录上的可选稀疏字段 `alarm`，不建独立的顶层表**：
  - 安排：`item.alarm = { time: "HH:mm" }`，触发日期直接取 `item.date`。拖拽落位（`/place`）改了 `item.date`，闹钟自动跟着新日期走、时刻不变；`move`（同组上下排序）不影响闹钟。
  - 规划条目：`plan.alarm = { date: "YYYY-MM-DD", time: "HH:mm" }`，因为规划本身只有 `week` 没有日期；存具体日期而不是周几下标，避开「ISO 周字符串反推周一日期」在跨年 53 周的边界坑（前端选周几圆片时用 `addDays(weekStart, i)` 算成 `YYYY-MM-DD`，服务端复用现成 `isDate()` 校验）。
  - 取消闹钟即 `delete rec.alarm`，不写 `null`、不写 `false`；不设闹钟的记录响应里没有 `alarm` 键。
  - 因此 **`store.js` 不动、`CURRENT_VERSION` 仍为 1、`envelope()` 与 `forDisk()` 不动、`/api/export` 导出格式不变**，老数据零迁移。也避开了 ADR-0008 与 ADR-0010 反复踩过的「新增顶层数组漏传 `envelope` 参数抹掉整块数据」的坑。
  - **回滚安全**：旧版镜像的 `store.js` 与 `PATCH` 逻辑对记录对象是原样保留多余属性的，回滚到 `workbench:prev` 再读写也不会洗掉已设的 `alarm` 字段。
- **字段名与 `GLOSSARY.md` 词的对应**（`CODING_STANDARDS`《数据》要求）：
  - `alarm` ↔ 「闹钟」
  - `alarm.time` ↔ 闹钟的触发时刻（24 小时制 `HH:mm`，本地时间）
  - `alarm.date`（仅规划）↔ 规划闹钟的触发日期
  - 桌面行内展开拨时带 ↔ 「定闹钟」入口（`.alm-btn` / `.pw-alm-btn`）
  - 桌面到点横幅 / 手机响铃弹框 ↔ 「到点提醒」
  - 推迟的界面文案为「10 分钟后再响」；完成与划掉沿用 ADR-0007 的 `done`（接口入参）/ `doneAt`（存储）与 `setDone` / `setPlanDone`。
- **接口改动最小化，复用既有 4 个写端点**：
  - `POST/PATCH /api/items(/:id)`、`POST/PATCH /api/plan(/:id)` 接受可选 `alarm`（PATCH 传 `null` 表示清除，`undefined` 不动）。
  - `cleanAlarm(raw, isPlan)` 统一清洗与校验（复用 `lib/domain.js` 新增的 `isTimeHHmm`）。**校验严格放在字段赋值之前**，与现有 `date/slot/title/done` 校验区同处，避免 400 时标题已被半写；404 仍先于字段校验；报错文案说「怎么改」。
  - 新增只读聚合 `GET /api/alarms`：跨周带回所有带闹钟记录的轻摘要。前端闹钟调度源 `feed` 独立于「当前查看周的 `items`」，解决「用户翻去看别周导致本周闹钟哑火」。
- **时区口径**：服务端只校验字符串与存储，不在服务端算到点（Alpine 容器默认 UTC，与北京时间差 8 小时）。到点判断只在前端用设备本地时区 `new Date(y, m-1, d, hh, mm)` 计算（共用 `lib/domain.js` 的 `alarmDueMs`）。
- **定时器与触发语义**（在 `app/public/alarm.js` 独立模块内，通过 `WBAlarm.init(deps)` 注入依赖，不反向引用 `app.js` 内部变量）：
  - 定时器对齐下一次最近触发时刻，封顶 30s 轮询兜底系统休眠唤醒、后台节流与跨午夜。
  - **15 分钟补响窗口**：错过触发时刻在 15 分钟内的补响一次；超过 15 分钟的旧闹钟静默跳过，避免休眠醒来连弹十几条。
  - **推迟（snooze）与设定分离**：「10 分钟后再响」写内存 `snooze` 映射（记录 id → 推迟毫秒），**不修改 `alarm.time`**；响过或「知道了」后清掉。MVP 代价：刷新页面后未响的临时推迟失效（不做写库防抖之外的写放大）。
  - **去重**：实例键 `bid@毫秒时间戳` 记入 `fired` 防同刻重响；`BroadcastChannel('wb-alarm')` 让同浏览器多个标签页只响一处。跨设备同时开着网页会各自响（不做跨设备互斥）。
  - **完成与删除即时生效**：`setDone`（含取消完成）与落位改日期调用 `notifyLocalChange` 立即同步本地 `feed`；删除走 `forgetDeleted` 立即移除并关掉正在响的该条提醒。`doneAt` 存在的记录一律不响。
- **桌面 A（宽视口 `isNarrow() === false`）**：
  - 安排卡底部常驻 `.alm-btn`（未设虚线「定闹钟」，已设黄底时刻），点它在卡内就地展开内联拨时带（`±15 分钟` 步进 + 3 个按时段推荐的快捷时刻 + `<input type="time">` 自定义 + 「取消闹钟」）；规划浮窗行尾 `.pw-alm-btn` 同样就地展开，多一排周几圆片（周几点击后选时刻一并提交；已开闹钟改周几立即保存时刻不变）。
  - **内联面板不整树 `render()`**：步进/预设只原地更新时刻文字与类名（`±15` 步进 300ms 防抖合并写，预设/周几/time change 立即写），写操作仍走统一 `enqueueWrite`，失败由队列统一 `toast + refresh()` 回滚。
  - 内联面板挂在卡内或 `.pw-content` 内：在 `.pw` 内部所以不会被「点外面」误关浮窗；卡片 `pointerdown` 拖拽排除 `.alm-btn, .alm-inline`，`startDrag` 克隆摘除 `.alm-inline`，`planRowEl` 的 `onTap` `skipSel` 排除 `button` 与 `.alm-inline`，互不抢手势。
  - 到点提醒：顶部 `position:fixed; top:62px` 的横幅容器（容器 `pointer-events:none`、横幅自身 `auto`），不进 top layer、不遮挡编辑框、不抢焦点。动作：「10 分钟后再响」「知道了」，多条纵向堆叠。
- **手机 B（窄视口 `isNarrow() === true`）**：
  - 安排卡未设闹钟**不新增任何 DOM 节点**，已设闹钟在标题/备注下显示一行 `.alm-mark`（「15:30 响」）。点卡进原生 `<dialog id="editor">` 编辑弹框：闹钟分区仅在手机端 `openEditor` 时由 JS 插到 `#seg` 紧下方（静态 `index.html` 不预置，故初始 DOM 基线里编辑框内部不变），随原表单「保存」一次 `POST/PATCH` 原子提交（`alarm` 开启给对象、关闭给 `null`），不会标题存了闹钟没存。**桌面编辑弹框不挂闹钟分区、提交也不带 `alarm` 字段**（避免编辑标题把内联设的闹钟清掉）。
  - 规划 `.mrow` 点行进入现有 `phonePlanEditor` 就地编辑，下方加闹钟子块（开关 + `16px` time 输入 + 周几圆片）：沿用「焦点离开整块编辑区提交」，按钮 `pointerdown` 只阻止抢焦点、点击动作仍在 `click`（防 iOS `relatedTarget=null` 退出），原生 `time` 弹窗 `focusout` 延时 180ms 复核。`savePlanRow` 增加可选第三参 `extraBody`（如 `{ alarm: p.alarm || null }`）支持显式清除；`tmp-` 新建首次 POST 捎带 `alarm`（与 `done` 同构）。
  - 到点提醒：懒创建 `<dialog id="ringDialog" class="editor ring-dialog">` 调 `showModal()` 进原生 top layer——能叠在正在输入的 `#editor` 之上而不销毁草稿。原生 `cancel`（Esc / 安卓返回）等价「知道了」。动作：「10 分钟后再响」「知道了」「✓ 顺手划掉完成」。
  - **顺手划掉完成闭环**：复用 `setDone` / `setPlanDone`（同一写队列与 `doneAt` 幂等语义），先把视图切到该记录所在的周与日期（手机 `phonePage` 也切到对应标签），再划线并滚入屏幕中央、加 1.6s `.alm-flash` 黄光高亮——用户在屏上当场看见完成态，不犯「划了屏外同名卡以为没生效」的错。
  - `ringDialog` 懒创建（平时 DOM 中不存在），桌面横幅同样首次响铃才挂到 `body`；跨断点 resize 时自动在横幅与模态框之间切换形态。
  - 首次用户 `pointerdown` 解锁 `AudioContext` 合成三音铃声 + `navigator.vibrate` 震动（不支持振动的浏览器自动降级为纯视觉与铃声）。

## Considered Options

- **新建顶层 `alarms[]` 表**：多一张表能独立查询，但每个写接口都要 `store.envelope` 多传一个数组（漏传即抹库）、`forDisk` 要改、删除安排还要清理孤儿记录、回滚旧镜像易被洗掉。放弃，选内嵌可选字段。
- **规划闹钟存 `dayIdx`（0..6）+ 由 `week` 推日期**：需新写 ISO 周反推函数并处理跨年 53 周（`2027-W01` 周一可能落在上一年的 12 月底），复杂且易错。存 `YYYY-MM-DD` 零新日期推算代码。
- **推迟直接改 `alarm.time` 落盘**：实现少 10 行，但会把卡片上的设定时刻永久改成推迟后的时刻，污染用户设定。放弃，推迟只放内存 `snooze`。
- **桌面也把闹钟只放进编辑弹框（统一 B）**：改动最小、零卡片 DOM 变更，但失去了用户在原型对比中选定的「桌面内联快改」。尊重用户按端分别选型的结果。

## Consequences

- **静止态 DOM 与接口契约基线**：`npm run smoke` 第 1 项接口契约 19 条逐字零差异（不传 `alarm` 不返回，无需 `contract-accepted.diff`）；第 2 项窄屏（默认 800px）DOM 零差异（`dom-accepted.diff` 不动），并新增**宽视口 1440×900 基线** `scripts/dom-wide-accepted.diff` 记录桌面每张卡常驻 `.alm-btn` 的有意新增；规划窗打开时每行多一个 `.pw-alm-btn`（规划窗默认关闭不在静止态）。
- **写失败与推迟语义**：写队列失败 `refresh()` 同时刷新闹钟调度源（以服务端为准回滚乐观值）；`snooze` 只在闹钟被取消或时刻/日期改动时清除，改名、落位、完成态切换不丢临时推迟。
- **新增自检 `npm run smoke:alarm`**（`scripts/smoke-alarm.mjs`，61 项，接口组 + 1440 鼠标 A 组 + 390 真触屏 `touchFor` B 组 + `layoutCheck` 尺寸体检 + 零 JS 异常断言；含两端「取消闹钟」、超 15 分钟静默、`BroadcastChannel` 去重、桌面编辑框隔离、清空时刻回落最后合法值、规划响铃顺手划掉）。过程中抓出并修掉一个真 bug：跨天/跨周响铃顺手划掉时，安排的日期误从 `feedRec.alarm.date` 取（安排的日期在 `feedRec.date`）导致找不到日期提前返回，现已修正为按 `item`/`plan` 分别取并加跨天、跨周真点击回归断言。
- **已知边界**：纯网页定时器需网页保持打开（彻底关闭浏览器或手机杀后台进程后不响）；临时推迟只存内存，刷新失效；多标签用 `BroadcastChannel` 去重，电脑与手机两台设备同开会各自响。若未来要求「关网页也响」，另起 Web Push（VAPID + 服务端推送）方案。
- **部署脚本**：`deploy.sh` 容器内文件哈希自查列表增加 `public/alarm.js`。

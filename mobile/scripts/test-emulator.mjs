// 真实 Android 系统（模拟器）四点验收测试：直接驱动 adb / CDP / dumpsys 验证真 OS 行为。
// 安全约束：
// - 只连接名称以 emulator- 开头的设备，绝不触碰插着的实体手机；
// - 只点 App 内「试听」（原生本地闹钟链路，与业务闹钟共用 AlarmManager -> AlarmReceiver -> AlarmRingService -> AlarmActivity
//   完整链路），绝不向线上服务器写入任何测试数据；
// - 每段测试前 pm clear 清空本测试包现场（防上一轮遗留单次闹钟/前台服务串扰），再按保活菜单授权授予权限。
// 为什么不用 uiautomator dump：页面背景 twinkle/rays 与响铃摇摆 CSS 动画让无障碍树持续有事件，
// uiautomator 永远报 "ERROR: could not get idle state."（11s 超时返回空 XML）。改用 CDP 点 WebView DOM +
// dumpsys activity top 视图树算原生按钮屏幕坐标（0.6s 返回，不等 idle，且都是真实坐标触控注入）。
// 用法：cd mobile && npm run apk && npm run test:emulator [apk路径]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk');
const adbBin = fs.existsSync(path.join(sdkDir, 'platform-tools', 'adb.exe'))
  ? path.join(sdkDir, 'platform-tools', 'adb.exe')
  : (fs.existsSync(path.join(sdkDir, 'platform-tools', 'adb')) ? path.join(sdkDir, 'platform-tools', 'adb') : 'adb');

const PKG = 'com.zhenyou.workbench';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evidenceDir = path.join(here, '..', 'out', 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

let pass = 0, fail = 0;
const ok = (m) => { console.log('  ✓ ' + m); pass++; };
const bad = (m) => { console.log('  ✗ ' + m); fail++; };
const check = (cond, m) => { if (cond) ok(m); else bad(m); };

function pickEmulator() {
  const out = execFileSync(adbBin, ['devices'], { encoding: 'utf8' });
  const serials = out.split(/\r?\n/).slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p[1] === 'device' && p[0] && p[0].startsWith('emulator-'))
    .map((p) => p[0]);
  if (!serials.length) throw new Error('没有发现已启动的 emulator-* 模拟器设备');
  return serials[0];
}

const serial = pickEmulator();
console.log('目标模拟器：' + serial);

function adbRaw(args) {
  const r = spawnSync(adbBin, ['-s', serial, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return (r.stdout || '').toString();
}
const shell = (cmd) => adbRaw(['shell', cmd]);

function topActivityName() {
  const m = shell('dumpsys activity activities').match(/topResumedActivity=ActivityRecord\{[^}]*?\s([\w.]+)\/([\w.]+)/);
  if (m) return m[2].startsWith('.') ? m[1] + m[2] : m[2];
  return '';
}

function isAwake() {
  const m = shell('dumpsys power').match(/mWakefulness=(\w+)/);
  return m ? m[1] === 'Awake' : false;
}

function isServiceRunning() {
  const d = shell(`dumpsys activity services ${PKG}`);
  return d.includes('AlarmRingService') && /isForeground=true/.test(d);
}

function isAudioPlayingAlarm() {
  // Android 15 格式：AudioPlaybackConfiguration ... u/pid:<uid>/<pid> state:started ... usage=USAGE_ALARM
  const pids = new Set(shell(`pidof ${PKG}`).trim().split(/\s+/).filter(Boolean).map(Number));
  if (!pids.size) return false;
  for (const line of shell('dumpsys audio').split(/\r?\n/)) {
    if (!line.includes('AudioPlaybackConfiguration') || !line.includes('state:started') || !line.includes('usage=USAGE_ALARM')) continue;
    const m = line.match(/u\/pid:(\d+)\/(\d+)/);
    if (m && pids.has(Number(m[2]))) return true;
  }
  return false;
}

function snap(name) {
  const p = path.join(evidenceDir, `${name}.png`);
  const r = spawnSync(adbBin, ['-s', serial, 'exec-out', 'screencap', '-p'], { maxBuffer: 32 * 1024 * 1024 });
  if (r.status === 0 && r.stdout && r.stdout.length > 1000) fs.writeFileSync(p, r.stdout);
  return p;
}

/* ---------------- WebView CDP（直点真实 DOM，不受 CSS 无限动画影响） ---------------- */
async function evalWeb(expression, timeoutMs = 6000) {
  const pid = shell(`pidof ${PKG}`).trim().split(/\s+/)[0];
  if (!pid) return null;
  const portOut = execFileSync(adbBin, ['-s', serial, 'forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`], { encoding: 'utf8' }).trim();
  const port = Number(portOut);
  if (!port) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
    const targets = await res.json();
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) return null;
    return await new Promise((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch (_) {} resolve(null); }, timeoutMs);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const data = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
          if (data.id === 1) {
            clearTimeout(timer);
            ws.close();
            resolve(data.result && data.result.result ? data.result.result.value : null);
          }
        } catch (_) {}
      });
      ws.addEventListener('error', () => { clearTimeout(timer); resolve(null); });
    });
  } catch (_) {
    return null;
  } finally {
    try { execFileSync(adbBin, ['-s', serial, 'forward', '--remove', `tcp:${port}`], { stdio: 'ignore' }); } catch (_) {}
  }
}

async function tapWebTestAndConfirm() {
  for (let i = 0; i < 10; i++) {
    const txt = await evalWeb(`(() => {
      const b = document.querySelector('.native-alarm-bar [data-nab="test"]');
      if (!b) return null;
      b.click();
      return new Promise(r => setTimeout(() => {
        const t = document.querySelector('.native-alarm-bar .nab-text');
        r(t ? t.textContent : '');
      }, 250));
    })()`);
    if (txt && txt.includes('已排 5 秒后试听')) return true;
    await sleep(500);
  }
  return false;
}

/* ---------------- 原生 View 定位（dumpsys activity top，0.6s 不等 idle） ---------------- */
function findNativeViewCenter(viewIdSuffix) {
  const out = shell('dumpsys activity top');
  // 只截取本包 AlarmActivity 段落的 View Hierarchy
  const idx = out.indexOf(`ACTIVITY ${PKG}/.AlarmActivity`);
  if (idx < 0) return null;
  const vh = out.indexOf('View Hierarchy:', idx);
  if (vh < 0) return null;
  const end = out.indexOf('Looper (main', vh);
  const block = out.slice(vh, end > vh ? end : undefined);
  // 缩进栈累加各层 left/top，求按钮在屏幕上的中心坐标
  const stack = []; // { indent, x, y }
  for (const rawLine of block.split(/\r?\n/)) {
    const m = rawLine.match(/^(\s+)(\S+?)\{([^}]*)\}/);
    if (!m) continue;
    const cm = m[3].match(/(-?\d+),(-?\d+)-(-?\d+),(-?\d+)/);
    if (!cm) continue;
    const tokens = m[3].trim().split(/\s+/);
    const visFlags = tokens[1] || ''; // tokens[0] 是十六进制 id，tokens[1] 才是 VFED..C.. / GFED..C.. 可见性标志
    const indent = m[1].length;
    const l = Number(cm[1]), t = Number(cm[2]), r = Number(cm[3]), b = Number(cm[4]);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const px = stack.length ? stack[stack.length - 1].x : 0;
    const py = stack.length ? stack[stack.length - 1].y : 0;
    const absX = px + l, absY = py + t;
    if (m[3].includes(`app:id/${viewIdSuffix}`)) {
      if (!visFlags.startsWith('V') || r <= l || b <= t) return null; // GONE / INVISIBLE 或零尺寸不可点
      return { x: Math.round(px + (l + r) / 2), y: Math.round(py + (t + b) / 2) };
    }
    stack.push({ indent, x: absX, y: absY });
  }
  return null;
}

async function tapNativeButton(viewIdSuffix, tries = 8) {
  for (let i = 0; i < tries; i++) {
    const p = findNativeViewCenter(viewIdSuffix);
    if (p) {
      shell(`input tap ${p.x} ${p.y}`);
      await sleep(500);
      return true;
    }
    await sleep(400);
  }
  return false;
}

// 在「当前用户正在看的界面」上点「知道了」：原生窗在前台点原生 alarm_ok，否则点网页响铃卡/横幅的知道了
async function dismissOnVisibleUi() {
  if (topActivityName().endsWith('.AlarmActivity')) {
    return tapNativeButton('alarm_ok');
  }
  const clicked = await evalWeb(`(() => {
    const b = document.querySelector('#ringDialog[open] [data-ract="ok"], .alm-banner [data-ract="ok"]');
    if (!b) return false;
    b.click();
    return true;
  })()`);
  return !!clicked;
}

/* ---------------- 干净现场准备 ---------------- */
function grantPermissions() {
  shell(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`);
  shell(`appops set ${PKG} SCHEDULE_EXACT_ALARM allow`);
  shell(`appops set ${PKG} USE_FULL_SCREEN_INTENT allow`);
  shell(`appops set ${PKG} SYSTEM_ALERT_WINDOW allow`);
}

async function resetAppClean() {
  shell(`am force-stop ${PKG}`);
  shell(`pm clear ${PKG}`);
  await sleep(600);
  grantPermissions();
  shell(`settings put global window_animation_scale 0; settings put global transition_animation_scale 0; settings put global animator_duration_scale 0`);
  shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
  shell(`am start -n ${PKG}/.MainActivity`);
  await sleep(4500);
  // 首启可能因全屏提醒权限引导跳一次系统设置页；拉回 App（授权标记已写入，二次进入不再跳）
  shell(`am start -n ${PKG}/.MainActivity`);
  await sleep(2000);
  shell('wm dismiss-keyguard');
  // 等 WebView CDP 就绪
  for (let i = 0; i < 8; i++) {
    const ready = await evalWeb(`!!document.querySelector('.native-alarm-bar [data-nab="test"]')`);
    if (ready) return true;
    await sleep(500);
  }
  return false;
}

// ---------------- 0. 安装与权限准备 ----------------
const srcApk = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(here, '../out/周工作台.apk');
const tmpApk = path.join(os.tmpdir(), 'wb-emu-verify.apk');
fs.copyFileSync(srcApk, tmpApk);

console.log('== 0. 安装 APK 并授予用户在「保活」中开启的权限 ==');
shell(`pm uninstall ${PKG}`);
const inst = adbRaw(['install', tmpApk]);
if (!inst.includes('Success')) throw new Error('安装 APK 失败：' + inst);

grantPermissions();
let permOk = false;
for (let i = 0; i < 3 && !permOk; i++) {
  await sleep(500);
  permOk = shell(`dumpsys package ${PKG}`).includes('android.permission.POST_NOTIFICATIONS: granted=true');
}
check(permOk, 'POST_NOTIFICATIONS 通知权限已授予（granted=true）');

/* ================= 验收点 2：声音连续响，不止几秒 ================= */
console.log('\n== 验收点 2：声音连续不断（超过 24s 整段铃音与 35s 后仍在响） ==');
check(await resetAppClean(), '干净启动 App 且状态条就绪');
check(await tapWebTestAndConfirm(), 'App 内点「试听」并确认已排 5 秒后触发');
await sleep(6500);
check(isServiceRunning(), '触发后原生 AlarmRingService 前台服务正在运行');
check(isAudioPlayingAlarm(), 'dumpsys audio 确认 USAGE_ALARM 音频正在真实播放（state:started）');
await sleep(30000); // 累计 >35s，超过 24s MP3 整段与旧版 1.95s 十几倍
check(isAudioPlayingAlarm() && isServiceRunning(), '连续播放 >35 秒后仍在 state:started（没有几秒或一遍就停）');
snap('01-continuous-ringing');
check(await dismissOnVisibleUi(), '响铃界面点击「知道了」');
await sleep(1200);
check(!isAudioPlayingAlarm() && !isServiceRunning(), '点「知道了」后音频与前台服务立即停止');

/* ================= 验收点 3：不在 App 界面弹窗 ================= */
console.log('\n== 验收点 3：在其他应用界面到点弹出闹钟窗口 ==');
check(await resetAppClean(), '前置干净现场（无残留铃声/排程）');
check(await tapWebTestAndConfirm(), '排入 5 秒试听闹钟');
shell('input keyevent KEYCODE_HOME');
await sleep(200);
shell('am start -a android.settings.SETTINGS');
await sleep(1800);
const beforeOther = topActivityName();
check(beforeOther.includes('Settings'), `触发前用户在系统设置应用界面（${beforeOther}）`);
await sleep(7000); // 越过 5s 触发时刻
const duringOther = topActivityName();
check(duringOther.endsWith('.AlarmActivity'), `其他应用上方弹出闹钟窗口（topResumedActivity=${duringOther}）`);
check(isAudioPlayingAlarm() && isServiceRunning(), '后台弹窗同时持续响铃播放');
snap('02-popup-over-settings');
check(await tapNativeButton('alarm_ok'), '在原生闹钟窗口上点击「知道了」成功');
await sleep(1200);
check(!isAudioPlayingAlarm() && !isServiceRunning(), '处理后停声关窗');

/* ================= 验收点 1：软件退出后仍生效 ================= */
console.log('\n== 验收点 1：退出 App 并杀死进程后闹钟仍生效 ==');
check(await resetAppClean(), '前置干净现场');
check(await tapWebTestAndConfirm(), '排入 5 秒试听闹钟');
const pidBeforeKill = shell(`pidof ${PKG}`).trim();
// HOME 后给 1.5s 让 Activity 进入 stopped/cached 态（实测 0.2s 时进程仍前台可见 am kill 杀不掉），随后 am kill 杀进程（仍远早于 5s 到点）
shell(`input keyevent KEYCODE_HOME; sleep 1.5; am kill ${PKG}`);
await sleep(500);
const pidAfterKill = shell(`pidof ${PKG}`).trim();
check(pidAfterKill === '', `排完闹钟后 App 进程已被杀死（杀前 PID=${pidBeforeKill}，杀后 pidof 为空）`);
await sleep(8000); // 累计 >9s，早已越过 5s 触发时刻
const pidAtRing = shell(`pidof ${PKG}`).trim();
check(!!pidAtRing && pidAtRing !== pidBeforeKill, `系统到点拉起全新进程响铃（新 PID=${pidAtRing}）`);
check(isServiceRunning() && isAudioPlayingAlarm(), '被杀后台退出后依然持续循环响铃');
snap('03-alarm-after-process-killed');
// 进程被杀拉起的场景：原生 AlarmActivity 在桌面/其他应用之上弹出
check(await tapNativeButton('alarm_ok'), '被杀拉起后的闹钟窗可点击「知道了」');
await sleep(1200);
check(!isAudioPlayingAlarm(), '退出后响起的闹钟同样可点「知道了」停声');

/* ================= 验收点 4：息屏弹出窗口 ================= */
console.log('\n== 验收点 4：息屏黑屏到点点亮屏幕并弹出闹钟窗口 ==');
check(await resetAppClean(), '前置干净现场');
check(await tapWebTestAndConfirm(), '排入 5 秒试听闹钟');
shell('input keyevent KEYCODE_HOME');
await sleep(500);
shell('input keyevent KEYCODE_POWER'); // 息屏
await sleep(800);
check(!isAwake(), '前置：屏幕已处于息屏黑屏状态（mWakefulness=Asleep）');
await sleep(9000); // 越过 5s 触发时刻
check(isAwake(), '息屏到点后屏幕自动点亮（mWakefulness=Awake）');
const topOnWake = topActivityName();
check(topOnWake.endsWith('.AlarmActivity'), `点亮后闹钟窗口覆盖锁屏位于顶层（${topOnWake}）`);
check(isAudioPlayingAlarm(), '息屏点亮弹窗同时铃声持续播放');
snap('04-lockscreen-alarm-window');
shell('wm dismiss-keyguard');
await sleep(300);
check(await tapNativeButton('alarm_ok'), '锁屏弹窗上点击「知道了」成功');
await sleep(1200);
check(!isAudioPlayingAlarm() && !isServiceRunning(), '锁屏弹窗点「知道了」后停声并关闭窗口');

// 收尾：只停模拟器上的本测试包进程，不动任何业务数据
shell(`am force-stop ${PKG}`);
shell(`pm clear ${PKG}`);
fs.rmSync(tmpApk, { force: true });
console.log('\n关键截图目录：' + evidenceDir);
console.log(`\n模拟器真系统验收结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

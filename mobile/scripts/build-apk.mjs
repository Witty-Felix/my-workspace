// 一键出签名 APK：先在仓库内 build:web，再把 android/ 同步到纯英文临时目录构建
// （AGP 在中文路径下会拒绝编译），最后把 APK 拷回 mobile/out/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 目录复制：Windows 用 robocopy 增量覆盖（不用 fs.rmSync 删大缓存目录，不触发回收站超时），其余平台用 cpSync
function copyDir(from, to, extraArgs = []) {
  fs.mkdirSync(to, { recursive: true });
  if (process.platform === 'win32') {
    const r = spawnSync('robocopy', [from, to, '/E', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', ...extraArgs], { stdio: 'pipe', encoding: 'utf8' });
    // robocopy 退出码 0-7 都是成功，>=8 才是错误
    if (r.error || r.status === null || r.status > 7) {
      throw new Error(`robocopy 失败(${r.status})：${from} -> ${to}\n${r.stdout || ''}`);
    }
    return;
  }
  fs.cpSync(from, to, { recursive: true });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const srcAndroid = path.join(mobileDir, 'android');

// 1. 重新生成 dist 并同步进 android assets
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'sync'], {
  cwd: mobileDir, stdio: 'inherit', shell: process.platform === 'win32'
});

// 2. 纯英文长路径构建目录（避开中文路径与 os.tmpdir() 的 8.3 短路径名触发 Node cpSync bug）
const tmpRoot = process.env.WB_ANDROID_BUILD_DIR
  || path.join(process.env.LOCALAPPDATA || 'C:\\Temp', 'wb-apk-build');
const dstAndroid = path.join(tmpRoot, 'android');
// 保留 dst 的 build / .gradle 增量缓存，仅增量覆盖源码；assets/public 单独镜像保证无旧资源残留
copyDir(srcAndroid, dstAndroid, ['/XD', '.gradle', 'build', '/XF', 'local.properties']);
copyDir(path.join(srcAndroid, 'app', 'src', 'main', 'assets', 'public'), path.join(dstAndroid, 'app', 'src', 'main', 'assets', 'public'), ['/PURGE']);
const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
fs.writeFileSync(path.join(dstAndroid, 'local.properties'), `sdk.dir=${sdkDir.replace(/\\/g, '\\\\')}\n`, 'utf8');

// capacitor.settings.gradle 用 ../node_modules/<pkg> 引用插件子工程：
// 按同样相对结构复制到英文构建根（真实文件，不用 junction，避免 canonical 路径回到中文目录）
const settingsText = fs.readFileSync(path.join(srcAndroid, 'capacitor.settings.gradle'), 'utf8');
const relPaths = [...settingsText.matchAll(/new File\('\.\.\/(node_modules\/[^']+)'\)/g)].map((m) => m[1]);
if (!relPaths.length) throw new Error('未解析到插件子工程路径');
for (const rel of relPaths) {
  const from = path.join(mobileDir, rel);
  const to = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  copyDir(from, to);
}
console.log(`已复制 ${relPaths.length} 个插件子工程到纯英文构建目录`);

// 3. 调用 gradle wrapper 构建 Release（已配置自签签名）
const gradleCmd = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
execFileSync(gradleCmd, ['assembleRelease', '--console=plain'], {
  cwd: dstAndroid, stdio: 'inherit', shell: true
});

// 4. 拷回交付位置
const builtApk = path.join(dstAndroid, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
const outDir = path.join(mobileDir, 'out');
fs.mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, '周工作台.apk');
fs.copyFileSync(builtApk, target);
console.log('APK 已输出：', target, `(${(fs.statSync(target).size / 1024 / 1024).toFixed(2)} MB)`);

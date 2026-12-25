// 一键出签名 APK：build:web → robocopy 同步到纯英文长路径构建目录（避开 AGP 中文路径限制）→
// assembleRelease → 强制 apksigner 验签 → 拷回 mobile/out/。
// 缺签名配置或验签不通过一律报错退出（fail-closed），绝不把未签名包当成交付物。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 目录复制：Windows 用 robocopy 增量覆盖（不用 fs.rmSync 删大缓存目录，不触发回收站超时），其余平台用 cpSync
function copyDir(from, to, extraArgs = []) {
  fs.mkdirSync(to, { recursive: true });
  if (process.platform === 'win32') {
    const r = spawnSync('robocopy', [from, to, '/E', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', ...extraArgs], { stdio: 'pipe', encoding: 'utf8' });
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

// 0. 签名门禁：没有签名库直接拒绝构建 Release，杜绝未签名包流入交付
if (!fs.existsSync(path.join(srcAndroid, 'keystore.properties'))) {
  throw new Error('缺少 mobile/android/keystore.properties 签名配置，已拒绝构建未签名 Release。本地调试请用 cd android && ./gradlew assembleDebug');
}

// 1. 重新生成 dist 并同步进 android assets
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'sync'], {
  cwd: mobileDir, stdio: 'inherit', shell: process.platform === 'win32'
});

// 2. 纯英文长路径构建目录
const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
const tmpRoot = process.env.WB_ANDROID_BUILD_DIR
  || path.join(process.env.LOCALAPPDATA || 'C:\\Temp', 'wb-apk-build');
const dstAndroid = path.join(tmpRoot, 'android');
// 保留 dst 的 build / .gradle 增量缓存，仅增量覆盖源码；assets/public 用 /MIR 镜像保证无旧资源残留
copyDir(srcAndroid, dstAndroid, ['/XD', '.gradle', 'build', '/XF', 'local.properties']);
const rMir = process.platform === 'win32'
  ? spawnSync('robocopy', [
      path.join(srcAndroid, 'app', 'src', 'main', 'assets', 'public'),
      path.join(dstAndroid, 'app', 'src', 'main', 'assets', 'public'),
      '/MIR', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'
    ], { stdio: 'pipe', encoding: 'utf8' })
  : null;
if (process.platform === 'win32' && (rMir.error || rMir.status === null || rMir.status > 7)) {
  throw new Error(`robocopy /MIR 失败(${rMir.status})：${rMir.stdout || ''}`);
}
fs.writeFileSync(path.join(dstAndroid, 'local.properties'), `sdk.dir=${sdkDir.replace(/\\/g, '\\\\')}\n`, 'utf8');

// capacitor.settings.gradle 用 ../node_modules/<pkg> 引用插件子工程，按原相对结构复制真实文件
const settingsText = fs.readFileSync(path.join(srcAndroid, 'capacitor.settings.gradle'), 'utf8');
const relPaths = [...settingsText.matchAll(/new File\('\.\.\/(node_modules\/[^']+)'\)/g)].map((m) => m[1]);
if (!relPaths.length) throw new Error('未解析到插件子工程路径');
for (const rel of relPaths) {
  copyDir(path.join(mobileDir, rel), path.join(tmpRoot, rel));
}

// 3. 调用 gradle wrapper 构建 Release
const gradleCmd = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
execFileSync(gradleCmd, ['assembleRelease', '--console=plain'], {
  cwd: dstAndroid, stdio: 'inherit', shell: true
});

// 4. 强制验签后再交付
const builtApk = path.join(dstAndroid, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
const btRoot = path.join(sdkDir, 'build-tools');
const btVersions = fs.readdirSync(btRoot).filter((d) => fs.existsSync(path.join(btRoot, d, 'apksigner.bat'))).sort();
const apksigner = path.join(btRoot, btVersions[btVersions.length - 1], 'apksigner.bat');
const verify = process.platform === 'win32'
  ? spawnSync('cmd', ['/c', apksigner, 'verify', builtApk], { stdio: 'pipe', encoding: 'utf8' })
  : spawnSync(apksigner, ['verify', builtApk], { stdio: 'pipe', encoding: 'utf8' });
if (verify.status !== 0) {
  throw new Error(`apksigner 验签失败，拒绝交付：\n${verify.stdout || ''}\n${verify.stderr || ''}`);
}

const outDir = path.join(mobileDir, 'out');
fs.mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, '周工作台.apk');
fs.copyFileSync(builtApk, target);
console.log('APK 已输出并通过签名验证：', target, `(${(fs.statSync(target).size / 1024 / 1024).toFixed(2)} MB)`);

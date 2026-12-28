// build-apk.mjs 与 test-native.mjs 共用的纯英文构建目录同步逻辑（避开 AGP/Robolectric 中文路径限制）。
// app/src 用 /MIR 镜像：删除或改名的 Java 类、测试类、资源不会在缓存目录里残留进产物或测试结果。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function copyDir(from, to, extraArgs = []) {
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

export function mirrorDir(from, to) {
  if (process.platform === 'win32') {
    const r = spawnSync('robocopy', [from, to, '/MIR', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { stdio: 'pipe', encoding: 'utf8' });
    if (r.error || r.status === null || r.status > 7) {
      throw new Error(`robocopy /MIR 失败(${r.status})：${from} -> ${to}\n${r.stdout || ''}`);
    }
    return;
  }
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}

export function stageAndroidProject(mobileDir, tmpRoot) {
  const srcAndroid = path.join(mobileDir, 'android');
  const dstAndroid = path.join(tmpRoot, 'android');
  const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
    || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');

  // 保留 dst 的 build / .gradle 增量缓存，仅增量覆盖源码；app/src 镜像保证无旧类与旧资源残留
  copyDir(srcAndroid, dstAndroid, ['/XD', '.gradle', 'build', '/XF', 'local.properties']);
  mirrorDir(path.join(srcAndroid, 'app', 'src'), path.join(dstAndroid, 'app', 'src'));
  fs.writeFileSync(path.join(dstAndroid, 'local.properties'), `sdk.dir=${sdkDir.replace(/\\/g, '\\\\')}\n`, 'utf8');

  // capacitor.settings.gradle 用 ../node_modules/<pkg> 引用插件子工程，按原相对结构复制真实文件
  const settingsText = fs.readFileSync(path.join(srcAndroid, 'capacitor.settings.gradle'), 'utf8');
  const relPaths = [...settingsText.matchAll(/new File\('\.\.\/(node_modules\/[^']+)'\)/g)].map((m) => m[1]);
  if (!relPaths.length) throw new Error('未解析到插件子工程路径');
  for (const rel of relPaths) {
    copyDir(path.join(mobileDir, rel), path.join(tmpRoot, rel));
  }

  return { srcAndroid, dstAndroid, sdkDir, gradleCmd: process.platform === 'win32' ? 'gradlew.bat' : './gradlew' };
}

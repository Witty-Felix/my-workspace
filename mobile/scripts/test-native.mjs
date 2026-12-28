// 原生闹钟引擎 JVM 测试（Robolectric，跑真实 Android 框架代码，无需连接手机）：
// 复用 android-stage.mjs 同步到纯英文路径避开中文路径限制，执行 testDebugUnitTest 并解析 XML 报告。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stageAndroidProject } from './lib/android-stage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const tmpRoot = process.env.WB_ANDROID_TEST_DIR
  || path.join(process.env.LOCALAPPDATA || 'C:\\Temp', 'wb-native-test');

const { dstAndroid, gradleCmd } = stageAndroidProject(mobileDir, tmpRoot);

const resultsDir = path.join(dstAndroid, 'app', 'build', 'test-results', 'testDebugUnitTest');
// 开跑前清掉旧 XML：编译失败未跑测试时绝不能拿上一轮旧报告冒充本轮结果
if (fs.existsSync(resultsDir)) {
  for (const f of fs.readdirSync(resultsDir)) {
    if (f.endsWith('.xml')) fs.unlinkSync(path.join(resultsDir, f));
  }
}

const only = process.argv.slice(2);
const args = ['testDebugUnitTest', '--console=plain'];
(only.length ? only : ['com.zhenyou.workbench.*']).forEach((f) => args.push('--tests', f));

let code = 0;
try {
  execFileSync(gradleCmd, args, { cwd: dstAndroid, stdio: 'inherit', shell: true });
} catch (_) {
  code = 1;
}

// 解析 JUnit XML（同时兼容自闭合 <testcase .../> 与带子节点的用例），打印每个用例的可观察结论
let total = 0, failures = 0, errors = 0;
if (fs.existsSync(resultsDir)) {
  const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#10;/g, '\n').replace(/&amp;/g, '&');
  for (const f of fs.readdirSync(resultsDir).filter((n) => n.endsWith('.xml'))) {
    const xml = fs.readFileSync(path.join(resultsDir, f), 'utf8');
    for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const attrs = m[1] || '';
      const body = m[2] || '';
      const name = (attrs.match(/name="([^"]*)"/) || [])[1] || '?';
      total++;
      if (/<(failure|error)\b/.test(body)) {
        failures++;
        const msg = (body.match(/<(?:failure|error)[^>]*>([\s\S]*?)<\/(?:failure|error)>/) || [])[1] || body;
        console.log(`  ✗ ${name}\n    ${unescape(msg.replace(/^<!\[CDATA\[|\]\]>$/g, '').trim()).split('\n').slice(0, 18).join('\n    ')}`);
      } else {
        console.log(`  ✓ ${name}`);
      }
    }
    const suiteHeader = xml.match(/<testsuite\s+[^>]*>/);
    if (suiteHeader) {
      const e = Number((suiteHeader[0].match(/errors="(\d+)"/) || [])[1] || 0);
      errors += e;
    }
  }
}
console.log(`\n原生 JVM 测试汇总：共 ${total} 项，失败/异常 ${failures + errors} 项`);
if (code !== 0 || failures + errors > 0 || total === 0) {
  process.exit(1);
}

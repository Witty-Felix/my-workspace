// 从 app/public 原样拷贝前端 + app/lib/domain.js（服务端同源路由的浏览器版），
// 生成只供 Android 壳使用的 mobile/dist/。不改 app/public 任何字节，网页 DOM 基线不受影响。
// 覆盖写固定文件而不整目录 rmSync，避开沙箱回收站超时与残留删除开销（assets 镜像清理由 build-apk 的 /PURGE 负责）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const appDir = path.resolve(mobileDir, '../app');
const pubDir = path.join(appDir, 'public');
const outDir = path.join(mobileDir, 'dist');

fs.mkdirSync(outDir, { recursive: true });

for (const name of ['style.css', 'app.js', 'alarm.js']) {
  fs.copyFileSync(path.join(pubDir, name), path.join(outDir, name));
}
fs.copyFileSync(path.join(appDir, 'lib', 'domain.js'), path.join(outDir, 'domain.js'));
for (const name of ['native-bridge.js', 'native-alarm.js', 'native.css']) {
  fs.copyFileSync(path.join(mobileDir, 'src', name), path.join(outDir, name));
}

let html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
const cssAnchor = '<link rel="stylesheet" href="style.css">';
const appJsAnchor = '<script src="app.js"></script>';
if (!html.includes(cssAnchor) || !html.includes(appJsAnchor)) throw new Error('index.html 缺少注入锚点，拒绝生成');
// native-bridge 必须早于首屏预取的内联 <script>，让 window.__WB_BOOT__ 的 fetch 也改写域名
html = html.replace(cssAnchor, `${cssAnchor}\n<link rel="stylesheet" href="native.css">\n<script src="native-bridge.js"></script>`);
// native-alarm 放在 app.js 之后：执行与 DOMContentLoaded 初始化时 WBDomain / WBAlarm 均已就绪
html = html.replace(appJsAnchor, `${appJsAnchor}\n<script src="native-alarm.js"></script>`);
fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');

console.log('mobile/dist 生成完成：', fs.readdirSync(outDir).join(', '));

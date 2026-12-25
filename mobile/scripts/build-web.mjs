// 从 app/public 原样拷贝前端 + app/lib/domain.js（服务端同源路由的浏览器版），
// 生成只供 Android 壳使用的 mobile/dist/。不改 app/public 任何字节，网页 DOM 基线不受影响。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const appDir = path.resolve(mobileDir, '../app');
const pubDir = path.join(appDir, 'public');
const outDir = path.join(mobileDir, 'dist');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (const name of ['style.css', 'app.js', 'alarm.js']) {
  fs.copyFileSync(path.join(pubDir, name), path.join(outDir, name));
}
fs.copyFileSync(path.join(appDir, 'lib', 'domain.js'), path.join(outDir, 'domain.js'));
fs.copyFileSync(path.join(mobileDir, 'src', 'native-bridge.js'), path.join(outDir, 'native-bridge.js'));
fs.copyFileSync(path.join(mobileDir, 'src', 'native.css'), path.join(outDir, 'native.css'));

let html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
const anchor = '<link rel="stylesheet" href="style.css">';
if (!html.includes(anchor)) throw new Error('index.html 缺少 style.css 锚点，拒绝生成');
// 必须早于首屏预取的内联 <script>，让 window.__WB_BOOT__ 的 fetch 也走原生通道
html = html.replace(anchor, `${anchor}\n<link rel="stylesheet" href="native.css">\n<script src="native-bridge.js"></script>`);
fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');

console.log('mobile/dist 生成完成：', fs.readdirSync(outDir).join(', '));

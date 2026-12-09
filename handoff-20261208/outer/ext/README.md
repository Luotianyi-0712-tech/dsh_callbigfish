# 大肥鱼陪看桥 · 浏览器扩展 0.2.1

> 0.2.1（2026-12-09）：只做安装兼容/清理——`endpointCandidates()` 优先「上次成功的 origin」，端口清单单源 `PROBE_PORTS`，发布版不含作者主机名/内网地址。0.2.0 的行为与协议不变。

MV3 扩展，只做一件事：**把当前标签页里第一个可见 `<video>` 的播放事实，1Hz 报给 DSH 宿主**。
0.2.0 起不再假定宿主在本机 8080：**任意机器、任意端口、任意主机名**都能连，跨主机会在保存地址时申请一次授权。
上报契约见 `.task/r10/CONTRACTS-P2P3.md` §P3-A（冻结）：

```
POST <endpoint>/desktop/live2d/video
Content-Type: application/json
X-FatFish-Ext: <token>

{ "url": "...", "title": "...", "currentTime": 12.3, "duration": 1440,
  "paused": false, "muted": false, "playbackRate": 1, "fullscreen": false, "at": 1764687600000 }
```

边界（与 `browser/AUDIT.md` §5 一致）：**扩展是「一只眼睛」，不是「一只手」。**

- 只读：`currentTime / duration / paused / muted / playbackRate` + `document.fullscreenElement`；
- 不注入 DOM、不改样式、不拦事件、不截图、不点击、不导航；
- 不建标签组、不用 `debugger`、没有「DSH 控制中」提示、不做 native messaging；
- 不替用户进/退全屏（全屏只能由用户手点，扩展只上报事实）。

## 0.2.0 改了什么

1. **不再硬编码发布机**：`manifest.host_permissions` 只保留 `http://127.0.0.1/*`、`http://localhost/*`；
   原先写死的 Tailscale 主机从清单和 `DEFAULT_ORIGINS` 里删除。局域网 IP、机器名、mDNS、Tailscale、
   公网域名统一走 `optional_host_permissions` + 保存时授权。
2. **「未授权」不再冒充「网络不可达」**：background 发 POST 前先用
   `chrome.permissions.contains({origins:[origin + '/*']})` 确认；未授权直接记
   「未授权：请在扩展弹窗点「保存」完成一次授权」，不发请求。popup 授权成功后会通知
   background 清退避，下一拍立即补发。`chrome.permissions` 不可用时退化为直接 fetch。
3. **IPv6**：`http://[::1]:3082` 能正确解析成 `host=[::1]`、端口 3082，授权 pattern 是
   `http://[::1]:3082/*`。若 Chrome 拒绝 IPv6 授权，提示「IPv6 地址暂不支持授权，请用 127.0.0.1」，
   不再显示「地址格式无效」。
4. **https 失败分类**：https 端点的 fetch 抛 `TypeError` 时提示「https 证书可能不受信任」；
   http 端点仍报「网络不可达」。自签证书不会被绕过，需要在系统/浏览器信任链里安装 CA。
5. **popup 新增「用当前 DSH 页面」**：读当前活动标签页 URL（`activeTab` 已够，不新增 `tabs` 权限），
   只把 origin 填进接口地址；并明确提示「DSH 页面 origin 必须与接口地址一致，否则自动 token 取不到，
   请手动粘贴 token」。
6. **删死代码**：`ALLOWED_HOSTS`（从未被使用）删除；`DEFAULT_ORIGINS` 降级为「本机常见端口的
   免授权便利清单」，注释写明它不是白名单。版本号 0.2.0，`manifest.key`、POST 路径、请求头、
   JSON 字段全部不变（扩展 ID 仍是 `bolaeincnldjdaimgaadgdmbhicfidaj`）。

## 0.1.3 改了什么

主人原话：「这个大肥鱼图像实在不行你拿一下这个鲸鱼emojy呢别他妈自己画呀」。

1. **图标换成系统 🐳 emoji**：`icons/icon{16,32,48,128}.png` 不再是我们自绘的白鲸矢量，
   改成把系统彩色 emoji 字体 **Noto Color Emoji** 里的 🐳 栅格化——透明底、没有圆角底板、
   没有一条手绘路径。emoji 自带颜色，16px 也不再另画「简化档」。
2. **popup 头部同步**：内联鲸鱼 SVG 换成 `<span class="whale" aria-hidden="true">🐳</span>`，
   字号 20px，字体栈 `"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"`——
   Windows Chrome 直接显示系统的 Segoe UI Emoji，不再由我们画。
3. **生成脚本重写**：`tools/build-icons.py` 变成「Chrome headless 截图 + PIL 裁白边/居中/降采样」；
   手绘源 `tools/icon-source.svg` 与 `icons/icon.svg` 一并删除。
4. **测试补像素级断言**：四档都是透明底、无深色底板、彩色（解 PNG 逐像素看），popup 头部必须含 🐳。
5. 功能、权限、域名、`key` 一字未动。

## 0.1.2 改了什么

1. **终于有脸了**：`manifest.json` 补上 `icons`（16/32/48/128）与 `action.default_icon`，
   工具栏不再显示 Chrome 的默认拼图；popup 头部的 🐳 emoji 当时换成了内联 SVG 鲸鱼
   （0.1.3 已按主人要求换回系统 emoji，见上）。
2. **16px 单独出简化档**：去掉两条喷水弧线、尾鳍加粗，缩到工具栏尺寸还认得出（0.1.3 取消：改用系统 emoji）。
3. 图标生成脚本进仓库：`tools/build-icons.py`（0.1.3 起改为 emoji 栅格化），
   `icons/` 里的四张 PNG 可复现。
4. 功能、权限、域名、`key` 一字未动。

## 0.1.1 改了什么

1. **接口地址只填一条**：popup 不再拆「主机 / 端口」，直接粘贴 DSH 页面整条链接
   （例如 `http://127.0.0.1:8080/?token=XXXX`）。扩展只保留 `scheme + host + port`，
   path / query / hash 自动丢掉。
2. **`?token=` 不再当扩展 token**：DSH URL 里那个 `?token=` 是 **Web 登录 token**，
   只用于浏览器登录 DSH。扩展 token 由宿主 `GET /api/live2d-fatfish?op=ext-token`
   （同源、带 DSH cookie）返回，扩展自动获取，不再要求用户复制粘贴。
3. **自动获取 token**：只要 DSH 页面开着，content script 发现「页面 origin == 接口地址 origin」，
   就同源取一次 token 交给 background；background 校验三处 origin 一致后落盘，popup 立刻显示
   「已自动获取 token」。
4. **手动 token 仍可覆盖**：popup 的「扩展 token（可留空自动获取）」填了就永远优先；
   「清除已保存 token」可以改回自动获取。
5. **状态不再卡「读取中」**：状态查询 1.5 秒超时，超时直接显示「未连接」。
6. 修掉 0.1.0 的 popup.js 语法错误（非 async 箭头里 `await`，会让整个弹窗脚本不执行）。

## 快速配置（0.2.0，推荐）

1. 浏览器里打开 DSH 页面（地址栏里那一条，通常带 `?token=`）；
2. 打开扩展 popup，点「**用当前 DSH 页面**」自动填入，或把**整条链接**粘到「接口地址」输入框；
3. 点「保存」；
   - 本机回环地址直接保存；局域网 / 机器名 / Tailscale / 公网域名会弹一次授权，允许即可；
   - 显示「已识别地址；token 将自动获取」就对了；
   - 链接里的 `?token=` 只说明「这是 DSH 的 Web 登录链接」，**不会**被当成扩展 token；
4. 回到 DSH 页面刷新一下（或等 ≤30 秒），popup 会显示「已自动获取 token」；
5. 打开任意视频页，popup 变成「已连接」，「最近成功」每秒更新。

> **origin 必须完全一致**（协议 + 主机 + 端口）：接口地址必须和打开 DSH 的那个页面同源，
> 自动 token 才生效；不一致时（例如页面是 `http://localhost:3082`、地址填了 `http://127.0.0.1:3082`）
> 自动取不到，popup 会一直「等待 token」，请手动粘贴扩展 token。
> `https://` 页面不能配 `http://` 地址。

手动兜底：DSH 插件设置里有「扩展 token：复制」，把它粘到「扩展 token」输入框再保存即可；
手动值优先于自动获取，直到点「清除已保存 token」。

## token 从哪来

宿主（DSH 插件）在 `/desktop/live2d/video` 上校验请求头 `X-FatFish-Ext`。

- **自动（0.1.1 默认）**：DSH 页面里的 `reader.js` 同源 `GET /api/live2d-fatfish?op=ext-token`
  （`credentials: 'include'`，只带 cookie），宿主返回 `{ok:true, token}`；
  content script 把 `{kind:'ext-token', token, origin}` 交给 background；
  background 要求「消息 origin == `sender.tab` origin == `storage.endpoint` origin」且 token
  长度/字符集合法，才写入 `storage.token`、`tokenSource='auto'`，并立即重置退避。
- **手动**：popup 里粘贴，`tokenSource='manual'`，永远优先；自动值会被忽略。
- 同一页面最多试两次：加载时一次，失败后 30 秒再试一次；成功即停。
  普通网站只多一条本地 `sendMessage`，**不会**向非本页 origin 发网络请求。

安全说明：

- token 只存 `chrome.storage.local`（扩展私有，不参与账号同步）；代码里没有硬编码默认值，也不写进日志。
- popup **不会把 token 回填到输入框**，只显示状态（「已自动获取」「已保存手动 token」），避免截图泄露。
- Web 登录 token（`?token=`）既不入库也不上送，`parseEndpointInput` 只标记「链接带过 token」，
  解析结果里没有 token 字段（有测试钉死）。

## 文件

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 清单；固定 `key`（稳定 ID）、最小权限 |
| `reader.js` | content script（`document_idle`，http/https）：只读第一个可见 video；DSH 同源页面额外取一次 ext-token；无 video 静默 |
| `background.js` | service worker（module）：1Hz 节流、读 storage、`fetch` POST、失败指数退避、校验并保存自动 token |
| `lib.js` | 纯函数：地址解析（整条 URL → origin）、payload、节流、退避、token 校验、状态文案 |
| `popup.html` + `popup.js` | 状态、上报开关、单个「接口地址」+ 可选手动 token；无远程资源（MV3 CSP 禁止内联脚本） |
| `test/payload.test.mjs` | `lib.js` 单元测试（含整条链接 / ?token= / IPv6 / 权限 pattern / https 失败分类） |
| `test/manifest.test.mjs` | 清单/权限/代码静态自检 + `background.js` 接线测试（上报、退避、自动 token） |
| `test/reader.test.mjs` | `reader.js` 的 DOM 桩行为测试（含同源取 token、30s 重试） |
| `test/popup.test.mjs` | `popup.js` 真实 module + DOM/chrome 桩：粘贴整条链接、超时「未连接」 |
| `test/permission.test.mjs` | background 授权闸门：未授权不发请求、授权后补发、https 证书提示、权限 API 退化 |
| `test/popup-active-tab.test.mjs` | 「用当前 DSH 页面」按钮、IPv6 授权失败提示、tabs 不可用兜底 |

## 图标

工具栏图标和 popup 头部是**同一个东西**：系统自带的鲸鱼 emoji **🐳**（U+1F433）。
不自绘、没有 64 网格几何、没有深色圆角底板——emoji 本身带颜色，直接透明底放上去。

| 文件 | 尺寸 | 用途 |
|---|---|---|
| `icons/icon16.png` | 16×16 | 工具栏按钮（Chrome 按 DPI 自动选档） |
| `icons/icon32.png` | 32×32 | 高 DPI 工具栏 / 任务栏 |
| `icons/icon48.png` | 48×48 | 扩展管理页 |
| `icons/icon128.png` | 128×128 | 详情页 / 安装提示 |

- **来源**：系统字体 `/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf`（**Noto Color Emoji**，
  CBDT 位图字体，原生 136px 一档）；
- **渲染**：HTML 里用 512px 字号写出 🐳 → `google-chrome --headless=new --screenshot`
  （`--default-background-color=00000000` 取透明底）→ PIL 按 alpha 裁掉四周空白、居中成正方形 →
  预乘 alpha 的 LANCZOS 降采样成四档；
- **16px 不再做自绘简化**：系统 emoji 没有 16px 专用造型，只在降采样后补一点亮度锐化
  （YCbCr 的 Y 通道，不动色相，避免紫/橙彩边）；小尺寸下能不能认出是鲸鱼由 emoji 本身决定；
- 四张 PNG 都是 RGBA、四角透明、无底板；`manifest.json` 的 `icons` 与 `action.default_icon`
  指向同一套；`test/manifest.test.mjs` 校验文件存在、IHDR 宽高、透明底与彩色（解 PNG 逐像素看）；
- **重新生成**：`python3 tools/build-icons.py`（需要 `google-chrome` + `Pillow`；同一 Chrome 版本下结果可复现）。
  脚本里没有一行手绘路径——想换图标，改 `EMOJI` 常量或换字体即可。

> popup 头部不引 `icons/` 里的位图，直接用 emoji 字符：
> `<span class="whale" aria-hidden="true">🐳</span>`，字体栈
> `"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"`，最终字形交给系统。

## 加载（开发者模式，一次性手点）

1. Chrome 打开 `chrome://extensions`；
2. 右上角打开「开发者模式」；
3. 点「加载已解压的扩展程序」，选择**本目录**（含 `manifest.json` 的这一层，`projects/live2d-fatfish/ext`）；
4. 工具栏里固定「大肥鱼陪看桥」，按上面「快速配置」粘贴整条 DSH 链接；
5. 打开一个视频页面，点图标：应显示「已连接」且「最近成功」每秒更新。

> Chrome 137+ 已移除 `--load-extension`，扩展只能这样人工加载一次（见 `browser/AUDIT.md` §6.1）。
> 改了代码后：扩展卡片点「刷新」，并**重新加载 DSH 页面与视频页**——content script 不会热更新到已打开的页面。

## 固定 ID（`key` 的用途）

`manifest.json` 里的 `key` 是**本鱼自己生成的占位公钥**（RSA-2048，SPKI/DER 的 base64），不来自上游 `dsh-chrome-bridge`，也不要复用别人的商店 ID。

- 当前解压版 / zip 版扩展 ID：**`bolaeincnldjdaimgaadgdmbhicfidaj`**
- 计算方式：`sha256(DER 公钥)` 前 32 个 hex 字符，每个 hex 位映射到 `a..p`（`0→a … f→p`）。
- 作用：解压版没有商店签名，ID 默认随路径变；写了 `key` 后，同一份 manifest 在任何机器/任何目录加载都是同一个 ID，宿主侧白名单才能写死。
- 上架 Chrome Web Store 时：先上传 zip → 在开发者后台「软件包」页取**商店分配的公钥**替换 `key`，商店版 ID 才会与解压版一致；未上架前它就是占位 ID。

## 权限说明

| 权限 / 匹配 | 用途 | 说明 |
|---|---|---|
| `activeTab` | 点「用当前 DSH 页面」时读取活动标签页 URL | 只在用户点扩展时临时生效；不申请 `tabs` 权限 |
| `scripting` | 契约要求保留 | 当前不注入任何脚本 |
| `storage` | 存 `endpoint` / `token` / `tokenSource` / `enabled` 和最近状态 | 只读写本扩展自己的键 |
| `host_permissions`: `http://127.0.0.1/*`、`http://localhost/*` | 本机任意端口免授权 POST | 只按主机放行、端口不限；https 与远端主机不在内 |
| `content_scripts`: `http://*/*`、`https://*/*` | 读任意页面里第一个可见 video；在 DSH 页面同源取 token | 只读，不注入 DOM |
| `optional_host_permissions`: `http://*/*`、`https://*/*` | 局域网 IP / 机器名 / Tailscale / 公网域名 | 保存地址时弹一次授权；未授权不会发请求 |

**明确没有**：`debugger`、`tabGroups`、`tabs`、`alarms`、`nativeMessaging`、`<all_urls>`、`webRequest`、`cookies`、`history`、`bookmarks`、`downloads`、`tabCapture`、`desktopCapture`。

> 注意：因为要读任意页面的视频进度，Chrome 权限卡会显示「读取您在所有网站上的数据」。代码里只有 `document.querySelectorAll('video')`、`getBoundingClientRect()`、`getComputedStyle()`、`document.fullscreenElement`，以及对**同源 DSH 页面**的一次 `GET /api/live2d-fatfish?op=ext-token`；没有任何写页面或改样式的调用。

## 任意机器 / 任意端口 / 任意主机（0.2.0）

| 场景 | 是否支持 | 说明 |
|---|---|---|
| 本机任意端口（`http://127.0.0.1:3082`） | 支持 | `host_permissions` 按无端口主机放行，保存不弹窗 |
| 局域网 IP（`http://10.0.0.2:8080`） | 支持 | 保存时弹一次 origin 授权，允许后 POST |
| 机器名 / mDNS（`http://dsh.local:3082`） | 支持 | 解析交给操作系统；`.local` 需要本机 mDNS 可用 |
| Tailscale / 公网域名（`https://dsh.example.com`） | 支持 | 保存时授权；https 证书需被浏览器信任 |
| 反向代理带路径前缀（`https://x/dsh/`） | **不支持** | 扩展只保留 origin，路径会被丢弃，POST 始终打 `/desktop/live2d/video`；请把 DSH 挂在 origin 根路径 |
| IPv6（`http://[::1]:3082`） | 部分支持 | 解析正确、授权 pattern 是 `http://[::1]:3082/*`；部分 Chrome 版本会拒绝 IPv6 授权，此时按提示改用 `127.0.0.1` 或 `localhost` |
| 自签证书 / https 连不上 | 部分支持 | 浏览器不信任的证书无法绕过；popup 会显示「https 证书可能不受信任」，把 CA 装进系统/浏览器信任链后才可用 |
| 多 DSH 实例 | 部分支持 | 扩展只有一个全局 `endpoint`，同一时间只能连一个实例；切换实例需在 popup 改地址并重新保存 |
| Windows / macOS / Linux | 支持 | `127.0.0.1` 与 `localhost` 都免授权；但它们是不同 origin，token 自动获取要求两边写法完全一致 |

> 排查顺序：先看 popup 是「地址未授权」「未授权：点保存」还是「https 证书可能不受信任」；
> 前两者去 popup 点保存并按提示允许授权，后者处理证书。仍失败再看 DSH 宿主是否监听在该地址。

## 行为细节

- **1Hz**：同一标签页每 1000ms 最多一次（background 里按 `tabId` 记时间；请求失败也算一次，不补发）。
- **失败静默**：不弹通知、不写页面控制台；退避 1s → 2s → 4s → … → 封顶 30s；一旦成功立即重置。
- **无视频静默**：页面没有可见 `<video>` 的每一拍直接返回，不发消息。
- **全屏**：`document.fullscreenElement !== null` → `fullscreen:true`，每秒随包上报；桌面壳据此缩成角落小窗（P3-B）。
- **多标签页**：各自 1Hz 上报；由宿主决定用哪一路。
- **设置变更**：popup 保存后 background 立即重置退避并清空节流表，不用等旧的 30s。
- **自动 token 立即生效**：入库后 background 同步更新内存设置并重置退避，popup 下一秒就能看到「已自动获取 token」。

## 验收

### 1. 无「控制中」、无标签组

- 装好后打开任意网站：页面上没有 DSH 常驻提示/光标/标签组，工具栏图标无角标；
- `chrome://extensions` → 本扩展「详情」：权限只有 `activeTab`、`scripting`、`storage` + 本机回环主机 + 站点读取；
- `grep -c debugger ext/manifest.json` = 0。

### 2. 1Hz 上报（mock 宿主，不需要真 DSH）

在任意目录起一个 mock（无依赖），同时支持上报接口和自动 token 接口：

```bash
node -e '
const http = require("node:http");
const TOKEN = "mock-ext-token-1234567890";
http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1:8080");
  if (req.method === "GET" && url.pathname === "/api/live2d-fatfish" && url.searchParams.get("op") === "ext-token") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, token: TOKEN }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<video width=640 height=360 controls></video>");
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const t = new Date().toISOString().slice(11, 19);
    console.log(t, req.method, req.url, "X-FatFish-Ext=" + (req.headers["x-fatfish-ext"] || ""), body);
    res.writeHead(204).end();
  });
}).listen(8080, "127.0.0.1", () => console.log("mock on http://127.0.0.1:8080"));
'
```

- popup 里「接口地址」粘贴 `http://127.0.0.1:8080/?token=dummy`，token 留空，保存；
- 浏览器打开 `http://127.0.0.1:8080/`（mock 页面）：popup 应显示「已自动获取 token」；
- 打开一个正在播放的视频页（B 站/YouTube/本地 http 页面均可）；
- 终端**每秒一行**，`currentTime` 递增，字段固定为契约里的 9 个；popup 显示「已连接」，「最近成功」每秒跳；
- 暂停/静音/倍速/全屏：对应字段随下一拍变化。

### 3. 整条链接粘贴 / Web token 不误用

- popup 的「接口地址」粘 `https://dsh.example.com:8443/win?token=WHATEVER#/chat`，保存；
- 输入框应回填 `https://dsh.example.com:8443`，提示「已识别地址；token 将自动获取」；
- 打开扩展 Service Worker 的 DevTools → Application → Storage，`token` 里**不应**出现 `WHATEVER`；
- 若该 origin 首次保存，浏览器会弹一次授权，允许后才能上报。

### 4. 无视频 / 关开关 / 超时

- 打开纯文本页：mock 没有新请求，popup 保持上次状态（不报错）；
- 关掉 popup 里的「上报开关」：mock 立刻停止收到请求；再打开 ≤1s 恢复；
- 在 `chrome://extensions` 里停用扩展再打开 popup：1.5 秒内应显示「未连接」，不会一直「读取中」。

### 5. 失败与退避

- 停掉 mock：popup 变「未连接 · 网络不可达」；重启 mock，观察请求间隔约 1、2、4、8、16、30 秒（封顶 30s）；
- 把 mock 改成返回 401 或换错 token：显示「未连接 · HTTP 401」；
- 改对 token 保存：立即重连（不继续吃 30s 退避），「最近成功」恢复。

### 6. 打包后仍可加载

见下一节；解压 zip → `chrome://extensions` → 加载已解压 → ID 仍是 `bolaeincnldjdaimgaadgdmbhicfidaj`。

## 打包（key 固定 → zip）

```bash
cd <仓库>/outer/ext        # 本仓库里扩展在 outer/ext
zip -r /tmp/fatfish-companion-extension.zip \
  manifest.json background.js lib.js reader.js popup.html popup.js README.md icons/
unzip -l /tmp/fatfish-companion-extension.zip
```

- 发布包里放这 7 个文件 + `icons/` 四张 PNG（manifest 引用它们，缺了 Chrome 会拒绝加载）；**不要**把 `test/`、`tools/` 打进去。
- `key` 已在 manifest 内，所以每次打包 ID 不变；zip 解压后「加载已解压」即可用。
- 仓库 `.gitignore` 已忽略 `*.zip`，打包产物不会进 git；R10 的正式产物在
  `dist/r10/fatfish-video-bridge-0.1.1.zip`。

## 测试（无 npm 依赖）

```bash
cd handoff-20261208/outer/ext   # 就是 Chrome 里加载的这一层
node --test test/*.mjs
```

覆盖：

- `payload.test.mjs`：payload 字段/数值归一（NaN、Infinity、负数、倍速）、1Hz 节流边界、退避 1/2/4/…/30s 封顶、
  整条 URL → origin（带 ?token= / path / hash / 裸 host:port / IPv6 / 非法串）、?token= 不返回明文、
  token 长度/字符集校验、`permissionPatternForOrigin`、https/http 失败分类、状态文案；
- `manifest.test.mjs`：MV3/版本 0.2.0、权限清单精确匹配、host_permissions 只含本机回环、
  发布版无硬编码机器名、无死代码 `ALLOWED_HOSTS`、无 `debugger`/`tabGroups`/`<all_urls>`、
  `content_scripts` 与 `run_at`、固定 key 与扩展 ID、popup 无远程资源且不再有 host/port 分段、
  popup.js 能被 Node 解析、reader 唯一网络请求是同源 ext-token、background 无硬编码 token；
  图标四档 PNG 的 IHDR 宽高 + 逐像素断言（透明底、无深色底板、彩色 🐳、128 档青蓝色主体）；
  并在最小 `chrome` 桩下验证上报、退避、endpoint 查询、ext-token 三处 origin 校验与手动 token 优先；
- `permission.test.mjs`：background 在未授权时不发请求并记录「未授权」、授权后补发、
  `chrome.permissions` 缺失时退化、https TypeError → 证书提示、http TypeError → 网络不可达；
- `reader.test.mjs`：`reader.js` 在最小 DOM 桩下执行：无 video 静默、跳过 0×0/display:none、
  取第一个可见 video、fullscreen 取 `document.fullscreenElement`、扩展卸载后停表；
  DSH 同源页面同源取 token 并带 `credentials:'include'`、origin 不一致不发请求、失败 30s 只重试一次；
- `popup.test.mjs`：真实 `popup.js` module + DOM/chrome 桩：加载回填 origin、粘贴整条链接只存 origin、
  Web token 不落盘、手动 token 优先、清除后改回自动、1.5s 超时显示「未连接」；
- `popup-active-tab.test.mjs`：真实 `popup.js` + DOM/chrome 桩：点「用当前 DSH 页面」只填 origin、
  保存时申请 `origin/*` 授权并通知 background、IPv6 授权失败提示、`chrome.tabs` 缺失兜底。

## 已知边界（0.2.0 仍然不做）

- 只看**第一个可见** `<video>`；不查 shadow DOM、不进 iframe（`all_frames:false`）；多个播放器时取文档顺序第一个；
- 不读字幕、不读页面文字；不做截图/录屏/点击/拖拽/键盘；
- 不控制全屏、不画浮层（真全屏上的画面由桌面壳的独立窗口负责，扩展在 DOM 上做不到）；
- 自动 token 需要**当前打开的 DSH 页面**与「接口地址」同 origin；若先开页面后改地址，最多等 30 秒
  （reader 页面内只重试一次），或刷新一次 DSH 页面；
- 接口地址只保留 origin：**反向代理的路径前缀会被丢弃**（例如 `https://x/dsh/` → POST `https://x/desktop/live2d/video`）；
  需要路径前缀时请把 DSH 反向代理到 origin 根；
- 默认 `host_permissions` 只静态覆盖本机回环的 http（端口不限）；https、局域网 IP、机器名、Tailscale/远端地址保存时会弹一次授权，拒绝则显示
  「地址未授权」，不会假装连接成功；
- 只有一个全局 endpoint，多 DSH 实例不能同时连；切换实例要改地址并重新授权；
- 自签证书不会被绕过；需要先把 CA 装进系统/浏览器信任链；
- DRM/加密流或页面把 `<video>` 藏起来时，可能读到 `duration:0` 或找不到可见 video，这属于页面行为，扩展不绕过；
- `chrome://`、Chrome 应用商店等受限页面不注入，属正常。

## 故障排查

| 现象 | 处理 |
|---|---|
| 一直「等待 token」 | 接口地址与 DSH 页面不同 origin（注意 `127.0.0.1` ≠ `localhost`）；或 DSH 没登录（自动接口 401）；或宿主未启用 ext-token。先刷新 DSH 页面；仍不行就手动粘贴扩展 token |
| 「已自动获取 token」但「未连接 · HTTP 401」 | 接口地址指向的宿主与发 token 的宿主不是同一个（改了地址但没刷新 DSH 页面）；刷新页面让 token 重新取一次 |
| 「地址未授权」 | 该 origin 没给运行时授权：回 popup 再点一次「保存」，允许授权弹窗 |
| 「未连接 · 未授权：请在扩展弹窗点「保存」完成一次授权」 | background 已确认该 origin 没有运行时授权，因此没有发请求；点保存并允许授权即可，授权成功后会自动补发 |
| 「未连接 · https 证书可能不受信任」 | https 证书是自签/过期/主机名不匹配；把 CA 装进信任链，或先用 `http://` 回环地址 |
| IPv6 保存后提示「IPv6 地址暂不支持授权」 | 当前 Chrome 拒绝了 `http://[::1]:3082/*`；改用 `http://127.0.0.1:3082` 或 `http://localhost:3082` |
| 「未连接 · HTTP 401」 | token 与宿主不一致：点「清除已保存 token」→ 刷新 DSH 页面自动重取，或手动粘贴新 token |
| 「未连接 · 网络不可达」 | http 端点：DSH 没起或端口不对；恢复后自动续传（最长 30s 一次） |
| popup 显示「未连接（1.5 秒未响应）」 | Service Worker 冷启动慢或已崩溃：关掉弹窗再开；仍不行到 `chrome://extensions` 点「刷新」 |
| 装了没反应 | 刷新视频页（content script 只对新加载的页面生效）；或扩展卡片「刷新」 |
| popup 一直「等待上报」 | 当前页没有可见 `<video>`，或播放器在 shadow DOM/iframe 里 |
| 想抓包 | `chrome://extensions` → 本扩展「服务工作进程」→ DevTools → Network；或按上面 mock server |

---

契约：`.task/r10/CONTRACTS-P2P3.md` §P3-A · 审计：`.task/r10/browser/AUDIT.md` §4–§6 · 写范围：只动 `ext/**`

## 端口 / 主机 / 授权（0.2.0）

- **本机**：`http://127.0.0.1:<任意端口>`、`http://localhost:<任意端口>` 都免授权（`host_permissions` 按主机放行、端口不限）。
- **跨主机**：局域网 IP、机器名/mDNS、Tailscale、公网域名保存时弹一次 origin 授权；未授权不会发请求，而是明确显示「未授权」。
- **IPv6**：`http://[::1]:3082` 会解析成正确的 origin 和授权 pattern；若 Chrome 拒绝授权，按提示改用 `127.0.0.1`/`localhost`。
- **https**：证书必须被浏览器信任；自签证书会显示「https 证书可能不受信任」，不会伪装成「网络不可达」。
- **反向代理**：只支持 origin 根挂载；带路径前缀的入口不支持（路径会被丢弃）。
- **多实例**：一个扩展同一时间只连一个 endpoint，切换实例需在 popup 改地址并重新授权。
- 扩展只上报，不读取页面内容、不改页面、不建标签组、不用 debugger。

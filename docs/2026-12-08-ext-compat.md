# 大肥鱼陪看桥扩展 · 任意机器 / 端口 / 主机兼容性审计

- 日期：2026-12-08
- 审计对象：`handoff-20261208/outer/ext`（Chrome 实际加载的 unpacked 扩展），版本 **0.2.0**
- 宿主侧：`handoff-20261208/plugin`（只读检查，本次未改动）
- 验证方式：`cd handoff-20261208/outer/ext && node --test test/*.mjs`
  - 结果：**55 项通过 / 0 失败**（基线 48 项，新增 7 项）
- 说明：本机没有可用的浏览器自动化（Chrome 137+ 移除了 `--load-extension`），
  因此以 Node 单测 + 静态断言 + Chromium/Chrome 文档为依据；标「未实测」的项已明确写出。

## 一、结论总表

| # | 场景 | 结论 | 关键证据（文件:行） |
|---|---|---|---|
| 1 | 任意端口（本机） | **支持** | `ext/manifest.json:19-22`、`ext/lib.js:155-178`、`ext/lib.js:259-263` |
| 2 | 任意端口（局域网 IP） | **支持（首次需授权）** | `ext/manifest.json:50-53`、`ext/popup.js:215-230`、`ext/background.js:138-149`、`ext/background.js:191-197` |
| 3 | 机器名 / mDNS 主机 | **支持（首次需授权；解析取决于系统）** | `ext/lib.js:155-178`、`ext/lib.js:259-270`、`ext/manifest.json:50-53` |
| 4 | Tailscale / 公网域名 | **支持（首次需授权 + 证书被信任）** | `ext/lib.js:155-178`、`ext/manifest.json:50-53`、`ext/lib.js:310-316` |
| 5 | 反向代理带路径前缀 | **不支持（按设计只保留 origin）** | `ext/lib.js:205-220`、`ext/lib.js:343-347` |
| 6 | IPv6 | **部分支持** | `ext/lib.js:169-177`、`ext/lib.js:279-295`、`ext/popup.js:215-231` |
| 7 | 自签证书 | **部分支持（浏览器不信任就无法绕过）** | `ext/lib.js:298-316`、`ext/background.js:224-225` |
| 8 | Chrome / Edge 最低版本 | **支持（Chrome 116+；Edge Chromium 116+）** | `ext/manifest.json:6`、`ext/manifest.json:14-22` |
| 9 | 多 DSH 实例 | **部分支持（同一时间只能连一个）** | `ext/background.js:53`、`ext/background.js:53-60`、`ext/background.js:272-285` |
| 10 | Windows/macOS/Linux 的 127.0.0.1 vs localhost | **支持，但两者是不同 origin** | `ext/manifest.json:19-22`、`ext/lib.js:44-55`、`ext/lib.js:259-270` |
| 11 | 扩展 ID 稳定性 | **支持** | `ext/manifest.json:7`、`ext/test/manifest.test.mjs:280` |
| 12 | manifest 里其它写死的本机信息 | **无** | `ext/manifest.json:1-54`、`ext/test/manifest.test.mjs:92-112` |

## 二、逐项说明

### 1. 任意端口（本机）—— 支持

- `host_permissions` 只写主机、不写端口：`http://127.0.0.1/*`、`http://localhost/*`
  （`ext/manifest.json:19-22`）。Chrome 的 match pattern 中端口可省略，省略即匹配主机上的任意端口。
- `normalizeEndpoint` 保留显式端口：`ext/lib.js:155-178`，例如 `http://127.0.0.1:45678`
  归一后仍是 `http://127.0.0.1:45678`。
- `isEndpointAllowed` 对便利清单内的本机地址返回 `optional:false`（`ext/lib.js:259-263`），
  保存不再弹授权。
- 清单外的本机端口（如 `:9090`）仍返回 `optional:true`，但 `host_permissions` 已覆盖该主机，
  运行时 `chrome.permissions.contains` 会立即返回已授权，不会弹窗。
- 证据测试：`ext/test/payload.test.mjs` 的「isEndpointAllowed：便利清单免授权…」；
  `ext/test/permission.test.mjs:145-153`（默认回环地址不查授权直接上报）。

### 2. 任意端口（局域网 IP）—— 支持，首次需一次 origin 授权

- 局域网 IP 不在静态 `host_permissions` 内，依赖 `optional_host_permissions: http://*/*、https://*/*`
  （`ext/manifest.json:50-53`）。
- 用户点「保存」时 `requestOriginPermission` 申请 `origin/*`（`ext/popup.js:215-230`）；
  授权成功后发 `fatfish:permission-changed`（`ext/popup.js:397-406`），background 清退避（`ext/background.js:356-359`）。
- 每次 POST 前 background 用 `chrome.permissions.contains` 复核（`ext/background.js:138-149`、`191-197`）；
  未授权时**不发请求**，记录「未授权：请在扩展弹窗点「保存」完成一次授权」（`ext/background.js:191-196`）。
- 证据测试：`ext/test/permission.test.mjs:91-125`（未授权 0 次 fetch，授权后 1 次 fetch）。

### 3. 机器名 / mDNS 主机 —— 支持，首次需授权；解析依赖系统

- `normalizeEndpoint`/`parseEndpointInput` 对主机只做 URL 解析，不限制必须是 IP 或回环
  （`ext/lib.js:155-178`、`ext/lib.js:192-222`），`dsh.local`、`my-nas.lan` 均可保存。
- 运行时授权同第 2 项（`ext/manifest.json:50-53`、`ext/popup.js:215-230`）。
- **边界**：`.local` 的解析由浏览器/操作系统 mDNS 负责；Windows 需 Bonjour/系统 mDNS，
  某些 Linux 发行版默认不解析 `.local`。扩展侧无法也不应绕过 DNS。建议优先用 IP 或
  `/etc/hosts` 里可解析的名字。

### 4. Tailscale / 公网域名 —— 支持，首次需授权 + 证书被信任

- 解析与授权的代码路径与第 3 项相同（`ext/lib.js:155-178`、`ext/manifest.json:50-53`）。
- Tailscale 的 `*.ts.net` 证书通常由公共 CA 签发，浏览器默认信任；自建公网域名若用自签证书，
  见第 7 项。
- 已从发布版删除上一版写死的 Tailscale 主机（`ext/manifest.json:19-22`、`ext/test/manifest.test.mjs:92-112`），
  现在任何人的域名都走同一套授权，不再依赖发布者机器名。

### 5. 反向代理带路径前缀 —— 不支持（设计如此）

- `parseEndpointInput` 只保留 `scheme + host + port`，路径/查询/锚点全部丢弃并标记
  `dropped`（`ext/lib.js:192-222`，尤其 `205-220`）。
- `postUrl` 永远拼 `<origin>/desktop/live2d/video`（`ext/lib.js:343-347`）。
- 因此 `https://x/dsh/` 会被保存为 `https://x`，POST 打到 `https://x/desktop/live2d/video`，
  **不会**打到 `https://x/dsh/desktop/live2d/video`。自动 token 的同源 GET 也假定接口在
  origin 根（`ext/reader.js:25`、`ext/reader.js:98`），所以路径前缀方案必须同时改写这两个路径。
- 结论：暂不支持路径前缀。若必须挂在子路径，需要在反向代理把 `/desktop/live2d/video`
  与 `/api/live2d-fatfish` 映射到 origin 根（或后续给扩展增加「路径前缀」字段，本次未做）。
- 证据测试：`ext/test/payload.test.mjs:199-205` 断言 `/win?token=…#/chat` 只留 origin。

### 6. IPv6 —— 部分支持

- 解析正确：`new URL('http://[::1]:3082').hostname` 是 `[::1]`，`normalizeEndpoint` 输出
  `endpoint=http://[::1]:3082`、`host=[::1]`、`port=3082`（`ext/lib.js:169-177`）；
  `parseEndpointInput` 同样保留方括号（`ext/lib.js:202-211`）。
- `permissionPatternForOrigin('http://[::1]:3082')` 返回 `http://[::1]:3082/*`
  （`ext/lib.js:286-295`），`isIpv6Origin` 可识别（`ext/lib.js:278-284`）。
- `host_permissions` **不包含** `http://[::1]/*`，所以 IPv6 回环必须走运行时授权
  （`ext/manifest.json:19-22` + `ext/lib.js:259-270`）。
- Chrome 是否接受 `http://[::1]:3082/*` 这个 pattern 取决于版本/平台（本次没有浏览器可实测）。
  Chromium 的 `URLPattern` 解析器显式处理方括号 IPv6（含可选端口），说明语法层支持；
  但 `chrome.permissions` 的权限校验/UI 在个别版本仍可能拒绝。
- 兜底：授权返回 `false` 或抛异常时，popup 明确提示「IPv6 地址暂不支持授权，请用 127.0.0.1」
  （`ext/popup.js:215-231`、常量 `ext/lib.js:58-59`），不会显示「地址格式无效」。
- 推荐替代：`http://localhost:3082`。`host_permissions` 的 `http://localhost/*` 按**主机名**
  匹配，即使系统把 `localhost` 解析到 `::1` 也照样命中，无需额外授权。
- 证据测试：`ext/test/payload.test.mjs`「IPv6：normalizeEndpoint / parseEndpointInput / origin / postUrl
  都保留方括号」「permissionPatternForOrigin…」；`ext/test/popup-active-tab.test.mjs:164-167`
  （IPv6 授权失败文案）。

### 7. 自签证书 —— 部分支持（不能绕过浏览器信任链）

- https 端点的 fetch 失败统一抛 `TypeError`，`fetchFailureReason` 归类为
  「https 证书可能不受信任」（`ext/lib.js:303-316`），background catch 使用该文案
  （`ext/background.js:224-225`）；http 端点仍报「网络不可达」。
- 扩展没有、也不应该有跳过证书校验的 API；自签证书必须先把 CA 装进系统/浏览器信任链
  （或改用被信任的证书 / 回环 http）。
- 证据测试：`ext/test/permission.test.mjs:127-133`（https TypeError → 证书文案）、
  `ext/test/permission.test.mjs:135-142`（http TypeError → 网络不可达）；
  `ext/test/payload.test.mjs`「fetchFailureReason…」。

### 8. Chrome / Edge 最低版本 —— 支持

- `manifest.minimum_chrome_version = "116"`（`ext/manifest.json:6`）。
- 0.2.0 用到的能力：MV3、module service worker、`optional_host_permissions`、
  `chrome.permissions.contains/request`、`chrome.tabs.query` promise 形式——均要求 Chrome ≥ 116 或更早。
- Edge（Chromium）116+ 的扩展 API 与 Chrome 对齐，理论支持；`minimum_chrome_version`
  是 Chrome 清单键，Edge 是否强制该键未在本机实测。Edge 的实际版本号与 Chromium 大版本对齐。
- 未做浏览器端 E2E；依据是 manifest 声明 + API 版本要求，Node 测试只验证逻辑。

### 9. 多 DSH 实例 —— 部分支持（同一时间只能连一个）

- storage 只有一个 `endpoint` 键（`ext/background.js:53`），background 只有一份 `settings`
  （`ext/background.js:53-60`），`statusReply` 也只回这一个 endpoint（`ext/background.js:272-285`）。
- 所有标签页的上报都发往同一个 endpoint，不能按标签页绑定不同实例。
- 切换实例：在 popup 改地址并保存（跨 origin 会重新申请授权）；旧实例不会收到后续上报。
- 证据：`ext/background.js:53`、`ext/background.js:53-60`、`ext/background.js:272-285`；
  测试 `ext/test/manifest.test.mjs` 的 background 接线只使用单个 `settings.endpoint`。

### 10. Windows/macOS/Linux 的 127.0.0.1 vs localhost —— 支持，但两者是不同 origin

- 两者都在静态白名单内：`ext/manifest.json:19-22`；常见端口也都列在便利清单
  （`ext/lib.js:44-55`）。Windows/macOS/Linux 上都能免授权直连。
- **origin 语义**：`http://127.0.0.1:3082` 与 `http://localhost:3082` 是不同 origin；
  自动 token 要求「DSH 页面 origin == storage.endpoint origin」（`ext/reader.js:95`、
  `ext/background.js:249-251`）。所以页面和接口地址必须用同一种写法。
- `localhost` 可能解析到 `::1` 或 `127.0.0.1`，但 match pattern 按主机名匹配
  （`http://localhost/*`），不按解析后的 IP，因此不受影响；`127.0.0.1` 与 `[::1]`
  则是不同主机，不能混用。
- 建议：默认统一用 `http://127.0.0.1:<port>`，避免 `localhost` 解析差异；IPv6 不通时也用它。

### 11. 扩展 ID 稳定性 —— 支持

- `manifest.key` 保持原值（`ext/manifest.json:7`），0.2.0 未改。
- 解压版扩展 ID = `sha256(DER 公钥)` 前 32 个 hex 映射 `a..p`，测试直接计算并断言
  `bolaeincnldjdaimgaadgdmbhicfidaj`（`ext/test/manifest.test.mjs:280`）。
- 宿主侧 `extIdHint` / 白名单可继续写死该 ID；换机器、换目录、升级 0.2.0 都不会变。
- 注意：上架 Chrome Web Store 后应换成商店分配的公钥，否则商店版 ID 不同；这与本次改动无关。

### 12. manifest 里其它写死的本机信息 —— 无

- 0.2.0 的 `manifest.json` 只有两处「本机」语义：
  - `host_permissions` 的 `127.0.0.1` / `localhost`（回环语义，不是某台机器的名字）；
  - `description` 里「DSH 宿主」的普通描述。
- 不再含 `node.tail4c9a02.ts.net` 或任何发布者机器名（`ext/manifest.json:1-54`；
  静态断言 `ext/test/manifest.test.mjs:92-112` 覆盖 manifest/lib/popup/background/reader/README）。
- `key` 是公钥，不是本机信息；`content_scripts` 的 `http://*/*`、`https://*/*` 是通用匹配。
- `DEFAULT_ENDPOINT` 仍是 `http://127.0.0.1:8080`（`ext/lib.js:20-21`），只是首次启动的默认值，
  不是限制；popup 可改成任意 http(s) 主机。

## 三、服务端交叉验证（本次未改，确认无需改）

- 宿主对扩展来源的 CORS 是通用的：`extensionCors` 接受任意
  `chrome-extension://<id>`（`plugin/routes.js:2681-2692`；`plugin/bridge/extension-service.js:64-67`），
  预检返回 204、坏 token 401 也带 CORS 头（`plugin/routes.js:2694-2735`）。
- 自动 token 接口 `GET /api/live2d-fatfish?op=ext-token` 同源即可（`plugin/routes.js:993-1006`）。
- 因此换机器/换端口/换域名对服务端没有额外要求；只要浏览器能访问到该 origin、且扩展拿到
  该 origin 的运行时授权即可。

## 四、本次改动文件

| 文件 | 改动 |
|---|---|
| `ext/manifest.json` | 版本 0.2.0；`host_permissions` 删除 Tailscale、只留两个回环 http；其余权限/路径/字段/key 不变 |
| `ext/lib.js` | 删除 `ALLOWED_HOSTS`；`DEFAULT_ORIGINS` 仅保留回环常见端口并改写注释；新增 IPv6 判断、权限 pattern、https/http 失败分类；`UNAUTHORIZED_HINT`/`IPV6_PERMISSION_ERROR` |
| `ext/background.js` | POST 前 `chrome.permissions.contains` 闸门；未授权不发请求；`permission-changed` 清退避；https 证书文案；权限 API 缺失退化 |
| `ext/popup.js` | 「用当前 DSH 页面」读活动标签页；权限 pattern/IPv6 授权错误；授权后通知 background；origin 一致性提示 |
| `ext/popup.html` | 新增按钮与「origin 完全一致」提示 |
| `ext/README.md` | 同步 0.2.0 的端口/主机/授权/IPv6/自签/路径/多实例说明 |
| `ext/test/payload.test.mjs` | 新增 IPv6、权限 pattern、fetch 失败分类测试 |
| `ext/test/manifest.test.mjs` | 版本/权限断言更新；新增「无硬编码机器名」「无 ALLOWED_HOSTS」「授权闸门静态断言」 |
| `ext/test/permission.test.mjs` | 新增 background 授权闸门行为测试 |
| `ext/test/popup-active-tab.test.mjs` | 新增按钮、IPv6 授权失败、tabs 缺失兜底测试 |
| `ext/test/popup.test.mjs` / `ext/test/reader.test.mjs` | 测试夹具主机名改为通用 `dsh.example.com` |
| `docs/2026-12-08-ext-compat.md` | 本文件 |

## 五、未验证 / 风险

- **未做真实浏览器 E2E**：Chrome 137+ 无法 `--load-extension`，本机也没有可用的扩展自动化；
  授权弹窗、IPv6 pattern 的真实接受度、`activeTab` 能否返回 URL 均以 Chrome 文档和代码路径为准。
- 如果某个 Chrome/Edge 版本拒绝 `http://[::1]:3082/*`，用户会看到明确的 IPv6 提示并改用
  `127.0.0.1`/`localhost`，不会静默失败。
- 如果 Chrome 在 popup 里把 `permissions.request` 视为非用户手势（例如保存前有较长异步操作），
  授权可能被拒；当前实现先落盘再请求，失败会显示「已保存（未授权）」，用户可再点保存重试。
- `permissions.onAdded` 兜底只对支持该事件的版本生效；popup 的 `permission-changed` 消息是主路径。

## 六、参考资料

- Chrome match pattern 文档：<https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns>
- MDN Match patterns（Chrome 支持 host 中带端口，Firefox 不支持）：
  <https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Match_patterns>
- Chromium `URLPattern` 解析器（显式处理 `[IPv6]` 与可选端口）：
  <https://raw.githubusercontent.com/chromium/chromium/main/extensions/common/url_pattern.cc>
- `chrome.permissions` API：<https://developer.chrome.com/docs/extensions/reference/api/permissions>
- `chrome.tabs.query` / activeTab：<https://developer.chrome.com/docs/extensions/reference/api/tabs>
- MV3 service worker：<https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers>

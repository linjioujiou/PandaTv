# Cloudflare Pages 部署指南

Panda 已适配 Cloudflare Pages（静态资源托管 + Cloudflare Pages Functions 边缘代理），支持桌面浏览器、平板浏览器与手机浏览器访问。

## 适配架构

- **前端入口与构建**：[src/web/index.html](../src/web/index.html) 与 [vite.pages.config.ts](../vite.pages.config.ts) 输出纯静态构建产物到 `dist-pages/`，内置 QuickJS WASM 沙箱（运行 DRPY 线路）、`hls.js`、IndexedDB 大容量本地存储与浏览器 Fullscreen API 全屏支持。
- **响应式平台适配**：当 `platform` 为 `web` 时，桌面浏览器自动渲染完整桌面界面与快捷键（`Ctrl K` / `⌘ K`、Canvas 2D 弹幕），手机与平板浏览器自动切换为触控优化的移动端/平板布局。
- **边缘代理（Pages Functions）**：[functions/__panda/[[path]].ts](../functions/__panda/[[path]].ts) 在同源 `/__panda/*` 路径下提供：
  - `/__panda/config.json`：签发 HMAC-SHA256 会话令牌，拒绝跨站获取（`Sec-Fetch-Site: cross-site`）。
  - `/__panda/fetch`：转发豆瓣、百度热搜、弹幕接口与 DRPY 站点请求，内置 SSRF（私有 IP/内网域名/非标准端口）校验与跨域重定向凭证剥离。
  - `/__panda/img/<token>`：海报与剧照防盗链代理。
  - `/__panda/seg/<token>`：视频与 HLS 分片流式代理，支持 `Range` 拖拽与 `HEAD` 探测。
  - `/__panda/playlist`：为不支持 MSE/`hls.js` 的旧版 iOS Safari 兜底缓存重写后的 `.m3u8` 播放列表（现代浏览器优先使用本地 Blob URL）。

## GitHub 连接 Cloudflare Pages 部署

1. 在 Cloudflare Dashboard 中进入 **Workers & Pages → Create → Pages → Connect to Git**，选择你的仓库。
2. 填写构建配置：
   - **Framework preset**：`None`
   - **Build command**：`npm run build:pages`
   - **Build output directory**：`dist-pages`
3. 建议配置环境变量（**Settings → Environment variables**）：
   - `ELECTRON_SKIP_BINARY_DOWNLOAD`：`1`（跳过下载不需要的 Electron 二进制，显著加快 CI 构建）
   - `NODE_VERSION`：`22`（或 `24`，Cloudflare Pages 默认 Node 版本较新时可直接兼容）
   - `PANDA_PROXY_SECRET`（可选但推荐）：任意随机高强度字符串，用于签名 `/__panda/*` 会话令牌；未设置时会自动基于部署域名派生默认密钥。
4. （可选）在 **Settings → Functions → Compatibility flags** 中确认启用 `nodejs_compat`（已通过 [wrangler.jsonc](../wrangler.jsonc) 声明，用于爱奇艺 `.br` 弹幕的原生 Brotli 解压；若未启用亦会自动回退）。

## 本地构建与命令行部署

```bash
# 安装依赖（跳过 Electron 二进制下载）
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci

# 类型检查与构建 Pages 产物
npm run typecheck:pages
npm run build:pages

# 本地预览（需安装 wrangler）
npx wrangler pages dev dist-pages

# 直接上传部署到 Cloudflare Pages
npx wrangler pages deploy dist-pages --project-name panda-tv
```

## 平台能力差异说明

- **支持**：影片浏览与检索、内置及自定义 DRPY JS 线路、多线路竞速起播、HLS 广告过滤、弹幕（B站/腾讯/优酷/芒果/爱奇艺）、IndexedDB 本地收藏与观看记录。
- **不支持**：Android 专属 TVBox JAR 插件、网盘授权、DLNA / AirPlay 局域网投屏（受限于浏览器沙箱与边缘网络拓扑）。

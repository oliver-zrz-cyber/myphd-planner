# 我的工作记录（Dropbox 版）

> 线上地址：<https://oliver-zrz-cyber.github.io/myphd-planner/>

原 `MYPHD/record&plan/pomodoro` 的跨设备版本：纯静态网页，数据直接读写你 Dropbox 里一个**应用专属文件夹**。
电脑、手机、平板打开同一个网址，就是同一份数据；不需要服务器，也不需要把电脑一直开着。

## 特点

- 计划、番茄钟、每日总结、每周总结、Markdown 导出，功能对齐原版。
- 数据一周一个 JSON，存在 `/Apps/<应用名>/week-YYYY-MM-DD.json`。
- 登录用 Dropbox OAuth（PKCE），访问令牌会自动续期；也可以退回手动粘贴令牌。
- **单写者**：后打开的设备自动接管，旧页面在 90 秒内（或下次保存时）变为只读，点“在这里继续”可抢回。
- **冲突兜底**：每次写入带版本号，冲突时拉取远端按记录合并再重试，不整份覆盖。
- **离线可用**：断网照常记录，联网后自动补传。
- 页面本身不含任何数据，别人拿到网址也只能看到连接界面。

## 一次性设置

### 1. 建 Dropbox App（约 5 分钟）

1. 打开 <https://www.dropbox.com/developers/apps> → **Create app**。
2. 选 **Scoped access** → **App folder** → 名称例如 `MYPHD-Planner` → Create。
3. **Permissions** 勾选 `files.content.read`、`files.content.write` → Submit。
4. **OAuth 2 → Redirect URIs** 加入页面上的回调地址（先把它部署好，或本地用 `http://localhost:8787/`）。
5. **Settings** 页复制 **App key**。

> App folder 的名称就是 Dropbox 里的目录：`/Apps/MYPHD-Planner/`。
> 不需要 App secret —— 浏览器端用 PKCE。

### 2. 打开页面

| 场景 | 做法 |
|---|---|
| 本机预览 | `python3 -m http.server 8787`，打开 <http://localhost:8787> |
| 手机同一 Wi-Fi | 用电脑内网 IP：`http://192.168.x.x:8787`（只能看，OAuth 回调建议用 localhost 或 HTTPS） |
| 长期/外网 | 部署到静态托管，见下 |

**部署（任选其一）**

- **Cloudflare Pages**：控制台 → Workers & Pages → Create → Pages → Upload assets → 把本目录整体拖进去 → Deploy，得到 `https://xxx.pages.dev`。
- **GitHub Pages**：把本目录推到仓库，Settings → Pages → 选分支根目录。
- **Netlify / Vercel**：拖拽目录即可。

部署后用手机打开网址，Safari/Chrome 菜单里“添加到主屏幕”，就是一个全屏 App（HTTPS 下才是完整 PWA）。

### 3. 连接

1. 打开页面 → 填 **App key** → 点“连接 Dropbox”。
2. 跳转 Dropbox 授权 → 回到页面，看到“已连接”即可。
3. 每台设备各连一次（授权互不影响）。

如果不想用 OAuth，展开“备用：直接粘贴访问令牌”，粘贴 App Console 生成的令牌即可（有效期取决于 Dropbox 的策略，过期需重新粘贴）。

### 4. 迁移旧数据

```bash
# 直接写进 Dropbox（推荐，需要访问令牌）
python3 tools/migrate_sqlite.py --token <令牌>

# 或者写到本机 Dropbox 目录，等客户端同步
python3 tools/migrate_sqlite.py --out ~/Dropbox/Apps/MYPHD-Planner
```

脚本只读旧库，原 SQLite 和 Markdown 文件不动。可先 `--dry-run` 看统计。

## 日常使用

- 顶部状态：`已同步` / `待同步` / `离线` / `已暂停`。
- 换设备直接打开即可；旧页面会出现黄色横幅“另一台设备打开了这个页面”，点“在这里继续”抢回。
- 两台设备同时改了不同记录时，合并保留双方内容；同一条记录以最后修改为准。
- 删除是“墓碑”标记，120 天后自动清理，避免旧设备把已删记录带回来。
- 计时、自动保存（停止输入约 1 秒）与原版一致；关闭页面前请等状态变回“已同步”。

## 并发是怎么处理的

1. **租约（主）**：`presence.json` 记录当前写入者。打开页面就写入自己的会话；其他页面轮询到后变只读，保存前也会再确认一次。后打开的设备永远赢，旧页面不会在后台偷偷写入。
2. **版本校验（兜底）**：每次上传带 `rev`；如果远端已被改过，Dropbox 返回冲突，客户端拉最新、按记录合并、再重试（最多 3 次）。
3. **本地队列（离线）**：改动先写 localStorage，断网不阻塞；联网或接管后自动补传。
4. **同浏览器多标签**：用 BroadcastChannel 立即互相顶掉，不用等轮询。

## 隐私边界

- 只保存 refresh token / access token 在本机浏览器；页面从任何静态托管加载都不包含你的数据。
- 应用是 **App folder** 权限，只能看到 `/Apps/<应用名>/`，碰不到 Dropbox 其他文件。
- 数据在 Dropbox 是明文 JSON（Dropbox 官方可见）。如果要连 Dropbox 都看不到内容，需要再加客户端加密，属于后续可选项。

## 目录

```
index.html              页面
js/store.js             数据、合并、Dropbox 客户端、单写者租约
js/auth.js              OAuth PKCE 与令牌刷新
js/app.js               界面逻辑
sw.js / manifest        离线缓存与 PWA
icon.svg / icon-*.png   图标
tools/migrate_sqlite.py 旧数据迁移
tests/store.test.mjs    合并/冲突/接管单元测试（node --test tests/）
```

## 已知限制

- 番茄钟计时需要页面保持打开（与原版一致）；iOS 切后台会冻结计时显示，但结束时间仍按真实时间计算。
- 同一时刻只允许一台设备写入（这是刻意的，避免并发写坏数据）；需要并行时先在另一台点“在这里继续”。
- OAuth 回调要求 Dropbox 能访问；如果所在网络访问不了 `api.dropboxapi.com` / `www.dropbox.com`，需要给浏览器配代理。
- 免费静态托管的域名可能在你所在网络不可达；可换托管或在代理层解决。

## 开发

```bash
node --test tests/           # 数据层测试
python3 -m http.server 8787  # 本地预览
```

`js/store.js` 不依赖 DOM，可单独在 Node 中测试；`DemoClient` 提供无需令牌的本地演示数据（页面加 `?demo=1`）。

# Savalet 知侍官网

[Savalet 知侍官网](https://savalet.infinitescope.site/) 已在自有服务器上线。页面提供交互案例、桌面使用教程、答疑和按平台区分的下载入口。浏览器只请求本站的静态资源，无站外字体、跟踪脚本、模型请求或知识库连接。

## 开发与预览

从仓库根目录执行以下命令。只需 Python 3 即可预览，不依赖应用、Node 包或构建步骤。

```powershell
python -m http.server --bind 127.0.0.1 --directory apps/site/public 49437
```

打开 [本地预览](http://127.0.0.1:49437/)。编辑后刷新浏览器，结束时按 Ctrl+C。请使用 HTTP 预览，以便同源资源和内容安全策略按部署环境工作。

| 文件 | 维护内容 |
| --- | --- |
| [public/index.html](public/index.html) | 准备技术分享的四个步骤、8 节教程、常见问题、下载区、macOS 首次启动图解与联系方式 |
| [public/site.css](public/site.css) | 版式、图层对位、响应式布局、扫描切换、减少动态效果 |
| [public/site.js](public/site.js) | 导航、键盘操作、场景与教程切换、按实际附件开放下载 |
| [public/media/](public/media/) | 自包含的 WebP 和 SVG。替换装置图时请同时核对两种视图 |
| [deploy/release_index.py](deploy/release_index.py) | 在服务器上匿名获取主仓库公开版本和附件名 |
| [tests/smoke.py](tests/smoke.py) | 本地浏览器验收与截图，可独立运行 |
| [deploy/savalet.nginx.conf](deploy/savalet.nginx.conf) | 正式站独立的 HTTP 和 HTTPS 虚拟主机配置 |
| [ARTWORK.md](ARTWORK.md) | 图像来源与维护说明 |

## 静态部署

### 当前正式站

- DNSPod 的 `savalet` 使用 A 记录直连自有服务器。主域及 `www` 继续由博客提供。
- Nginx 在 `/etc/nginx/sites-enabled/savalet` 启用[独立配置](deploy/savalet.nginx.conf)。更新内容时，将 `public/` 的内容放进新的 `/var/www/savalet-site/releases/<版本>/`，核对文件后原子切换 `/var/www/savalet-site/current` 软链接。保留上一版以便切回。此配置只提供首页、CSS、JS、版本索引及指定的图片类型，增加资源路径或类型时同步调整。内容更新无需重启博客。
- 证书名为 `savalet.infinitescope.site`，Certbot 的 Webroot 为 `/var/www/savalet-site/acme`，与页面版本分离。首次在新机器部署时，先启用配置中的 80 端口段，确认 HTTP 验证路径可访问，再签发证书并启用 443 段。修改配置后先执行 `nginx -t`，通过后执行 `systemctl reload nginx`。现有 `certbot.timer` 负责续期，成功后检查并重载 Nginx。
- 在服务器执行 `certbot renew --cert-name savalet.infinitescope.site --dry-run --run-deploy-hooks` 可单独演练续期。发布后从外部运行下方的 `--production` 检查，并核对主域及 `www` 仍显示博客。

### 发布目录约定

1. 将 **`apps/site/public/` 里的内容**放到域名的站点根路径，保持 `media/` 目录结构。静态托管可直接将发布目录设为 `apps/site/public`，跳过依赖安装和构建。不要把仓库、测试、私人数据或部署脚本放进公开目录。
2. 默认文档使用 `index.html`。按扩展名提供 HTML、CSS、JavaScript、SVG 和 WebP 的正确 MIME 类型，文本用 UTF-8。无需接口代理或前端路由重写。页面内置 CSP，资源限同源，脚本和样式使用独立文件。
3. 入口 HTML、脚本、样式和图片均用稳定文件名，建议启用缓存再验证。上线时一起更新文件，检查 HTTPS、响应状态、实际站点上的控制台与图片加载。若部署地址变化，同步修改 canonical、`og:url` 和 `og:image`。
4. 从 Windows 导出已提交的静态目录时，在仓库根目录使用 `git -c core.autocrlf=false archive --format=tar.gz -o artifacts/build/savalet-site.tar.gz HEAD:apps/site/public`（先确保 `artifacts/build/` 存在）。单独导出子树时 Git 可能读不到仓库根的行尾规则。核对归档内的文本与工作树字节相同。正式站的 `releases.json` 使用下面的独立索引，按匿名查询的实际结果验收。

<a id="release-index"></a>

### 下载入口与公开版本同步

唯一发布源为 [InfiniteScope/Savalet Releases](https://github.com/InfiniteScope/Savalet/releases)。[下载区](https://savalet.infinitescope.site/#beta)保留原有锚点，应用和 README 可直接链接到 [Windows](https://savalet.infinitescope.site/#windows)、[macOS](https://savalet.infinitescope.site/#macos) 或 [Linux](https://savalet.infinitescope.site/#linux)。官网不保存或分发安装包。

- 本地预览默认使用[空索引](public/releases.json)，保留 GitHub Releases 入口。正式站由 Nginx 单独从 `/var/lib/savalet-index/releases.json` 提供该文件。浏览器不直连 GitHub API。
- [定时器](deploy/savalet-index.timer) 每 30 分钟运行一次[单次服务](deploy/savalet-index.service)，使用系统 Python 标准库，不需要 GitHub 令牌。仅请求最近 50 个 Release，404 视为尚未公开，限流或网络失败时保留上次结果。使用临时文件原子替换。脚本不访问应用数据。
- 只接受主仓库 `vX.Y.Z` 标签下已上传、非空且地址匹配的附件。网页按发布时间为每个系统和架构挑选最近一个匹配的安装包，标明具体版本和预发布状态。文件名遵循 [Windows](../../docs/windows-release.md) 和 [macOS / Ubuntu](../../docs/desktop-platforms.md) 打包脚本。缺少附件、索引不可用或浏览器禁用脚本时，显示文件名后缀和 GitHub Releases 入口，引导用户展开目标版本的 Assets。
- 下载按钮与「复制链接」使用同一个安装包地址。每个「发布说明与校验」链接都指向该安装包的具体版本。Windows 的「如何手动更新」提供与安装包匹配的 [PowerShell 校验命令](https://learn.microsoft.com/zh-cn/powershell/module/microsoft.powershell.utility/get-filehash?view=powershell-5.1)，须与同版本 `SHA256SUMS` 逐项核对。文件完整性检查不能替代应用内更新签名验证。
- [macOS 首次启动图解](https://savalet.infinitescope.site/#macos-first-launch)可从使用教程、常见问题和 macOS 下载区进入。说明适用于临时签名、未经 Apple 公证的公测版。三幅操作示意图使用行内 SVG 和站内品牌标记，停用脚本后仍可阅读。分发方式变化时请同步更新签名说明和图解。签名与打包步骤见[桌面平台指南](../../docs/desktop-platforms.md)。
- 网站下载索引独立于应用内更新。Windows 从 0.2.1 Beta 起使用[测试版清单](../../updates/windows-beta.json)，正式版读取 GitHub 最新正式版的 `latest.json`。发布后可以立即执行 `systemctl start savalet-index.service`，检查[公开索引](https://savalet.infinitescope.site/releases.json)与下载区。使用无登录的浏览器验证各个实际附件和校验文件。
- 新服务器部署时，预先确认有 `www-data` 用户。将索引脚本安装到 `/usr/local/lib/savalet-site/release_index.py`，把两个同名 systemd 单元放在 `/etc/systemd/system/`。执行 `systemctl daemon-reload`、`systemctl start savalet-index.service`，核对索引文件后执行 `systemctl enable --now savalet-index.timer`。再验证并重载 Nginx。静态托管没有定时器时，可以在发布流程中运行 `python apps/site/deploy/release_index.py <静态目录>/releases.json`，把生成的文件随站点一起部署。

## 内容与素材

- 本地个人知识管家定位与命名来自[仓库说明](../../README.md)。[核心服务](../../docs/core.md)和[外部 Agent 接入](../../skills/savalet-context/SKILL.md)说明了索引、简报和授权范围。
- 偏好审核、兴趣匹配和离线翻译依据[发现与记忆](../../docs/discovery.md)。文档和行号引用依据[接口约定](../../docs/init/interface-contracts.md)。[公测记录](../../docs/desktop-beta.md)和[Windows 发布指南](../../docs/windows-release.md)用于核对状态及平台。
- 用第一人称演示一次十五分钟的技术分享。确认偏好后开场白会更新，存入示例库的笔记出现在试讲提纲里。讲稿、幻灯片和教程共用 [LongMemEval 图 3(b)](https://arxiv.org/html/2410.10813v2#S3.F3) 的 GPT-4o 数据。论文和技术博客的双语简介由本站概括。交互仅在本页生效，刷新后重置。
- 主视觉把知侍比作一台档案阅读装置。玻璃盖的 S 标记和导航图标来自[官方品牌母版](../../assets/brand/README.md)，两版矢量图独立复制到站内。站点字标、工程标线、等高线与纸纹单独绘制，装置、线稿和远山的来源见[图像记录](ARTWORK.md)。五张参考图只用于风格研究。

## 验收

从仓库根目录运行。语法检查使用 Node，浏览器测试使用 Python 3、Playwright Python 包及对应浏览器。若测试环境缺少 Playwright，可在独立的 Python 虚拟环境中运行 `python -m pip install playwright`。脚本默认创建临时回环 HTTP 服务，使用隔离浏览器上下文，拦截并报告站外请求。传入 `--production` 时访问正式站，检查 HTTP 跳转和 HTTPS 证书，并逐字节比对线上首页与本地 `public/index.html`。请使用与正式站一致的版本验收。

```powershell
node --check apps/site/public/site.js
python -B apps/site/tests/test_release_index.py
python apps/site/tests/smoke.py --channel chrome --screenshots
python apps/site/tests/smoke.py --channel msedge
python apps/site/tests/smoke.py --channel webkit
python apps/site/tests/smoke.py --channel firefox
python apps/site/tests/smoke.py --channel msedge --production
git diff --check -- apps/site
```

`--screenshots` 将八张视口截图写到仓库忽略的 `artifacts/tests/savalet-site-qa/`，分别为 `desktop.png`、`desktop-dark.png`、`mobile.png`、`mobile-dark.png`、`sharing.png`、`citations.png`、`slide.png` 和 `macos-first-launch.png`。省略此参数不写截图。

首页跟随系统深浅色，保留装置上的品牌配色。浏览器验收会切换两种外观，核对导航、下载、示例、教程与答疑中的关键文字在纯色背景上的对比度。山脊、线稿与叠色部分另看截图。

本地浏览器测试覆盖 320 到 2560 CSS 像素、键盘和模拟触摸、减少动效、无脚本阅读、引用和偏好、教程图片与深链接。另用模拟数据验证私有、公开无包、部分架构、预发布和正式版混合、逐个安装包的发布页与复制地址、剪贴板拒绝访问和 Windows 手动更新说明，不会下载安装包或改动真实剪贴板。索引单测覆盖不完整附件、草稿、非主仓库地址和限流时保留旧数据。

人工复核时，使用鼠标悬停或键盘聚焦三处标注，观察材质和线稿是否对齐。按 Tab 进入场景选择器，竖排使用上下键，横排使用左右键，Home 和 End 定位首尾。小屏上检查确认建议和选择引用后，简报与高亮行是否在可视区内。

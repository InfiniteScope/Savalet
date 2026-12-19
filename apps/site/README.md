# Savalet 知侍官网

面向 `savalet.infinitescope.site` 的独立中文静态站。当前页面明确标注 **0.2.0 Beta 尚未发布**。浏览器只请求本站的静态资源，无站外字体、跟踪脚本、模型请求或知识库连接。

## 开发与预览

从仓库根目录执行以下命令。只需 Python 3 即可预览，不依赖应用、Node 包或构建步骤。

```powershell
python -m http.server --bind 127.0.0.1 --directory apps/site/public 49437
```

打开 [本地预览](http://127.0.0.1:49437/)。编辑后刷新浏览器，结束时按 Ctrl+C。请使用 HTTP 预览，以便同源资源和内容安全策略按部署环境工作。

| 文件 | 维护内容 |
| --- | --- |
| [public/index.html](public/index.html) | 中文内容、场景示例、页内链接、分享信息及公测预留位 |
| [public/site.css](public/site.css) | 版式、图层对位、响应式布局、扫描切换、减少动态效果 |
| [public/site.js](public/site.js) | 导航、视图切换、键盘操作、场景与简报状态，均在当前页面内运行 |
| [public/media/](public/media/) | 自包含的 WebP 和 SVG。替换装置图时请同时核对两种视图 |
| [tests/smoke.py](tests/smoke.py) | 本地浏览器验收与截图，可独立运行 |
| [ARTWORK.md](ARTWORK.md) | 图像来源与维护说明 |

## 静态部署

1. 将 **`apps/site/public/` 里的内容**放到域名的站点根路径，保持 `media/` 目录结构。静态托管可直接将发布目录设为 `apps/site/public`，跳过依赖安装和构建。不要上传仓库、测试、说明文件或截图。
2. 默认文档使用 `index.html`。按扩展名提供 HTML、CSS、JavaScript、SVG 和 WebP 的正确 MIME 类型，文本用 UTF-8。无需接口代理或前端路由重写。页面内置 CSP，资源限同源，脚本和样式使用独立文件。
3. 入口 HTML、脚本、样式和图片均用稳定文件名，建议启用缓存再验证。上线时一起更新文件，检查 HTTPS、响应状态、实际站点上的控制台与图片加载。若部署地址变化，同步修改 canonical、`og:url` 和 `og:image`。
4. 公测开放前，导航的“公测信息”仅定位到 `#beta`。发布页候选地址为 `https://github.com/InfiniteScope/Savalet-Releases/releases/latest`，依据[发布指南](../../docs/windows-release.md)预留，当前未在页面中启用。主会话确认该地址可匿名访问、版本和安装附件正确后，再在 `index.html` 的 `Release page slot` 处添加公开入口，并更新版本文案、可见链接检查与未发布断言。

## 内容与素材

- 本地个人知识管家定位与命名来自[仓库说明](../../README.md)。[核心服务](../../docs/core.md)和[外部 Agent 接入](../../skills/savalet-context/SKILL.md)说明了索引、简报和授权范围。
- 偏好审核、兴趣匹配和离线翻译依据[发现与记忆](../../docs/discovery.md)。文档和行号引用依据[接口约定](../../docs/init/interface-contracts.md)。[公测准备](../../docs/desktop-beta.md)和[Windows 发布指南](../../docs/windows-release.md)用于核对状态及平台。
- 《山野手册》、云岬步道、偏好、英中文章与行号均为本站编写的虚构演示。切换主题或译文只展示预写示例，确认偏好只更新当前示例简报。刷新后重置，不保存用户数据。
- 主视觉把知侍比作一台档案阅读装置。玻璃盖的 S 标记和导航图标来自[官方品牌母版](../../assets/brand/README.md)，两版矢量图独立复制到站内。站点字标、工程标线、等高线与纸纹单独绘制，装置、线稿和远山的来源见[图像记录](ARTWORK.md)。五张参考图只用于风格研究。

## 验收

从仓库根目录运行。语法检查使用 Node，浏览器测试使用 Python 3、Playwright Python 包及对应浏览器。若测试环境缺少 Playwright，可在独立的 Python 虚拟环境中运行 `python -m pip install playwright`。脚本自行创建临时回环 HTTP 服务，使用隔离浏览器上下文，拦截并报告站外请求。无需先启动预览。

```powershell
node --check apps/site/public/site.js
python apps/site/tests/smoke.py --channel chrome --screenshots
python apps/site/tests/smoke.py --channel msedge
python apps/site/tests/smoke.py --channel webkit
python apps/site/tests/smoke.py --channel firefox
git diff --check -- apps/site
```

`--screenshots` 将三张视口截图写到仓库忽略的 `target/savalet-site-qa/`，分别为 `desktop.png`、`mobile.png` 和 `citations.png`。省略此参数不写截图。

| 项目 | 本次结果 |
| --- | --- |
| 浏览器 | Windows，Playwright 1.64.1，Chrome 160、Edge 159、WebKit 27.2 和 Firefox 157 通过。页面未报告 JS、CSP、资源加载或站外请求错误 |
| 布局与导航 | 检查 320 到 2560 CSS 像素的多个宽度、标注点击区域、菜单、键盘、页内跳转与返回、直接定位场景、常见问题与公测状态 |
| 场景交互 | 确认与撤销偏好、切换兴趣及原文译文、引用行切换与取消高亮均通过。覆盖模拟触摸、减少动态效果与禁用脚本下的基本阅读 |
| 体积与视觉 | 发布目录约 770 KiB，含两张对位装置图。已人工查看桌面、平板和手机模拟视口，包括材质与线稿、场景、常见问题和页末 |
| 未验证 | 实体触屏、读屏软件、Safari、生产域名与 HTTPS、公开发布附件。WebKit 在 Windows 测试。已在 Sites 部署所有者预览，未打包应用 |

人工复核时，使用鼠标悬停或键盘聚焦三处标注，观察材质和线稿是否对齐。按 Tab 进入场景选择器，竖排使用上下键，横排使用左右键，Home 和 End 定位首尾。小屏上检查确认建议和选择引用后，简报与高亮行是否在可视区内。

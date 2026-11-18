from pathlib import Path
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch
from matplotlib import font_manager

OUT = Path(__file__).with_name("harness-architecture.png")

preferred = [
    "Noto Sans CJK SC", "Noto Sans CJK JP", "Source Han Sans SC",
    "Microsoft YaHei", "SimHei", "DejaVu Sans",
]
installed = {f.name for f in font_manager.fontManager.ttflist}
for name in preferred:
    if name in installed:
        plt.rcParams["font.family"] = name
        break
plt.rcParams["axes.unicode_minus"] = False

fig, ax = plt.subplots(figsize=(16, 9), dpi=150)
fig.patch.set_facecolor("#F7F8FA")
ax.set_xlim(0, 16)
ax.set_ylim(0, 9)
ax.axis("off")

ax.text(0.6, 8.45, "目录 Harness：全量编目，分级理解，按需取证", fontsize=24, weight="bold", color="#17202A")
ax.text(0.6, 8.02, "文件系统是事实来源；LIBRARY.md 是可重建的导航视图；RAG 负责证据，而非代替目录治理", fontsize=12.5, color="#52606D")


def box(x, y, w, h, title, lines, color, title_color="#17202A"):
    p = FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.02,rounding_size=0.12",
                       linewidth=1.4, edgecolor=color, facecolor="white")
    ax.add_patch(p)
    ax.add_patch(FancyBboxPatch((x, y + h - 0.48), w, 0.48,
                                boxstyle="round,pad=0.02,rounding_size=0.12",
                                linewidth=0, facecolor=color, alpha=0.14))
    ax.text(x + 0.18, y + h - 0.29, title, fontsize=13.5, weight="bold", color=title_color, va="center")
    ax.text(x + 0.18, y + h - 0.72, "\n".join(lines), fontsize=10.5, color="#344563", va="top", linespacing=1.55)
    return p


def arrow(x1, y1, x2, y2, color="#7B8794"):
    ax.add_patch(FancyArrowPatch((x1, y1), (x2, y2), arrowstyle="-|>", mutation_scale=15,
                                 linewidth=1.5, color=color, shrinkA=2, shrinkB=2))

box(0.55, 4.35, 2.35, 2.85, "① 原始目录", [
    "文档 / 文章", "代码 / 配置", "图片 / 音视频", "依赖 / 构建产物", "其他二进制文件",
], "#5B6CFF")
box(3.35, 4.35, 2.55, 2.85, "② 确定性治理", [
    "扫描与 MIME 识别", "include / exclude 策略", "哈希、大小、mtime", "公开 / 私有权限标签", "默认跳过密钥与软链接",
], "#00A3A3")
box(6.35, 4.35, 3.1, 2.85, "③ 全量文件编目", [
    "SQLite：路径、类型、哈希", "处理深度与任务状态", "所有文件均有记录", "watch + 周期对账", "变更只传播到受影响祖先",
], "#7A5195")
box(9.9, 4.35, 2.55, 2.85, "④ 分级处理器", [
    "文档：解析 / 分块 / RAG", "代码：符号 / AST / 引用", "媒体：元数据，按需理解", "依赖：只读清单，不展开", "未知文件：仅保留编目",
], "#EF8354")
box(12.9, 4.35, 2.55, 2.85, "⑤ 上下文编译器", [
    "文件卡片与目录摘要", "根 LIBRARY.md / 子目录地图", "来源指纹与新鲜度", "摘要只用于导航", "原文件才是最终证据",
], "#E84855")

for x in [2.9, 5.9, 9.45, 12.45]:
    arrow(x, 5.78, x + 0.43, 5.78)

box(2.15, 1.0, 5.65, 2.35, "查询与回答：混合路由", [
    "全局问题 → 目录地图定位范围", "事实问题 → BM25 + 向量 + 重排 + 原文续读", "精确问题 → 路径 / 标识符 / 符号检索", "站外推荐 → 独立 Web 工具，不伪装成本地知识",
], "#3D5A80")
box(9.0, 1.0, 5.65, 2.35, "两个彼此隔离的入口", [
    "管理端：私有目录、维护任务、写入需授权", "访客端：仅公开文章与公开资源，只读、无 Shell", "检索前做权限过滤；公开摘要单独生成", "限流、预算、审计、引用与无证据拒答",
], "#2A9D8F")

arrow(13.9, 4.32, 12.2, 3.38)
arrow(13.25, 4.32, 6.9, 3.38)
ax.text(0.6, 0.35, "关键边界：不把几万个文件交给模型逐个决定；模型只处理已被规则缩小范围的内容。", fontsize=12, weight="bold", color="#9C2C2C")

plt.tight_layout(pad=0.5)
fig.savefig(OUT, bbox_inches="tight", facecolor=fig.get_facecolor())
print(OUT)

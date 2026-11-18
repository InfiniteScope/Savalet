from pathlib import Path
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch

OUT = Path(__file__).with_name("agent-workflow-revised.png")
plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "Noto Sans CJK SC", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

fig, ax = plt.subplots(figsize=(14, 11), dpi=170)
ax.set_xlim(0, 14)
ax.set_ylim(0, 11)
ax.axis("off")
fig.patch.set_facecolor("#F8FAFD")
ax.set_facecolor("#F8FAFD")

COLORS = {
    "program": ("#E8F1FB", "#3973AC"),
    "model": ("#F1EAFE", "#7B61B5"),
    "answer": ("#EAF7EF", "#3D8B62"),
    "check": ("#FFF1E9", "#C76732"),
    "text": "#182230",
    "muted": "#5B6573",
    "arrow": "#526173",
}


def box(x, y, w, h, text, kind="program", font_size=11.5):
    """绘制一个圆角步骤框，文字始终居中。"""
    face, edge = COLORS[kind]
    patch = FancyBboxPatch(
        (x, y), w, h,
        boxstyle="round,pad=0.02,rounding_size=0.09",
        linewidth=1.5, edgecolor=edge, facecolor=face,
    )
    ax.add_patch(patch)
    ax.text(
        x + w / 2, y + h / 2, text,
        ha="center", va="center",
        fontsize=font_size, color=COLORS["text"], linespacing=1.45,
    )
    return x, y, w, h


def top(item):
    x, y, w, h = item
    return x + w / 2, y + h


def bottom(item):
    x, y, w, h = item
    return x + w / 2, y


def left(item):
    x, y, w, h = item
    return x, y + h / 2


def right(item):
    x, y, w, h = item
    return x + w, y + h / 2


def arrow(start, end, color=None, dashed=False):
    """绘制箭头；主流程只使用水平或垂直连接。"""
    patch = FancyArrowPatch(
        start, end,
        arrowstyle="-|>", mutation_scale=15,
        linewidth=1.55, color=color or COLORS["arrow"],
        linestyle="--" if dashed else "-",
        shrinkA=1.5, shrinkB=1.5,
    )
    ax.add_patch(patch)


ax.text(
    7, 10.60, "管家 Agent 推荐工作流程",
    ha="center", va="center", fontsize=22,
    fontweight="bold", color=COLORS["text"],
)
ax.text(
    7, 10.23,
    "当前位置帮助理解问题；身份和权限由程序检查；复杂问题才反复调用工具",
    ha="center", va="center", fontsize=11.5, color=COLORS["muted"],
)

request = box(4.2, 9.30, 5.6, 0.62, "用户发送消息", "program", 12.5)
location = box(
    4.2, 8.22, 5.6, 0.74,
    "记录当前位置\n网页：当前页面 URL　｜　本地：当前工作区路径",
    "program", 11.5,
)
identity = box(
    4.2, 7.08, 5.6, 0.74,
    "程序确认用户身份和可见范围\n不让模型决定是否越权",
    "check", 11.5,
)
route = box(
    4.2, 5.88, 5.6, 0.78,
    "程序选择处理方式\n直接查数据｜检索后回答｜多步任务",
    "program", 11.5,
)

simple = box(
    0.45, 4.20, 3.35, 0.92,
    "简单问题\n直接查询文章列表、标签或统计",
    "answer", 11,
)
prepare = box(
    4.2, 4.20, 5.6, 0.92,
    "准备本次需要的资料和工具\n只带必要内容；固定内容放在前面以便复用",
    "program", 11,
)
model = box(
    4.2, 2.72, 5.6, 0.86,
    "模型生成回答\n或提出一次工具调用",
    "model", 12,
)

answer_check = box(
    0.45, 2.72, 3.35, 0.86,
    "检查回答\n来源是否真实、内容能否公开",
    "answer", 11,
)
final = box(0.45, 1.18, 3.35, 0.80, "返回答案与来源", "answer", 12)

tool_check = box(
    10.65, 2.60, 2.95, 1.10,
    "程序检查这次工具调用\n用户、动作、目标、参数\n不允许就拒绝",
    "check", 10.8,
)
tool_run = box(
    10.65, 1.06, 2.95, 0.92,
    "允许后执行工具\n高风险操作先征得同意",
    "program", 10.8,
)
tool_result = box(
    4.2, 1.06, 5.6, 0.92,
    "整理并保存工具结果\n只把本次需要的内容交回模型",
    "program", 11,
)

# 主流程
arrow(bottom(request), top(location))
arrow(bottom(location), top(identity))
arrow(bottom(identity), top(route))

# 简单问题走左边，需要生成或推理的问题走中间
arrow((6.1, 5.88), top(simple))
ax.text(4.65, 5.35, "可直接查询", fontsize=10, color=COLORS["muted"], ha="center")
arrow(bottom(route), top(prepare))
ax.text(7.15, 5.35, "需要生成或推理", fontsize=10, color=COLORS["muted"], ha="left")
arrow(bottom(prepare), top(model))

# 不调用工具时，检查回答后交付
arrow(left(model), right(answer_check))
ax.text(4.00, 3.75, "不调用工具", fontsize=10, color=COLORS["muted"], ha="center")
arrow(bottom(answer_check), top(final))
arrow(bottom(simple), top(answer_check))

# 调用工具时，每次先检查，再执行，再把精简结果交回模型
arrow(right(model), left(tool_check))
ax.text(10.25, 3.75, "请求工具", fontsize=10, color=COLORS["muted"], ha="center")
arrow(bottom(tool_check), top(tool_run))
arrow(left(tool_run), right(tool_result))
arrow(top(tool_result), bottom(model))
ax.text(7.20, 2.30, "继续回答", fontsize=10, color=COLORS["muted"], ha="left")

# 页脚只说明贯穿全流程的要求，避免再增加交叉箭头
footer = FancyBboxPatch(
    (0.45, 0.20), 13.15, 0.46,
    boxstyle="round,pad=0.02,rounding_size=0.06",
    linewidth=0, facecolor="#EDF1F6",
)
ax.add_patch(footer)
ax.text(
    7.02, 0.43,
    "关键步骤都写入日志　｜　插件只增加功能，不能关闭身份、权限和日志检查",
    ha="center", va="center", fontsize=10.8, color=COLORS["muted"],
)

plt.tight_layout(pad=0.8)
fig.savefig(OUT, bbox_inches="tight", facecolor=fig.get_facecolor())
print(OUT)

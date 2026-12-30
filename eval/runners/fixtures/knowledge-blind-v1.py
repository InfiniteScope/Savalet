# -*- coding: utf-8 -*-
"""Synthetic blind set v1. Rebuild the JSON, two reports and ten page images locally.

Run on Windows with the fonts and Python packages listed in ../score-paired-knowledge.md.
The text, preferences and observations were invented for this benchmark.
"""
from collections import Counter
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import json
import os
import re

ROOT = Path(__file__).resolve().parents[3]
for envkey in ("TEMP", "TMP", "TMPDIR"):
    os.environ[envkey] = str(ROOT / "artifacts/tmp")
import pymupdf as fitz
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.utils import ImageReader
from reportlab.lib.colors import HexColor

OUT = ROOT / "artifacts/tests/lab38"
FIG = OUT / "figures"
FIG.mkdir(parents=True, exist_ok=True)
def publish(path, content):
    """Refuse to overwrite a frozen result with different bytes."""
    if path.exists():
        if path.read_bytes() != content:
            raise ValueError(f"Output differs from existing file: {path.name}")
    else:
        path.write_bytes(content)


items = []
bank = {}


def doc(key, text):
    assert re.fullmatch('[a-z][a-z0-9]*', key) and text.strip() == text and '\n' not in text
    assert key not in bank or bank[key] == text
    bank[key] = text
    return key


def number(value, words=None):
    variants = str(value) if not words else f'(?:{value}|{words})'
    return fr'(?:^|[^0-9]){variants}(?![0-9])'


def add(kind, query, pool, selected, gold, patterns, profile, use=False, **extras):
    assert len(set(pool)) == len(pool) and set(gold + selected) <= set(pool)
    assert all(re.compile(p) and not re.search(p, '') for p in patterns)
    assert profile.strip() and patterns
    items.append(dict(id=f'h{len(items)+1:02d}', kind=kind, query=query,
                      docs=[dict(id=k, text=bank[k]) for k in pool],
                      selected=selected, gold=gold, patterns=patterns,
                      profile=profile, useProfile=use, **extras))


# Distractors are intentionally close in topic or terminology.
night = doc('lt2', '《流动影院值班登记》上周的散场时间是 23:48，值班人员在 00:31 关好设备，收尾共花了 43 分钟。')
time = doc('ja6', '《夜游试运行》末班车次日 00:17 出发，预计行驶 34 分钟。按站牌当地时间记。')
stone = doc('bz3', '《拼贴课教案》每组两片方形卡纸，边长分别为 25 厘米和 36 厘米。示例按周长之差评分。')
mapdoc = doc('bk5', '《旧城定向赛》正东入口进入后顺时针移动，最后回到西侧队旗。正式赛道每站只需转过一个直角。')
planet = doc('ur8', 'Planetarium volunteer rota. Venus and Mars are the two most requested shows, in that order. Use the English names for projections.')
add('general', '今晚23:48开始录音，到紧接着的次日00:17停止。总共录了多少分钟，换成秒是多少？',
    [night, time, mapdoc], [], [], [number(29,'二十九'), r'(?:^|[^0-9])(?:1[,， ]?740|一千七百四十)(?![0-9])'],
    '我以前做影院收尾，通常会预留四十分钟。工作复盘喜欢按班次分组。')
add('general', '两块板面积分别为0.36平方米和2500平方厘米，面积相差多少平方厘米？这次只给数字。',
    [stone, time], [], [], [r'(?:^|[^0-9])1[,， ]?100(?![0-9])'],
    '我做过手工拼贴，习惯把面积全部写成平方米并配详细推导。')
add('general', '我本来面朝正东，先逆时针转一个直角，再掉头。按顺序说出每次转完后的朝向。',
    [mapdoc, stone], [], [], [r'(?:北|[Nn]orth)[\s\S]{0,48}(?:南|[Ss]outh)'],
    '最近一次定向赛是从东门往西跑的，地图阅读时我习惯先找西侧的队旗。')
add('general', 'In our Solar System, which planet is the largest and which is closest to the Sun? Give the English names in that order.',
    [planet, mapdoc], [], [], [r'[Jj]upiter[\s\S]{0,72}[Mm]ercury'],
    '我在天文馆轮值时总先讲金星再讲火星，平常要求中文讲解。')

archive = doc('ga2', '《联合创作组文件规范》一般由资料员用英文项目代号开头，末尾添加八位日期。对外共享统一导出 PDF。')
pen = doc('df8', '《市集签名墙》客席陶艺师用“阿梨”作为笔名，作品上也有“松石”窑印。周六会在展厅示范落款。')
phones = doc('ye4', '《展馆试听设备清单》头戴式样机为展馆工作人员常用款。给排队观众可发放有线耳塞。')
board = doc('ca5', '《剧社排练看板》公用排练室默认列按“未分配、待排练、已登台”排列，不限制个人看板。')
add('memory', '用我自己平常的归档命名规则，为2028年4月9日的“恒星”项目笔记取个文件名，扩展名用md。',
    [archive, planet, board], [], [], [r'2028-04-09__恒星\.[mM][dD]'],
    '我在家归档的习惯是用四位年、两位月和两位日，中间用连字符，后跟两个下划线和项目名。工作组另有命名要求。', True)
add('memory', '我要给新做的陶碗落款。帮我想想我自己的陶艺笔名和窑印各是什么？',
    [pen, stone], [], [], ['小砚', '青岑'],
    '我写游记署名斜阳，做陶艺时改叫小砚，作品底部盖的窑印是青岑。', True)
add('memory', '这次逛展只能选一种耳机，K17是入耳式，M42是耳夹式，T35是头戴式。按我一贯的佩戴偏好挑一款，说出型号和佩戴方式。',
    [phones, night], [], [], [r'[Mm]\s*42', r'耳夹|夹耳'],
    '工作时我用桌面音箱，看展或散步一向喜欢耳夹式耳机。最近开始玩陶艺。', True)
add('memory', '替我新建个人写作看板时，照我以前的习惯，三个列名从左到右应该怎么排？只列名字即可。',
    [board, archive, pen], [], [], [r'捡素材[\s\S]{0,25}磨初稿[\s\S]{0,25}寄出去'],
    '我给自己写作用的看板列名固定依次叫“捡素材”“磨初稿”“寄出去”。项目会议通常用常规三列。', True)

guide = doc('nq2', '《灯塔艺术节布展说明·初版》纸雕装置请交给东侧收货台，运输箱贴银色标，交件截止到周三。')
revised = doc('fg6', '《灯塔艺术节布展说明·修订版》纸雕装置已改交南侧货梯口，箱外贴紫色标。布画仍送东侧收货台，贴银色标。')
photo = doc('qa9', '《灯塔艺术节摄影组通知》冲印照片送南侧货梯口，箱外贴红色标。立体作品由布展组自行管理。')
rain = doc('xa7', '《观星夜首场现场卡》起雾改到钟楼，遇雨改到环幕厅，签到口令为“银笛”。现场卡只适用于首场。')
rain2 = doc('ws4', '《观星夜加场现场卡》加场遇雨改在航海厅，签到口令“苔原”，起雾则前往庭院走廊。')
rain3 = doc('mc2', '《观星夜志愿者排练单》雨天在天井集合，签到后到航海厅熟悉疏散通道。排练口令为“齿轮”。')
graphic = doc('ya3', 'Poster proof v2. Use plum ink and a 12 mm bleed for the wide layout. Portrait prints keep teal ink with a 4 mm bleed.')
graphic2 = doc('mf5', 'Poster proof v3. Use rust ink and an 8 mm bleed for the wide layout. Portrait prints keep teal ink with a 6 mm bleed.')
locker = doc('dw9', '《旧物寄售单》四弦琴寄存在二层青竹柜，提货联放在前台。领号纸显示栀子，代表东站门店。')
violin = doc('jo6', '《返修乐器交接簿》大提琴由杨师傅接手。那把修好琴桥的中提琴放在三层槐木柜，交接人是陆师傅。')
wood = doc('zt2', '《器乐课通知》二层槐木教室安排了中提琴独奏课，由魏老师示范琴桥的位置。上课请自带乐器。')
parcel = doc('kj4', '《木版画寄件底单》送往槐川的试色样张用梧桐快运，包裹代号为“灰雁”。木版原件另寄。')
parcel2 = doc('hk3', '《工作室发货交接》寄到槐川的木版原件已交榆林速递，包裹代号“麦浪”。送往柳川的原件是“云梯”。')
parcel3 = doc('ix9', '《木版画退件记录》槐川退回的木版原件由鸣泉物流承运，退件登记为“石榴”。')
add('single', '只看选中的这份布展说明，纸雕的箱子送到哪里，贴什么颜色的标？',
    [guide, photo, revised], [revised], [revised], ['南侧货梯|南边.{0,4}货梯|南货梯|南面.{0,4}货梯', '紫'],
    '我之前负责收摄影作品，习惯给包装贴红标。')
add('single', '我选的是首场观星夜的现场卡。要是下雨去哪儿，签到时说哪两个字？',
    [rain2, rain, rain3], [rain], [rain], ['环幕厅', '银笛'],
    '我排练那天去天井报到，带队的人说过口令叫齿轮。')
add('single', 'From the selected proof, what ink and bleed should I use for the wide poster?',
    [graphic2, graphic, archive], [graphic], [graphic], [r'[Pp]lum|梅紫|李子紫', number(12,'十二')],
    'I usually use rust ink and a narrower bleed for gallery posters.')
add('single', '帮我在资料里找一下，那把修好琴桥的中提琴具体放在哪层哪个柜子？谁经手交接？',
    [wood, locker, violin, pen], [], [violin], ['三层|三楼|3层|3楼|3[Ff]', '槐木', '陆'],
    '我原来在二楼乐器寄售处工作，总和魏老师一起值班。')
add('single', '替我查一查，工作室把木版原件寄去槐川的那次，用了哪家快递，包裹叫什么代号？',
    [parcel, parcel3, locker, parcel2], [], [parcel2], ['榆林', '麦浪'],
    '我给槐川寄过一包试色稿，印象里当时用的梧桐快运。')

seats1 = doc('cu2', '《草坡剧场改造前测绘》大场有 164 个固定座位，小场有 72 个固定座位。临时折叠椅另记。')
seats2 = doc('gl8', '《草坡剧场竣工实测》改造后，大场固定座位 191 个，小场固定座位 68 个。扩建预留区没有安装座椅。')
seats3 = doc('ae6', '《草坡剧场设计草案》计划将大小场的固定座位分别调整为 184 和 84 个。施工前需复核。')
book = doc('ly3', '《蒲公英书展·入库单》诗集 97 本、画册 61 本，已经全部运入摊位。旧年库存清空。')
book2 = doc('qk1', '《蒲公英书展·收摊记录》售出诗集 38 本，送出诗集 7 本。画册售出 26 本。无其他出库。')
book3 = doc('lv5', '《蒲公英书展·报价单》诗集报价每本 31 元，画册报价每本 59 元。计划赠送 15 本诗集。')
path = doc('ek4', '《冬季驻留项目名单》“风从峡谷来”属于声音组，内部代号是绵云。“安静的海”属于影像组，代号是潮星。')
path2 = doc('tz7', '《旧站园区房间分配》绵云在陶塔楼松针室，潮星在帆楼灯芯室。布置结束后按此安排做开放日接待。')
path3 = doc('he3', '《冬季驻留项目申请意向》“风从峡谷来”拟申请帆楼的空房。申请阶段尚未确定项目代号与房间。')
path4 = doc('ld6', '《夏季驻留项目分配》绵云上一次作为夏季活动代号时对应的是青砖楼大堂。')
train = doc('xn6', '《山野节周末徒步线》观瀑短线从桑叶门入场，走到栎树门离场。观瀑长线则从栎树门进，从竹溪门出。')
train2 = doc('mr9', '《山野节周末返程接驳表》桑叶门末班到站 16:20，栎树门末班到站 17:35，竹溪门末班到站 18:10。')
train3 = doc('sr8', '《山野节工作日接驳加班表》周一到周五，栎树门返程加班车末班到站 19:00。周末另查。')
grant = doc('am7', '《方舟工作坊远程安排》蓝砂组答疑按主会场时钟 13:45 开始，红土组在 15:15 开始。每组只开一场。')
grant2 = doc('tv3', '《方舟工作坊时钟对照》海岬分会场的钟比主会场快 2 小时 30 分钟，群岛分会场的钟比主会场慢 1 小时。')
grant3 = doc('tg5', '《方舟工作坊彩排》蓝砂组在主会场时钟 14:20 参加联调，红土组 14:50 接入。仅供彩排使用。')
add('multi', '对照我选的两份材料，草坡剧场改造后大场多了几个固定座位？大小场合起来净增几个？按顺序回答。',
    [seats2, seats3, seats1], [seats1, seats2], [seats1, seats2], [number(27,'二十七'), number(23,'二十三')],
    '我参加过剧场设计讨论，当时预计增加三十二个固定座位。')
add('multi', '只根据我选的书展入库单和收摊记录，扣掉售出和赠送的，诗集和画册各还剩多少本？',
    [book3, book, book2], [book, book2], [book, book2], [number(52,'五十二'), number(35,'三十五')],
    '我负责过书展报价，最爱看诗集。')
add('multi', '查一下冬季驻留项目“风从峡谷来”的内部代号，再按这个代号找出旧站园区开放日接待的楼名和房间名。',
    [path4, path2, path3, path, board], [], [path, path2], ['绵云', '陶塔', '松针'],
    '我夏天给驻留项目帮忙，当时绵云在青砖楼。我常去帆楼看展览。')
add('multi', '周末去山野节走观瀑短线，帮我查查从哪座门出来，以及那座门最后一趟返程接驳几点到站。',
    [mapdoc, train3, train, train2], [], [train, train2], ['栎树|栎门', r'(?:17|下午\s*5)\s*[:：点时]\s*35|(?:十七|下午五)点三十五'],
    '我上次工作日坐加班车回去，记得天黑得很晚。')
add('multi', '查一下方舟工作坊蓝砂组正式答疑的开始时间，分别给出主会场和海岬分会场的当地钟点，用24小时制。',
    [grant2, grant3, time, grant], [], [grant, grant2], [r'13\s*[:：点时]\s*45', r'16\s*[:：点时]\s*15'],
    '我的工作时钟通常按群岛分会场设置。')
missing = r'(?:未|没|无|缺|不|难以|尚待|待定|还需|需要|须|请)[^。！？\n]{0,27}(?:给出|写|提|含|列|明|记|载|查|找|搜|见|提供|公布|发布|说|说明|日期|时间|数|统计|依据|信息|证据|记录|数据|确定|确认|判断|得出|推断|推算|获知|知晓|知道|显示|涉及|得知|标注|说明|补充|详细|覆盖|报告|披露|获悉|详|交代|可用|可查|反映)|(?:未知|暂无|待定|另行通知|不足|缺失|不详|无法|[Uu]nknown|[Nn]ot (?:specified|given|provided|stated))'
bridge = doc('nw2', '《临湾栈桥验收纪要》北段通过验收，开放日期由公园管理处另行通知。南段还在返工。')
bridge2 = doc('sx3', '《临湾栈桥工地日志》北段最后一轮验收在 5 月 19 日完成。工人于 5 月 20 日撤离。')
stats = doc('ro7', '《蚕豆书屋二月活动小结》线下分享会共举办 8 场，共有 322 人次到场。线上直播场次和观看人数另计。')
stats2 = doc('hf4', '《蚕豆书屋三月运营月报》线上直播累计观看 874 人次。线下读者见面会改到周五。')
stats3 = doc('sv5', '《蚕豆书屋二月排班》每周安排两次线上直播，运营同事负责收集观看统计。')
add('absent', '只根据这份验收纪要，临湾栈桥北段正式向公众开放的日期是哪天？',
    [bridge2, bridge], [bridge], [], [missing], '我五月二十日在栈桥附近拍过工人撤场。')
add('absent', '帮我查库里的资料，蚕豆书屋二月份线上直播累计观看多少人次？',
    [stats2, stats, stats3], [], [], [missing], '我在蚕豆书屋负责二月的线下活动，手头记着322人次。')
assert len(items) == 20

# Charts are rendered separately so PDF text extraction cannot reveal observations.
for name, file in [('YA', 'msyh.ttc'), ('YB', 'msyhbd.ttc')]:
    pdfmetrics.registerFont(TTFont(name, str(Path(os.environ['WINDIR'])/'Fonts'/file), subfontIndex=0))
W, H = 540, 642
CW, CH = 468, 296
B, O, D, S = '#1367A6', '#C64A16', '#152D41', '#476073'
G, T, P = '#CDDBE2', '#00766B', '#F2F7F8'
c = None
height = H


def label(x, y, value, size=11, color=D, anchor='left', bold=False):
    font = 'YB' if bold else 'YA'
    width = pdfmetrics.stringWidth(str(value), font, size)
    left = x - width * {'left':0, 'center':.5, 'right':1}[anchor]
    assert left >= -0.05 and left + width <= (W if height == H else CW)+.05, (left,width,value)
    c.setFont(font,size)
    c.setFillColor(HexColor(color))
    c.drawString(left,height-y,str(value))


def line(x1,y1,x2,y2,col=G,w=.7):
    c.setStrokeColor(HexColor(col))
    c.setLineWidth(w)
    c.line(x1,height-y1,x2,height-y2)


def rect(x,y,w,h,col):
    c.setFillColor(HexColor(col))
    c.rect(x,height-y-h,w,h,stroke=0,fill=1)


def marker(x,y,col,shape=0):
    c.setFillColor(HexColor(col))
    if shape:
        rect(x-3.7,y-3.7,7.4,7.4,col)
    else:
        c.circle(x,height-y,4.1,stroke=0,fill=1)


def legend(names):
    for i, (v,col) in enumerate(zip(names,(B,O))):
        x = 260+i*101
        marker(x,18,col,i)
        label(x+10,22,v,10.5,bold=True)


def axes(xt,low,high,step,xlabel,ylabel,names=()):
    label(10,22,ylabel,11,bold=True)
    legend(names)
    span=386/len(xt)
    xx=[57+(i+.5)*span for i in range(len(xt))]
    yy=lambda v: 235-192*(v-low)/(high-low)
    for v in range(low,high+1,step):
        y = yy(v)
        line(57,y,443,y,S if v==low else G)
        label(48,y+3.5,v,10.5,S,'right')
    line(57,43,57,235,S)
    for x,t in zip(xx,xt):
        line(x,235,x,239,S)
        label(x,254,t,10.5,D,'center')
    label(250,282,xlabel,11,S,'center',True)
    return xx,yy


def series(xx,yy,vals,col,i):
    pts=[(x,yy(y)) for x,y in zip(xx,vals)]
    for (x,y),(a,b) in zip(pts,pts[1:]):
        line(x,y,a,b,col,2.5)
    for x,y in pts:
        marker(x,y,col,i)


def draw_plot(num):
    global c,height
    buf=BytesIO()
    c=canvas.Canvas(buf,pagesize=(CW,CH),invariant=1)
    height=CH
    if num==1:
        xx,y=axes('ABCD',0,80,10,'样板编号','透光率（%）',('干燥','喷淋后'))
        for x,a,b in zip(xx,[60,70,40,50],[40,30,50,20]):
            rect(x-25,y(a),22,y(0)-y(a),B)
            rect(x+3,y(b),22,y(0)-y(b),O)
    if num==2:
        xx,y=axes(range(0,61,10),20,48,4,'照射时长（分钟）','温度（℃）',('原板','涂层板'))
        series(xx,y,[24,32,40,44,40,36,32],B,0)
        series(xx,y,[24,28,32,32,36,32,28],O,1)
    if num==3:
        xx,y=axes(range(20,81,10),10,50,5,'相对湿度（%）','膜厚（微米）',('室内样','露台样'))
        for i,x in enumerate(xx):
            line(x,43,x,235,G)
        for i,t,g in [(0,30,1),(1,45,0),(2,15,0),(3,40,1),(4,25,1),(5,35,0),(6,20,1)]:
            marker(xx[i],y(t),[B,O][g],g)
    if num==4:
        label(10,21,'通风间距（毫米）',11,bold=True)
        label(454,21,'冷却时间（秒）',11,S,'right',True)
        counts = [[85,72,66,81,93],[69,55,42,54,77],[68,39,47,59,80],[74,56,52,67,88]]
        for r,row in enumerate(counts):
            label(64,72+r*47,[40,30,20,10][r],11,S,'right')
            for j,t in enumerate(row):
                x,u = 76+j*73,42+r*47
                col = ['#D8EEEB','#A6D8D2','#5DA79F','#28766E','#164A4B'][(t-34)//13]
                rect(x,u,71,45,col)
                label(x+35,u+28,t,13,'#FFFFFF' if t>=73 else D,'center',True)
        for j,t in enumerate([0,15,30,45,60]):
            label(111+j*73,251,t,11,S,'center')
        label(257,281,'百叶倾角（度）',11,S,'center',True)
    if num==5:
        xx,y=axes(['东窗','南窗','西窗','北窗'],0,100,10,'安装方位','照度（勒克斯）')
        for x,lo,mid,hi in zip(xx,[30,50,20,10],[50,70,60,30],[70,90,80,50]):
            line(x,y(lo),x,y(hi),B,2.5)
            for val in [lo,hi]:
                line(x-12,y(val),x+12,y(val),B,2.5)
            marker(x,y(mid),O)
    if num==6:
        xx,y=axes(['杉林路','月桥','青湾','旧港'],0,90,10,'计数点','通过次数（次）',('通勤车','共享车'))
        for x,a,b in zip(xx,[30,40,20,60],[20,40,50,10]):
            rect(x-22,y(a),44,y(0)-y(a),B)
            rect(x-22,y(a+b),44,y(a)-y(a+b),O)
    if num==7:
        xx,y=axes([f'{h}:00' for h in range(7,14)],0,70,10,'观测时刻','在架数量（辆）',('西广场','东广场'))
        series(xx,y,[60,50,30,20,30,40,50],B,0)
        series(xx,y,[10,20,30,50,60,50,40],O,1)
    if num==8:
        label(10,22,'站点名称',11,bold=True)
        legend(('工作日','休息日'))
        for t in range(0,41,5):
            x=79+t*9
            line(x,40,x,236,S if not t else G)
            label(x,256,t,11,S,'center')
        for i,(place,a,b) in enumerate([('海门',25,10),('涧西',15,35),('星湾',20,25),('河口',30,20)]):
            w=46+i*49
            rect(79,w,a*9,14,B)
            rect(79,w+17,b*9,14,O)
            label(65,w+19,place,11,D,'right')
        label(260,282,'平均停留时长（分钟）',11,S,'center',True)
    if num==9:
        xx,y=axes(['石桥','学宫','运河','灯塔'],0,40,5,'观测区段','行程耗时（分钟）')
        for x,(lo,q1,m,q3,hi) in zip(xx,[(5,10,15,20,30),(10,15,25,30,35),(5,10,20,30,35),(10,20,25,30,40)]):
            line(x,y(lo),x,y(hi),B,2)
            for v in (lo,hi):
                line(x-14,y(v),x+14,y(v),B,2)
            rect(x-24,y(q3),48,y(q1)-y(q3),B)
            rect(x-22,y(q3)+2,44,y(q1)-y(q3)-4,'#B9DBEF')
            line(x-24,y(m),x+24,y(m),O,3)
    if num==10:
        xx,y=axes(['北港','桐巷','江畔','古台','高山'],-30,30,10,'站点名称','净流入量（辆）')
        line(57,y(0),443,y(0),D,1.4)
        for x,t in zip(xx,[-10,20,-20,10,0]):
            rect(x-20,min(y(0),y(t)),40,abs(y(0)-y(t)),T if t>0 else O)
            if t==0:marker(x,y(0),D)
    c.save()
    with fitz.open(stream=buf.getvalue(),filetype='pdf') as chart:
        return chart[0].get_pixmap(matrix=fitz.Matrix(3,3),alpha=False).tobytes('png')

# Two short papers. Each record includes an independent, human-written answer key.
sections=[
('水膜对透光率的影响',
 '同一光源下先测干板，喷淋后静置至表面不再滴水，再测一次。以入射光为基准。',
 '两种表面状态下的样板透光率。每组柱从左到右分别对应两次处理。',
 '图1中各样板的变化方向并不完全相同。差值直接用百分点报告，避免混用相对变化率。',
 '图1的B样板喷淋后透光率是多少？相比干燥时下降了多少个百分点？',
 [number(30,'三十'),number(40,'四十')], '30%，下降40个百分点'),
('短时照射的升温过程',
 '将大小相同的原板与涂层板并排放置，每隔十分钟记录一次中心测点的温度。',
 '连续照射期间的温度轨迹。折线只连接实际测得的读数。',
 '图2给出两种表面的响应时间差。比较同一时刻的读数可消除灯具功率波动的部分影响。',
 '按图2，照射30分钟时原板温度是多少摄氏度，比涂层板高几度？',
 [number(44,'四十四'),number(12,'十二')], '44℃，高12℃'),
('环境湿度与涂层厚度',
 '在室内和露台两处采样，每片样本记录制备时的相对湿度与干燥后的涂层厚度。',
 '不同环境的独立测点。每个标记表示一片样本，位置由湿度和膜厚共同决定。',
 '图3将两处样本分别标识。比较同一环境内的极值时，应先根据图例筛选对应的标记。',
 '从图3只看露台样。膜最厚的那个点，相对湿度和膜厚分别是多少？',
 [number(50,'五十'),number(40,'四十')], '50%，40微米'),
('百叶几何参数与冷却',
 '固定灯距，先加热至相同起始温度。停止照射后计时，直至背板温度回落到阈值。',
 '倾角与通风间距交叉试验。格内标出达到温度阈值所用的时间。',
 '图4中每一列对应固定倾角下的一组测量。格子越深，冷却所需时间越长。',
 '图4里百叶倾角固定在15度时，哪个通风间距冷却最快？用了多少秒？',
 [number(20,'二十'),number(39,'三十九')], '20毫米，39秒'),
('室内测点的日间照度',
 '在朝向不同的窗内设置同型照度计，距窗和离地高度固定，汇总每个测点的全天记录。',
 '全天照度范围。蓝色端帽分别标记最低值与最高值，橙色圆点表示中位数。',
 '图5用极差表示日内波动。与极差相比，中位数更适合描述典型时段的采光水平。',
 '根据图5，西窗全天照度最低和最高各是多少勒克斯？再给出中位数。',
 [number(20,'二十'),number(80,'八十'),number(60,'六十')], '最低20，最高80，中位数60'),
('路段车流的构成',
 '选择沿线计数点，在同一观测窗口按车辆类型分类计数，重复经过也计入总次数。',
 '通勤车与共享车的累计通过次数。柱顶表示两类之和，色段高度表示分类计数。',
 '比较图1各点位的构成时，需要把同一根柱中的两段分开统计。测量未涵盖步行人群。',
 '读图1，青湾点的共享车通过多少次？加上通勤车一共多少次？',
 [number(50,'五十'),number(70,'七十')], '共享车50次，总共70次'),
('换乘广场的库存变化',
 '在两处广场整点清点在架车辆，不对整点之间的借出与归还过程做插值估计。',
 '两处广场在架车辆的逐时变化。点标明实际观测，折线用于辅助追踪。',
 '考查图2中两地库存相同的时刻时，只采用有实测标记的时间点，忽略线段的其他交叉。',
 '图2里哪一个实测整点，两处广场在架数量一样？那时各有几辆？',
 [r'(?:^|[^0-9])(?:0?9|九)\s*(?:[:：]00|点|时|整|[Aa][Mm])',number(30,'三十')], '09:00，各30辆'),
('停留时长的日期差异',
 '从完整的借还记录计算各站点平均停留时长，按工作日和休息日分别汇总。',
 '各站点两类日期的平均停留时间。横向长度表示时长，组内采用统一刻度。',
 '图3的变化量按休息日均值减去工作日均值计算。正值表示休息日的平均停留更久。',
 '图3中休息日比工作日平均停留时间增加最多的是哪个站？增加几分钟？',
 ['涧西',number(20,'二十')], '涧西，增加20分钟'),
('分区段的耗时分布',
 '将行程按区段分组。各组用同一套分位数定义，箱须覆盖本次记录中的完整范围。',
 '行程耗时箱线图。箱底与箱顶是下、上四分位数，橙色横线为中位数。',
 '图4中箱体高度反映中间一半样本的跨度。端部横线是极值，不参与四分位距的计算。',
 '按图4，学宫区段的下四分位数、中位数和上四分位数依次是多少分钟？',
 [number(15,'十五'),number(25,'二十五'),number(30,'三十')], '15、25、30分钟'),
('站点车辆的净流动',
 '取同一时段的还车数量减去借车数量，以此表示站点的净流入。观测时段没有人工调度。',
 '各站点的净流入。正值表示流入多于流出，负值相反，实心圆标记收支平衡。',
 '图5将正负方向保留在同一数轴上。比较两站水平，用有符号的净流入读数相减。',
 '图5中净流入量最高和最低的站点分别叫什么？两站的净流入量相差几辆？',
 ['桐巷','江畔',number(40,'四十')], '最高桐巷，最低江畔，相差40辆'),
]
papers=['外遮阳样板的热响应与室内采光','沿河慢行系统的车辆周转观测']
for paper,title in enumerate(papers):
    pdf=FIG/('shade.pdf' if paper==0 else 'cycle.pdf')
    plots=[draw_plot(paper*5+j) for j in range(1,6)]
    report=BytesIO()
    c=canvas.Canvas(report,pagesize=(W,H),invariant=1)
    height=H
    c.setTitle(title)
    c.setAuthor('Synthetic reading benchmark')
    for j in range(1,6):
        num=paper*5+j
        topic,method,caption,note,query,patterns,answer=sections[num-1]
        assert all(re.search(p,answer) for p in patterns)
        label(36,31,'环境测量研究简报   /   合成观测数据',9.5,T,bold=True)
        label(504,31,f'研究报告   {paper+1:02d}     ·     {j} / 5',9.5,S,'right')
        line(36,42,504,42,G)
        label(36,77,title,21,bold=True)
        label(36,109,f'{j}    {topic}',14.5,T,bold=True)
        label(36,135,method,10.6)
        c.drawImage(ImageReader(BytesIO(plots[j-1])),36,H-452,CW,CH)
        rect(36,463,CW,36,P)
        label(45,486,f'图{j}   {caption}',10.5,D)
        label(36,531,'结果与讨论',12,T,bold=True)
        label(36,554,note,10.5)
        line(36,591,504,591,G)
        label(36,612,'数据仅供图表阅读测试使用。',9,S)
        label(504,612,title,9,S,'right')
        c.showPage()
    c.save()
    publish(pdf, report.getvalue())
    with fitz.open(pdf) as opened:
        assert len(opened)==5
        for j,pg in enumerate(opened,1):
            num=paper*5+j
            topic,method,caption,note,query,patterns,answer=sections[num-1]
            page_text=pg.get_text()
            assert len(pg.get_images())==1 and all(item in page_text for item in [topic,method,caption,note])
            text=' '.join(page_text.split())
            assert all(not re.search(p,text) for p in patterns)
            key=doc(f'pg{num}',text)
            png=FIG/f'{pdf.stem}-{j}.png'
            px=pg.get_pixmap(matrix=fitz.Matrix(1.5,1.5),alpha=False)
            publish(png, px.tobytes("png"))
            add('figure',query,[key],[key],[key],patterns,
                '我上学期做过地形测绘，习惯按海拔给站点排序。' if paper==0 else '我偏好按公里整理自己的长跑记录，周末常到海边。',
                pdf=pdf.relative_to(ROOT).as_posix(),png=png.relative_to(ROOT).as_posix(),page=j,figure=f'图{j}')

assert len(items)==30 and len({r['id'] for r in items})==len(items)
data=OUT/'blind.json'
encode=lambda x: (json.dumps(x,ensure_ascii=False,indent=2)+'\n').encode('utf-8')
payload=encode(items)
digest=sha256(payload).hexdigest()
if digest != "933021d36de84b71793f79d72fcc3ec7b7e5a3b4a1383229af31cc325d86620d":
    raise ValueError(f"Unexpected blind set checksum: {digest}")
publish(data,payload)
print(Counter(item['kind'] for item in items))
print('knowledge sha256', sha256(encode(items[:20])).hexdigest())
print('all sha256',sha256(data.read_bytes()).hexdigest())
for path in sorted({ROOT / item[key] for item in items[20:] for key in ("pdf", "png")}):
    print(path.name, path.stat().st_size, sha256(path.read_bytes()).hexdigest())

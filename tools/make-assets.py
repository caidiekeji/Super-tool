"""生成应用图标与演示用截图素材（构建期一次性脚本）"""
from PIL import Image, ImageDraw, ImageFont
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BUILD = os.path.join(ROOT, "build")
ASSETS = os.path.join(ROOT, "assets")
os.makedirs(BUILD, exist_ok=True)
os.makedirs(ASSETS, exist_ok=True)


def rounded(draw, box, radius, fill, outline=None, width=1):
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


# ---------------- 图标 ----------------
S = 1024
icon = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(icon)
rounded(d, (0, 0, S - 1, S - 1), 220, (13, 18, 27, 255), outline=(38, 50, 70, 255), width=6)
# 品牌渐变底光
glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
gd = ImageDraw.Draw(glow)
for i in range(140):
    a = int(26 * (1 - i / 140))
    gd.ellipse((S * 0.42 - i * 4, -S * 0.35 - i * 4, S * 1.15 + i * 4, S * 0.75 + i * 4), fill=(91, 147, 255, a))
icon = Image.alpha_composite(icon, glow)
d = ImageDraw.Draw(icon)

rounded(d, (170, 232, 660, 560), 64, (91, 147, 255, 255))
rounded(d, (364, 430, 854, 758), 64, (46, 230, 168, 235))
# 内部细节线
d.line((232, 300, 380, 300), fill=(10, 16, 26, 210), width=20)
d.line((232, 372, 320, 372), fill=(10, 16, 26, 170), width=20)
d.line((432, 560, 580, 560), fill=(10, 24, 20, 210), width=20)
d.line((432, 632, 520, 632), fill=(10, 24, 20, 170), width=20)

icon.save(os.path.join(BUILD, "icon.png"))
sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
icon.save(os.path.join(BUILD, "icon.ico"), sizes=sizes)
icon.resize((256, 256), Image.LANCZOS).save(os.path.join(ASSETS, "icon-256.png"))

# ---------------- 演示截图 ----------------
W, H = 1440, 900
shot = Image.new("RGB", (W, H), (18, 24, 34))
sd = ImageDraw.Draw(shot)
# 桌面渐变
for y in range(H):
    t = y / H
    sd.line((0, y, W, y), fill=(int(16 + 10 * t), int(21 + 12 * t), int(31 + 16 * t)))

def font(size, bold=False):
    candidates = []
    if os.name == "nt":
        candidates = [("C:\\Windows\\Fonts\\msyh.ttc", 0), ("C:\\Windows\\Fonts\\msyhbd.ttc", 0), ("C:\\Windows\\Fonts\\simhei.ttf", 0)]
    else:
        candidates = [
            ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 2),
            ("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", 2),
            ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 0),
        ]
    for path, idx in candidates:
        try:
            return ImageFont.truetype(path, size, index=idx)
        except Exception:
            continue
    return ImageFont.load_default()

# 浏览器窗口
rounded(sd, (120, 90, 1180, 720), 16, (250, 251, 253), outline=(210, 218, 232), width=2)
rounded(sd, (120, 90, 1180, 148), 16, (238, 242, 249))
sd.rectangle((120, 130, 1180, 148), fill=(238, 242, 249))
for i, c in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
    sd.ellipse((148 + i * 24, 112, 162 + i * 24, 126), fill=c)
rounded(sd, (240, 106, 1100, 132), 12, (255, 255, 255), outline=(220, 226, 238), width=1)
sd.text((262, 111), "https://console.example.com/billing/invoices", font=font(15), fill=(110, 122, 140))

sd.text((168, 190), "发票管理 / Invoice Detail", font=font(30, True), fill=(22, 30, 46))
sd.text((168, 240), "Invoice No. A-20261130-0087      金额 ¥ 1,280.00      状态 已开票", font=font(20), fill=(52, 64, 84))
lines = [
    "服务名称：DeskFlow 专业版年度订阅",
    "开票日期：2026-11-30      税率：6%      税额：72.45",
    "购买方：金华某某科技有限公司",
    "备注：本发票为电子发票，可用于报销。",
]
for i, line in enumerate(lines):
    sd.text((168, 300 + i * 44), line, font=font(18), fill=(70, 82, 102))
rounded(sd, (168, 500, 1130, 512), 4, (226, 232, 242))
for i, line in enumerate(["项目", "数量", "单价", "金额"]):
    sd.text((180 + i * 230, 470), line, font=font(16, True), fill=(30, 40, 60))
for r in range(3):
    for c in range(4):
        sd.text((180 + c * 230, 530 + r * 34), ["云服务", "1", "1,208.00", "1,208.00"][c], font=font(15), fill=(90, 100, 120))
sd.text((168, 660), "合计（含税）：人民币 壹仟贰佰捌拾元整", font=font(18, True), fill=(30, 40, 60))

# 任务栏
rounded(sd, (0, H - 56, W, H), 0, (12, 17, 26))
sd.text((28, H - 44), "DeskFlow 桌面效率工作台", font=font(16), fill=(140, 155, 180))
shot.save(os.path.join(ASSETS, "sample-screenshot.png"))
print("assets written")

"""Package the accepted window samples as a motion clip and equal-height comparison."""
from __future__ import annotations

import json
import os
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'preview'
FRAMES = OUT / 'motion-pet-frames'
BG = '#f4f6fb'
INK = '#1e344e'
MUTED = '#536c83'
ACCENT = '#305a8b'
GROUND = '#c7d4e5'
WIN_FONTS = Path(os.environ.get('WINDIR', r'C:\Windows')) / 'Fonts'


def font(size, heavy=False):
    return ImageFont.truetype(str(WIN_FONTS / ('msyhbd.ttc' if heavy else 'msyh.ttc')), size)


def place(canvas, source, rect):
    x, y, w, h = rect
    target = source.resize((w,h), Image.Resampling.LANCZOS)
    canvas.alpha_composite(target, (x,y))


def sample(row):
    with Image.open(FRAMES / row['name']) as raw:
        return raw.convert('RGBA')


def strip(image):
    bounds = image.getchannel('A').point(lambda x: 255 if x >= 38 else 0).getbbox()
    if not bounds:
        raise ValueError('样本未渲染角色。')
    return image.crop(bounds)


def native_frame():
    with Image.open(OUT / '原生小鲸鱼实窗.png') as raw:
        image = raw.convert('RGB').crop((30,72,190,238))
    color = image.getpixel((0,0))
    diff = ImageChops.difference(image, Image.new('RGB',image.size,color)).convert('L')
    bounds = diff.point(lambda x: 255 if x >= 14 else 0).getbbox()
    if not bounds:
        raise ValueError('缺少原生实窗人物样本。')
    return image.crop(bounds).convert('RGBA'), color


def make_poster(rows, native, backdrop):
    walk_r = [r for r in rows if r['mode']=='walk' and r['yaw']>.85]
    walk_l = [r for r in rows if r['mode']=='walk' and r['yaw']<-.85]
    right = max(walk_r[3:-3], key=lambda r: abs(r['feet'][0][1]-r['feet'][1][1]))
    left = max(walk_l[3:-3], key=lambda r: abs(r['feet'][0][1]-r['feet'][1][1]))
    first_l = next(i for i,r in enumerate(rows) if r in walk_l)
    last_r = max(i for i,r in enumerate(rows) if r in walk_r)
    center = min(rows[last_r:first_l],key=lambda r: abs(r['yaw']))
    panels = [
        ('原生小鲸鱼', 'A · 当前实窗', native),
        ('向右迈步', 'B · Coop 动作版', strip(sample(right))),
        ('折返经过正面', 'B · Coop 动作版', strip(sample(center))),
        ('向左迈步', 'B · Coop 动作版', strip(sample(left))),
    ]
    canvas = Image.new('RGBA',(956,365),BG)
    draw = ImageDraw.Draw(canvas)
    draw.text((22,16),'同一只小鲸鱼，两种桌宠',font=font(27,True),fill=INK)
    draw.text((23,60),'原生实窗和 Coop 动作版关键帧 · 等高展示',font=font(14),fill=MUTED)
    for i,(title,label,image) in enumerate(panels):
        x0=22+i*232
        panel = Image.new('RGBA',(218,250), backdrop)
        d=ImageDraw.Draw(panel)
        d.text((13,10),label,font=font(12),fill=ACCENT)
        d.text((13,31),title,font=font(17,True),fill=INK)
        d.line((23,229,195,229),fill=GROUND,width=1)
        height=158
        width=round(image.width*height/image.height)
        place(panel,image,((218-width)//2,229-height,width,height))
        canvas.alpha_composite(panel,(x0,91))
    canvas.convert('RGB').save(OUT/'两版小鲸鱼等高对照.png',optimize=True)


def make_clip(rows):
    canvas_size=(616,318)
    factor=1.42
    render_width=round(390*factor)
    render_height=round(258*factor)
    font_title=font(20,True)
    font_route=font(14)
    frames=[]
    delays=[]
    start=rows[0]['at']
    for i,row in enumerate(rows):
        canvas=Image.new('RGBA',canvas_size,'#edf2f8')
        draw=ImageDraw.Draw(canvas)
        x0=(canvas.width-render_width)//2
        y0=263-round(216*factor)
        draw.line((46,264,570,264),fill=GROUND,width=1)
        place(canvas,sample(row),(x0,y0,render_width,render_height))
        draw.text((22,13),'Coop 动作版 · 实窗往返',font=font_title,fill=INK)
        if row['mode']=='walk':
            stage='向右迈步' if row['yaw']>0 else '向左迈步'
        elif i==0:
            stage='站稳'
        elif abs(row['yaw'])<.72:
            stage='转身经过正面'
        else:
            stage='停稳'
        draw.text((23,284),stage,font=font_route,fill=MUTED)
        draw.text((524,284),f"{(row['at']-start)/1000:0.1f} s",font=font_route,fill=MUTED)
        frames.append(canvas.convert('RGB'))
        dt=(rows[i+1]['at']-row['at']) if i+1<len(rows) else 540
        delays.append(max(20,round(dt/10)*10))
    frames[0].save(OUT/'Coop动作版往返.gif',save_all=True,append_images=frames[1:],duration=delays,
                   loop=0,optimize=True,disposal=2)


def main():
    data = json.loads((FRAMES/'samples.json').read_text(encoding='utf-8'))
    rows = data['frames']
    native, backdrop = native_frame()
    make_poster(rows,native,backdrop)
    make_clip(rows)
    with Image.open(OUT/'Coop动作版往返.gif') as preview:
        assert preview.n_frames > 25
    print(f'已整理 {len(rows)} 个实窗样本')


if __name__ == '__main__':
    main()

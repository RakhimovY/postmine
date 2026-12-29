"""Render from the living evidence folder. No browser, account or server required.

Python 3.9+, skia-python 144.1, numpy, fonttools[woff] and ffmpeg.
Run python3 render.py /path/to/living [first10]. For stills pass times in seconds.
"""
from functools import lru_cache
from io import BytesIO
from math import cos, sin, pi
from pathlib import Path
import subprocess as sp
import sys
import tempfile

import skia as sk
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

from sound import LENGTH, mix

ROOT = Path(__file__).resolve().parents[2]
MEDIA = Path(sys.argv[1]).resolve()
VIDEO = MEDIA / 'video'
FPS = 30
W, H = 1920, 1080
# The light and dark values of the landing's public palette.
INK, GREEN, MINT, PAPER = 0xff101d16, 0xff116446, 0xff3fd68c, 0xffffffff
rect = sk.Rect.MakeXYWH
linear = sk.SamplingOptions(sk.FilterMode.kLinear)
frame = sk.Surface(W, H)
c = frame.getCanvas()


def ramp(t, a, b):
    return max(0, min(1, (t-a)/(b-a)))


def ease(t, a, b):
    x = ramp(t, a, b)
    return x*x*x*(10+x*(6*x-15))


def land(t, a, b):
    return 1-(1-ramp(t, a, b))**4


def lerp(a, b, s):
    return a+(b-a)*s


def paint(color, alpha=1, blur=0):
    p = sk.Paint(AntiAlias=True, Color=color, Alphaf=alpha)
    if blur:
        p.setMaskFilter(sk.MaskFilter.MakeBlur(sk.BlurStyle.kNormal_BlurStyle, blur))
    return p


@lru_cache(None)
def typeface(weight):
    if weight == 'italic':
        return sk.Typeface.MakeFromName('Georgia', sk.FontStyle.Italic())
    if weight in ('zh-Hans', 'hi', 'ar'):
        return sk.Typeface.MakeFromFile(str(VIDEO / f'v7-{weight}.ttf'))
    subset = 'cyrillic' if weight == 'ru' else 'latin'
    face = TTFont(ROOT / f'src/app/fonts/inter/inter-{subset}.woff2')
    instantiateVariableFont(face, {'wght': 560 if weight == 'ru' else weight}, inplace=True)
    face.flavor = None
    buf = BytesIO()
    face.save(buf)
    return sk.FontMgr.RefDefault().makeFromData(sk.Data.MakeWithCopy(buf.getvalue()))


@lru_cache(240)
def lettering(value, size, weight, spacing):
    font = sk.Font(typeface(weight), size)
    font.setSubpixel(True)
    font.setHinting(sk.FontHinting.kNone)
    widths, bounds = font.getWidthsBounds(font.textToGlyphs(value))
    positions = [0]
    for width in widths:
        positions.append(positions[-1]+width+spacing*size)
    blob = sk.TextBlob.MakeFromPosTextH(value, positions[:-1], 0, font)
    left = min(x+b.left() for x, b in zip(positions, bounds) if not b.isEmpty())
    right = max(x+b.right() for x, b in zip(positions, bounds) if not b.isEmpty())
    return blob, positions[-1]-spacing*size, left, right


def line(words, x, y, size, color=INK, weight=650, alpha=1, spacing=-.058, *, centered=True):
    blob, _, left, right = lettering(words, size, weight, spacing)
    c.drawTextBlob(blob, x-(left+right)/2 if centered else x, y, paint(color, alpha))


def headline(y, gap, first, second):
    # Centre the visible ink of both styles together, even during separate fades.
    runs = [(*lettering(text, size, weight, -.058), paint(color, alpha))
            for text, size, color, weight, alpha in (first, second)]
    x = (W-gap-sum(right-left for _, _, left, right, _ in runs))/2
    for blob, _, left, right, brush in runs:
        c.drawTextBlob(blob, x-left, y, brush)
        x += right-left+gap


@lru_cache(14)
def image(path):
    return sk.Image.open(str(path)).makeRasterImage()


def shot(name):
    suffix = 'dark' if name.startswith('v4-x-') else 'light'
    return image(MEDIA / 'shots' / f'{name}-{suffix}.png')


def draw(img, x, y, w, h):
    c.drawImageRect(img, rect(x, y, w, h), linear)


def ui(name, x=0, y=0):
    pic = shot(name)
    dpr = 4 if pic.width() in (3360, 820) else 3
    draw(pic, x, y, pic.width()/dpr, pic.height()/dpr)


def box(x, y, w, h, r):
    return sk.RRect.MakeRectXY(rect(x, y, w, h), r, r)


def window(x, y, w, h, r=18, shade=1):
    if shade:
        for depth, sigma, opacity in [(15, 22, .15), (3, 4, .07)]:
            c.drawRRect(box(x, y+depth, w, h, r), paint(INK, opacity*shade, sigma))
    c.clipRRect(box(x, y, w, h, r), True)


def camera(cx, cy, z, x=960, y=540, yaw=0, roll=0):
    # Native CSS coordinates in the camera plane. The cursor and popovers
    # live in the same transform, including perspective.
    c.save()
    c.translate(x, y)
    c.rotate(roll)
    c.concat(sk.Matrix.MakeAll(z, 0, 0, 0, z, 0, z*yaw/1920, 0, 1))
    c.translate(-cx, -cy)


@lru_cache(2)
def sky(dark):
    surf = sk.Surface(W, H)
    canvas = surf.getCanvas()
    canvas.clear(0xff050b09 if dark else 0xfff9fcf8)
    lights = [(85, 60, 1040, 0xff116446 if dark else 0xffd9f3e0, .34 if dark else .91),
              (1670, 1110, 1250, 0xff116446 if dark else 0xff80dfac, .42 if dark else .77),
              (805, 520, 900, 0xff050b09 if dark else PAPER, .8)]
    for x, y, r, color, opacity in lights:
        p = paint(color, opacity)
        p.setShader(sk.GradientShader.MakeRadial((x, y), r, [color, color & 0xffffff]))
        canvas.drawPaint(p)
    return surf.makeImageSnapshot()


def background(dark=False):
    c.drawImage(sky(dark), 0, 0)


def example(y=964):
    c.drawRRect(box(1688, y, 176, 62, 31), paint(PAPER, .94))
    blob, width, _, _ = lettering('example', 32, 560, -.03)
    c.drawTextBlob(blob, 1776-width/2, y+43, paint(GREEN))


def pointer(t, stops, scale=1):
    x, y = stops[0][1:3]
    press = 0
    for i, (at, tx, ty, click) in enumerate(stops):
        start = max(stops[i-1][0]+.04, at-.47) if i else at
        a = ease(t, start, at) if i else 1
        x, y = lerp(x, tx, a), lerp(y, ty, a)-22*sin(pi*a)
        if click:
            press = max(press, 1-abs(at-t)/.105)
    c.save()
    c.translate(x, y)
    c.scale(scale*(1-.22*press), scale*(1-.22*press))
    arrow = sk.Path.Polygon([(0, 0), (24, 16), (13, 17), (19, 28), (13, 31), (7.5, 20), (0, 27)], True)
    c.translate(0, 2)
    c.drawPath(arrow, paint(INK, .32, 1.9))
    c.translate(0, -2)
    c.drawPath(arrow, sk.Paint(AntiAlias=True, Color=PAPER, Style=sk.Paint.kStroke_Style,
                             StrokeWidth=3.6, StrokeJoin=sk.Paint.kRound_Join))
    c.drawPath(arrow, paint(INK))
    c.restore()


def face(n, x, y, r):
    if r < 1:
        return
    c.save()
    path = 'yerke.jpg' if n == 0 else f'p{n:02d}.png'
    c.drawCircle(x, y+.12*r, r*1.02, paint(INK, .20, .13*r))
    c.drawCircle(x, y, r*1.04, paint(PAPER))
    c.clipRRect(box(x-r, y-r, 2*r, 2*r, r), True)
    draw(image(MEDIA / 'people' / path), x-r, y-r, r*2, r*2)
    c.restore()


# The same people circle the opening line and the final mark.
def orbit(t, close=0, end=False):
    swing = (.095*t + .72*land(t, -.06, .95)) if not end else -.80*land(t, -.1, 1.4)
    rx, ry = 768, 360
    c.save()
    c.translate(960, 540)
    c.rotate(-10)
    for a in [0, 25, 253]:
        c.drawOval(sk.Rect.MakeLTRB(-rx-a, -ry-a, rx+a, ry+a),
                   sk.Paint(Style=sk.Paint.kStroke_Style, StrokeWidth=1.8, Color=GREEN,
                            Alphaf=(1-close)*(.2 if a == 0 else .07), AntiAlias=True))
    c.restore()
    for i, n in enumerate([1, 11, 3, 2, 8, 5, 7, 12]):
        angle = i*pi/4 + swing-.18
        u, v = rx*cos(angle), ry*sin(angle)
        x, y = 960+.985*u+.174*v, 540+.985*v-.174*u
        r = 86+24*sin(angle)+13*cos(i*4)
        scale = .82+.18*land(t, 0, .52) if not end else land(t, -.22+i*.033, .52+i*.033)
        if n == 5 and not end:
            face(n, lerp(x, 960, close), lerp(y, 280, close), lerp(r*scale, 102, close))
        else:
            face(n, 960+(x-960)*(1+.62*close), 540+(y-540)*(1+.85*close), r*scale*(1-close))


def brand(x, y, size):
    mark = image(ROOT / 'public/brand/tunnel-light/mark-512.png')
    blob, width, _, _ = lettering('PostMine', size, 680, -.055)
    start = x - (width + 1.37*size)/2
    c.save()
    window(start, y-.54*size, size*1.08, size*1.08, .24*size, 0)
    draw(mark, start, y-.54*size, 1.08*size, 1.08*size)
    c.restore()
    c.drawTextBlob(blob, start+1.37*size, y+.365*size, paint(INK))


def opening(t):
    a = ease(t, .78, 1.23)
    camera(960, 540, 1+.046*t, y=540-1100*ease(t, 1.86, 2.26))
    orbit(t, a)
    if a < .18:
        brand(960, 376, 57)
    c.save()
    c.translate(0, -215*a)
    fade = 1-ease(t, .87, 1)
    headline(611, 59, ('Grow', 210, GREEN, 'italic', fade), ('on X', 184, INK, 650, fade))
    c.restore()
    if t > 1:
        q = land(t, 1.00, 1.36)
        line('Start with', 960, 562+100*(1-q), 156, alpha=q)
        q = land(t, 1.07, 1.44)
        line('one person', 960, 753+95*(1-q), 190, GREEN, 'italic', alpha=q)
    c.restore()


def feed(t):
    # Tease two photo posts, scroll, and stop with Lena's reply target in place.
    enter = land(t, 1.94, 2.48)
    hero = ease(t, 3.32, 4.03)
    motion = 579*ease(t, 2.74, 3.18) + 454*ease(t, 3.13, 3.70)
    c.save()
    c.translate(-850*hero, 0)
    for i, word in enumerate(['Find a post', 'worth a', 'reply']):
        a = land(t, 2.095+.045*i, 2.42+.045*i)
        line(word, 112, 438+i*135+80*(1-a), 124 if i != 2 else 157,
             GREEN if i == 2 else INK, 'italic' if i == 2 else 650, a, centered=False)
    c.restore()
    z = 1.22+.08*(t-2)+1.33*hero
    camera(420-62*hero, 342-21*hero, z, 1450-477*hero, 540+1320*(1-enter),
           -.105*(1-hero)+.022*hero, -3.3*(1-hero))
    window(0, 0, 840, 800, 22)
    ui('feeds-scroll', 0, -motion)
    if t > 3.66:
        focus = land(t, 3.66, 4.12)
        c.drawColor(sk.ColorSetARGB(round(focus*150), 248, 251, 249))
        c.save()
        window(24, 253, 792, 163, 16, focus)
        ui('feeds-scroll', 0, -motion)
        c.restore()
        pointer(t, [(3.6, 494, 478, 0), (4.48, 198, 385, 1)], .8)
    c.restore()


def reply(t):
    # Expand using the real open and closed layouts. The surrounding rows
    # move by the height gained by the composer.
    a = ease(t, 4.47, 4.79)
    pop = ease(t, 4.83, 5.39)
    back = ease(t, 5.97, 6.46)
    result = ease(t, 6.42, 6.94)
    cx = 358 + 24*pop - 153*back + 191*result
    cy = 321 + 93*a - 71*pop + 65*back - 8*result
    z = 2.75-.34*a+.75*pop+.35*back-1.32*result+.07*ease(t, 6.92, 8.12)
    camera(cx, cy, z, 973-13*a, 540+100*result, .022+.066*pop-.105*result, -1.2*pop+1.65*result)
    panel = 'feeds-expanded' if t < 6 else 'feeds-thinking' if t < 6.52 else 'feeds-reply-ready'
    if result < 1:
        c.save()
        window(0, 0, 840, 800)
        ui(panel)
        if a < 1:
            c.save()
            clip_y = 416+131*a
            c.clipRect(sk.Rect.MakeLTRB(0, clip_y-46, 840, 800))
            ui('feeds-scroll', 0, -1033+131*a)
            c.restore()
        c.drawColor(sk.ColorSetARGB(150, 248, 251, 249))
        c.restore()
        if result:
            c.save()
            c.resetMatrix()
            c.drawImage(sky(False), 0, 0, linear, paint(PAPER, result))
            c.restore()
    c.save()
    window(24, 253, 792, 163+131*a, 16)
    ui(panel)
    c.restore()
    if 5 <= t < 6:
        b = land(t, 5, 5.25)
        c.drawColor(sk.ColorSetARGB(round(90*b), 16, 29, 22))
        camera(244, 495, .76+.24*b, 244, 495)
        window(219, 185, 320, 312, 12)
        ui('feeds-generate-open' if t < 5.5 else 'feeds-tone')
        c.restore()
    if t < 8.13:
        pointer(t, [(4.48, 198, 385, 1), (5, 244, 519, 1), (5.50, 456, 365, 1),
                    (6, 381, 468, 1), (6.61, 316, 483, 0), (7.26, 426, 466, 0), (8.13, 762, 519, 1)], .82)
    c.restore()
    if t > 6.68:
        q = land(t, 6.68, 7.07)
        headline(235-65*(1-q), 35, ('AI drafts in', 113, INK, 650, q),
                 ('your voice', 134, GREEN, 'italic', q))


def sent(t):
    # Keep Lena in view. Pull the real confirmation off the corner of the
    # sent capture and put the focus on it as the composer recedes.
    a = land(t, 8.13, 8.69)
    camera(960, 540, 1-.088*a, y=540-36*a)
    reply(8.13)
    c.restore()
    camera(718, 585, 2.25+2.08*a, 1682-722*a, 900-107*a)
    window(647.5, 563.5, 142, 43, 11.5)
    ui('v4-feeds-sent')
    c.restore()


def speak(t):
    a = land(t, 8.91, 9.47)
    b = ease(t, 9.71, 10.36)
    camera(960, 540, .9+.12*a, y=540-890*b)
    headline(535+74*(1-a), 66, ('Or just', 194, PAPER, 630, a), ('talk', 236, MINT, 'italic', a))
    c.restore()
    camera(645+36*b, 242, 3.87+b*1.47, 960+185*b, 732+560*(1-a)-158*b, .06-.09*b, -2+2*b)
    window(lerp(455, 0, b), lerp(218, 0, b), lerp(385, 840, b), lerp(48, 460, b), 18)
    ui('v4-composer-empty')
    pointer(t, [(8.91, 734, 275, 0), (9.72, 699, 244, 0), (10.48, 681, 242, 1)], .61)
    c.restore()


def subtitle(color, alpha):
    line('Его можно бесплатно поставить себе', 960, 947, 58, color, 'ru', alpha=alpha, spacing=-.048)


# Keep each word intact for Arabic joining and Devanagari reordering.
@lru_cache(None)
def spoken(word, script, size):
    font = sk.Font(typeface(script), size)
    font.setSubpixel(True)
    font.setHinting(sk.FontHinting.kNone)
    blob = sk.TextBlob.MakeFromShapedText(word, font, script != 'ar')
    width = sum(sum(font.getWidths(run.fGlyphIndices)) for run in blob)
    return blob, width, font.getMetrics().fAscent


def captions(t, fade):
    if t < 12.5:
        name, script, size = 'Spanish', 560, 100
        rows = [('Hoy abrimos', 10.83, 10.98), ('el código de', 11.31, 11.41, 11.64), ('PostMine', 11.82)]
    elif t < 14:
        name, script, size = 'Chinese', 'zh-Hans', 110
        rows = [('PostMine', 12.5), ('今天', 12.99), ('开源了', 13.28)]
    elif t < 15.75:
        name, script, size = 'Hindi', 'hi', 96
        rows = [('आज हमने', 14, 14.22), ('PostMine', 14.45), ('ओपन सोर्स कर दिया', 14.87, 15.1, 15.34, 15.46)]
    elif t < 17.5:
        name, script, size = 'Arabic', 'ar', 106
        rows = [('اليوم صار', 15.75, 16.02), ('PostMine', 16.2), ('مفتوح المصدر', 16.66, 16.96)]
    elif t < 19.58:
        name, script, size = 'Russian', 'ru', 100
        rows = [('Сегодня мы', 17.5, 17.87), ('открыли код', 18.15, 18.54), ('PostMine', 18.79)]
    else:
        name, script, size = 'Russian', 'ru', 100
        rows = [('Его можно', 19.58, 19.77), ('бесплатно', 20.01), ('поставить себе', 20.56, 21)]

    rtl = script == 'ar'
    line('Dictate in '+name, 127, 281, 54, MINT, 560, land(t, 10.81, 10.97)*fade, -.038, centered=False)
    for y, (text, *times) in zip((478, 618, 758), rows):
        x = 742 if rtl else 123
        for word, at in zip(text.split(), times):
            a = land(t, at-.03, at+.15)
            if not a:
                break
            if word == 'PostMine':
                left = x-lettering(word, 145, 'italic', -.058)[1] if rtl else 121
                line(word, left, y+12+40*(1-a), 145, MINT, 'italic', a*fade, centered=False)
            elif script in ('ru', 560):
                line(word, x, y+28*(1-a), size, PAPER, script, a*fade, -.048, centered=False)
                x += lettering(word+' ', size, script, -.048)[1]-.048*size
            else:
                blob, width, ascent = spoken(word, script, size)
                baseline = y-21 if rtl else y
                c.drawTextBlob(blob, x-width if rtl else x, baseline+ascent+28*(1-a), paint(PAPER, a*fade))
                x += (-1 if rtl else 1)*(width+size*.26)


def dictation(t):
    # The recording window stays live across the five voice cuts.
    up = land(t, 10.48, 10.90)
    solo = ease(t, 10.52, 10.91)
    stop = ease(t, 21.38, 21.85)
    y = 574-68*up+24*solo
    camera(681, 242-72*up+71*stop, 5.34-.92*up-.15*solo+.29*ease(t, 11.32, 21.23)-.83*stop,
           1145+255*solo-416*stop, y, -.03+.06*up-.092*solo, -.7*solo)
    window(580*solo-125*stop, 116*solo+71*stop, 840-635*solo+180*stop, 460-350*solo-15*stop, 18-7*solo)
    if t < 21.38:
        ui('v4-mic' if t < 11.04 else 'v4-composer-recording')
        # DictationButton captured at 4x with live RMS from the edited voices.
        i = int((t-10.48)*FPS)
        c.drawImageRect(image(VIDEO / 'v7-meter.png'), rect(0, i*88, 544, 88), rect(601, 132.5, 136, 22), linear)
        if t < 11.48 or t >= 20.95:
            pointer(t, [(10.48, 681, 242, 1), (11.04, 751, 177, 1),
                        (11.59, 799, 231, 0), (20.75, 803, 227, 0), (21.38, 754, 144, 1)], .6)
    else:
        ui('v4-composer-transcribing')
    c.restore()
    s = ease(t, 21.21, 21.60)
    captions(t, 1-s)
    if s:
        subtitle(PAPER, s)


def english(t):
    a = land(t, 16, 16.59)
    dive = ease(t, 17.09, 17.63)
    headline(244+52*(1-a), 47, ('Post in', 130, INK, 650, 1-dive),
             ('English', 155, GREEN, 'italic', 1-dive))
    camera(302+387*dive, 148-119*dive, 3.19-.24*a+1.55*dive,
           960, 567, -.09+.07*a+.064*dive, 1.2-1.2*a)
    window(538*dive, 105*(1-dive), 840-538*dive, 110-50*dive, 17)
    ui('v4-composer-result')
    if t >= 17.12:
        pointer(t, [(17.12, 508, 194, 0), (18, 676, 29, 1)], .65)
    c.restore()
    if t < 16.95:
        subtitle(INK, 1-ease(t, 16.55, 16.95))


def queue(t):
    a = land(t, 18.73, 19.46)
    title = land(t, 18, 18.49)
    headline(245+55*(1-title), 47, ('Plan', 126, INK, 650, title),
             ('ahead', 150, GREEN, 'italic', title))
    if t < 19.01:
        press = land(t, 18, 18.38)
        camera(665, 377, 4.23+.15*press, 960+2000*ease(t, 18.65, 18.99),
               567+33*press, -.05+.044*press, 1-press)
        window(511, 355, 309, 46, 10)
        ui('v4-composer-scheduled')
        c.restore()
    if t < 18.73:
        return
    camera(420, 0, 2.01+.11*a, 960, 362+810*(1-a), -.098+.076*a, -2.6+2.44*a)
    window(0, 0, 840, 800)
    ui('v4-queue-empty')
    c.restore()


def extension(t):
    a = land(t, 20, 20.55)
    panel = ease(t, 20.34, 20.92)
    action = ease(t, 21.41, 22.05)
    b = ease(t, 22.04, 22.58)
    title = a*(1-min(1, 4*action))
    baseline = 194+80*(1-a)-150*action
    headline(baseline, 46, ('All inside X,', 112, PAPER, 650, title),
             ('too', 136, MINT, 'italic', title))
    # Establish X, push along its toolbar to the extension, then follow
    # the cursor left into Samir's reply composer.
    focus = panel-action
    wide = 1.47+.08*a+.666*action+.47*b
    # Interpolate distance to keep the panel top below the caption during the push.
    camera(562+552*focus-68*action+96*b, 244-36*focus-40*b, 1/lerp(1/wide, 1/3.74, focus),
           960+980*(1-a), 667-127*action, .16-.195*a+.052*b, 4.5*(1-a)-.6*action+.74*b)
    window(908*focus, 105*focus, 1320-908*focus, 800-594*focus, 21)
    if t < 22:
        ui('v4-x-side-panel')
    else:
        ui('v4-x-post' if t < 22.53 else 'v4-x-thinking' if t < 23 else 'v4-x-reply-ready')
    if 20.88 <= t < 23.77:
        pointer(t, [(20.88, 1212, 268, 0), (21.36, 1169, 268, 0), (22, 351, 254, 1),
                    (22.53, 735, 335, 1), (23.20, 614, 296, 0), (23.85, 913, 510, 0)], .78+.09*action)
    c.restore()


def later(t):
    a = land(t, 24.26, 24.67)
    b = ease(t, 25.19, 25.68)
    camera(960, 540, .91+.11*a, y=540-374*b)
    q = ease(t, 25.19, 25.36)
    if q < 1:
        headline(595+74*(1-a)-192*q, 66, ('Four days', 156-36*b, INK, 650, a*(1-q)),
                 ('later', 188-45*b, GREEN, 'italic', a*(1-q)))
    else:
        alpha = ease(t, 25.36, 25.53)*(1-ease(t, 27.13, 27.48))
        headline(571, 39, ('See what', 111, INK, 650, alpha), ('worked', 133, GREEN, 'italic', alpha))
    c.restore()


def analytics(t):
    # Hold the axis and reveal the captured chart from left to right.
    enter = land(t, 25.23, 25.89)
    grow = 1-(1-ramp(t, 25.6, 27.31))**1.62
    top = ease(t, 27.18, 27.74)
    pan = ease(t, 27.98, 28.59)
    press = ease(t, 28.88, 29.33)
    if t >= 28.95:
        # Crop the empty space below the post and between the two ends of
        # its header. Both crops come from the same expanded Top Post capture.
        camera(234, 120, 3.49+.61*press, 960, 514+26*press, -.025-.009*press, -.2)
        window(24, 64, 420, 112, 16)
        ui('v4-analytics-top')
        c.clipRect(rect(270, 64, 174, 50))
        ui('v4-analytics-top', -372)
        c.restore()
        return
    z = 1.80+.12*grow+1.95*top-.38*pan-1.22*press
    camera(420-157*top+158*pan-1*press, 204+80*top-91*press, z, 960, 653+1020*(1-enter)-139*top+15*press,
           -.09+.11*enter+.045*top-.09*pan-.009*press, -3.4+3.5*enter+1.7*top-2*pan)
    window(0, 0, 840, 400)
    ui('v4-analytics' if grow == 1 else 'v4-count'+str(int(15*grow)))
    if grow < 1:
        # Extend the original panel background and grid until the curve arrives.
        pic = shot('v4-analytics')
        x = 74+720*grow
        c.drawImageRect(pic, rect(71*3, 135*3, 3, 59*3), rect(x, 135, 797-x, 59), linear)
        for y in [140, 157, 174, 191]:
            c.drawImageRect(pic, rect(95*3, y*3, 2, 1), rect(x, y, 797-x, .74), linear)
    if t >= 26.66:
        pointer(t, [(26.66, 739, 185, 0), (27.41, 180, 309, 0), (28.04, 375, 340, 0),
                    (28.95, 353, 319, 1)], .86)
    c.restore()


def conversation(t):
    a = land(t, 30.13, 30.72)
    close = ease(t, 32.08, 32.78)
    camera(420-74*close, 137, 2.06+.16*a+.14*ease(t, 30.56, 32.5)+.47*close, 960, 674+1008*(1-a)-126*close, .082-.095*a, 2.75*(1-a))
    window(24, 57, 792, 163, 16)
    ui('mentions-list')
    c.restore()
    camera(960, 540, 1-.33*close, y=540-660*close)
    headline(335, 55, ('And who', 133, INK, 650, 1), ('noticed', 161, GREEN, 'italic', 1))
    c.restore()


def ending(t):
    a = land(t, 32.66, 33.54)
    orbit(t-32.61, end=True)
    camera(960, 540, .70+.30*a+.036*sin(pi*ramp(t, 33.45, 33.86)))
    brand(960, 460, 148)
    headline(643, 27, ('Open source,', 77, INK, 560, land(t, 33.04, 33.44)),
             ('free to start', 89, GREEN, 'italic', land(t, 33.34, 33.59)))
    c.restore()


def scene(t):
    if 10.48 <= t < 22:
        background(True)
        dictation(t)
        return
    if t >= 22:
        t -= 6
    background(8.91 <= t < 10.48 or 20 <= t < 24.26)
    if t < 2.33:
        opening(t)
    if 1.94 <= t < 4.48:
        feed(t)
    elif 4.48 <= t < 8.13:
        reply(t)
    elif 8.13 <= t < 8.91:
        sent(t)
    elif 8.91 <= t < 10.48:
        speak(t)
    elif 16 <= t < 18:
        english(t)
    elif 18 <= t < 20:
        queue(t)
    elif 20 <= t < 24.26:
        extension(t)
    elif 24.26 <= t < 27.54:
        later(t)
    if 25.23 <= t < 30.13:
        analytics(t)
    elif 30.13 <= t < 32.61:
        conversation(t)
    elif t >= 32.61:
        ending(t)
    if 6.52 <= t < 8.91 or 17.7 <= t < 22:
        example(118)
    elif 22 <= t < 24.26:
        example(996)
    elif 2.16 <= t < 6.52 or 27.47 <= t < 32.61:
        example()


# A short shutter during fast camera moves. Keep hard cuts, type and stills sharp.
SHUTTER = [(0, .6), (.85, 1.32), (1.9, 2.32), (2.77, 3.98), (4.53, 5.23),
           (6.04, 6.93), (8.17, 8.5), (8.95, 9.25), (9.78, 10.29), (10.52, 11.36), (15.41, 15.81),
           (17.15, 17.57), (18.67, 19.25), (20.04, 20.85),
           (21.48, 22.00), (22.09, 22.51), (25.25, 25.72), (27.23, 27.69), (28.01, 28.53),
           (28.97, 29.28), (30.17, 30.62), (32.13, 32.55), (32.66, 33.2)]


def expose(t):
    # The three extra bars sit between the moves into and out of dictation.
    move = t if t < 11.36 else max(11.36, t-6)
    if any(a < move < b for a, b in SHUTTER):
        scene(t - .15/FPS)
        for i in range(1, 5):
            accumulated = frame.makeImageSnapshot()
            scene(t + (i-2)*.075/FPS)
            c.drawImage(accumulated, 0, 0, linear, paint(PAPER, i/(i+1)))
    else:
        scene(t)


def main():
    if len(sys.argv) > 2 and sys.argv[2] != 'first10':
        for instant in sys.argv[2:]:
            expose(float(instant))
            frame.makeImageSnapshot().save(f't{instant}.jpg', sk.kJPEG, 93)
        return
    seconds = 10 if 'first10' in sys.argv else LENGTH
    out = VIDEO / ('v7-first10.mp4' if seconds == 10 else 'v7-film.mp4')
    with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
        audio = Path(tmp) / 'master.wav'
        mix(VIDEO, audio)
        master = Path(tmp) / 'render.mp4'
        cmd = ['ffmpeg', '-y', '-v', 'error', '-xerror', '-f', 'rawvideo',
               '-s', f'{W}x{H}', '-pix_fmt', 'rgba', '-r', str(FPS), '-i', '-',
               '-i', audio, '-t', str(seconds), '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
               '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
               '-c:v', 'libx264', '-threads', '3', '-preset', 'veryfast', '-crf', '13',
               '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', master]
        with sp.Popen(cmd, stdin=sp.PIPE) as encoder:
            for f in range(seconds * FPS):
                expose(f / FPS)
                encoder.stdin.write(frame.makeImageSnapshot().tobytes())
                if f % (FPS * 4) == 0:
                    print(f'{f//FPS}s of {seconds}s', flush=True)
            encoder.stdin.close()
            if encoder.wait():
                raise RuntimeError('Encoding failed')
        # Variable bitrate allocates more of the landing page budget to
        # the moving portraits and less to reading holds.
        video = ['ffmpeg', '-y', '-v', 'error', '-xerror', '-threads', '2', '-i', master,
                 '-c:v', 'libx264', '-threads', '3', '-b:v', '2025k', '-passlogfile', str(Path(tmp)/'rate')]
        sp.run(video + ['-pass', '1', '-an', '-f', 'null', '-'], check=True)
        sp.run(video + ['-pass', '2', '-c:a', 'copy', '-movflags', '+faststart', out], check=True)
        print(out, out.stat().st_size)


if __name__ == '__main__':
    main()

"""Run with Python 3, Playwright Chromium, Pillow, numpy, npm and ffmpeg.
Pass art/birds-sheet.png from the evidence directory containing shots/. Open index.html#12.5 to scrub.
"""
import os
from pathlib import Path
import subprocess as sp
import sys
import tarfile
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image
from playwright.sync_api import sync_playwright

os.chdir(Path(__file__).parent)
work = Path('work')
work.mkdir(exist_ok=True)
out = Path('../../public/landing/tour/postmine-tour.mp4')
out.parent.mkdir(exist_ok=True, parents=True)
duration = 37.5


def prepare():
    Image.fromarray(np.random.default_rng(42).integers(0, 256, (160, 160), dtype=np.uint8)).save(work / "grain.png")
    if not (work / 'shots').exists():
        (work / 'shots').symlink_to(Path(sys.argv[1]).resolve().parents[1] / 'shots')
    # The sheet is on saturated blue. Undo the blue matte at paper edges.
    rgb = np.asarray(Image.open(sys.argv[1]).convert('RGB'), dtype=float)
    red, green, blue = rgb.transpose(2, 0, 1)
    alpha = np.clip((red - blue + 245) / 350, 0, 1)
    rgb[:, :, 2] -= 255 * (1 - alpha)
    rgb /= np.maximum(alpha[:, :, None], .001)
    sheet = Image.fromarray(np.dstack((rgb, 255 * alpha)).clip(0, 255).astype('uint8'))
    for i, box in enumerate([(15, 22, 370, 300), (595, 0, 875, 325), (180, 280, 720, 590)]):
        bird = sheet.crop(tuple(round(x * sheet.width / 900) for x in box))
        bird.save(work / f'{i}.webp', quality=96)
    if not (work / 'news.woff2').exists():
        pack = sp.check_output(['npm', 'pack', '--silent', '@fontsource-variable/newsreader@6.0.2'], cwd=work)
        with tarfile.open(work / pack.decode().strip()) as archive:
            font = archive.extractfile('package/files/newsreader-latin-wght-italic.woff2')
            (work / 'news.woff2').write_bytes(font.read())


def render(part):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1920, 'height': 1080})
        page.goto(Path('index.html').resolve().as_uri())
        page.evaluate('document.fonts.ready')
        page.evaluate('''Promise.all([0,1,2].map(i=>{
            const img=new Image();img.src='work/'+i+'.webp';return img.decode()
        }))''')
        encoder = sp.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'image2pipe', '-framerate', '30',
                            '-c:v', 'mjpeg', '-i', '-', '-c:v', 'libx264', '-threads', '4',
                            '-vf', 'scale=in_range=full:out_range=tv', '-color_range', 'tv',
                            '-crf', '19', '-pix_fmt', 'yuv420p', f'work/{part}.mp4'], stdin=sp.PIPE)
        for frame in range(part * 375, (part + 1) * 375):
            page.evaluate('seek', frame / 30)
            encoder.stdin.write(page.screenshot(type='jpeg', quality=96))
        browser.close()
        encoder.stdin.close()
        if encoder.wait():
            raise RuntimeError('Encoding failed')


def sound():
    rate = 48000
    track = np.zeros((round(duration * rate), 2))
    rng = np.random.default_rng(3012)

    def layer(at, length, freq, gain, pan, decay, noise=0):
        t = np.arange(round(length * rate)) / rate
        tone = np.sin(2*np.pi*freq*t + .16*np.sin(11*t))
        if noise:
            tone += rng.standard_normal(len(t)) * noise
        envelope = np.sin(np.pi*t/length)**(.85 if decay else 2) * np.exp(-decay*t)
        start = round(at*rate)
        track[start:start+len(t)] += (gain*tone*envelope)[:, None] * [1-pan, 1+pan]

    # Slowly overlapping, detuned swells and short tactile transients.
    for i, root in enumerate([146.83, 110, 130.81, 98, 146.83, 110, 130.81, 98, 146.83]):
        for k, ratio in enumerate([1, 1.5, 2, 3]):
            layer(i*3.75, 7.5, root*ratio, .12/(1+k), .23*(-1)**k, 0)
            layer(i*3.75, 7.5, root*ratio+.47, .05/(1+k), -.23*(-1)**k, 0)
    for at in [3.46, 4.22, 4.95, 5.69, 7.65, 9.91, 10.87, 13.2, 14.93, 20.01, 25.68, 29.87, 30.66, 31.32]:
        layer(at, .065, 830, .81, .08, 73, .45)
        layer(at+.048, .085, 490, .62, -.08, 57, .18)
    for at in [.54, 1.25, 6.32, 7.75, 9, 13.7, 15.12, 16.55, 17.8, 20.84, 22.2, 24.34, 26.85, 28.1, 31.99, 33.2, 34.7]:
        layer(at, .42, 587.32, .25, -.15, 12)
        layer(at+.065, .5, 880, .135, .17, 11)
    for at, length in [(5.69, .4), (13.2, .4), (31.32, .4)]:
        for tick in np.arange(at, at+length, .093):
            layer(tick, .039, rng.uniform(340, 670), .32, rng.uniform(-.3, .3), 95, .34)
    (work/'mix.raw').write_bytes(track.astype('<f4').tobytes())


if __name__ == '__main__':
    prepare()
    sound()
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(render, range(3)))
    (work/'parts.txt').write_text(''.join(f"file '{i}.mp4'\n" for i in range(3)))
    source = ['ffmpeg', '-v', 'error', '-xerror', '-y', '-f', 'concat', '-i', 'work/parts.txt']
    video = ['-c:v', 'libx264', '-b:v', '1670k', '-passlogfile', 'work/rate']
    sp.run(source + video + ['-pass', '1', '-an', '-f', 'null', '-'], check=True)
    sp.run(source + [
            '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'work/mix.raw',
            '-af', 'loudnorm=I=-18:TP=-4:LRA=7', '-ar', '48000', '-c:a', 'aac',
            '-b:a', '128k', *video, '-pass', '2', '-movflags', '+faststart', out], check=True)

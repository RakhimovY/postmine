"""Run with Python 3, Playwright Chromium, Pillow, numpy, npm and ffmpeg.
Pass the path to the supplied birds-sheet.png. Open index.html#12.5 to scrub.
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
duration = 37


def prepare():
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
                            '-crf', '22', '-pix_fmt', 'yuv420p', f'work/{part}.mp4'], stdin=sp.PIPE)
        for frame in range(part * 370, (part + 1) * 370):
            page.evaluate('seek', frame / 30)
            encoder.stdin.write(page.screenshot(type='jpeg', quality=96))
        browser.close()
        encoder.stdin.close()
        if encoder.wait():
            raise RuntimeError('Encoding failed')


def sound():
    rate = 48000
    track = np.zeros((duration * rate, 2))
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
            layer(i*3.7, 7.4, root*ratio, .12/(1+k), .23*(-1)**k, 0)
            layer(i*3.7, 7.4, root*ratio+.47, .05/(1+k), -.23*(-1)**k, 0)
    for at in [4.91, 8.18, 11.9, 14.84, 21.44, 31.03]:
        layer(at, .065, 830, .81, .08, 73, .45)
        layer(at+.048, .085, 490, .62, -.08, 57, .18)
    for at in [.54, 3, 9, 11, 15.27, 17, 19, 22.62, 25, 28.32, 30, 33, 35]:
        layer(at, .42, 587.32, .25, -.15, 12)
        layer(at+.065, .5, 880, .135, .17, 11)
    for at, length in [(4.95, 2.05), (12, 2.4), (31.08, 1.15)]:
        for tick in np.arange(at, at+length, .093):
            layer(tick, .039, rng.uniform(340, 670), .32, rng.uniform(-.3, .3), 95, .34)
    (work/'mix.raw').write_bytes(track.astype('<f4').tobytes())


if __name__ == '__main__':
    prepare()
    sound()
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(render, range(3)))
    (work/'parts.txt').write_text(''.join(f"file '{i}.mp4'\n" for i in range(3)))
    sp.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-i', 'work/parts.txt',
            '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'work/mix.raw',
            '-af', 'loudnorm=I=-18:TP=-4:LRA=7', '-ar', '48000', '-c:a', 'aac',
            '-b:a', '128k', '-c:v', 'copy', '-movflags', '+faststart', out], check=True)

"""Mix the generated music, spoken example and foley from the living/video folder."""
import subprocess as sp

import numpy as np

RATE = 48000
LENGTH = 36


def mix(folder, output):
    def read(name, ext='wav'):
        command = ['ffmpeg', '-v', 'error', '-i', folder / f'v5-{name}.{ext}',
                   '-f', 'f32le', '-ar', str(RATE), '-ac', '2', '-']
        return np.frombuffer(sp.check_output(command), '<f4').reshape(-1, 2)

    # The performance is at 120 BPM. Cut just before the kick, preserving
    # the pickup. Keep the two-bar breath and the band's original last hit.
    score = read('score', 'mp3')
    cut = 720
    track = score[:LENGTH * RATE].copy()
    for at, source in [(8, 10), (24, 38)]:
        start = at * RATE - cut
        replacement = score[source * RATE - cut:source * RATE + (LENGTH-at) * RATE]
        track[start:start+cut] += (replacement[:cut] - track[start:start+cut]) * np.linspace(0, 1, cut)[:, None]
        track[start+cut:] = replacement[cut:]

    time = np.arange(len(track)) / RATE
    duck = np.interp(time, [0, 10.32, 10.66, 15.24, 15.87, 16, 35.5, 36],
                     [0, 0, -10, -10, 0, -1, -1, -60])
    track *= 10 ** ((duck[:, None] - 1) / 20)

    def cue(name, at, db, start=0, duration=2):
        data = read(name)[round(start * RATE):round((start + duration) * RATE)].copy()
        data[:240] *= np.linspace(0, 1, 240)[:, None]
        data[-960:] *= np.linspace(1, 0, 960)[:, None]
        i = round(at * RATE)
        track[i:i+len(data)] += data * 10 ** (db / 20)

    voice = read('dictation', 'mp3')
    i = round(10.64 * RATE)
    track[i:i+len(voice)] += voice * .86
    cue('riffle', .02, -3)
    cue('stack', 1.20, -5, 0, .22)
    cue('turn', 2.92, -12, .62, .33)
    cue('key', 5.99, -5)
    cue('brush', 7.84, -13, .35, .64)
    cue('key', 10.48, -7)
    cue('stack', 17.93, -4, .53, .22)
    cue('turn', 19.83, -13, .62, .33)
    cue('brush', 28.66, -15, .35, .64)

    sp.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(RATE), '-ac', '2', '-i', '-',
            '-af', 'alimiter=limit=0.77:level=false:attack=4:release=100:latency=true',
            '-c:a', 'pcm_s24le', output], input=track.tobytes(), check=True)

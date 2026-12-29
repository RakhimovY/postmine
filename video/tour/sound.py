"""Mix the generated music, spoken example and foley from the living/video folder."""
import subprocess as sp

import numpy as np

RATE = 48000
LENGTH = 42


def mix(folder, output):
    def read(name, filters='anull'):
        command = ['ffmpeg', '-v', 'error', '-i', folder / name, '-af', filters,
                   '-f', 'f32le', '-ar', str(RATE), '-ac', '2', '-']
        return np.frombuffer(sp.check_output(command), '<f4').reshape(-1, 2)

    # The performance is at 120 BPM. Cut just before the kick, preserving
    # the pickup. Reprise three bars under the voices and keep the original outro.
    score = read('v5-score.mp3')
    cut = 720
    track = score[:LENGTH * RATE].copy()
    for at, source in [(8, 10), (12, 8), (30, 38)]:
        start = at * RATE - cut
        replacement = score[source * RATE - cut:source * RATE + (LENGTH-at) * RATE]
        track[start:start+cut] += (replacement[:cut] - track[start:start+cut]) * np.linspace(0, 1, cut)[:, None]
        track[start+cut:] = replacement[cut:]

    time = np.arange(len(track)) / RATE
    duck = np.interp(time, [0, 10.32, 10.66, 21.24, 21.87, 22, 41.5, 42],
                     [0, 0, -10, -10, 0, -1, -1, -60])
    track *= 10 ** ((duck[:, None] - 1) / 20)

    def cue(name, at, db, start=0, duration=2):
        data = read(f'v5-{name}.wav')[round(start * RATE):round((start + duration) * RATE)].copy()
        data[:240] *= np.linspace(0, 1, 240)[:, None]
        data[-960:] *= np.linspace(1, 0, 960)[:, None]
        i = round(at * RATE)
        track[i:i+len(data)] += data * 10 ** (db / 20)

    # Preserve pitch and match the level of the five individual microphones.
    for name, at, tempo, gain in [('v7-es', 10.81, 1.22, 3), ('v7-zh-Hans', 12.46, 1.27, -1.8),
                                  ('v7-hi', 13.985, 1.245, 1.75), ('v7-ar', 15.72, 1.23, .2),
                                  ('v5-dictation', 17.46, 1.17, -1.4)]:
        voice = read(f'{name}.mp3', f'atempo={tempo}')
        if name == 'v5-dictation':
            # Shorten the pause between the two Russian sentences.
            voice = np.concatenate((voice[:round(2.076 * RATE)], voice[round(2.256 * RATE):]))
        i = round(at * RATE)
        track[i:i+len(voice)] += voice * 10 ** (gain / 20)
    cue('riffle', .02, -3)
    cue('stack', 1.20, -5, 0, .22)
    cue('turn', 2.92, -12, .62, .33)
    cue('key', 5.99, -5)
    cue('brush', 7.84, -13, .35, .64)
    cue('key', 10.48, -7)
    cue('stack', 23.93, -4, .53, .22)
    cue('turn', 25.83, -13, .62, .33)
    cue('brush', 34.66, -15, .35, .64)

    sp.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(RATE), '-ac', '2', '-i', '-',
            '-af', 'alimiter=limit=0.77:level=false:attack=4:release=100:latency=true',
            '-c:a', 'pcm_s24le', output], input=track.tobytes(), check=True)

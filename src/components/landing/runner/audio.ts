


export interface RunnerSfx {
  /** Short upward blip on jump. */
  jump(): void;
  /** Coin blip on pickup; the rare gem rings higher. */
  pickup(gem: boolean): void;
  /** Descending tone on death. */
  gameOver(): void;
  setMuted(muted: boolean): void;
  dispose(): void;
}

export function createRunnerSfx(initialMuted: boolean): RunnerSfx {
  let ac: AudioContext | null = null;
  let muted = initialMuted;

  function blip(
    freqFrom: number,
    freqTo: number,
    duration: number,
    type: OscillatorType,
    volume: number,
    delay = 0,
  ): void {
    if (muted) return;
    try {
      ac = ac ?? new AudioContext();
      if (ac.state === 'suspended') void ac.resume();
      const at = ac.currentTime + delay;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freqFrom, at);
      osc.frequency.exponentialRampToValueAtTime(Math.max(1, freqTo), at + duration);
      gain.gain.setValueAtTime(volume, at);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
      osc.connect(gain).connect(ac.destination);
      osc.start(at);
      osc.stop(at + duration + 0.02);
    } catch {
      // No/blocked audio environment - the game stays silent, never broken.
    }
  }

  return {
    jump() {
      blip(200, 440, 0.09, 'square', 0.035);
    },
    pickup(gem) {
      // Classic two-note coin: base note then a fifth up; the gem rings higher.
      blip(gem ? 880 : 660, gem ? 880 : 660, 0.05, 'square', 0.045);
      blip(gem ? 1320 : 990, gem ? 1320 : 990, 0.09, 'square', 0.04, 0.05);
    },
    gameOver() {
      blip(440, 90, 0.45, 'sawtooth', 0.05);
    },
    setMuted(m) {
      muted = m;
    },
    dispose() {
      void ac?.close().catch(() => {});
      ac = null;
    },
  };
}

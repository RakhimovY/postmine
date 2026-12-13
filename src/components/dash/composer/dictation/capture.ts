import { SonioxClient, type Recording as SonioxRecording } from '@soniox/client';

/** The dictation action the pill's toggles resolve to, taken at completion (contract r3). */
export type DictationAction = 'none' | 'improve_grammar' | 'translate_en';

/**
 * A live dictation session owned by a provider. `level()` is the current input level (RMS, 0..1) for the pill's bars;
 * `stop(action)` ends the session, waits for the final transcript and resolves with the text to insert ('' when there is
 * nothing to insert: silence, a clip under 1.5 s, or an empty transcript); `cancel()` drops it with no charge and no text.
 */
export interface DictationCapture {
  level(): number;
  stop(action: DictationAction): Promise<string>;
  cancel(): void;
}

/** Starts a session. Injected by the surface; the extension supplies its own provider. */
export type DictationCaptureStarter = () => Promise<DictationCapture>;

/** The session reply of POST /api/dictation/session: the short-lived Soniox key, the model and the context terms. */
export interface SessionReply {
  apiKey: string;
  model: string;
  terms: string[];
}

/** Shorter clips are not completed with a charge. */
const MIN_MS = 1500;
const MAX_MS = 300_000;
/** A recording whose input never rose above this stayed silent: it is cancelled, never charged. */
const SILENCE_RMS = 0.02;
const METER_MS = 100;

/** The result of a finished recording: the billed length, the final transcript and whether the clip is not charged. */
export interface RecordingResult {
  durationMs: number;
  transcript: string;
  cancel: boolean;
  /** The Soniox stream error, when one arrived; the clip is then cancelled. */
  failure: unknown;
}

/** One Soniox real-time recording over a microphone the caller acquired. Shared by the website and the extension's offscreen document. */
export interface DictationRecording {
  level(): number;
  finish(): Promise<RecordingResult>;
  cancel(): void;
}

/**
 * Streams the microphone straight to Soniox (contract r4): continuously while recording, no mid-recording gating. The level
 * meter reads the same microphone on its own clock, so the silence check never depends on the UI polling the bars. Every
 * resource acquired here, the microphone included, is released on finish, cancel or a failed setup.
 */
/** Soniox's final results arrive within a second or two of the stop; a stop that never finishes is closed after this. */
const STOP_WAIT_MS = 15_000;
/** The complete request (the charge and the text) has its own cap; past it the take fails and the control goes idle. */
const COMPLETE_MS = 15_000;

export function startRecording(mic: MediaStream, sessionInput: SessionReply | Promise<SessionReply>): DictationRecording {
  let context: AudioContext | undefined;
  let meter: number | undefined;
  const release = () => {
    if (meter !== undefined) window.clearInterval(meter);
    mic.getTracks().forEach((track) => track.stop());
    if (context && context.state !== 'closed') void context.close();
  };
  let peak = 0;
  let transcript = '';
  let pending = '';
  let failure: unknown = null;
  let level: () => number;
  let recording: SonioxRecording;
  // The billed length starts when the session is granted; audio spoken before that is buffered by the SDK and still transcribed.
  let startedAt = performance.now();
  const session = Promise.resolve(sessionInput).then((reply) => { startedAt = performance.now(); return reply; });
  let granted: SessionReply | null = null;
  try {
    context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(mic).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    level = () => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / samples.length);
      peak = Math.max(peak, rms);
      return rms;
    };
    meter = window.setInterval(level, METER_MS);
    // The microphone opens now and buffers; the key and the session settings resolve while it does (no lost first second).
    const client = new SonioxClient({ config: async () => { granted = await session; return { api_key: granted.apiKey }; } });
    recording = client.realtime.record({ model: 'stt-rt-v6', session_config: () => ({ model: granted?.model ?? 'stt-rt-v6', context: { terms: granted?.terms ?? [] } }) });
  } catch (error) {
    release();
    throw error;
  }
  recording.on('result', (result) => {
    // Each result carries the current non-final hypothesis; only the latest one is kept.
    pending = '';
    for (const token of result.tokens) {
      if (token.is_final) transcript += token.text;
      else pending += token.text;
    }
  });
  recording.on('error', (error) => {
    failure = error;
  });
  return {
    level: level!,
    async finish() {
      // The billed length is the wall clock at the stop action, before the SDK waits for its final results.
      const durationMs = Math.min(MAX_MS, Math.max(0, Math.round(performance.now() - startedAt)));
      // Silence is judged at the stop action too: the level meter keeps running through the finalization wait.
      const silent = peak < SILENCE_RMS;
      const timeout = Promise.withResolvers<false>();
      const timer = window.setTimeout(() => timeout.resolve(false), STOP_WAIT_MS);
      let stopped = false;
      try {
        stopped = await Promise.race([recording.stop().then(() => true), timeout.promise]);
        // A stop the server never acknowledged: close it and keep the final text plus the latest non-final text.
        if (!stopped) recording.cancel();
      } finally {
        window.clearTimeout(timer);
        release();
      }
      return { durationMs, transcript: stopped ? transcript : transcript + pending, cancel: failure !== null || durationMs < MIN_MS || silent, failure };
    },
    cancel() {
      recording.cancel();
      release();
    },
  };
}

async function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
}

/** Releases a reservation that never started streaming: a cancel with no charge and no text. */
function cancelReservation(requestId: string) {
  void postJson('/api/dictation/complete', { requestId, durationMs: 0, transcript: '', action: 'none', cancel: true }).catch(() => {});
}



export const dictationTransport: DictationCaptureStarter = async () => {
  const requestId = crypto.randomUUID();
  // The session (credits + key) and the microphone start together; the recording buffers until the key arrives.
  const session = postJson('/api/dictation/session', { requestId }).then(async (response) => {
    if (!response.ok) throw new Error(`dictation session ${response.status}`);
    return (await response.json()) as SessionReply;
  });
  session.catch(() => {});
  let recording: DictationRecording;
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    recording = startRecording(mic, session);
  } catch (error) {
    void session.then(() => cancelReservation(requestId), () => {});
    throw error;
  }
  try {
    await session;
  } catch (error) {
    recording.cancel();
    throw error;
  }
  return {
    level: () => recording.level(),
    async stop(action) {
      const { durationMs, transcript, cancel, failure } = await recording.finish();
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), COMPLETE_MS);
      try {
        const response = await postJson('/api/dictation/complete', { requestId, durationMs, transcript, action, ...(cancel ? { cancel: true } : {}) }, controller.signal);
        if (failure !== null) throw failure;
        if (!response.ok) throw new Error(`dictation complete ${response.status}`);
        const payload = (await response.json()) as { text?: unknown };
        return cancel || typeof payload.text !== 'string' ? '' : payload.text;
      } finally {
        window.clearTimeout(timer);
      }
    },
    cancel() {
      recording.cancel();
      void postJson('/api/dictation/complete', { requestId, durationMs: 0, transcript: '', action: 'none', cancel: true }).catch(() => {});
    },
  };
};

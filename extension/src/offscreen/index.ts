import { startRecording, type DictationRecording } from '../../../src/components/dash/composer/dictation/capture';
import type { OffscreenCommand, OffscreenReply } from '../protocol';

/** The 5:00 recording cap plus a grace: the client's own stop wins at 5:00, so this timer only catches a recording nobody stops. */
export const RECORDING_CAP_MS = 300_000 + 5_000;
/** The surface polls the level every 100 ms while it records. No poll for this long means no live surface (panel or tab closed, or the worker restarted): the recording is cancelled. Hidden-tab timers throttle to about one tick per second, so a live panel never reaches 5 s. */
export const SURFACE_SILENCE_MS = 5_000;
const WATCH_MS = 500;

/** The one recording this document holds; the background addresses every stop, cancel and level read by its request id. */
let active: { requestId: string; recording: DictationRecording; cap: number; watch: number; lastPoll: number } | null = null;

/** Takes the active recording out of the document, clearing its timers. Returns it only when `requestId` is the one held. */
function take(requestId: string): DictationRecording | null {
  if (active?.requestId !== requestId) return null;
  const { recording, cap, watch } = active;
  window.clearTimeout(cap);
  window.clearInterval(watch);
  active = null;
  return recording;
}

async function start(command: Extract<OffscreenCommand, { type: 'DICTATION_START' }>): Promise<OffscreenReply> {
  if (active) return { status: 409 };
  let mic: MediaStream;
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  } catch {
    // Offscreen documents cannot prompt: an unpermitted microphone is refused and the background opens the grant step.
    return { status: 403 };
  }
  try {
    const recording = startRecording(mic, command.session);
    const cap = window.setTimeout(() => take(command.requestId)?.cancel(), RECORDING_CAP_MS);
    const watch = window.setInterval(() => {
      if (active && Date.now() - active.lastPoll > SURFACE_SILENCE_MS) take(command.requestId)?.cancel();
    }, WATCH_MS);
    active = { requestId: command.requestId, recording, cap, watch, lastPoll: Date.now() };
    return { status: 200 };
  } catch {
    return { status: 500 };
  }
}

async function stop(requestId: string): Promise<OffscreenReply> {
  const recording = take(requestId);
  if (!recording) return { status: 404 };
  try {
    const result = await recording.finish();
    return { status: 200, durationMs: result.durationMs, transcript: result.transcript, cancel: result.cancel, failed: result.failure !== null };
  } catch {
    return { status: 500, failed: true };
  }
}

function level(requestId: string): OffscreenReply {
  if (active?.requestId !== requestId) return { status: 200, level: 0 };
  active.lastPoll = Date.now();
  return { status: 200, level: active.recording.level() };
}

async function handle(command: OffscreenCommand): Promise<OffscreenReply> {
  if (command.type === 'DICTATION_START') return start(command);
  if (command.type === 'DICTATION_STOP') return stop(command.requestId);
  if (command.type === 'DICTATION_LEVEL') return level(command.requestId);
  take(command.requestId)?.cancel();
  return { status: 200 };
}

// The grant step: a tab on this page asks for the microphone, so Chrome shows its prompt once for the extension.
if (new URLSearchParams(location.search).has('grant')) {
  const status = document.getElementById('status');
  navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).then((mic) => {
    mic.getTracks().forEach((track) => track.stop());
    if (status) status.textContent = 'Microphone allowed. Close this tab and dictate again.';
  }, () => {
    if (status) status.textContent = 'Microphone access was not allowed. Allow it for PostMine, then dictate again.';
  });
}

chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  // Only the background worker drives this page: a tab or frame sender is never a command source.
  if (sender.tab !== undefined || sender.id !== chrome.runtime.id) return false;
  void handle(message as OffscreenCommand).then(reply, () => reply({ status: 500 }));
  return true;
});

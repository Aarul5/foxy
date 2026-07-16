export type MicrophoneRouting =
  | "system-default"
  | "paired-output-group"
  | "paired-output-label";

export interface RoutedMicrophone {
  stream: MediaStream;
  routing: MicrophoneRouting;
  headset: boolean;
}

export interface AudioDeviceDescriptor {
  kind: MediaDeviceKind;
  deviceId: string;
  groupId: string;
  label: string;
}

interface MediaDevicePort {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  enumerateDevices?(): Promise<MediaDeviceInfo[]>;
}

const HEADSET_LABEL =
  /headset|headphone|earphone|earbud|airpods|hands[- ]?free|bluetooth/i;
const GENERIC_DEVICE_WORDS = new Set([
  "default",
  "communications",
  "communication",
  "audio",
  "device",
  "microphone",
  "mic",
  "array",
  "speaker",
  "speakers",
  "headset",
  "headphone",
  "headphones",
  "earphone",
  "earphones",
  "earbud",
  "earbuds",
  "hands",
  "free",
  "handsfree",
  "stereo",
  "input",
  "output",
  "wireless",
  "bluetooth",
  "ag",
]);

export function isHeadsetDeviceLabel(label: string): boolean {
  return HEADSET_LABEL.test(label);
}

/**
 * Select the microphone paired with the current default output. groupId is the
 * authoritative browser pairing signal; a conservative product-name match is
 * used for Windows/Bluetooth drivers that omit or split group IDs.
 */
export function selectOutputPairedMicrophone(
  devices: readonly AudioDeviceDescriptor[],
): { device: AudioDeviceDescriptor; routing: MicrophoneRouting } | null {
  const output =
    devices.find(
      (device) =>
        device.kind === "audiooutput" && device.deviceId === "default",
    ) ?? devices.find((device) => device.kind === "audiooutput");
  if (!output) return null;
  const inputs = devices.filter(
    (device) => device.kind === "audioinput" && device.deviceId !== "default",
  );
  if (!inputs.length) return null;

  if (output.groupId) {
    const sameGroup = inputs.find(
      (device) => device.groupId && device.groupId === output.groupId,
    );
    if (sameGroup) {
      return { device: sameGroup, routing: "paired-output-group" };
    }
  }

  // Do not guess from names unless the output itself looks like headphones.
  if (!isHeadsetDeviceLabel(output.label)) return null;
  const outputWords = meaningfulWords(output.label);
  let best: { device: AudioDeviceDescriptor; score: number } | null = null;
  for (const device of inputs) {
    const inputWords = meaningfulWords(device.label);
    const overlap = [...outputWords].filter((word) => inputWords.has(word)).length;
    if (!overlap) continue;
    let score = overlap * 10;
    if (isHeadsetDeviceLabel(device.label)) score += 20;
    if (/\barray\b/i.test(device.label)) score -= 10;
    if (!best || score > best.score) best = { device, score };
  }
  return best
    ? { device: best.device, routing: "paired-output-label" }
    : null;
}

/** Acquire the default mic, then (after permission unlocks device labels) move
 * to the mic paired with the active default output. Exact-device failure keeps
 * the already-live default stream, so headset heuristics never break capture. */
export async function acquireRoutedMicrophone(
  mediaDevices: MediaDevicePort,
  constraints: MediaTrackConstraints,
): Promise<RoutedMicrophone> {
  const initial = await mediaDevices.getUserMedia({ audio: constraints });
  const initialTrack = audioTrack(initial);
  const initialHeadset = isHeadsetDeviceLabel(initialTrack?.label ?? "");
  if (!mediaDevices.enumerateDevices) {
    return {
      stream: initial,
      routing: "system-default",
      headset: initialHeadset,
    };
  }

  let devices: MediaDeviceInfo[];
  try {
    devices = await mediaDevices.enumerateDevices();
  } catch {
    return {
      stream: initial,
      routing: "system-default",
      headset: initialHeadset,
    };
  }
  const preferred = selectOutputPairedMicrophone(devices);
  if (!preferred) {
    return {
      stream: initial,
      routing: "system-default",
      headset: initialHeadset,
    };
  }

  const currentDeviceId = initialTrack?.getSettings?.().deviceId;
  if (currentDeviceId && currentDeviceId === preferred.device.deviceId) {
    return {
      stream: initial,
      routing: preferred.routing,
      headset:
        initialHeadset || isHeadsetDeviceLabel(preferred.device.label),
    };
  }

  try {
    const paired = await mediaDevices.getUserMedia({
      audio: {
        ...constraints,
        deviceId: { exact: preferred.device.deviceId },
      },
    });
    stopStream(initial);
    return {
      stream: paired,
      routing: preferred.routing,
      headset:
        isHeadsetDeviceLabel(audioTrack(paired)?.label ?? "") ||
        isHeadsetDeviceLabel(preferred.device.label),
    };
  } catch {
    return {
      stream: initial,
      routing: "system-default",
      headset: initialHeadset,
    };
  }
}

function audioTrack(stream: MediaStream): MediaStreamTrack | undefined {
  return stream.getAudioTracks?.()[0] ?? stream.getTracks()[0];
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function meaningfulWords(label: string): Set<string> {
  return new Set(
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter(
        (word) =>
          word.length > 1 &&
          !GENERIC_DEVICE_WORDS.has(word) &&
          !/^\d+$/.test(word),
      ),
  );
}

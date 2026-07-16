const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  acquireRoutedMicrophone,
  selectOutputPairedMicrophone,
} = loadTs("src/notch-renderer/voice/audio-device-routing.ts");

const device = (kind, deviceId, groupId, label) => ({
  kind,
  deviceId,
  groupId,
  label,
});

{
  const selected = selectOutputPairedMicrophone([
    device("audiooutput", "default", "usb-pair", "Default - USB Headphones"),
    device("audioinput", "laptop", "built-in", "Microphone Array"),
    device("audioinput", "usb-mic", "usb-pair", "USB Headset Microphone"),
  ]);
  eq(selected?.device.deviceId, "usb-mic", "groupId pairs the microphone with the active headphone output");
  eq(selected?.routing, "paired-output-group", "group pairing is observable");
}

{
  const selected = selectOutputPairedMicrophone([
    device("audiooutput", "default", "", "Headphones (WH-1000XM6)"),
    device("audioinput", "array", "", "Microphone Array (Realtek Audio)"),
    device("audioinput", "sony-mic", "", "Headset (WH-1000XM6)"),
  ]);
  eq(selected?.device.deviceId, "sony-mic", "Bluetooth product-name fallback selects the connected WH-1000XM6 headset mic");
  eq(selected?.routing, "paired-output-label", "label fallback is explicit in diagnostics");
}

eq(
  selectOutputPairedMicrophone([
    device("audiooutput", "default", "", "Built-in Speakers"),
    device("audioinput", "usb-mic", "", "USB Conference Microphone"),
  ]),
  null,
  "unrelated speaker and microphone names never trigger a speculative switch",
);

function stream(id, label) {
  const state = { stops: 0 };
  const track = {
    label,
    getSettings: () => ({ deviceId: id }),
    stop: () => state.stops++,
  };
  return {
    state,
    track,
    stream: {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    },
  };
}

(async () => {
  const initial = stream("laptop", "Microphone Array");
  const paired = stream("headset-mic", "USB Headset Microphone");
  const calls = [];
  const mediaDevices = {
    enumerateDevices: async () => [
      device("audiooutput", "default", "headset", "Default - USB Headphones"),
      device("audioinput", "laptop", "built-in", "Microphone Array"),
      device("audioinput", "headset-mic", "headset", "USB Headset Microphone"),
    ],
    getUserMedia: async (constraints) => {
      calls.push(constraints);
      return constraints.audio.deviceId ? paired.stream : initial.stream;
    },
  };
  const acquired = await acquireRoutedMicrophone(mediaDevices, {
    channelCount: 1,
    echoCancellation: true,
  });
  eq(calls.length, 2, "permission-unlocked discovery performs one exact paired-mic acquisition");
  eq(calls[1].audio.deviceId, { exact: "headset-mic" }, "the paired microphone is requested by exact device ID");
  ok(acquired.stream === paired.stream, "paired microphone replaces the initial system-default stream");
  eq(initial.state.stops, 1, "superseded default microphone is released");
  eq(acquired.routing, "paired-output-group", "successful exact switch reports group routing");
  ok(acquired.headset, "successful paired capture is classified as headset input");

  const fallbackInitial = stream("laptop", "Microphone Array");
  let attempts = 0;
  const fallback = await acquireRoutedMicrophone(
    {
      enumerateDevices: mediaDevices.enumerateDevices,
      getUserMedia: async (constraints) => {
        attempts++;
        if (constraints.audio.deviceId) throw new Error("device became busy");
        return fallbackInitial.stream;
      },
    },
    { channelCount: 1 },
  );
  eq(attempts, 2, "unavailable paired mic is attempted once");
  ok(fallback.stream === fallbackInitial.stream, "exact-device failure preserves live system-default capture");
  eq(fallbackInitial.state.stops, 0, "fallback stream is not stopped after a failed switch");
  eq(fallback.routing, "system-default", "fallback routing is reported honestly");

  const alreadyPaired = stream("headset-mic", "USB Headset Microphone");
  let alreadyCalls = 0;
  const current = await acquireRoutedMicrophone(
    {
      enumerateDevices: mediaDevices.enumerateDevices,
      getUserMedia: async () => {
        alreadyCalls++;
        return alreadyPaired.stream;
      },
    },
    { channelCount: 1 },
  );
  eq(alreadyCalls, 1, "an already-paired default mic is not opened twice");
  eq(current.routing, "paired-output-group", "already-paired capture remains verifiable");

  report("audio-device-routing");
})();

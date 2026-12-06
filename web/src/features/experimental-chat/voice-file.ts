const sampleRate = 16_000;
export const VOICE_LIMIT_SECONDS = 60;
const recordingTypes = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"];

export function recordingMime() {
  if (typeof MediaRecorder !== "function" || typeof MediaRecorder.isTypeSupported !== "function"
    || typeof AudioContext !== "function" || !navigator.mediaDevices?.getUserMedia) return undefined;
  return recordingTypes.find((format) => MediaRecorder.isTypeSupported(format));
}

export async function toVoiceFile(recording: Blob) {
  const context = new AudioContext({ sampleRate });
  try {
    const audio = await context.decodeAudioData(await recording.arrayBuffer());
    const samples = Math.min(audio.length, sampleRate * VOICE_LIMIT_SECONDS);
    if (!samples || !audio.numberOfChannels || audio.sampleRate !== sampleRate) throw new Error("Unsupported recording");
    const wav = new DataView(new ArrayBuffer(44 + samples * 2));
    const ascii = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i++) wav.setUint8(offset + i, text.charCodeAt(i));
    };
    ascii(0, "RIFF");
    wav.setUint32(4, wav.byteLength - 8, true);
    ascii(8, "WAVEfmt ");
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true);
    wav.setUint16(22, 1, true);
    wav.setUint32(24, sampleRate, true);
    wav.setUint32(28, sampleRate * 2, true);
    wav.setUint16(32, 2, true);
    wav.setUint16(34, 16, true);
    ascii(36, "data");
    wav.setUint32(40, samples * 2, true);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, channel) => audio.getChannelData(channel));
    for (let i = 0; i < samples; i++) {
      let mixed = 0;
      for (const channel of channels) mixed += channel[i] ?? 0;
      const sample = Math.max(-1, Math.min(1, mixed / channels.length));
      wav.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    }
    return new File([wav.buffer], "Voice note.wav", { type: "audio/wav" });
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Генерирует реальные WAV-файлы (PCM 16-bit, 22050 Hz, mono) с разными музыкальными аккордами
 * для быстрой проверки переходов между 5 треками на заблокированном экране iPhone (~80 секунд).
 */
interface SyntheticPreset {
  title: string;
  artist: string;
  freqs: number[];
  pulseHz: number;
}

const PRESETS: SyntheticPreset[] = [
  { title: 'Test 01 — C Major Pad', artist: 'Spike Synth', freqs: [261.63, 329.63, 392.0], pulseHz: 1.0 },
  { title: 'Test 02 — A Minor Pulse', artist: 'Spike Synth', freqs: [220.0, 261.63, 329.63], pulseHz: 1.5 },
  { title: 'Test 03 — F Major Warm', artist: 'Spike Synth', freqs: [174.61, 220.0, 261.63, 349.23], pulseHz: 2.0 },
  { title: 'Test 04 — G Major Bright', artist: 'Spike Synth', freqs: [196.0, 246.94, 293.66, 392.0], pulseHz: 2.5 },
  { title: 'Test 05 — D Minor Deep', artist: 'Spike Synth', freqs: [146.83, 220.0, 293.66, 349.23], pulseHz: 1.25 },
];

function encodeWavMono16(samples: Int16Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(offset, samples[i], true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function generateSyntheticTrack(index: number, durationSec = 16): {
  blob: Blob;
  title: string;
  artist: string;
  album: string;
  fileName: string;
  mimeType: string;
  durationSec: number;
} {
  const preset = PRESETS[index % PRESETS.length];
  const sampleRate = 22050;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const samples = new Int16Array(totalSamples);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    // Мягкий fade-in / fade-out 0.15с
    let env = 1.0;
    if (t < 0.15) env = t / 0.15;
    else if (t > durationSec - 0.15) env = Math.max(0, (durationSec - t) / 0.15);

    // Ритмическая модуляция, чтобы на слух чётко слышать смену трека
    const lfo = 0.65 + 0.35 * Math.sin(2 * Math.PI * preset.pulseHz * t);
    let val = 0;
    for (const f of preset.freqs) {
      val += Math.sin(2 * Math.PI * f * t);
    }
    val = (val / preset.freqs.length) * env * lfo * 0.45;
    samples[i] = Math.max(-32767, Math.min(32767, Math.floor(val * 32767)));
  }

  const blob = encodeWavMono16(samples, sampleRate);
  return {
    blob,
    title: preset.title,
    artist: preset.artist,
    album: 'Phase 0 Validation Set',
    fileName: `spike_track_0${index + 1}.wav`,
    mimeType: 'audio/wav',
    durationSec,
  };
}

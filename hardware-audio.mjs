import {
  EXPORT_AUDIO_BITRATE, EXPORT_FRAME_RATE, EXPORT_SAMPLE_RATE as SAMPLE_RATE,
} from './export-timeline.mjs?v=3';

const CHANNELS = 2;
const AAC_BITRATES = [EXPORT_AUDIO_BITRATE, 320_000, 256_000, 224_000, 192_000, 160_000, 128_000, 96_000];
const BATCH_SAMPLES = 4_096;
const HALF_PI = Math.PI / 2;

class ClipAudioReader {
  constructor(media, clip, slot, frameRate) {
    const samplesPerFrame = SAMPLE_RATE / frameRate;
    this.firstTimestamp = clip.firstTimestamp;
    this.start = slot.startFrame * samplesPerFrame;
    this.end = slot.endFrame * samplesPerFrame;
    this.fadeIn = slot.fadeIn * samplesPerFrame;
    this.fadeOut = slot.fadeOut * samplesPerFrame;
    this.fadeOutStart = this.end - this.start - this.fadeOut;
    this.iterator = new media.AudioSampleSink(clip.audioTrack).samples(
      this.firstTimestamp,
      this.firstTimestamp + slot.frames / frameRate,
    );
    this.left = new Float32Array(0);
    this.right = new Float32Array(0);
    this.sampleStart = 0;
    this.sampleEnd = 0;
    this.isStereo = false;
    this.done = false;
  }

  async read() {
    if (this.done) return false;
    const result = await this.iterator.next();
    if (result.done) {
      this.done = true;
      return false;
    }

    const sample = result.value;
    try {
      const channels = sample.numberOfChannels;
      if (sample.sampleRate !== SAMPLE_RATE || (channels !== 1 && channels !== CHANNELS) || !Number.isFinite(sample.timestamp)) {
        throw new Error('高速書き出しに対応していない音声形式です。');
      }
      const size = sample.numberOfFrames;
      this.sampleStart = Math.round((sample.timestamp - this.firstTimestamp) * SAMPLE_RATE);
      this.sampleEnd = this.sampleStart + size;
      if (this.left.length < size) this.left = new Float32Array(size);
      sample.copyTo(this.left.subarray(0, size), { format: 'f32-planar', planeIndex: 0 });
      this.isStereo = channels === CHANNELS;
      if (this.isStereo) {
        if (this.right.length < size) this.right = new Float32Array(size);
        sample.copyTo(this.right.subarray(0, size), { format: 'f32-planar', planeIndex: 1 });
      }
      return true;
    } finally {
      sample.close();
    }
  }

  async mix(left, right, batchStart, batchEnd) {
    let cursor = Math.max(0, batchStart - this.start);
    const limit = Math.min(batchEnd, this.end) - this.start;
    const outputOffset = this.start - batchStart;
    while (cursor < limit) {
      if (this.sampleEnd <= cursor) {
        if (!(await this.read())) return;
        continue;
      }
      if (this.sampleStart >= limit) return;

      const from = Math.max(cursor, this.sampleStart);
      const to = Math.min(limit, this.sampleEnd);
      const incomingRight = this.isStereo ? this.right : this.left;
      for (let index = from; index < to; index++) {
        let gain = 1;
        if (index < this.fadeIn) gain = Math.sin(HALF_PI * index / (this.fadeIn - 1));
        if (this.fadeOut && index >= this.fadeOutStart) {
          gain *= Math.cos(HALF_PI * (index - this.fadeOutStart) / (this.fadeOut - 1));
        }
        const inputIndex = index - this.sampleStart;
        const outputIndex = index + outputOffset;
        left[outputIndex] += this.left[inputIndex] * gain;
        right[outputIndex] += incomingRight[inputIndex] * gain;
      }
      cursor = to;
    }
  }

  async close() {
    if (!this.done) {
      this.done = true;
      await this.iterator.return();
    }
  }
}

async function nativeAacBitrate(media, clips) {
  for (const [index, { audioTrack, label = `素材 ${index + 1}/${clips.length}` }] of clips.entries()) {
    if (!audioTrack) continue;
    const [sampleRate, channels, decodable] = await Promise.all([
      audioTrack.getSampleRate(),
      audioTrack.getNumberOfChannels(),
      audioTrack.canDecode(),
    ]).catch((cause) => { throw new Error(`${label}の音声情報を確認できません。`, { cause }); });
    if (!decodable) throw new Error(`${label}の音声はブラウザーの音声デコーダーに対応していません。`);
    const unsupported = [];
    if (sampleRate !== SAMPLE_RATE) unsupported.push(`${sampleRate / 1000} kHz`);
    if (channels !== 1 && channels !== CHANNELS) unsupported.push(`${channels}チャンネル`);
    if (unsupported.length) {
      throw new Error(`${label}の音声（${unsupported.join('・')}）を変換します。`);
    }
  }

  for (const candidate of AAC_BITRATES) {
    if (await media.canEncodeAudio('aac', { numberOfChannels: CHANNELS, sampleRate: SAMPLE_RATE, bitrate: candidate })) {
      return candidate;
    }
  }
  throw new Error('このブラウザーのAACエンコーダーは書き出し設定に対応していません。');
}

export async function inspectHardwareAudio(media, clips) {
  if (!clips.some(({ audioTrack }) => audioTrack)) return {};
  try {
    return { bitrate: await nativeAacBitrate(media, clips) };
  } catch (nativeError) {
    return { nativeError, routeNote: `音声CPU（${nativeError.message.replace(/。$/, '')}）` };
  }
}

export async function prepareHardwareAudio(media, clips, cpuOptions) {
  const { bitrate, nativeError, routeNote } = await inspectHardwareAudio(media, clips);
  if (nativeError) {
    if (!cpuOptions) throw nativeError;
    const note = nativeError.message.replace(/。$/, '');
    const onProgress = (fraction, stage) => cpuOptions.onProgress(fraction, stage, routeNote);
    const routeError = (cause) => {
      const detail = cause?.routeReason || (cause?.name === 'QuotaExceededError' ? cause.message : note);
      const routeReason = `音声だけの互換変換に失敗しました（${detail.replace(/。$/, '')}）。`;
      return Object.assign(new Error(routeReason, { cause }), { routeReason });
    };
    onProgress(0, '音声を互換方式で準備中');
    try {
      const { prepareCpuAudio } = await import('./hybrid-audio.mjs');
      const audio = await prepareCpuAudio(media, { ...cpuOptions, clips, onProgress });
      return {
        ...audio,
        routeNote,
        async write() {
          try {
            await audio.write();
          } catch (cause) {
            throw routeError(cause);
          }
        },
      };
    } catch (cause) {
      throw routeError(cause);
    }
  }

  if (!bitrate) return null;
  const source = new media.AudioSampleSource({ codec: 'aac', bitrate });
  return {
    source,
    async write(timeline, frameRate = EXPORT_FRAME_RATE) {
      const samplesPerFrame = SAMPLE_RATE / frameRate;
      const total = timeline.totalFrames * samplesPerFrame;
      const active = new Set();
      let nextClip = 0;
      try {
        for (let start = 0; start < total; start += BATCH_SAMPLES) {
          const end = Math.min(start + BATCH_SAMPLES, total);
          const count = end - start;
          while (nextClip < clips.length && timeline.slots[nextClip].startFrame * samplesPerFrame < end) {
            const clip = clips[nextClip];
            const slot = timeline.slots[nextClip++];
            if (clip.audioTrack) active.add(new ClipAudioReader(media, clip, slot, frameRate));
          }

          const data = new Float32Array(count * CHANNELS);
          const left = data.subarray(0, count);
          const right = data.subarray(count);
          // Sample positions come from the same frame grid as video. A late or missing track leaves silence.
          for (const reader of active) {
            await reader.mix(left, right, start, end);
            if (reader.end <= end) {
              active.delete(reader);
              await reader.close();
            }
          }
          for (let index = 0; index < data.length; index++) {
            data[index] = Math.max(-1, Math.min(1, data[index]));
          }

          const audio = new media.AudioSample({
            data,
            format: 'f32-planar',
            numberOfChannels: CHANNELS,
            sampleRate: SAMPLE_RATE,
            timestamp: start / SAMPLE_RATE,
          });
          try {
            await source.add(audio);
          } finally {
            audio.close();
          }
        }
        source.close();
      } finally {
        await Promise.allSettled(Array.from(active, (reader) => reader.close()));
      }
    },
  };
}

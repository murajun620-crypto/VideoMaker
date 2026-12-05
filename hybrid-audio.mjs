import { createCpuExportStorage } from './cpu-export-storage.mjs?v=2';
import { EXPORT_AUDIO_BITRATE, EXPORT_SAMPLE_RATE } from './export-timeline.mjs?v=5';

const CORE_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js';
const PCM_NAME = 'timeline.pcm';
const AAC_NAME = 'timeline.m4a';
const OUTPUT_PATH = '/audio-output';
const CHANNELS = 2;
const PCM_BYTES_PER_SAMPLE = CHANNELS * 2;
const MAX_MEMORY_PCM_BYTES = 64 * 1024 * 1024;

function audioRouteError(routeReason, cause) {
  return Object.assign(new Error(routeReason, { cause }), { routeReason });
}

function partCommand(slot, clipIndex, clips, samplesPerFrame) {
  const inputs = [];
  const filters = [];
  let inputCount = 0;
  const addTrack = (index, from, to, label) => {
    const { audioTrack, firstTimestamp } = clips[index];
    let source = `anullsrc=r=${EXPORT_SAMPLE_RATE}:cl=stereo`;
    if (audioTrack) {
      const inputIndex = inputCount++;
      inputs.push('-vn', '-sn', '-dn', '-i', `/clips/clip-${index}`);
      source = `[${inputIndex}:i:${audioTrack.id}]asetpts=PTS-(${firstTimestamp.toFixed(6)})/TB,`
        + `aresample=${EXPORT_SAMPLE_RATE}:async=1:first_pts=0,apad`;
    }
    filters.push(`${source},aformat=sample_fmts=fltp:sample_rates=${EXPORT_SAMPLE_RATE}:channel_layouts=stereo,`
      + `atrim=start_sample=${from * samplesPerFrame}:end_sample=${to * samplesPerFrame},asetpts=N/SR/TB[${label}]`);
  };

  addTrack(clipIndex, slot.fadeIn, slot.frames, 'body');
  let mappedLabel = 'body';
  if (slot.fadeOut) {
    addTrack(clipIndex + 1, 0, slot.fadeOut, 'incoming');
    filters.push(`[body][incoming]acrossfade=ns=${slot.fadeOut * samplesPerFrame}:c1=qsin:c2=qsin[mixed]`);
    mappedLabel = 'mixed';
  }
  return [
    '-copyts', ...inputs, '-filter_complex', filters.join(';'), '-map', `[${mappedLabel}]`,
    '-map_metadata', '-1', '-c:a', 'pcm_s16le', '-f', 's16le', OUTPUT_PATH,
  ];
}

// Redirect FFmpeg's seekable output file away from the Wasm heap. A PCM part
// may replace its own range, but it cannot truncate earlier parts of the mix.
function withOutput(fs, output, offset, run) {
  const node = fs.create(OUTPUT_PATH);
  const setattr = node.node_ops.setattr;
  let size = 0;
  node.node_ops = {
    ...node.node_ops,
    setattr(file, { size: length, ...attributes }) {
      if (length !== undefined) {
        output.truncate(offset + length);
        size = length;
        file.usedBytes = size;
      }
      setattr(file, attributes);
    },
  };
  node.stream_ops = {
    llseek: node.stream_ops.llseek,
    read(_stream, buffer, start, length, position) {
      const count = Math.min(length, size - position);
      return count > 0 ? output.read(offset + position, buffer.subarray(start, start + count)) : 0;
    },
    write(stream, buffer, start, length, position) {
      output.write(offset + position, buffer.subarray(start, start + length));
      size = Math.max(size, position + length);
      stream.node.usedBytes = size;
      return length;
    },
  };
  try {
    run();
    return size;
  } finally {
    fs.unlink(OUTPUT_PATH);
  }
}

async function encodeTimelineAudio(storage, { files, clips, timeline, frameRate, onProgress }) {
  const samplesPerFrame = EXPORT_SAMPLE_RATE / frameRate;
  const totalSamples = timeline.totalFrames * samplesPerFrame;
  if (!storage.diskBacked && totalSamples * PCM_BYTES_PER_SAMPLE > MAX_MEMORY_PCM_BYTES) {
    throw audioRouteError('長尺音声の互換変換に必要な一時保存領域を使用できません。');
  }

  let engine;
  try {
    const { default: createEngine } = await import(CORE_URL);
    const wasmURL = new URL('ffmpeg-core.wasm', CORE_URL).href;
    engine = await createEngine({ locateFile: () => wasmURL });
  } catch (cause) {
    throw audioRouteError('音声の互換変換エンジンを読み込めませんでした。', cause);
  }
  const fs = engine.FS;
  const logs = [];
  engine.setLogger(({ message }) => {
    if (logs.length >= 10) logs.shift();
    logs.push(message);
  });
  const run = (args, failure) => {
    logs.length = 0;
    engine.reset();
    engine.exec('-hide_banner', '-loglevel', 'error', ...args);
    if (engine.ret !== 0) throw audioRouteError(failure, logs.join('\n'));
  };

  fs.mkdir('/clips');
  fs.mount(fs.filesystems.WORKERFS, { blobs: files.map((file, index) => ({ name: `clip-${index}`, data: file })) }, '/clips');
  const pcm = await storage.createFile(PCM_NAME);
  let offset = 0;
  for (const [index, slot] of timeline.slots.entries()) {
    const label = clips[index].label ?? `素材 ${index + 1}/${clips.length}`;
    onProgress(0.1 + 0.7 * index / clips.length, `音声を互換方式で準備中 (${index + 1}/${clips.length})`);
    const expectedBytes = (slot.frames - slot.fadeIn) * samplesPerFrame * PCM_BYTES_PER_SAMPLE;
    const written = withOutput(fs, pcm, offset, () => run(
      partCommand(slot, index, clips, samplesPerFrame), `${label}付近の音声を読み込めませんでした。`,
    ));
    if (written !== expectedBytes) throw audioRouteError(`${label}付近の音声を映像の長さに合わせられませんでした。`);
    offset += written;
  }
  fs.unmount('/clips');
  const pcmFile = await pcm.finish();
  if (pcmFile.size !== totalSamples * PCM_BYTES_PER_SAMPLE) throw audioRouteError('音声のサンプル数が一致しません。');

  onProgress(0.9, 'AAC音声を書き出し中');
  fs.mkdir('/audio');
  fs.mount(fs.filesystems.WORKERFS, { blobs: [{ name: PCM_NAME, data: pcmFile }] }, '/audio');
  const aac = await storage.createFile(AAC_NAME);
  withOutput(fs, aac, 0, () => run([
    '-f', 's16le', '-ar', String(EXPORT_SAMPLE_RATE), '-ac', String(CHANNELS), '-i', `/audio/${PCM_NAME}`,
    '-map', '0:a:0', '-c:a', 'aac', '-b:a', String(EXPORT_AUDIO_BITRATE), '-movie_timescale', String(EXPORT_SAMPLE_RATE),
    '-f', 'mp4', OUTPUT_PATH,
  ], 'AAC音声のエンコードに失敗しました。'));
  fs.unmount('/audio');
  await storage.removeFile(PCM_NAME);
  return aac.finish();
}

export async function prepareCpuAudio(media, options) {
  const storage = await createCpuExportStorage(options.exportId, 'audio');
  let input;
  const dispose = async () => {
    try {
      input?.dispose();
    } finally {
      await storage.dispose();
    }
  };
  try {
    const audioFile = await encodeTimelineAudio(storage, options);
    input = new media.Input({ formats: [media.MP4], source: new media.BlobSource(audioFile) });
    const track = await input.getPrimaryAudioTrack();
    const decoderConfig = await track?.getDecoderConfig();
    if (decoderConfig?.codec !== 'mp4a.40.2') throw audioRouteError('変換したAAC音声を読み込めませんでした。');
    const sink = new media.EncodedPacketSink(track);
    const source = new media.EncodedAudioPacketSource('aac');
    return {
      source,
      dispose,
      async write() {
        let first = true;
        // The negative AAC priming packet is retained so the MP4 can trim it
        // with an edit list and present the first real sample at time zero.
        for await (const packet of sink.packets()) {
          await source.add(packet, first ? { decoderConfig } : undefined);
          first = false;
        }
        if (first) throw audioRouteError('変換したAAC音声が空です。');
        source.close();
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

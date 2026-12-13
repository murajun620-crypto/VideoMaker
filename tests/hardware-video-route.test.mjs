import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { renderHardwareVideo } from '../hardware-export.mjs';

const fakeMediaUrl = `data:text/javascript,${encodeURIComponent(`
  export const { Input, BlobSource, Output, Mp4OutputFormat, StreamTarget, NullTarget,
    AudioSampleSink, AudioSampleSource, CanvasSource, VideoSampleSink, canEncodeAudio, canEncodeVideo } = globalThis.testHardwareMedia;
`)}`;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('https://cdn.jsdelivr.net/npm/mediabunny@')) {
      return nextResolve(fakeMediaUrl, context);
    }
    return nextResolve(specifier, context);
  },
});
after(() => hook.deregister());

let events;
let canEncode = true;
let encodedPacketBytes = 100;
globalThis.VideoDecoder = class {
  static async isConfigSupported({ file, hardwareAcceleration: preference }) {
    events.push({ check: file.name, preference });
    if (file.rejectHardwareCheck && preference === 'prefer-hardware') throw new Error('Out of resources');
    return { supported: !file.blocked && (preference === 'prefer-software' || !file.softwareOnly) };
  }
};
globalThis.VideoEncoder = class {};
globalThis.OffscreenCanvas = class {
  constructor(width, height) { Object.assign(this, { width, height }); }
  getContext() { return { canvas: this, fillRect() {}, drawImage() {} }; }
};
globalThis.testHardwareMedia = {
  Input: class {
    constructor({ source }) { this.file = source.file; }
    getPrimaryVideoTrack() {
      const { file } = this;
      return {
        file,
        getCodec: () => file.codec ?? 'avc',
        getFirstTimestamp: () => file.start ?? 0,
        computeDuration: () => (file.start ?? 0) + (file.duration ?? 0.1),
        hasHighDynamicRange: () => false,
        getColorSpace: () => ({ transfer: file.transfer ?? 'bt709' }),
        getDecoderConfig: () => ({ file }),
      };
    }
    getPrimaryAudioTrack() {
      const { audioFailure, audioSampleRate } = this.file;
      return audioFailure || audioSampleRate ? {
        audioFailure, getSampleRate: async () => audioSampleRate ?? 48000, getNumberOfChannels: async () => 2, canDecode: async () => true,
      } : null;
    }
    dispose() { events.push({ disposed: this.file.name }); }
  },
  BlobSource: class { constructor(file) { this.file = file; } },
  Output: class {
    constructor({ target }) { this.target = target; }
    addVideoTrack() {}
    addAudioTrack() {}
    async start() {}
    async finalize() {
      if (!this.target.stream) return;
      const writer = this.target.stream.getWriter();
      await writer.write({ position: 0, data: Uint8Array.of(1) });
      await writer.close();
    }
    async cancel() { events.push({ canceled: true }); }
  },
  Mp4OutputFormat: class {},
  NullTarget: class {},
  StreamTarget: class { constructor(stream) { this.stream = stream; } },
  CanvasSource: class {
    constructor(_canvas, config) {
      events.push({ encoder: config.hardwareAcceleration, bitrate: config.bitrate, bitrateMode: config.bitrateMode });
      this.config = config;
    }
    async add(timestamp) {
      events.push({ encoded: timestamp });
      const byteLength = typeof encodedPacketBytes === 'function' ? encodedPacketBytes(this.config) : encodedPacketBytes;
      this.config.onEncodedPacket({ timestamp, byteLength });
    }
    close() {}
  },
  VideoSampleSink: class {
    constructor({ file }, { hardwareAcceleration: preference }) { Object.assign(this, { file, preference }); }
    async *samplesAtTimestamps(times) {
      const { file, preference } = this;
      try {
        for (const [index, timestamp] of Array.from(times).entries()) {
          if (file.failHardware && preference === 'prefer-hardware' && index === 1) throw new Error('Decoder failed');
          yield {
            drawWithFit() { events.push({ read: file.name, preference, timestamp }); },
            close() {},
          };
        }
      } finally {
        events.push({ readerClosed: file.name });
      }
    }
  },
  AudioSampleSink: class {
    constructor({ audioFailure }) { this.audioFailure = audioFailure; }
    async *samples() {
      await this.audioFailure;
      throw new Error('Audio failed during video preparation.');
    }
  },
  AudioSampleSource: class {},
  canEncodeAudio: () => true,
  canEncodeVideo: () => canEncode,
};

async function run(files, options) {
  events = [];
  let videoInfo;
  const blob = await renderHardwareVideo({
    files, width: 1280, height: 720, frameRate: 30, transitionDuration: 0,
    onVideoInfo: (info) => { videoInfo = info; },
    ...options,
  });
  assert.ok(blob.size);
  assert.equal(videoInfo.method, 'hardware');
  assert.ok(events.some(({ encoder }) => encoder === 'prefer-hardware'));
  return videoInfo;
}

test('uses software decoding only for the clip that needs it', async () => {
  const info = await run([{ name: 'gpu.mov' }, { name: 'software.mov', softwareOnly: true, rejectHardwareCheck: true }]);
  assert.deepEqual(events.filter(({ check }) => check), [
    { check: 'gpu.mov', preference: 'prefer-hardware' },
    { check: 'software.mov', preference: 'prefer-hardware' },
    { check: 'software.mov', preference: 'prefer-software' },
  ]);
  assert.ok(events.some(({ read, preference }) => read === 'gpu.mov' && preference === 'prefer-hardware'));
  assert.ok(events.some(({ read, preference }) => read === 'software.mov' && preference === 'prefer-software'));
  assert.match(info.routeNote, /ソフトウェアデコード 1本.*素材 2\/2（software.mov）/);
});

test('resumes a failed GPU clip at the current frame using software decoding', async () => {
  const notes = [];
  const info = await run([{ name: 'runtime.mov', failHardware: true }], {
    onProgress: (_fraction, _stage, note) => { if (note) notes.push(note); },
  });
  const decoded = events.filter(({ read }) => read);
  assert.deepEqual(decoded.map(({ preference }) => preference), ['prefer-hardware', 'prefer-software', 'prefer-software']);
  assert.deepEqual(decoded.map(({ timestamp }) => timestamp), [0.5 / 30, 1.5 / 30, 2.5 / 30]);
  assert.match(info.routeNote, /runtime.mov/);
  assert.ok(notes.includes(info.routeNote));
});

test('prepares only clips requiring conversion and resets just the prepared video timestamps', async () => {
  const inputs = [{ name: 'sdr.mov', start: 1 }, { name: 'hdr.mov', start: 4, transfer: 'hlg' }, { name: 'blocked.mov', blocked: true }];
  const prepared = [];
  const notes = [];
  const info = await run(inputs, {
    prepareVideoClip: async ({ file, index, hdr, frames, reason, last }) => {
      assert.equal(file, inputs[index]);
      prepared.push({ index, hdr, frames, reason, last });
      return { name: `prepared-${index}.mp4` };
    },
    onProgress: (_fraction, _stage, note) => { if (note) notes.push(note); },
  });
  assert.deepEqual(prepared.map(({ index, hdr, frames, last }) => ({ index, hdr, frames, last })), [
    { index: 1, hdr: true, frames: 3, last: false }, { index: 2, hdr: false, frames: 3, last: true },
  ]);
  assert.match(prepared[0].reason, /素材 2\/3（hdr.mov）のHDR映像/);
  assert.match(prepared[1].reason, /素材 3\/3（blocked.mov）.*ソフトウェア/);
  assert.equal(events.find(({ read }) => read === 'sdr.mov').timestamp, 1 + 0.5 / 30);
  assert.equal(events.find(({ read }) => read === 'prepared-1.mp4').timestamp, 0.5 / 30);
  assert.match(info.routeNote, /映像CPU前処理 2本.*hdr.mov.*blocked.mov/);
  assert.ok(notes.includes(info.routeNote));
});

test('prepares intermediates as needed and retains at most the two sources in a dissolve', async () => {
  const files = [{ name: 'sdr.mov' }, ...[1, 2, 3].map((index) => ({ name: `hdr-${index}.mov`, transfer: 'hlg' }))];
  for (const overlap of [0, 1]) {
    const intermediateFiles = new Set();
    const progress = [];
    let maximumResident = 0;
    await run(files, {
      transitionDuration: overlap / 30,
      async prepareVideoClip({ index, onProgress }) {
        events.push({ preparing: index });
        intermediateFiles.add(index);
        maximumResident = Math.max(maximumResident, intermediateFiles.size);
        onProgress(0.5, 'Halfway through preparation');
        return { name: `prepared-${index}.mp4` };
      },
      async releaseVideoClip(index) {
        events.push({ released: index });
        assert.ok(intermediateFiles.delete(index));
      },
      onProgress: (fraction) => progress.push(fraction),
    });
    assert.equal(maximumResident, overlap + 1);
    assert.equal(intermediateFiles.size, 0);
    const firstEncodedFrame = events.findIndex(({ encoded }) => encoded === 0);
    const firstPreparation = events.findIndex(({ preparing }) => preparing === 1);
    assert.ok(firstEncodedFrame >= 0 && firstPreparation > firstEncodedFrame);
    for (const index of [1, 2, 3]) {
      const name = `prepared-${index}.mp4`;
      const close = events.findIndex(({ readerClosed }) => readerClosed === name);
      const dispose = events.findIndex(({ disposed }) => disposed === name);
      const release = events.findIndex(({ released }) => released === index);
      assert.ok(close >= 0 && close < dispose && dispose < release);
    }
    assert.ok(progress.every((value, index) => !index || value >= progress[index - 1] - Number.EPSILON));
  }
});

test('releases the active intermediate and the failing intermediate after a failed handoff', async () => {
  const files = [{ name: 'first.mov', transfer: 'hlg' }, { name: 'bad.mov', blocked: true }, { name: 'sdr.mov' }];
  await assert.rejects(run(files, {
    transitionDuration: 1 / 30,
    async prepareVideoClip({ index }) {
      return { name: `prepared-${index}.mp4`, codec: index ? 'vp9' : 'avc' };
    },
    async releaseVideoClip(index) { events.push({ released: index }); },
  }), (error) => /素材 2\/3（bad.mov）.*準備できませんでした/.test(error.routeReason));
  assert.deepEqual(events.flatMap(({ released }) => released === undefined ? [] : [released]).sort(), [0, 1]);
  assert.ok(events.some(({ readerClosed }) => readerClosed === 'prepared-0.mp4'));
  assert.ok(events.some(({ disposed }) => disposed === 'prepared-1.mp4'));
});

test('waits for in-flight video preparation to release its file when audio fails', { timeout: 2000 }, async () => {
  const audioFailure = Promise.withResolvers();
  const preparationStarted = Promise.withResolvers();
  const preparedFile = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const files = [{ name: 'first.mov', audioFailure: audioFailure.promise }, { name: 'hdr.mov', transfer: 'hlg' }];
  const failure = assert.rejects(run(files, {
    async prepareVideoClip({ signal }) {
      signal.addEventListener('abort', aborted.resolve, { once: true });
      preparationStarted.resolve();
      return await preparedFile.promise;
    },
    async releaseVideoClip(index) { events.push({ released: index }); },
  }), (error) => error.cause?.message === 'Audio failed during video preparation.');

  await preparationStarted.promise;
  audioFailure.resolve();
  await aborted.promise;
  assert.ok(!events.some(({ disposed }) => disposed === 'first.mov'));
  preparedFile.resolve({ name: 'prepared-unused.mp4' });
  await failure;
  assert.ok(events.some(({ released }) => released === 1));
  assert.ok(events.some(({ canceled }) => canceled));
  assert.ok(!events.some(({ check }) => check === 'prepared-unused.mp4'));
});

test('only the balanced profile prepares every clip for GPU encoding when all clips need CPU conversion', async () => {
  const files = [{ name: 'first-hdr.mov', transfer: 'pq' }, { name: 'second-hdr.mov', transfer: 'hlg' }];
  for (const qualityProfile of ['high', 'youtube']) {
    await assert.rejects(run(files, {
      qualityProfile,
      prepareVideoClip() { assert.fail('This quality profile uses the compatible route directly.'); },
    }), (error) => /全2本.*素材 1\/2（first-hdr.mov）のHDR映像/.test(error.routeReason));
  }

  const info = await run(files, {
    qualityProfile: 'gpu-balanced',
    transitionDuration: 1 / 30,
    async prepareVideoClip({ index, hdr, last }) {
      assert.ok(hdr);
      assert.equal(last, index === 1);
      events.push({ preparing: index });
      return { name: `all-hdr-prepared-${index}.mp4` };
    },
    async releaseVideoClip(index) { events.push({ released: index }); },
  });
  const lifecycle = events.filter(({ preparing, released }) => preparing !== undefined || released !== undefined);
  assert.deepEqual(lifecycle, [{ preparing: 0 }, { preparing: 1 }, { released: 0 }, { released: 1 }]);
  assert.match(info.routeNote, /映像CPU前処理 2本.*first-hdr.mov.*second-hdr.mov/);
});

test('distinguishes hardware encoder unavailability from a fixed bitrate failure', async () => {
  canEncode = false;
  try {
    await assert.rejects(run([{ name: 'a.mov' }], { width: 1920, height: 1080 }), (error) =>
      /書き出し設定.*H\.264/.test(error.routeReason));
  } finally {
    canEncode = true;
  }
  await assert.rejects(run([{ name: 'a.mov' }], { width: 1920, height: 1080 }), (error) =>
    error.code === 'GPU_FIXED_BITRATE_UNAVAILABLE' && /16 Mbps/.test(error.routeReason));
});

test('inspects mixed inputs with a four-frame VBR test when all clips are short and skips conversion', async () => {
  events = [];
  const info = await renderHardwareVideo({
    files: [
      { name: 'audio-44100.mov', audioSampleRate: 44100 },
      { name: 'software.mov', softwareOnly: true },
      { name: 'hdr.mov', transfer: 'hlg' },
    ],
    width: 1920, height: 1080, frameRate: 60, qualityProfile: 'youtube', transitionDuration: 0.2, inspectOnly: true,
    prepareVideoClip() { assert.fail('Inspecting should not convert input clips.'); },
    onVideoInfo() { assert.fail('Inspecting should not report a completed video.'); },
  });
  assert.equal(info.method, 'hardware');
  assert.equal(info.frameRate, 60);
  assert.match(info.summary, /見込み.*1080p・60 fps.*H\.264出力を確認（4フレーム）/);
  assert.match(info.summary, /素材2本の先頭フレーム/);
  assert.match(info.summary, /映像CPU前処理 1本.*hdr\.mov.*映像ソフトウェアデコード 1本.*software\.mov.*音声CPU.*audio-44100\.mov.*44\.1 kHz/);
  assert.equal(events.filter(({ encoded }) => encoded !== undefined).length, 4);
  assert.deepEqual(events.flatMap(({ readerClosed }) => readerClosed ?? []), ['audio-44100.mov', 'software.mov']);
  assert.equal(events.filter(({ disposed }) => disposed).length, 3);
});

const fullHd60 = { width: 1920, height: 1080, frameRate: 60, qualityProfile: 'gpu-balanced' };

test('1080p60 checks real frames from the middle of the same clip for inspection and export', async () => {
  const files = [{ name: 'short.mov', duration: 2 }, { name: 'match.mov', duration: 6, start: 1 }];
  events = [];
  encodedPacketBytes = 50_000;
  try {
    const result = await renderHardwareVideo({ files, ...fullHd60, inspectOnly: true });
    assert.match(result.summary, /固定24 Mbps.*実素材試験.*match\.mov.*3秒.*実測24\.00 Mbps/);
    assert.equal(events.filter(({ encoded }) => encoded !== undefined).length, 480);
    const sample = events.filter(({ read }) => read);
    assert.equal(sample[0].read, 'match.mov');
    assert.equal(sample[0].timestamp, 1 + 60.5 / 60);
    const info = await run(files, fullHd60);
    assert.equal(info.videoBitrate, 24_000_000);
    assert.deepEqual(events.filter(({ read }) => read).slice(0, 240), sample);
    assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate, bitrateMode }) => [bitrate, bitrateMode]),
      [[24_000_000, 'constant'], [24_000_000, 'constant'], [24_000_000, 'constant']]);
  } finally {
    encodedPacketBytes = 100;
  }
});

test('1080p60 high rejects a 6 Mbps GPU before rendering the match, and balanced tries a lower fixed rate', async () => {
  const files = [{ name: 'match.mov', duration: 5 }];
  encodedPacketBytes = ({ bitrate }) => bitrate === 20_000_000 ? 41_667 : 12_610;
  try {
    await assert.rejects(run(files, { ...fullHd60, qualityProfile: 'high' }), (error) =>
      error.code === 'GPU_FIXED_BITRATE_UNAVAILABLE' && /24 Mbps.*6\.05 Mbps/.test(error.routeReason));
    assert.equal(events.filter(({ encoded }) => encoded !== undefined).length, 240);
    const info = await run(files, fullHd60);
    assert.match(info.routeNote, /GPUの固定20 Mbps設定/);
    assert.equal(info.videoBitrate, 20_000_160);
  } finally {
    encodedPacketBytes = 100;
  }
});

test('1080p60 high checks low-motion output even when real frames meet the target', async () => {
  let packets = 0;
  encodedPacketBytes = () => ++packets <= 240 ? 50_000 : 12_610;
  try {
    await assert.rejects(run([{ name: 'match.mov', duration: 5 }], { ...fullHd60, qualityProfile: 'high' }),
      (error) => error.code === 'GPU_FIXED_BITRATE_UNAVAILABLE' && /6\.05 Mbps/.test(error.routeReason));
    assert.equal(packets, 480);
    assert.equal(events.filter(({ read }) => read).length, 240);
  } finally {
    encodedPacketBytes = 100;
  }
});

test('1080p60 adaptive measures boosted VBR on the same clip and selects it only when it helps', async () => {
  try {
    for (const boostedBytes of [12_610, 40_000]) {
      encodedPacketBytes = ({ bitrate }) => bitrate === 40_000_000 ? boostedBytes : 12_610;
      const info = await run([{ name: 'match.mov', duration: 5 }], fullHd60);
      const improved = boostedBytes === 40_000;
      assert.equal(info.videoBitrate, boostedBytes * 8 * 60);
      assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate, bitrateMode }) => [bitrate, bitrateMode]), [
        [24_000_000, 'constant'], [20_000_000, 'constant'], [16_000_000, 'constant'],
        [24_000_000, 'variable'], [40_000_000, 'variable'], [improved ? 40_000_000 : 24_000_000, 'variable'],
      ]);
      assert.equal(info.routeNote.includes('実測値が低め'), !improved);
    }
  } finally {
    encodedPacketBytes = 100;
  }
});

test('reports the measured fixed bitrate and packet count in a preflight', async () => {
  events = [];
  encodedPacketBytes = 66_667;
  try {
    const result = await renderHardwareVideo({
      files: [{ name: 'sdr.mov' }], width: 1920, height: 1080, frameRate: 30, inspectOnly: true,
    });
    assert.match(result.summary, /16 Mbps事前試験に合格.*16\.00 Mbps（3秒・90パケット）/);
    assert.equal(events.filter(({ encoded }) => encoded !== undefined).length, 120);
  } finally {
    encodedPacketBytes = 100;
  }
});

test('keeps high quality fixed at 16 Mbps and reports alternate rates only in the inspection', async () => {
  encodedPacketBytes = ({ bitrate }) => bitrate === 12_000_000 ? 50_000 : 100;
  try {
    events = [];
    const options = { files: [{ name: 'sdr.mov' }], width: 1920, height: 1080, frameRate: 30, qualityProfile: 'high' };
    await assert.rejects(renderHardwareVideo(options), (error) => error.code === 'GPU_FIXED_BITRATE_UNAVAILABLE');
    assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate }) => bitrate), [16_000_000]);

    events = [];
    await assert.rejects(renderHardwareVideo({ ...options, inspectOnly: true }), (error) =>
      /固定16 Mbpsは基準外.*固定12 Mbpsに合格.*「GPU向け自動」.*GPUの固定12 Mbps設定/.test(error.routeReason));
    assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate, bitrateMode }) => [bitrate, bitrateMode]), [
      [16_000_000, 'constant'], [12_000_000, 'constant'],
    ]);
  } finally {
    encodedPacketBytes = 100;
  }
});

test('reports variable 16 Mbps target and representative source measurement after all fixed rates fail', async () => {
  events = [];
  await assert.rejects(renderHardwareVideo({
    files: [{ name: 'short.mov', duration: 1 }, { name: 'representative.mov', duration: 6 }],
    width: 1920, height: 1080, frameRate: 30, qualityProfile: 'high', inspectOnly: true,
  }), (error) => /可変16 Mbps目標の実素材試験.*representative\.mov.*3秒.*実測.*全編の平均.*「GPU向け自動」/.test(error.routeReason));
  assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate, bitrateMode }) => [bitrate, bitrateMode]), [
    [16_000_000, 'constant'], [12_000_000, 'constant'], [10_000_000, 'constant'], [8_000_000, 'constant'],
    [16_000_000, 'variable'],
  ]);
  assert.deepEqual(events.flatMap(({ readerClosed }) => readerClosed ?? []), ['representative.mov']);
});

test('GPU balancing exports using the first qualifying fixed rate', async () => {
  encodedPacketBytes = ({ bitrate }) => bitrate === 12_000_000 ? 50_000 : 100;
  try {
    const info = await run([{ name: 'sdr.mov' }], { width: 1920, height: 1080, qualityProfile: 'gpu-balanced' });
    assert.match(info.routeNote, /GPUの固定12 Mbps設定/);
    assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate, bitrateMode }) => [bitrate, bitrateMode]), [
      [16_000_000, 'constant'], [12_000_000, 'constant'], [12_000_000, 'constant'],
    ]);
  } finally {
    encodedPacketBytes = 100;
  }
});

test('GPU balancing encodes at variable 16 Mbps target if fixed-rate trials fail', async () => {
  encodedPacketBytes = ({ bitrate, bitrateMode }) => {
    if (bitrate === 16_000_000 && bitrateMode === 'constant') throw new Error('Driver cannot run this fixed configuration');
    return 100;
  };
  try {
    const info = await run([{ name: 'sdr.mov' }], { width: 1920, height: 1080, qualityProfile: 'gpu-balanced' });
    assert.match(info.routeNote, /GPUの可変16 Mbps目標/);
    assert.deepEqual(events.filter(({ encoder }) => encoder).map(({ bitrate, bitrateMode }) => [bitrate, bitrateMode]), [
      [16_000_000, 'constant'], [12_000_000, 'constant'], [10_000_000, 'constant'], [8_000_000, 'constant'],
      [16_000_000, 'variable'], [16_000_000, 'variable'],
    ]);
  } finally {
    encodedPacketBytes = 100;
  }
});

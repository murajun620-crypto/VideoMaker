import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { renderHardwareVideo } from '../hardware-export.mjs';

const fakeMediaUrl = `data:text/javascript,${encodeURIComponent(`
  export const { Input, BlobSource, Output, Mp4OutputFormat, StreamTarget, NullTarget,
    CanvasSource, VideoSampleSink, canEncodeVideo } = globalThis.testHardwareMedia;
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
        getCodec: () => 'avc',
        getFirstTimestamp: () => file.start ?? 0,
        computeDuration: () => (file.start ?? 0) + 0.1,
        hasHighDynamicRange: () => false,
        getColorSpace: () => ({ transfer: file.transfer ?? 'bt709' }),
        getDecoderConfig: () => ({ file }),
      };
    }
    getPrimaryAudioTrack() { return null; }
    dispose() {}
  },
  BlobSource: class { constructor(file) { this.file = file; } },
  Output: class {
    constructor({ target }) { this.target = target; }
    addVideoTrack() {}
    async start() {}
    async finalize() {
      if (!this.target.stream) return;
      const writer = this.target.stream.getWriter();
      await writer.write({ position: 0, data: Uint8Array.of(1) });
      await writer.close();
    }
    async cancel() {}
  },
  Mp4OutputFormat: class {},
  NullTarget: class {},
  StreamTarget: class { constructor(stream) { this.stream = stream; } },
  CanvasSource: class {
    constructor(_canvas, config) {
      events.push({ encoder: config.hardwareAcceleration });
      this.config = config;
    }
    async add(timestamp) { this.config.onEncodedPacket({ timestamp, byteLength: 100 }); }
    close() {}
  },
  VideoSampleSink: class {
    constructor({ file }, { hardwareAcceleration: preference }) { Object.assign(this, { file, preference }); }
    async *samplesAtTimestamps(times) {
      for (const [index, timestamp] of Array.from(times).entries()) {
        const { file, preference } = this;
        if (file.failHardware && preference === 'prefer-hardware' && index === 1) throw new Error('Decoder failed');
        yield {
          drawWithFit() { events.push({ read: file.name, preference, timestamp }); },
          close() {},
        };
      }
    }
  },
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

test('keeps all-HDR exports on the compatible route and distinguishes encoder and bitrate failures', async () => {
  await assert.rejects(run([{ name: 'only-hdr.mov', transfer: 'pq' }], {
    prepareVideoClip() { assert.fail('All-HDR exports use the compatible route directly.'); },
  }), (error) => /全1本.*素材 1\/1（only-hdr.mov）のHDR映像/.test(error.routeReason));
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

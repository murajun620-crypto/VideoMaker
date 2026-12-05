import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseExportFrameRate, getVideoBitrate, planExportTimeline, validateExportFrameRate,
} from '../export-timeline.mjs';
import { prepareHardwareAudio } from '../hardware-audio.mjs';
import { exportVideo } from '../media-export.mjs';

test('auto output preserves the higher motion rate across selected clips', () => {
  assert.equal(chooseExportFrameRate([undefined, NaN]), 30);
  assert.equal(chooseExportFrameRate([23.976, 25, 29.97]), 30);
  assert.equal(chooseExportFrameRate([30, 48]), 60);
  assert.equal(chooseExportFrameRate([30, 59.94]), 60);
  assert.equal(chooseExportFrameRate([120]), 60);
});

test('output frame rate accepts auto and numeric 30 or 60 only', async () => {
  for (const rate of ['auto', 30, 60]) assert.doesNotThrow(() => validateExportFrameRate(rate));
  for (const rate of ['60', 48, Infinity, null]) assert.throws(() => validateExportFrameRate(rate));
  await assert.rejects(exportVideo({ clips: [{}], frameRate: 48 }), /フレームレート/);
});

test('bitrate targets and transition duration follow the output profile', () => {
  for (const [height, standardRate, highRate] of [
    [480, 2_500_000, 4_000_000], [720, 5_000_000, 7_500_000], [1080, 8_000_000, 12_000_000],
  ]) {
    assert.equal(getVideoBitrate(height, 30), standardRate);
    assert.equal(getVideoBitrate(height, 60), highRate);
  }
  for (const frameRate of [30, 60]) {
    const timeline = planExportTimeline([frameRate, frameRate * 2], 0.2, frameRate);
    assert.equal(timeline.overlaps[0] / frameRate, 0.2);
    assert.equal(timeline.totalFrames / frameRate, 2.8);
  }
});

test('hardware AAC starts at 384 kbps and keeps the highest supported stereo setting', async () => {
  const attemptedRates = [];
  const media = {
    canEncodeAudio(codec, { sampleRate, numberOfChannels, bitrate }) {
      assert.equal(codec, 'aac');
      assert.equal(sampleRate, 48_000);
      assert.equal(numberOfChannels, 2);
      attemptedRates.push(bitrate);
      return bitrate <= 256_000;
    },
    AudioSampleSource: class {
      constructor(options) { this.options = options; }
    },
  };
  const audioTrack = { getSampleRate: () => 48_000, getNumberOfChannels: () => 1, canDecode: () => true };
  const audio = await prepareHardwareAudio(media, [{ audioTrack }]);
  assert.deepEqual(attemptedRates, [384_000, 320_000, 256_000]);
  assert.deepEqual(audio.source.options, { codec: 'aac', bitrate: 256_000 });
});

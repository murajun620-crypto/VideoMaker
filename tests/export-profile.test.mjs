import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseExportFrameRate, getVideoBitrate, gpuFixedBitrates, planExportTimeline, usesFixedVideoBitrate, validateExportFrameRate, validateQualityProfile,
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

test('high quality defaults to double the YouTube bitrate targets', () => {
  for (const [height, standardRate, highRate] of [
    [480, 2_500_000, 4_000_000], [720, 5_000_000, 7_500_000], [1080, 8_000_000, 12_000_000],
  ]) {
    assert.equal(getVideoBitrate(height, 30, 'youtube'), standardRate);
    assert.equal(getVideoBitrate(height, 60, 'youtube'), highRate);
    assert.equal(getVideoBitrate(height, 30, 'high'), standardRate * 2);
    assert.equal(getVideoBitrate(height, 60), highRate * 2);
  }
});

test('accepts the supported export quality profiles', async () => {
  for (const profile of ['high', 'gpu-balanced', 'youtube']) assert.doesNotThrow(() => validateQualityProfile(profile));
  for (const profile of ['auto', '', 1, null]) assert.throws(() => validateQualityProfile(profile));
  await assert.rejects(exportVideo({ clips: [{}], qualityProfile: 'other' }), /画質/);
});

test('1080p starts at fixed 16/24 Mbps in high and GPU-adaptive quality', () => {
  for (const height of [480, 720, 1080]) {
    for (const fps of [30, 60]) {
      assert.equal(usesFixedVideoBitrate(height, fps, 'high'), height === 1080);
      assert.equal(usesFixedVideoBitrate(height, fps, 'gpu-balanced'), height === 1080);
      assert.equal(getVideoBitrate(height, fps, 'gpu-balanced'), getVideoBitrate(height, fps, 'high'));
      assert.equal(usesFixedVideoBitrate(height, fps, 'youtube'), false);
    }
  }
  assert.equal(getVideoBitrate(1080, 30, 'high'), 16_000_000);
  assert.equal(getVideoBitrate(1080, 60, 'high'), 24_000_000);
  assert.deepEqual(gpuFixedBitrates(30), [16_000_000, 12_000_000, 10_000_000, 8_000_000]);
  assert.deepEqual(gpuFixedBitrates(60), [24_000_000, 20_000_000, 16_000_000]);
});

test('transition duration follows the output frame rate', () => {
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

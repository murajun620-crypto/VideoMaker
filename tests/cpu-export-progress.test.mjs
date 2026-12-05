import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportFfmpegProgress } from '../media-export.mjs';

test('the first two-minute clip reports real progress while the one-hour job still displays 15%', () => {
  let report;
  const engine = { setProgress(callback) { report = callback; } };
  const updates = [];
  reportFfmpegProgress(engine, 30, 120 * 30, '素材 1/29', {
    totalFrames: 3600 * 30, span: 0.75, onProgress: (progress, stage) => updates.push({ progress, stage }),
  });
  report({ time: 1_100_000 });
  report({ time: 1_900_000 });
  report({ time: 600_000 });
  report({ time: NaN });
  report({ time: Number.MAX_SAFE_INTEGER + 1 });
  report({ time: 5_000_000 });
  assert.deepEqual(updates.map(({ stage }) => stage), [
    '素材 1/29（処理済み 00:00 / 02:00）',
    '素材 1/29（処理済み 00:01 / 02:00）',
    '素材 1/29（処理済み 00:05 / 02:00）',
  ]);
  assert.deepEqual(updates.map(({ progress }) => Math.floor(progress * 100)), [15, 15, 15]);
  assert.ok(updates[0].progress < updates[1].progress && updates[1].progress < updates[2].progress);
});

test('combining segments reports its own elapsed video time within the finalization range', () => {
  let report;
  const engine = { setProgress(callback) { report = callback; } };
  const updates = [];
  reportFfmpegProgress(engine, 30, 3600 * 30, 'MP4に結合中', {
    base: 0.9, span: 0.08, onProgress: (progress, stage) => updates.push({ progress, stage }),
  });
  report({ time: 5_000_000 });
  report({ time: 3_600_020_000 });
  assert.equal(updates[1].stage, 'MP4に結合中（処理済み 00:05 / 60:00）');
  assert.equal(updates[2].stage, 'MP4に結合中（処理済み 60:00 / 60:00）');
  assert.ok(Math.abs(updates[2].progress - 0.98) < Number.EPSILON);
});

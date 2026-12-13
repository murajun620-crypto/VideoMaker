import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPairCpuUnits, CpuUnitQueue, planCpuExportUnits } from '../cpu-export-plan.mjs';
import { planExportTimeline } from '../export-timeline.mjs';

test('pair only bounded HD SDR jobs on machines with sufficient parallelism and memory', () => {
  const clips = Array.from({ length: 42 }, () => ({ pixels: 1920 * 1080, hdr: false }));
  assert.equal(canPairCpuUnits(clips, 8, 8), true);
  assert.equal(canPairCpuUnits(clips, 4, 16), false);
  assert.equal(canPairCpuUnits(clips, 8, 4), false);
  assert.equal(canPairCpuUnits(clips, 8, undefined), false);
  assert.equal(canPairCpuUnits(clips.slice(0, 2), 8, 16), false);
  for (const unsupported of [{ hdr: true, pixels: 1920 * 1080 }, { pixels: 3840 * 2160 }, {}]) {
    assert.equal(canPairCpuUnits([...clips, unsupported], 8, 16), false);
  }
});

test('two CPU workers finish out of order and leave only the interrupted unit for recovery', () => {
  const { units, totalFrames } = planCpuExportUnits([180, 90, 150, 120, 100], 0.25, 60);
  const parent = new CpuUnitQueue(units);
  const helper = new CpuUnitQueue(units, structuredClone(parent.counters));
  const first = parent.claim();
  const second = helper.claim();
  assert.deepEqual([first, second], [0, 1]);
  parent.report(first, 60);
  helper.finish(second);
  assert.deepEqual(parent.progress(), { frames: 60 + units[1].frames, completed: 1 });
  const failed = helper.claim();
  helper.report(failed, units[failed].frames);
  assert.equal(parent.finished(failed), false, 'the last frame does not guarantee a flushed file');
  parent.finish(first);
  parent.finish(parent.claim());
  parent.finish(parent.claim());
  assert.equal(helper.claim(), undefined);
  assert.equal(parent.claim(), undefined);
  assert.deepEqual(units.flatMap((_, i) => parent.finished(i) ? [] : [i]), [2]);
  parent.finish(failed);
  assert.deepEqual(parent.progress(), { frames: totalFrames, completed: units.length });
});

test('hard cuts produce one unit per clip without overlapping sources', () => {
  assert.deepEqual(planCpuExportUnits([12, 1, 6], 0, 30), {
    totalFrames: 19,
    units: [
      { startFrame: 0, frames: 12, sources: [{ clipIndex: 0, startFrame: 0, endFrame: 12 }], overlap: 0 },
      { startFrame: 12, frames: 1, sources: [{ clipIndex: 1, startFrame: 0, endFrame: 1 }], overlap: 0 },
      { startFrame: 13, frames: 6, sources: [{ clipIndex: 2, startFrame: 0, endFrame: 6 }], overlap: 0 },
    ],
  });
});

test('each unit owns its outgoing dissolve and starts at its global output frame', () => {
  const { totalFrames, units } = planCpuExportUnits([120, 90, 30], 0.25, 30);
  assert.equal(totalFrames, 224);
  assert.deepEqual(units, [
    {
      startFrame: 0, frames: 120, overlap: 8,
      sources: [{ clipIndex: 0, startFrame: 0, endFrame: 120 }, { clipIndex: 1, startFrame: 0, endFrame: 8 }],
    },
    {
      startFrame: 120, frames: 82, overlap: 8,
      sources: [{ clipIndex: 1, startFrame: 8, endFrame: 90 }, { clipIndex: 2, startFrame: 0, endFrame: 8 }],
    },
    {
      startFrame: 202, frames: 22, overlap: 0,
      sources: [{ clipIndex: 2, startFrame: 8, endFrame: 30 }],
    },
  ]);
});

test('a short middle clip with no fully visible frames dissolves at unit offset zero', () => {
  const { totalFrames, units } = planCpuExportUnits([15, 2, 15], 1, 60);
  assert.equal(totalFrames, 30);
  assert.deepEqual(units[1], {
    startFrame: 15, frames: 1, overlap: 1,
    sources: [{ clipIndex: 1, startFrame: 1, endFrame: 2 }, { clipIndex: 2, startFrame: 0, endFrame: 1 }],
  });
  assert.equal(units[1].frames - units[1].overlap, 0);
  assert.equal(units[2].startFrame, 16);
});

test('29 mixed-length clips cover the source frames once and the export timeline without gaps', () => {
  const frameCounts = Array.from({ length: 29 }, (_, index) => 1 + index * 47 % 123);
  const timeline = planExportTimeline(frameCounts, 0.25, 60);
  const { totalFrames, units } = planCpuExportUnits(frameCounts, 0.25, 60);
  assert.equal(units.length, 29);
  assert.equal(totalFrames, timeline.totalFrames);
  let nextFrame = 0;
  units.forEach((unit, index) => {
    assert.equal(unit.startFrame, nextFrame);
    assert.ok(unit.frames > 0);
    const [body, outgoing] = unit.sources;
    const incomingFrames = units[index - 1]?.overlap ?? 0;
    assert.deepEqual(body, { clipIndex: index, startFrame: incomingFrames, endFrame: frameCounts[index] });
    assert.equal(body.endFrame - body.startFrame, unit.frames);
    assert.equal(unit.overlap, timeline.overlaps[index] ?? 0);
    assert.equal(unit.sources.length, unit.overlap ? 2 : 1);
    if (outgoing) {
      assert.deepEqual(outgoing, { clipIndex: index + 1, startFrame: 0, endFrame: unit.overlap });
    }
    nextFrame += unit.frames;
  });
  assert.equal(nextFrame, totalFrames);
});

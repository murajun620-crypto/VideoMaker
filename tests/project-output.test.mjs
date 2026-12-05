import assert from 'node:assert/strict';
import test from 'node:test';
import { BatchQueue } from '../batch-queue.mjs';
import { createProject, parseProject } from '../project.mjs';

const title = { title: '大会', date: '', round: '', team: '', opponent: '', dateEdited: false };
const legacyOutput = { titleDuration: 3, transitionDuration: 0.25, resolution: 720, encodingMode: 'compatible' };

test('legacy projects default to automatic fps and high quality while retaining resolution and encoding mode', () => {
  const legacy = { format: 'matchcut-project', version: 1, title, output: legacyOutput, clips: [] };
  const restored = parseProject(JSON.stringify(legacy));
  assert.deepEqual(restored.output, { ...legacyOutput, frameRate: 'auto', qualityProfile: 'high' });
});

test('supported fps and quality profiles survive project save and restore', () => {
  for (const frameRate of ['auto', 30, 60]) {
    for (const qualityProfile of ['high', 'gpu-balanced', 'youtube']) {
      const output = { ...legacyOutput, resolution: 1080, frameRate, qualityProfile };
      const project = createProject({ title, output, clips: [] });
      assert.deepEqual(parseProject(JSON.stringify(project)).output, output);
    }
  }
  for (const frameRate of [24, 59.94, '30', '60', '', null]) {
    assert.throws(() => createProject({ title, output: { ...legacyOutput, frameRate }, clips: [] }), /フレームレート/);
  }
  for (const qualityProfile of ['auto', 'medium', '', 1, null]) {
    assert.throws(() => createProject({ title, output: { ...legacyOutput, qualityProfile }, clips: [] }), /画質/);
  }
});

test('a queued export uses its saved resolution, fps and quality profile after later editor changes', async () => {
  const seen = [];
  const queue = new BatchQueue({
    renderVideo: async ({ output }) => {
      seen.push([output.resolution, output.frameRate, output.qualityProfile]);
      return new Blob(['encoded video'], { type: 'video/mp4' });
    },
    uploadVideo: async () => {},
  });
  const clips = [new File(['source'], 'match.mov')];
  const output = { ...legacyOutput, frameRate: 30, qualityProfile: 'high' };
  queue.add({ clips, title, output, youtube: {} });
  Object.assign(output, { resolution: 1080, frameRate: 60, qualityProfile: 'youtube' });
  queue.add({ clips, title, output, youtube: {} });
  Object.assign(output, { frameRate: 'auto', qualityProfile: 'high' });

  await queue.start();
  assert.deepEqual(seen, [[720, 30, 'high'], [1080, 60, 'youtube']]);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { BatchQueue } from '../batch-queue.mjs';
import { createProject, parseProject } from '../project.mjs';

const title = { title: '大会', date: '', round: '', team: '', opponent: '', dateEdited: false };
const legacyOutput = { titleDuration: 3, transitionDuration: 0.25, resolution: 720, encodingMode: 'compatible' };

test('legacy projects use automatic fps and keep their saved resolution and encoding mode', () => {
  const legacy = { format: 'matchcut-project', version: 1, title, output: legacyOutput, clips: [] };
  const restored = parseProject(JSON.stringify(legacy));
  assert.deepEqual(restored.output, { ...legacyOutput, frameRate: 'auto' });
});

test('automatic, 30 fps and 60 fps survive project save and restore', () => {
  for (const frameRate of ['auto', 30, 60]) {
    const output = { ...legacyOutput, resolution: 1080, frameRate };
    const project = createProject({ title, output, clips: [] });
    assert.deepEqual(parseProject(JSON.stringify(project)).output, output);
  }
  for (const frameRate of [24, 59.94, '30', '60', '', null]) {
    assert.throws(() => createProject({ title, output: { ...legacyOutput, frameRate }, clips: [] }), /フレームレート/);
  }
});

test('a queued export uses its saved resolution and fps after later editor changes', async () => {
  const seen = [];
  const queue = new BatchQueue({
    renderVideo: async ({ output }) => {
      seen.push([output.resolution, output.frameRate]);
      return new Blob(['encoded video'], { type: 'video/mp4' });
    },
    uploadVideo: async () => {},
  });
  const clips = [new File(['source'], 'match.mov')];
  const output = { ...legacyOutput, frameRate: 30 };
  queue.add({ clips, title, output, youtube: {} });
  Object.assign(output, { resolution: 1080, frameRate: 60 });
  queue.add({ clips, title, output, youtube: {} });
  output.frameRate = 'auto';

  await queue.start();
  assert.deepEqual(seen, [[720, 30], [1080, 60]]);
});

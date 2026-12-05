import assert from 'node:assert/strict';
import test from 'node:test';
import { groupClips } from '../grouping.mjs';
import { createProject, parseProject } from '../project.mjs';

const minute = 60_000;

test('grouping uses the latest end across overlapping iPhone recordings', () => {
  const clips = [
    { path: 'iPhone A/long.mov', timestamp: 0, durationMs: 36 * minute },
    { path: 'iPhone B/short.mov', timestamp: 5 * minute, durationMs: minute },
    { path: 'iPhone B/same-match.mov', timestamp: 55 * minute, durationMs: minute },
    { path: 'iPhone A/next-match.mov', timestamp: 76 * minute, durationMs: minute },
  ];

  assert.deepEqual(groupClips(clips), [
    { clips: clips.slice(0, 3), startTime: 0, endTime: 56 * minute },
    { clips: clips.slice(3), startTime: 76 * minute, endTime: 77 * minute },
  ]);
});

test('project round trip restores the gap and manual join and split overrides', () => {
  const clips = [
    { path: 'iPhone A/first.mov', selected: true, timestamp: 0, durationMs: minute },
    { path: 'iPhone B/keep-together.mov', selected: true, timestamp: 60 * minute, groupBoundary: false },
    { path: 'iPhone A/split-here.mov', selected: false, timestamp: 61 * minute, groupBoundary: true },
  ];
  const saved = createProject({
    title: { title: '', date: '', round: '', team: '', opponent: '', dateEdited: false },
    output: { titleDuration: 3, transitionDuration: 0.25, resolution: 720 },
    grouping: { gapMinutes: 30 },
    clips,
  });

  const restored = parseProject(JSON.stringify(saved));
  assert.deepEqual(restored.grouping, { gapMinutes: 30 });
  assert.deepEqual(restored.clips, [
    { path: 'iPhone A/first.mov', selected: true },
    { path: 'iPhone B/keep-together.mov', selected: true, groupBoundary: false },
    { path: 'iPhone A/split-here.mov', selected: false, groupBoundary: true },
  ]);

  const relinked = restored.clips.map((clip, index) => ({
    ...clip,
    timestamp: clips[index].timestamp,
    durationMs: clips[index].durationMs,
  }));
  const groups = groupClips(relinked, restored.grouping.gapMinutes);
  assert.deepEqual(groups.map(({ clips: members }) => members), [relinked.slice(0, 2), relinked.slice(2)]);
});

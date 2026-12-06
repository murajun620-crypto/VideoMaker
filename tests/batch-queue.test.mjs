import assert from 'node:assert/strict';
import test from 'node:test';
import { BatchQueue } from '../batch-queue.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

function input(name) {
  return {
    clips: [{ file: new File(['source'], `${name}.mov`), selected: true }],
    title: { title: name },
    output: { resolution: 720 },
    youtube: { channelId: 'channel-1', playlist: { id: 'playlist-1' } },
  };
}

function watchAbort(signal) {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

const mp4 = () => new Blob(['video'], { type: 'video/mp4' });

test('keeps the encoder route on the matching job after saving and upload', async () => {
  const queue = new BatchQueue({
    renderVideo: async ({ title }, { onRouteNote }) => {
      onRouteNote(`素材 ${title.title} の映像をCPUで準備`);
      return mp4();
    },
    saveVideo: async () => ({ filename: 'match.mp4' }),
    uploadVideo: async ({ title }) => ({ id: title.title }),
  });
  const first = queue.add(input('one'));
  const second = queue.add(input('two'));
  await queue.start();
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.equal(first.routeNote, '素材 one の映像をCPUで準備');
  assert.equal(second.routeNote, '素材 two の映像をCPUで準備');
});

test('starts only explicitly, snapshots input, and serializes jobs in insertion order', async () => {
  const started = deferred();
  const release = deferred();
  const operations = [];
  let stages = [];
  const queue = new BatchQueue({
    onChange: (jobs, sender) => {
      assert.equal(sender.jobs.length, jobs.length);
      stages = stages.concat(jobs.map(({ status, stage, progress }) => ({ status, stage, progress })));
    },
    renderVideo: async (job, { onProgress }) => {
      operations.push(`render ${job.title.title}`);
      onProgress({ progress: 0.4, stage: '変換中' });
      if (job.title.title === 'one') {
        started.resolve(job);
        await release.promise;
      }
      return mp4();
    },
    uploadVideo: async (job, { onProgress }) => {
      operations.push(`upload ${job.title.title}`);
      onProgress(1.3, '転送中');
      return { id: job.title.title };
    },
  });
  const first = input('one');
  const file = first.clips[0].file;
  const job = queue.add(first);
  const second = queue.add(input('two'));
  first.clips[0].file = new File(['changed'], 'changed.mov');
  first.title.title = 'changed';
  first.output.resolution = 1080;
  first.youtube.playlist.id = 'changed';
  assert.equal(job.status, 'queued');
  assert.deepEqual(operations, []);

  const running = queue.start();
  assert.strictEqual(queue.start(), running);
  const captured = await started.promise;
  assert.strictEqual(captured.clips[0].file, file);
  assert.equal(captured.output.resolution, 720);
  assert.equal(captured.youtube.playlist.id, 'playlist-1');
  assert.ok(Object.isFrozen(captured.youtube.playlist));
  assert.equal(second.status, 'queued');
  assert.deepEqual(operations, ['render one']);
  const addedDuringRun = queue.add(input('three'));
  release.resolve();
  await running;
  assert.deepEqual(operations, ['render one', 'upload one', 'render two', 'upload two']);
  assert.equal(addedDuringRun.status, 'queued');
  assert.deepEqual(queue.jobs.map(({ status }) => status), ['completed', 'completed', 'queued']);
  assert.equal(job.blob, null);
  assert.equal(job.saved, null);
  assert.deepEqual(job.result, { id: 'one' });
  assert.ok(stages.some(({ status, stage, progress }) => status === 'rendering' && stage === '変換中' && progress === 0.4));
  assert.ok(stages.some(({ status, stage, progress }) => status === 'uploading' && stage === '転送中' && progress === 1));
  await queue.start();
  assert.deepEqual(operations.slice(-2), ['render three', 'upload three']);
});

test('awaits and records each local save before its upload', async () => {
  const entered = deferred();
  const finish = deferred();
  const operations = [];
  const output = mp4();
  const savedFile = { filename: 'one.mp4' };
  const queue = new BatchQueue({
    renderVideo: async (job) => {
      operations.push(`render ${job.title.title}`);
      return output;
    },
    saveVideo: async (job, { blob, signal }) => {
      assert.strictEqual(blob, output);
      assert.ok(signal instanceof AbortSignal);
      operations.push(`save ${job.title.title}`);
      if (job.title.title === 'one') {
        entered.resolve();
        await finish.promise;
        return savedFile;
      }
    },
    uploadVideo: async (job, { blob }) => {
      assert.strictEqual(blob, output);
      operations.push(`upload ${job.title.title}`);
      assert.ok(queue.jobs.find((entry) => entry.input === job).saved);
    },
  });
  const first = queue.add(input('one'));
  const second = queue.add(input('two'));
  const running = queue.start();
  await entered.promise;
  assert.deepEqual(operations, ['render one', 'save one']);
  assert.equal(first.status, 'saving');
  assert.equal(first.stage, 'MP4を保存中');
  assert.equal(first.saved, null);
  assert.equal(second.status, 'queued');
  finish.resolve();
  await running;
  savedFile.filename = 'changed.mp4';
  assert.deepEqual(first.saved, { filename: 'one.mp4' });
  assert.ok(Object.isFrozen(first.saved));
  assert.equal(second.saved, true);
  assert.deepEqual(operations, ['render one', 'save one', 'upload one', 'render two', 'save two', 'upload two']);
});

test('a save failure skips upload and retries saving the prepared Blob', async () => {
  const output = mp4();
  const operations = [];
  const failure = new Error('保存できませんでした。');
  const queue = new BatchQueue({
    renderVideo: async () => { operations.push('render'); return output; },
    saveVideo: async (_input, { blob }) => {
      assert.strictEqual(blob, output);
      operations.push('save');
      if (operations.length === 2) throw failure;
    },
    uploadVideo: async () => { operations.push('upload'); },
  });
  const job = queue.add(input('one'));
  await queue.start();
  assert.equal(job.status, 'failed');
  assert.strictEqual(job.error, failure);
  assert.strictEqual(job.blob, output);
  assert.equal(job.saved, null);
  assert.deepEqual(operations, ['render', 'save']);
  assert.equal(queue.retry(job.id), true);
  await queue.start();
  assert.equal(job.status, 'completed');
  assert.equal(job.saved, true);
  assert.deepEqual(operations, ['render', 'save', 'save', 'upload']);
});

test('a save succeeding during pause is recorded and skipped on resume', async () => {
  const entered = deferred();
  const finish = deferred();
  const output = mp4();
  const operations = [];
  const queue = new BatchQueue({
    renderVideo: async () => { operations.push('render'); return output; },
    saveVideo: async (_input, { signal }) => {
      operations.push('save');
      entered.resolve(signal);
      await finish.promise;
      return { filename: 'video.mp4' };
    },
    uploadVideo: async (_input, { blob }) => {
      assert.strictEqual(blob, output);
      operations.push('upload');
    },
  });
  const job = queue.add(input('one'));
  const running = queue.start();
  const signal = await entered.promise;
  assert.equal(queue.pause(), true);
  assert.equal(signal.aborted, true);
  finish.resolve();
  await running;
  assert.equal(job.status, 'paused');
  assert.deepEqual(job.saved, { filename: 'video.mp4' });
  assert.deepEqual(operations, ['render', 'save']);
  await queue.start();
  assert.equal(job.status, 'completed');
  assert.deepEqual(operations, ['render', 'save', 'upload']);
});

test('pausing a render prevents upload and retains its Blob if render finishes before cancellation', async () => {
  const entered = deferred();
  const finish = deferred();
  let renders = 0;
  const completed = [];
  const output = mp4();
  const queue = new BatchQueue({
    renderVideo: async (job, { signal }) => {
      renders++;
      if (job.title.title === 'one') {
        entered.resolve(signal);
        await finish.promise;
      }
      return output;
    },
    uploadVideo: async (job, { blob }) => {
      assert.strictEqual(blob, output);
      completed.push(job.title.title);
    },
  });
  const first = queue.add(input('one'));
  const second = queue.add(input('two'));
  const running = queue.start();
  const signal = await entered.promise;
  assert.equal(queue.remove(first.id), false);
  assert.equal(queue.pause(), true);
  assert.equal(queue.pausing, true);
  assert.equal(signal.aborted, true);
  assert.strictEqual(queue.start(), running);
  finish.resolve();
  await running;
  assert.deepEqual(completed, []);
  assert.equal(first.status, 'paused');
  assert.strictEqual(first.blob, output);
  assert.equal(second.status, 'queued');
  assert.equal(queue.pausing, false);
  assert.equal(queue.pause(), false);
  await queue.start();
  assert.equal(renders, 2);
  assert.deepEqual(completed, ['one', 'two']);
});

test('canceling an upload checkpoints its resumable session; stale progress and session callbacks are ignored', async () => {
  const enteredFirst = deferred();
  const enteredSecond = deferred();
  const finishSecond = deferred();
  const output = mp4();
  let attempts = 0;
  let renders = 0;
  const queue = new BatchQueue({
    renderVideo: async () => { renders++; return output; },
    uploadVideo: async (job, options) => {
      attempts++;
      assert.strictEqual(options.blob, output);
      if (attempts === 1) {
        assert.equal(options.session, null);
        const session = { url: 'session-1', size: output.size };
        options.onSession(session);
        session.url = 'changed';
        options.onProgress(0.5);
        enteredFirst.resolve(options);
        await watchAbort(options.signal);
      }
      assert.deepEqual(options.session, { url: 'session-1', size: output.size });
      enteredSecond.resolve(options);
      await finishSecond.promise;
      return { id: 'video-1' };
    },
  });
  const job = queue.add(input('one'));
  const firstRun = queue.start();
  const oldAttempt = await enteredFirst.promise;
  assert.equal(queue.cancelActive(), true);
  await firstRun;
  assert.equal(job.status, 'paused');
  assert.equal(job.progress, 0.5);
  assert.equal(job.session.url, 'session-1');
  const secondRun = queue.start();
  const newAttempt = await enteredSecond.promise;
  newAttempt.onProgress(0.3, '再開中');
  oldAttempt.onProgress(1, '古い処理');
  oldAttempt.onSession({ url: 'stale' });
  oldAttempt.onUploaded({ id: 'stale' });
  assert.equal(job.progress, 0.3);
  assert.equal(job.stage, '再開中');
  assert.equal(job.session.url, 'session-1');
  assert.equal(job.receipt, null);
  newAttempt.onSession(null);
  assert.equal(job.session, null);
  finishSecond.resolve();
  await secondRun;
  assert.equal(renders, 1);
  assert.equal(job.status, 'completed');
  assert.equal(job.blob, null);
  assert.equal(job.session, null);
});

test('halts at first failure and retries with reauthorization against the same job and prepared Blob', async () => {
  const attempts = [];
  let currentToken = 'expired';
  const output = mp4();
  const authError = Object.assign(new Error('認証が必要です。'), { code: 'YOUTUBE_AUTH_REQUIRED', status: 401 });
  let renders = 0;
  const saves = [];
  const queue = new BatchQueue({
    renderVideo: async () => { renders++; return output; },
    saveVideo: async (job) => { saves.push(job.title.title); },
    uploadVideo: async (job, { blob, session, onSession }) => {
      attempts.push([job.title.title, job.youtube.channelId, currentToken]);
      assert.strictEqual(blob, output);
      if (currentToken === 'expired') {
        onSession({ url: 'resume-me' });
        throw authError;
      }
      if (job.title.title === 'one') assert.equal(session.url, 'resume-me');
    },
  });
  const first = queue.add(input('one'));
  const second = queue.add(input('two'));
  await queue.start();
  assert.equal(first.status, 'failed');
  assert.strictEqual(first.error, authError);
  assert.equal(first.error.code, 'YOUTUBE_AUTH_REQUIRED');
  assert.equal(first.error.status, 401);
  assert.strictEqual(first.blob, output);
  assert.equal(first.saved, true);
  assert.equal(second.status, 'queued');
  assert.equal(renders, 1);
  assert.deepEqual(saves, ['one']);
  currentToken = 'refreshed';
  assert.equal(queue.retry(first.id), true);
  assert.equal(first.status, 'queued');
  assert.deepEqual(attempts, [['one', 'channel-1', 'expired']]);
  await queue.start();
  assert.equal(renders, 2);
  assert.deepEqual(saves, ['one', 'two']);
  assert.deepEqual(attempts, [
    ['one', 'channel-1', 'expired'], ['one', 'channel-1', 'refreshed'], ['two', 'channel-1', 'refreshed'],
  ]);
  assert.deepEqual(queue.jobs.map(({ status }) => status), ['completed', 'completed']);
});

test('a playlist failure releases the uploaded Blob and retries only the saved video receipt', async () => {
  const savedReceipt = { id: 'video-1', privacy: 'private' };
  let renders = 0;
  let uploads = 0;
  let additions = 0;
  const queue = new BatchQueue({
    renderVideo: async () => { renders++; return mp4(); },
    uploadVideo: async (_job, { blob, session, receipt, onSession, onUploaded }) => {
      if (!receipt) {
        uploads++;
        assert.ok(blob instanceof Blob);
        onSession({ url: 'no-longer-needed' });
        onUploaded(savedReceipt);
        onSession({ url: 'late' });
        throw { message: '再生リストへの追加に失敗しました。', code: 'PLAYLIST_DENIED', status: 403 };
      }
      assert.equal(blob, null);
      assert.equal(session, null);
      assert.equal(receipt.id, 'video-1');
      additions++;
      return { ...receipt, playlistAdded: true };
    },
  });
  const job = queue.add(input('one'));
  const next = queue.add(input('two'));
  await queue.start();
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'PLAYLIST_DENIED');
  assert.equal(job.error.status, 403);
  assert.equal(job.blob, null);
  assert.equal(job.session, null);
  assert.equal(next.status, 'queued');
  assert.notStrictEqual(job.receipt, savedReceipt);
  assert.equal(job.receipt.id, 'video-1');
  assert.equal(queue.remove(next.id), true);
  assert.equal(queue.retry(job.id), true);
  await queue.start();
  assert.equal(renders, 1);
  assert.equal(uploads, 1);
  assert.equal(additions, 1);
  assert.deepEqual(job.result, { id: 'video-1', privacy: 'private', playlistAdded: true });
});

test('a new start skips unresolved failed rows and a successful upload wins a pause race', async () => {
  const entered = deferred();
  const complete = deferred();
  const queue = new BatchQueue({
    renderVideo: async () => mp4(),
    uploadVideo: async (job, { onUploaded }) => {
      if (job.title.title === 'failed') throw new Error('upload failed');
      entered.resolve();
      await complete.promise;
      onUploaded({ id: 'confirmed-video' });
      return { id: 'confirmed-video' };
    },
  });
  const failed = queue.add(input('failed'));
  const next = queue.add(input('next'));
  await queue.start();
  assert.equal(failed.status, 'failed');
  assert.equal(next.status, 'queued');
  const resumed = queue.start();
  await entered.promise;
  assert.equal(queue.pause(), true);
  complete.resolve();
  await resumed;
  assert.equal(next.status, 'completed');
  assert.equal(next.blob, null);
  assert.equal(next.receipt.id, 'confirmed-video');
  assert.equal(failed.status, 'failed');
});

test('editing a queued job replaces its frozen settings and preserves its identity and order', async () => {
  const rendered = [];
  const queue = new BatchQueue({
    renderVideo: async (settings) => { rendered.push(settings); return mp4(); },
    uploadVideo: async () => ({ id: 'posted' }),
  });
  const first = queue.add(input('one'));
  const next = queue.add(input('two'));
  const original = first.input;
  const updated = input('updated');
  const file = original.clips[0].file;
  updated.clips[0].file = file;
  assert.ok(queue.canEdit(first));
  assert.ok(queue.canEdit(first.id));
  assert.equal(queue.canEdit({ id: first.id }), false);
  assert.throws(() => queue.update(first.id, { ...updated, clips: [] }), /書き出す動画/);
  assert.strictEqual(first.input, original);
  assert.ok(queue.update(first.id, updated));
  assert.strictEqual(queue.jobs[0], first);
  assert.strictEqual(queue.jobs[1], next);
  assert.strictEqual(first.input.clips[0].file, file);
  assert.throws(() => { first.input = original; }, TypeError);
  updated.title.title = 'changed later';
  updated.youtube.playlist.id = 'changed later';
  assert.equal(first.input.title.title, 'updated');
  assert.equal(first.input.youtube.playlist.id, 'playlist-1');
  assert.ok(Object.isFrozen(first.input.youtube.playlist));

  const running = queue.start();
  assert.equal(queue.canEdit(next), false);
  assert.equal(queue.update(next.id, input('blocked')), false);
  await running;
  assert.deepEqual(rendered.map(({ title }) => title.title), ['updated', 'two']);
  assert.equal(queue.canEdit(first), false);
  assert.equal(queue.canEdit(next), false);
});

test('editing a paused job clears its earlier render and save before processing the updated input', async () => {
  const saving = deferred();
  const finishSave = deferred();
  const saved = [];
  const uploads = [];
  const queue = new BatchQueue({
    renderVideo: async ({ title }, { onRouteNote }) => {
      onRouteNote(`route ${title.title}`);
      return new Blob([title.title]);
    },
    saveVideo: async ({ title }, { blob }) => {
      saved.push(await blob.text());
      if (title.title === 'one') {
        saving.resolve();
        await finishSave.promise;
      }
      return { filename: `${title.title}.mp4` };
    },
    uploadVideo: async ({ title }, { blob }) => { uploads.push([title.title, await blob.text()]); },
  });
  const job = queue.add(input('one'));
  const running = queue.start();
  await saving.promise;
  assert.ok(queue.pause());
  assert.equal(queue.update(job.id, input('paused')), false);
  finishSave.resolve();
  await running;
  assert.equal(job.status, 'paused');
  assert.equal(job.saved.filename, 'one.mp4');
  assert.equal(job.routeNote, 'route one');
  assert.ok(queue.update(job.id, input('new')));
  assert.deepEqual([job.status, job.blob, job.saved, job.routeNote, job.progress, job.error], ['queued', null, null, '', 0, null]);
  await queue.start();
  assert.deepEqual(saved, ['one', 'new']);
  assert.deepEqual(uploads, [['new', 'new']]);
});

test('only a proven pre-upload failure leaves a failed upload stage editable', async () => {
  for (const cause of ['preflight', 'uncertain', 'unknown', 'session', 'receipt']) {
    const queue = new BatchQueue({
      renderVideo: async () => mp4(),
      uploadVideo: async (_settings, { onSession, onUploaded, onUploadNotStarted }) => {
        if (cause === 'preflight') onUploadNotStarted();
        if (cause === 'session') {
          onSession({ url: 'previous-session' });
          onSession(null);
        }
        if (cause === 'receipt') onUploaded({ id: 'posted' });
        if (cause === 'uncertain') throw Object.assign(new Error(cause), { code: 'YOUTUBE_UPLOAD_UNCERTAIN' });
        throw new Error(cause);
      },
    });
    const job = queue.add(input('one'));
    await queue.start();
    assert.equal(job.status, 'failed');
    assert.equal(queue.canEdit(job), cause === 'preflight', cause);
    if (cause === 'preflight') {
      assert.ok(queue.update(job.id, input('changed')));
      assert.equal(job.status, 'queued');
      assert.equal(job.error, null);
    } else {
      assert.ok(queue.retry(job.id));
      assert.equal(queue.update(job.id, input('duplicate')), false, cause);
      assert.equal(job.input.title.title, 'one');
    }
  }
});

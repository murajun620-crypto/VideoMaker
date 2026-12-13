import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadToYouTube } from '../youtube.mjs';
import { DirectUpload } from '../direct-upload.mjs';

const sessionUrl = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test-session';

function mockUploadRequests(t, replies) {
  const original = globalThis.XMLHttpRequest;
  const requests = [];
  globalThis.XMLHttpRequest = class {
    headers = {};
    upload = { addEventListener() {} };

    open(method, url) {
      this.method = method;
      this.url = String(url);
    }

    setRequestHeader(name, value) {
      this.headers[name] = value;
    }

    getResponseHeader(name) {
      return this.reply.headers?.[name] ?? null;
    }

    send(body) {
      requests.push({ method: this.method, url: this.url, headers: this.headers, body });
      this.reply = replies.shift();
      assert.ok(this.reply, 'unexpected upload request');
      this.status = this.reply.status;
      this.responseText = JSON.stringify(this.reply.body ?? {});
      queueMicrotask(() => {
        this.onload();
        this.onloadend();
      });
    }
  };
  t.after(() => {
    if (original === undefined) delete globalThis.XMLHttpRequest;
    else globalThis.XMLHttpRequest = original;
  });
  return requests;
}

function uploadOptions(blob) {
  return {
    blob, sessionUrl, accessToken: 'test-token', title: 'Test video', madeForKids: false,
    onSession: () => assert.fail('must not start a replacement upload session'),
  };
}

test('new uploads default to unlisted and honor an explicit private setting', async (t) => {
  const blob = new Blob(['video'], { type: 'video/mp4' });
  const requests = mockUploadRequests(t, [
    { status: 200, headers: { Location: sessionUrl } },
    { status: 201, body: { id: 'video-1' } },
    { status: 200, headers: { Location: sessionUrl } },
    { status: 201, body: { id: 'video-2' } },
  ]);
  const options = { blob, accessToken: 'test-token', title: '試合動画', madeForKids: false };

  assert.equal((await uploadToYouTube(options)).privacy, 'unlisted');
  assert.equal((await uploadToYouTube({ ...options, privacy: 'private' })).privacy, 'private');
  assert.deepEqual(requests.filter(({ method }) => method === 'POST').map(({ body }) => JSON.parse(body).status), [
    { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false },
    { privacyStatus: 'private', selfDeclaredMadeForKids: false },
  ]);
});

test('probes the existing upload session and resumes at the confirmed byte offset', async (t) => {
  const offset = 256 * 1024;
  const blob = new Blob([new Uint8Array(offset), new Uint8Array(offset).fill(42)], { type: 'video/mp4' });
  const requests = mockUploadRequests(t, [
    { status: 308, headers: { Range: `bytes=0-${offset - 1}` } },
    { status: 201, body: { id: 'video-1', status: { privacyStatus: 'private' } } },
  ]);

  const video = await uploadToYouTube(uploadOptions(blob));

  assert.equal(video.id, 'video-1');
  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [['PUT', sessionUrl], ['PUT', sessionUrl]]);
  assert.equal(requests[0].headers['Content-Range'], `bytes */${blob.size}`);
  assert.equal(requests[0].body, null);
  assert.equal(requests[1].headers['Content-Range'], `bytes ${offset}-${blob.size - 1}/${blob.size}`);
  assert.equal(requests[1].body.size, offset);
  assert.equal(new Uint8Array(await requests[1].body.slice(0, 1).arrayBuffer())[0], 42);
});

test('a missing upload session reports an uncertain outcome without starting a new upload', async (t) => {
  const blob = new Blob(['video'], { type: 'video/mp4' });
  const requests = mockUploadRequests(t, [{ status: 404 }]);

  await assert.rejects(uploadToYouTube(uploadOptions(blob)), { code: 'YOUTUBE_UPLOAD_UNCERTAIN', status: 404 });

  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [['PUT', sessionUrl]]);
  assert.equal(requests[0].headers['Content-Range'], `bytes */${blob.size}`);
  assert.equal(requests[0].body, null);
});

test('saved MP4 has its own safe defaults and keeps the exact file', () => {
  const file = new File(['video'], '準決勝｜A vs B.MP4');
  const draft = new DirectUpload(file);
  assert.equal(draft.blob, file);
  assert.deepEqual(draft.fields, { title: '準決勝｜A vs B', description: '', privacy: 'unlisted', madeForKids: false });
  const long = new DirectUpload(new File(['video'], '<' + '🏀'.repeat(105) + '>.mp4'));
  assert.equal(long.fields.title, '🏀'.repeat(100));
  assert.throws(() => new DirectUpload(new File([], 'empty.mp4')), /MP4/);
  assert.throws(() => new DirectUpload(new File(['video'], 'source.mov')), /MP4/);
});

test('direct upload preserves the exact MP4, channel, metadata and playlist through reauthorization', async (t) => {
  const requests = mockUploadRequests(t, [
    { status: 200, headers: { Location: sessionUrl } }, { status: 401 },
    { status: 308, headers: { Range: 'bytes=0-2' } }, { status: 201, body: { id: 'resumed' } },
  ]);
  const file = new File(['abcdef'], '試合.mp4');
  const draft = new DirectUpload(file);
  const channel = { id: 'one', title: 'First', accessToken: 'old' };
  const options = {
    clientId: 'client', channel, request: { ...draft.fields, privacy: 'private' },
    playlist: { id: 'chosen', title: 'Chosen' },
  };
  await assert.rejects(draft.send(options), { status: 401 });
  assert.equal(draft.pending.url, sessionUrl);
  assert.equal(new DirectUpload(new File(['other!'], file.name)).pending, null);
  await assert.rejects(draft.send({ ...options, channel: { ...channel, id: 'two' } }), /同じチャンネル/);
  await assert.rejects(draft.send({ ...options, clientId: 'different' }), /再認証/);
  assert.equal(requests.length, 2);
  const receipt = await draft.send({
    ...options, channel: { ...channel, accessToken: 'renewed' }, request: draft.fields, playlist: undefined,
  });
  assert.equal(receipt.id, 'resumed');
  assert.equal(receipt.privacy, 'private');
  assert.deepEqual(receipt.playlist, options.playlist);
  assert.equal(draft.pending, null);
  assert.equal(draft.receipts.get('one'), receipt);
  await assert.rejects(draft.send(options), /開始済み/);
  assert.deepEqual(requests.map(({ method }) => method), ['POST', 'PUT', 'PUT', 'PUT']);
  assert.equal(requests[2].headers.Authorization, 'Bearer renewed');
  assert.equal(requests[2].headers['Content-Range'], 'bytes */6');
  assert.equal(requests[3].headers['Content-Range'], 'bytes 3-5/6');
  assert.equal(await requests[3].body.text(), 'def');
});

test('lost completion response only probes the same session until a receipt is known', async (t) => {
  const requests = mockUploadRequests(t, [
    { status: 200, headers: { Location: sessionUrl } }, { status: 201, body: {} },
    { status: 410 }, { status: 200, body: { id: 'already-uploaded' } },
  ]);
  const draft = new DirectUpload(new Blob(['video']), { title: 'Final', description: 'Match' });
  const options = { clientId: 'client', channel: { id: 'one', title: 'First', accessToken: 'token' }, request: draft.fields };
  const first = draft.send(options);
  await assert.rejects(draft.send(options), /開始済み/);
  await assert.rejects(first, { code: 'YOUTUBE_UPLOAD_UNCERTAIN' });
  await assert.rejects(draft.send(options), { status: 410 });
  assert.equal(draft.pending.url, sessionUrl);
  assert.equal((await draft.send(options)).id, 'already-uploaded');
  assert.deepEqual(requests.slice(2).map(({ method, url, body }) => [method, url, body]), [
    ['PUT', sessionUrl, null], ['PUT', sessionUrl, null],
  ]);
});

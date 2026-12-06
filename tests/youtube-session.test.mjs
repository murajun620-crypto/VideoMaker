import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadToYouTube } from '../youtube.mjs';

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

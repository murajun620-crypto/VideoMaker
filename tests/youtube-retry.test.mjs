import assert from 'node:assert/strict';
import test from 'node:test';
import { addVideoToPlaylist, getYouTubeChannel, listYouTubePlaylists, uploadToYouTube } from '../youtube.mjs';

const accessToken = 'test-token';
const sessionUrl = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test-session';

function mockTransport(t, replies) {
  const original = globalThis.XMLHttpRequest;
  const requests = [];
  const timers = new Map();
  let nextTimer = 0;
  t.mock.method(globalThis, 'setTimeout', (run, delay) => {
    const id = ++nextTimer;
    timers.set(id, { run, delay });
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => timers.delete(id));
  globalThis.XMLHttpRequest = class {
    headers = {};
    upload = { addEventListener() {} };

    open(method, url) {
      this.method = method;
      this.url = String(url);
    }

    setRequestHeader(name, value) { this.headers[name] = value; }
    getResponseHeader(name) { return this.reply.headers?.[name] ?? null; }

    send(body) {
      requests.push({ method: this.method, url: this.url, headers: this.headers, body });
      this.reply = replies.shift();
      assert.ok(this.reply, 'unexpected YouTube request');
      this.status = this.reply.status;
      this.responseText = JSON.stringify(this.reply.body ?? {});
      queueMicrotask(() => {
        if (this.status === 0) this.onerror();
        else this.onload();
        this.onloadend();
      });
    }
  };
  t.after(() => {
    if (original === undefined) delete globalThis.XMLHttpRequest;
    else globalThis.XMLHttpRequest = original;
  });

  async function nextRetry(delay) {
    await new Promise(setImmediate);
    assert.equal(timers.size, 1);
    const [[id, timer]] = timers;
    assert.equal(timer.delay, delay);
    timers.delete(id);
    timer.run();
  }

  return { requests, timers, nextRetry };
}

function uploadOptions() {
  return { accessToken, title: '試合動画', madeForKids: false, blob: new Blob(['video'], { type: 'video/mp4' }) };
}

test('retries temporary channel lookup errors after short delays', async (t) => {
  const { requests, nextRetry, timers } = mockTransport(t, [
    { status: 0 },
    { status: 503 },
    { status: 200, body: { items: [{ id: 'channel-1', snippet: { title: 'Test channel' } }] } },
  ]);
  const result = getYouTubeChannel({ accessToken });
  await nextRetry(500);
  await nextRetry(1000);

  assert.equal((await result).id, 'channel-1');
  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'GET', 'GET']);
  assert.equal(new Set(requests.map(({ url }) => url)).size, 1);
  assert.equal(timers.size, 0);
});

test('a disconnected browser can wake the retry early by going online, or cancel the wait', async (t) => {
  const network = new EventTarget();
  for (const [key, value] of Object.entries({
    navigator: { onLine: false },
    addEventListener: network.addEventListener.bind(network),
    removeEventListener: network.removeEventListener.bind(network),
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const { requests, timers } = mockTransport(t, [
    { status: 0 }, { status: 200, body: { items: [{ id: 'one', snippet: { title: 'Team' } }] } }, { status: 0 },
  ]);
  const lookup = getYouTubeChannel({ accessToken });
  await new Promise(setImmediate);
  assert.deepEqual([...timers.values()].map(({ delay }) => delay), [30000]);
  network.dispatchEvent(new Event('online'));
  assert.equal((await lookup).id, 'one');
  assert.equal(timers.size, 0);
  const controller = new AbortController();
  const stopped = assert.rejects(getYouTubeChannel({ accessToken, signal: controller.signal }), { name: 'AbortError' });
  await new Promise(setImmediate);
  controller.abort();
  await stopped;
  network.dispatchEvent(new Event('online'));
  assert.equal(requests.length, 3);
  assert.equal(timers.size, 0);
});

test('retries the failed playlist page without reading earlier pages again', async (t) => {
  const { requests, nextRetry } = mockTransport(t, [
    { status: 200, body: { items: [{ id: 'one', snippet: { title: 'First' } }], nextPageToken: 'next' } },
    { status: 429 },
    { status: 200, body: { items: [{ id: 'two', snippet: { title: 'Second' } }] } },
  ]);
  const result = listYouTubePlaylists({ accessToken });
  await nextRetry(500);

  assert.deepEqual(await result, [{ id: 'one', title: 'First' }, { id: 'two', title: 'Second' }]);
  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'GET', 'GET']);
  assert.deepEqual(requests.map(({ url }) => new URL(url).searchParams.get('pageToken')), [null, 'next', 'next']);
});

test('ends after two transient retries and honors cancellation while waiting', async (t) => {
  const { requests, nextRetry, timers } = mockTransport(t, [
    { status: 503 }, { status: 504 }, { status: 502 }, { status: 0 },
  ]);
  const rejected = assert.rejects(getYouTubeChannel({ accessToken }), { status: 502 });
  await nextRetry(500);
  await nextRetry(1000);
  await rejected;
  assert.equal(requests.length, 3);
  assert.equal(timers.size, 0);

  const controller = new AbortController();
  const stopped = assert.rejects(getYouTubeChannel({ accessToken, signal: controller.signal }), { name: 'AbortError' });
  await new Promise(setImmediate);
  assert.equal(timers.size, 1);
  controller.abort();
  await stopped;
  assert.equal(requests.length, 4);
  assert.equal(timers.size, 0);
});

test('retries only the session metadata before sending any video', async (t) => {
  const { requests, nextRetry } = mockTransport(t, [
    { status: 0 }, { status: 200, headers: { Location: sessionUrl } }, { status: 201, body: { id: 'video-1' } },
  ]);
  const options = uploadOptions();
  const sessions = [];
  const result = uploadToYouTube({
    ...options,
    onSession: (url) => {
      assert.deepEqual(requests.map(({ method }) => method), ['POST', 'POST']);
      sessions.push(url);
    },
  });
  await nextRetry(500);

  assert.equal((await result).id, 'video-1');
  assert.deepEqual(sessions, [sessionUrl]);
  assert.deepEqual(requests.map(({ method }) => method), ['POST', 'POST', 'PUT']);
  for (const request of requests.slice(0, 2)) assert.equal(JSON.parse(request.body).snippet.title, options.title);
  assert.equal(requests[2].url, sessionUrl);
  assert.equal(requests[2].body.size, options.blob.size);
});

test('does not retry authorization, validation, or playlist insertion errors', async (t) => {
  const { requests, timers } = mockTransport(t, [{ status: 401 }, { status: 400 }, { status: 503 }]);
  await assert.rejects(getYouTubeChannel({ accessToken }), { status: 401 });
  await assert.rejects(uploadToYouTube(uploadOptions()), /HTTP 400/);
  await assert.rejects(uploadToYouTube({ ...uploadOptions(), title: '' }), /タイトル/);
  await assert.rejects(addVideoToPlaylist({ accessToken, playlistId: 'playlist-1', videoId: 'video-1' }), { status: 503 });

  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'POST', 'POST']);
  assert.equal(timers.size, 0);
});

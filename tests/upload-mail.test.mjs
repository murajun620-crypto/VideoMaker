import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeGmail, sendUploadMail } from '../gmail.mjs';
import { UploadMailOutbox } from '../mail-notifications.mjs';

const clientId = 'mock.apps.googleusercontent.com';
const sender = 'sender@example.test';
const recipient = 'coach+match@example.test';
const authorization = { sender, token: 'mail-test-token', clientId };
const video = { id: 'TestVideo01', title: '準決勝 Ａ vs Ｂ', channelTitle: '試合チャンネル', privacy: 'unlisted' };

test('Gmail authorization asks for sending and sender email, and keeps the verified sender', async (t) => {
  const scopes = ['https://www.googleapis.com/auth/gmail.send', 'openid', 'https://www.googleapis.com/auth/userinfo.email'];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
    assert.equal(options.headers.Authorization, 'Bearer mail-test-token');
    return Response.json({ email: sender, email_verified: true });
  });
  const previousGoogle = globalThis.google;
  t.after(() => {
    if (previousGoogle === undefined) delete globalThis.google;
    else globalThis.google = previousGoogle;
  });
  let grantAll = true;
  globalThis.google = { accounts: { oauth2: {
    initTokenClient(options) {
      assert.equal(options.client_id, clientId);
      assert.deepEqual(options.scope.split(' '), scopes);
      assert.equal(options.include_granted_scopes, false);
      return {
        requestAccessToken() {
          options.callback({ access_token: authorization.token, expires_in: 3600, scope: grantAll ? scopes.join(' ') : scopes.slice(1).join(' ') });
        },
      };
    },
    hasGrantedAllScopes(response, ...required) {
      return required.every((scope) => response.scope.split(' ').includes(scope));
    },
  } } };

  const linked = await authorizeGmail(clientId);
  assert.equal(linked.sender, sender);
  assert.ok(linked.expiresAt > Date.now());
  grantAll = false;
  await assert.rejects(authorizeGmail(clientId), /Gmail へのアクセス/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('the sent email includes a plain YouTube URL and readable Japanese without accepting extra recipients', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer mail-test-token');
    const { raw } = JSON.parse(options.body);
    assert.match(raw, /^[\w-]+$/);
    const [headers, encodedBody] = Buffer.from(raw, 'base64url').toString('utf8').split('\r\n\r\n');
    assert.match(headers, /^From: sender@example\.test$/m);
    assert.match(headers, /^To: coach\+match@example\.test$/m);
    assert.match(headers, /^Content-Type: text\/plain; charset=UTF-8$/m);
    const encodedSubject = /^Subject: =\?UTF-8\?B\?([^?]+)\?=$/m.exec(headers)[1];
    assert.equal(Buffer.from(encodedSubject, 'base64').toString('utf8'), 'MatchCut | YouTube投稿完了');
    const body = Buffer.from(encodedBody, 'base64').toString('utf8');
    assert.match(body, /準決勝 Ａ vs Ｂ/);
    assert.match(body, /限定公開/);
    assert.match(body, /^https:\/\/www\.youtube\.com\/watch\?v=TestVideo01$/m);
    return Response.json({ id: 'gmail-message' });
  });
  await sendUploadMail({ authorization, recipient, video });
  await assert.rejects(sendUploadMail({ authorization, recipient: recipient + '\r\nBcc: other@example.test', video }), /アドレス/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('an expired Gmail token preserves pending notices and only the matching sender can deliver them', async () => {
  let current = authorization;
  const deliveries = [];
  const outbox = new UploadMailOutbox({
    getAuthorization: () => current,
    onChange() {},
    onExpired(expired) { if (current === expired) current = null; },
    async send({ authorization: auth, recipient: to, video: uploaded }) {
      deliveries.push([auth.token, to, uploaded.id]);
      if (auth === authorization) throw Object.assign(new Error('expired'), { status: 401 });
    },
  });
  assert.equal(outbox.enqueue(video, null), false);
  assert.equal(outbox.enqueue(video, { sender, recipient }), true);
  assert.equal(outbox.enqueue(video, { sender, recipient }), false);
  await outbox.deliver();
  assert.equal(outbox.entries.get(video.id).status, 'pending');
  current = { ...authorization, sender: 'another@example.test', token: 'another-account' };
  await outbox.deliver();
  assert.equal(deliveries.length, 1);
  current = { ...authorization, token: 'renewed' };
  await outbox.deliver();
  await outbox.deliver();
  assert.equal(outbox.entries.get(video.id).status, 'sent');
  assert.deepEqual(deliveries, [
    ['mail-test-token', recipient, video.id],
    ['renewed', recipient, video.id],
  ]);
});

test('a lost Gmail response is never retried automatically or with known failures', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('connection lost');
    if (attempts === 2) return new Response(null, { status: 403 });
    return Response.json({ id: 'retry-succeeded' });
  });
  const outbox = new UploadMailOutbox({
    getAuthorization: () => authorization,
    onChange() {},
    onExpired() { assert.fail('the token is valid'); },
  });
  outbox.enqueue(video, { sender, recipient });
  outbox.enqueue({ ...video, id: 'TestVideo02' }, { sender, recipient });
  await outbox.deliver();
  assert.equal(outbox.entries.get(video.id).status, 'uncertain');
  assert.equal(outbox.entries.get('TestVideo02').status, 'failed');
  await outbox.deliver();
  assert.equal(attempts, 2);
  await outbox.retryFailed();
  assert.equal(attempts, 3);
  assert.equal(outbox.entries.get('TestVideo02').status, 'sent');
  assert.equal(outbox.entries.get(video.id).status, 'uncertain');
});

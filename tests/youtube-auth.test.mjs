import assert from 'node:assert/strict';
import test from 'node:test';
import { requestYouTubeAccess } from '../youtube.mjs';

test('the channel authorization covers playlist reads, uploads and playlist additions in one request', async (t) => {
  const scope = 'https://www.googleapis.com/auth/youtube.force-ssl';
  const clientId = 'test.apps.googleusercontent.com';
  const previousGoogle = globalThis.google;
  t.after(() => {
    if (previousGoogle === undefined) delete globalThis.google;
    else globalThis.google = previousGoogle;
  });

  let requests = 0;
  let granted = true;
  globalThis.google = {
    accounts: {
      oauth2: {
        initTokenClient(options) {
          assert.equal(options.client_id, clientId);
          assert.equal(options.scope, scope);
          return {
            requestAccessToken() {
              requests += 1;
              options.callback({ access_token: 'test-token', scope: granted ? scope : '' });
            },
          };
        },
        hasGrantedAllScopes(response, ...requested) {
          return requested.every((item) => response.scope.split(' ').includes(item));
        },
      },
    },
  };

  assert.equal(await requestYouTubeAccess(clientId), 'test-token');
  assert.equal(requests, 1);
  granted = false;
  await assert.rejects(requestYouTubeAccess(clientId), /アクセスが許可されませんでした/);
  assert.equal(requests, 2);
});

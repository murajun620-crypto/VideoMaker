const IDENTITY_SCRIPT = 'https://accounts.google.com/gsi/client';
const CHANNEL_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/videos';
const UPLOAD_ORIGINS = ['https://www.googleapis.com', 'https://youtube.googleapis.com'];
const AUTHORIZATION_TIMEOUT = 90_000;
const CHUNK_BYTES = 8 * 1024 * 1024;
const RETRY_LIMIT = 5;
const SHORT_RETRY_DELAYS = [500, 1000];
const RETRYABLE_STATUSES = new Set([0, 429, 500, 502, 503, 504]);
const PRIVACY_VALUES = ['private', 'unlisted', 'public'];
export const DEFAULT_YOUTUBE_PRIVACY = 'unlisted';

let identityPromise;

function identityClient() {
  return globalThis.google?.accounts?.oauth2;
}

export function loadYouTubeIdentity() {
  const identity = identityClient();
  if (identity) return Promise.resolve(identity);
  if (identityPromise) return identityPromise;

  identityPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = IDENTITY_SCRIPT;
    script.async = true;

    const complete = () => {
      clearTimeout(timeout);
      const loadedIdentity = identityClient();
      if (loadedIdentity) {
        resolve(loadedIdentity);
        return;
      }
      script.remove();
      reject(new Error('Google の認証を読み込めませんでした。通信を確認して、もう一度お試しください。'));
    };

    const timeout = setTimeout(complete, 20000);
    script.addEventListener('load', complete, { once: true });
    script.addEventListener('error', complete, { once: true });
    document.head.append(script);
  }).catch((error) => {
    identityPromise = undefined;
    throw error;
  });

  return identityPromise;
}

// Trigger this from a click after loadYouTubeIdentity has finished, while the popup can open.
export function requestGoogleAccess(clientId, { scopes, service, signal }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = clientId?.trim();
    if (!id || !/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) {
      throw new Error('Google の OAuth クライアント ID を入力してください。');
    }
    const identity = identityClient();
    if (!identity) throw new Error('Google の認証を読み込んでいます。少し待ってからお試しください。');

    let settled = false;
    const abort = () => finish(signal.reason ?? new DOMException('中止しました。', 'AbortError'));
    const finish = (error, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(response);
    };
    const timeout = setTimeout(() => finish(new DOMException(
      'Google の認証画面から応答がありませんでした。白い画面が開いている場合は閉じて再試行してください。',
      'TimeoutError',
    )), AUTHORIZATION_TIMEOUT);

    signal?.addEventListener('abort', abort, { once: true });
    try {
      const client = identity.initTokenClient({
        client_id: id,
        scope: scopes.join(' '),
        include_granted_scopes: false,
        callback: (response) => {
          if (settled) return;
          if (response?.error === 'origin_mismatch') {
            finish(new Error('Google Cloud の「承認済みの JavaScript 生成元」に、このページのオリジンを登録してください。'));
            return;
          }
          if (response?.error === 'admin_policy_enforced') {
            finish(new Error('Google アカウントの管理ポリシーでこの連携が制限されています。管理者に確認してください。'));
            return;
          }
          if (response?.error === 'access_denied') {
            finish(new Error('Google の認証は許可されませんでした。テスト中のアプリでは Google Auth Platform の「対象」でアカウントをテストユーザーに追加してください。'));
            return;
          }
          if (!response?.access_token || response.error || !identity.hasGrantedAllScopes(response, ...scopes)) {
            finish(new Error(`この操作に必要な ${service} へのアクセスが許可されませんでした。`));
            return;
          }
          finish(null, response);
        },
        error_callback: (error) => {
          if (settled) return;
          if (error?.type === 'popup_closed') {
            finish(new DOMException('Google の認証画面を閉じました。', 'AbortError'));
            return;
          }
          if (error?.type === 'popup_failed_to_open') {
            finish(new Error('Google の認証画面を開けませんでした。ポップアップの設定を確認してください。'));
            return;
          }
          finish(new Error('Google の認証を続けられませんでした。画面を閉じて再試行してください。'));
        },
      });
      client.requestAccessToken({ prompt: 'select_account' });
    } catch (error) {
      finish(error);
    }
  });
}

export async function requestYouTubeAccess(clientId, { signal } = {}) {
  const { access_token } = await requestGoogleAccess(clientId, { scopes: [CHANNEL_SCOPE], service: 'YouTube', signal });
  return access_token;
}

export async function revokeYouTubeAccess(accessToken) {
  if (!accessToken) return;
  const identity = await loadYouTubeIdentity();
  await new Promise((resolve, reject) => {
    const failure = () => new Error('連携を解除できませんでした。Google アカウントの接続済みアプリから解除できます。');
    const timeout = setTimeout(() => reject(failure()), 20000);
    try {
      identity.revoke(accessToken, (response) => {
        clearTimeout(timeout);
        if (response?.successful) resolve();
        else reject(failure());
      });
    } catch {
      clearTimeout(timeout);
      reject(failure());
    }
  });
}

export function validateYouTubeUpload({ title, description = '', privacy = DEFAULT_YOUTUBE_PRIVACY, madeForKids }) {
  if (typeof title !== 'string' || !title.trim() || [...title].length > 100 || /[<>]/.test(title)) {
    throw new Error('YouTube のタイトルは 1〜100 文字で入力し、< と > は除いてください。');
  }
  if (typeof description !== 'string' || new TextEncoder().encode(description).length > 5000 || /[<>]/.test(description)) {
    throw new Error('YouTube の説明は UTF-8 で 5,000 バイト以内にし、< と > は除いてください。');
  }
  if (!PRIVACY_VALUES.includes(privacy)) throw new Error('YouTube の公開範囲を選択してください。');
  if (typeof madeForKids !== 'boolean') throw new Error('子ども向けの動画かどうかを選択してください。');
}

function request(method, url, { headers, body, signal, onProgress, timeout = 30000 }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open(method, url);
    xhr.timeout = timeout;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (onProgress) xhr.upload.addEventListener('progress', (event) => onProgress(event.loaded));
    xhr.onload = xhr.onerror = xhr.ontimeout = () => resolve(xhr);
    xhr.onabort = () => reject(signal?.reason ?? new DOMException('アップロードを中止しました。', 'AbortError'));
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      xhr.send(body);
    } catch (error) {
      signal?.removeEventListener('abort', abort);
      reject(error);
    }
  });
}

async function requestWithShortRetries(method, url, options) {
  let response = await request(method, url, options);
  for (const delay of SHORT_RETRY_DELAYS) {
    if (!RETRYABLE_STATUSES.has(response.status)) break;
    await waitForRetry(delay, options.signal);
    response = await request(method, url, options);
  }
  return response;
}

function readResponse(response) {
  try {
    return JSON.parse(response.responseText);
  } catch {
    return null;
  }
}

function uploadError(response) {
  const { status } = response;
  const reason = readResponse(response)?.error?.errors?.[0]?.reason;
  if (!status) return new Error('YouTube と通信できませんでした。接続を確認してください。');
  if (status === 401) return Object.assign(new Error('Google の認証が切れました。投稿先のチャンネルを選び直してください。'), { status });
  if (reason === 'uploadLimitExceeded') return new Error('この YouTube チャンネルのアップロード上限に達しました。');
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') return new Error('YouTube API の利用上限に達しました。');
  if (reason === 'youtubeSignupRequired' || reason === 'channelNotFound') return new Error('選択した Google アカウントに YouTube チャンネルが見つかりません。');
  if (reason === 'accessNotConfigured' || reason === 'insufficientPermissions') return new Error('YouTube Data API の有効化と Google の認証設定を確認してください。');
  if (status === 404 || status === 410) return new Error('YouTube のアップロードセッションが終了しました。もう一度アップロードしてください。');
  return new Error(`YouTube にアップロードできませんでした（HTTP ${status}）。`);
}

async function youtubeData(resource, params, accessToken, signal, body) {
  const url = new URL(`https://www.googleapis.com/youtube/v3/${resource}`);
  url.search = new URLSearchParams(params).toString();
  const headers = { Authorization: `Bearer ${accessToken}` };
  if (body) headers['Content-Type'] = 'application/json';
  const response = body
    ? await request('POST', url, { headers, body: JSON.stringify(body), signal })
    : await requestWithShortRetries('GET', url, { headers, signal });
  const data = readResponse(response);
  if (response.status >= 200 && response.status < 300 && data) return data;
  const reason = data?.error?.errors?.[0]?.reason;
  let message = 'YouTubeのデータを取得・更新できませんでした。';
  if (!response.status) message = 'YouTubeと通信できませんでした。接続を確認してください。';
  else if (response.status === 401) message = 'Googleの認証が切れました。同じチャンネルで再認証してください。';
  else if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') message = 'YouTube APIの利用上限に達しました。';
  else if (reason === 'playlistContainsMaximumNumberOfVideos') message = '再生リストの動画数が上限に達しています。';
  else if (response.status === 403) message = 'この操作が許可されませんでした。チャンネルとGoogleの許可内容を確認してください。';
  else if (response.status === 404) message = '対象の動画または再生リストが見つかりませんでした。';
  throw Object.assign(new Error(message), { status: response.status });
}

export async function getYouTubeChannel({ accessToken, signal }) {
  const data = await youtubeData('channels', {
    part: 'snippet', mine: 'true', maxResults: '2', fields: 'nextPageToken,items(id,snippet(title,customUrl))',
  }, accessToken, signal);
  if (!data.items?.length) throw new Error('このアカウントのYouTubeチャンネルが見つかりません。Googleで投稿先を選び直してください。');
  const [item] = data.items;
  if (data.items.length !== 1 || data.nextPageToken || !item.id || !item.snippet?.title) {
    throw new Error('投稿先のチャンネルを特定できませんでした。Googleで使用するチャンネルを選び直してください。');
  }
  const slug = item.snippet.customUrl || '';
  return { id: item.id, title: item.snippet.title, handle: slug.startsWith('@') ? slug : '' };
}

export async function listYouTubePlaylists({ accessToken, signal }) {
  const params = { part: 'snippet', mine: 'true', maxResults: '50', fields: 'nextPageToken,items(id,snippet/title)' };
  const playlists = new Map();
  const pages = new Set();
  for (;;) {
    const page = await youtubeData('playlists', params, accessToken, signal);
    for (const item of page.items ?? []) {
      if (item.id && item.snippet?.title) playlists.set(item.id, { id: item.id, title: item.snippet.title });
    }
    if (!page.nextPageToken) return [...playlists.values()];
    if (pages.has(page.nextPageToken)) throw new Error('再生リストの続きが取得できませんでした。読み込み直してください。');
    pages.add(page.nextPageToken);
    params.pageToken = page.nextPageToken;
  }
}

export async function addVideoToPlaylist({ accessToken, playlistId, videoId, signal, checkExisting = false }) {
  if (checkExisting) {
    // The server may have committed the earlier insert even if its response was lost.
    const page = await youtubeData('playlistItems', { part: 'id', playlistId, videoId, maxResults: '1' }, accessToken, signal);
    if (page.items?.length) return;
  }
  await youtubeData('playlistItems', { part: 'snippet' }, accessToken, signal, {
    snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } },
  });
}

function waitForRetry(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // On wake, the network adapter may take longer to reconnect than the retry delay.
    const offline = globalThis.navigator?.onLine === false && typeof globalThis.addEventListener === 'function';
    const timeout = setTimeout(finish, offline ? Math.max(milliseconds, 30000) : milliseconds);
    function cleanup() {
      clearTimeout(timeout);
      if (offline) globalThis.removeEventListener('online', finish);
      signal?.removeEventListener('abort', abort);
    }
    function finish() {
      cleanup();
      resolve();
    }
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException('アップロードを中止しました。', 'AbortError'));
    };
    if (offline) globalThis.addEventListener('online', finish, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function uploadToYouTube({
  blob, accessToken, title, description = '', privacy = DEFAULT_YOUTUBE_PRIVACY, madeForKids, signal, onProgress = () => {},
  sessionUrl, onSession,
}) {
  validateYouTubeUpload({ title, description, privacy, madeForKids });
  if (!(blob instanceof Blob) || !blob.size) throw new Error('アップロードする MP4 がありません。');
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('Google アカウントを認証してください。');

  const uploadUrl = new URL(UPLOAD_ENDPOINT);
  uploadUrl.search = new URLSearchParams({ part: 'snippet,status', uploadType: 'resumable' }).toString();
  const authorization = { Authorization: `Bearer ${accessToken}` };
  const mimeType = 'video/mp4';
  const size = blob.size;
  const metadata = { snippet: { title, description }, status: { privacyStatus: privacy, selfDeclaredMadeForKids: madeForKids } };
  onProgress(0);
  let location = sessionUrl;
  if (!location) {
    // This request sends only metadata. Video bytes are sent to the session URL by PUT.
    const initial = await requestWithShortRetries('POST', uploadUrl, {
      headers: { ...authorization, 'Content-Type': 'application/json', 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(size) },
      body: JSON.stringify(metadata),
      signal,
    });
    if (initial.status !== 200 && initial.status !== 201) throw uploadError(initial);
    location = initial.getResponseHeader('Location');
  }

  if (!location) throw new Error('YouTube からアップロード先を取得できませんでした。');
  const session = new URL(location, uploadUrl);
  if (!UPLOAD_ORIGINS.includes(session.origin) || session.pathname !== uploadUrl.pathname || session.username || session.password) {
    throw new Error('YouTube から予期しないアップロード先が返されました。');
  }
  if (!sessionUrl) onSession?.(session.href);

  let offset = 0;
  let retries = 0;
  let checkingStatus = Boolean(sessionUrl);
  for (;;) {
    const end = Math.min(offset + CHUNK_BYTES, size);
    const probe = checkingStatus || offset === size;
    const response = await request('PUT', session, {
      headers: {
        ...authorization,
        'Content-Type': mimeType,
        'Content-Range': probe ? `bytes */${size}` : `bytes ${offset}-${end - 1}/${size}`,
      },
      body: probe ? null : blob.slice(offset, end, mimeType),
      signal,
      timeout: probe ? 30000 : 300000,
      onProgress: probe ? undefined : (loaded) => onProgress(Math.min((offset + loaded) / size, 0.99)),
    });

    if (response.status === 200 || response.status === 201) {
      const video = readResponse(response);
      if (!video?.id) throw Object.assign(
        new Error('YouTube から動画 ID を取得できませんでした。YouTube Studio で投稿状況を確認してください。'),
        { code: 'YOUTUBE_UPLOAD_UNCERTAIN' },
      );
      onProgress(1);
      return { id: video.id, url: `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`, privacy: video.status?.privacyStatus ?? privacy };
    }

    if (response.status === 308) {
      const range = response.getResponseHeader('Range');
      const match = /^bytes\s*=\s*0-(\d+)$/i.exec(range ?? '');
      const received = match ? Number(match[1]) + 1 : 0;
      if ((range && !match) || received < offset || received > size || (!probe && received > end)) {
        throw new Error('YouTube からアップロードの進行状況を取得できませんでした。');
      }
      checkingStatus = false;
      if (received > offset) {
        offset = received;
        retries = 0;
        onProgress(Math.min(offset / size, 0.99));
        continue;
      }
      if (probe && offset < size) continue;
    } else if ((sessionUrl || onSession) && (response.status === 404 || response.status === 410)) {
      throw Object.assign(
        new Error('前回のアップロードを確認できません。重複投稿を避けるため、YouTube Studio で投稿済みか確認してください。'),
        { code: 'YOUTUBE_UPLOAD_UNCERTAIN', status: response.status },
      );
    } else if (!RETRYABLE_STATUSES.has(response.status)) {
      throw uploadError(response);
    }

    if (retries === RETRY_LIMIT) throw uploadError(response);
    await waitForRetry(1000 * 2 ** retries + Math.random() * 500, signal);
    retries += 1;
    checkingStatus = true;
  }
}

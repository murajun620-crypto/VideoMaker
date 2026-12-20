import { requestGoogleAccess } from './youtube.mjs?v=9';

const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const REQUEST_TIMEOUT = 30_000;
const PRIVACY_LABELS = { private: '非公開', unlisted: '限定公開', public: '公開' };
const ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function mailAddress(value) {
  const address = typeof value === 'string' ? value.trim() : '';
  if (address.length > 254 || address.indexOf('@') > 64 || !ADDRESS.test(address)) {
    throw new Error('メールアドレスを1件入力してください。');
  }
  return address;
}

export async function authorizeGmail(clientId, signal) {
  const { access_token: token, expires_in } = await requestGoogleAccess(clientId, {
    scopes: [GMAIL_SEND_SCOPE, 'openid', EMAIL_SCOPE], service: 'Gmail', signal,
  });
  const expiresAt = Date.now() + Number(expires_in) * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('Gmailの認証を確認できませんでした。');
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
  const response = await fetch(USERINFO, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error('送信元のGoogleアカウントを確認できませんでした。');
  const account = await response.json();
  if (account.email_verified !== true) throw new Error('確認済みのメールアドレスがあるGoogleアカウントを選んでください。');
  return { sender: mailAddress(account.email), token, expiresAt, clientId };
}

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
}

function uploadMessage({ sender, recipient, video }) {
  const from = mailAddress(sender);
  const to = mailAddress(recipient);
  if (typeof video.id !== 'string' || !video.id || video.id.length > 64 || /[^\w-]/.test(video.id)) {
    throw new Error('YouTubeの動画IDを確認できませんでした。');
  }
  const body = [
    'YouTubeへのアップロードが完了しました。',
    '',
    `動画　${video.title}`,
    `チャンネル　${video.channelTitle}`,
    `公開設定　${PRIVACY_LABELS[video.privacy] ?? 'YouTube Studioで確認'}`,
    '',
    `https://www.youtube.com/watch?v=${video.id}`,
  ].join('\r\n');
  const message = [
    `Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`,
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${base64('MatchCut | YouTube投稿完了')}?=`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...base64(body).match(/.{1,76}/g),
    '',
  ].join('\r\n');
  return base64(message).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function uncertainMailSend() {
  return Object.assign(new Error('送信結果を確認できませんでした。Gmailの「送信済み」を確認してください。'), { uncertain: true });
}

export async function sendUploadMail({ authorization, recipient, video }) {
  const raw = uploadMessage({ sender: authorization.sender, recipient, video });
  let response;
  try {
    response = await fetch(SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authorization.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
      credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
  } catch {
    throw uncertainMailSend();
  }
  if (response.status >= 500 || response.status === 408) throw uncertainMailSend();
  if (!response.ok) {
    const status = response.status;
    const message = status === 403
      ? 'Gmailへの送信が許可されませんでした。Gmail APIの有効化と送信権限を確認してください。'
      : `Gmailへの送信に失敗しました（HTTP ${status}）。`;
    throw Object.assign(new Error(message), { status });
  }
  const result = await response.json().catch(() => null);
  if (!result?.id) throw uncertainMailSend();
}

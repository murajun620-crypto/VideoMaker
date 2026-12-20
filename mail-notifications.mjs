import { authorizeGmail, mailAddress, sendUploadMail } from './gmail.mjs';
import { loadYouTubeIdentity } from './youtube.mjs?v=9';

const settingsKey = 'matchcut-upload-mail';
const sameAddress = (left, right) => left?.toLowerCase() === right?.toLowerCase();

export class UploadMailOutbox {
  entries = new Map();
  #draining = false;
  #getAuthorization;
  #onExpired;
  #onChange;
  #send;

  constructor({ getAuthorization, onExpired, onChange, send = sendUploadMail }) {
    this.#getAuthorization = getAuthorization;
    this.#onExpired = onExpired;
    this.#onChange = onChange;
    this.#send = send;
  }

  enqueue(video, settings) {
    if (!settings || !video.id || this.entries.has(video.id)) return false;
    this.entries.set(video.id, { video: { ...video }, ...settings, status: 'pending', error: '' });
    return true;
  }

  cancelWaiting() {
    for (const entry of this.entries.values()) {
      if (entry.status === 'pending' || entry.status === 'failed') entry.status = 'cancelled';
    }
  }

  retryFailed() {
    for (const entry of this.entries.values()) {
      if (entry.status === 'failed') entry.status = 'pending';
    }
    return this.deliver();
  }

  async deliver() {
    if (this.#draining) return;
    this.#draining = true;
    try {
      for (const entry of this.entries.values()) {
        if (entry.status !== 'pending') continue;
        const authorization = this.#getAuthorization(entry);
        if (!authorization || !sameAddress(authorization.sender, entry.sender)) continue;
        entry.status = 'sending';
        this.#onChange();
        try {
          await this.#send({ authorization, recipient: entry.recipient, video: entry.video });
          entry.status = 'sent';
          entry.error = '';
        } catch (error) {
          if (error.status === 401) {
            entry.status = 'pending';
            this.#onExpired(authorization);
            break;
          }
          entry.status = error.uncertain ? 'uncertain' : 'failed';
          entry.error = error.message;
        }
        this.#onChange();
      }
    } finally {
      this.#draining = false;
      this.#onChange();
    }
  }
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(settingsKey));
    if (saved) return { recipient: mailAddress(saved.recipient), sender: mailAddress(saved.sender) };
  } catch { /* Missing or invalid settings leave notifications off. */ }
  return null;
}

export function setupUploadMail({ getClientId, setNotice, onChange }) {
  const byId = (id) => document.getElementById(id);
  const dialog = byId('mail-dialog');
  const form = byId('mail-form');
  const enabled = byId('mail-enabled');
  const recipient = byId('mail-recipient');
  const connect = byId('connect-gmail');
  const retry = byId('retry-mail');
  const history = byId('mail-history');
  let settings = loadSettings();
  let authorization;
  let connecting;
  let identityReady = false;
  let loadingIdentity = false;

  function currentAuthorization() {
    if (authorization && authorization.clientId === getClientId() && authorization.expiresAt > Date.now()) return authorization;
    return null;
  }

  const outbox = new UploadMailOutbox({
    getAuthorization(entry) {
      if (!settings || settings.recipient !== entry.recipient || !sameAddress(settings.sender, entry.sender)) return null;
      return currentAuthorization();
    },
    onExpired(expired) {
      if (expired === authorization) authorization = undefined;
    },
    onChange: render,
  });

  function status(id) {
    const entry = outbox.entries.get(id);
    if (!entry) return '';
    switch (entry.status) {
      case 'sent': return `${entry.recipient} にメールを送信しました。`;
      case 'sending': return `${entry.recipient} にメールを送信中…`;
      case 'pending': return `${entry.recipient} へのメールを保留中です。${currentAuthorization() ? '' : '「メール通知」からGmailを連携してください。'}`;
      case 'failed':
      case 'uncertain': return entry.error;
      case 'cancelled': return '通知設定が変更されたため、メール送信を取り消しました。';
      default: return '';
    }
  }

  function render() {
    const ready = currentAuthorization();
    const entries = Array.from(outbox.entries.values());
    const pending = entries.filter(({ status }) => status === 'pending').length;
    const failed = entries.filter(({ status }) => status === 'uncertain' || status === 'failed').length;
    const sent = entries.filter(({ status }) => status === 'sent').length;
    const sending = entries.some(({ status }) => status === 'sending');
    const authorized = ready && sameAddress(settings?.sender, ready.sender);
    const summary = [
      sent ? `メール送信済み ${sent}件` : '',
      sending ? 'メール送信中…' : '',
      pending ? `メール保留 ${pending}件` : '',
      failed ? `メール要確認 ${failed}件` : '',
    ].filter(Boolean).join(' · ');
    const needsLink = settings && !authorized ? '「メール通知」から送信元のGmailを連携してください。' : '';
    setNotice('mail-summary', [summary, needsLink].filter(Boolean).join(' '), Boolean(failed || needsLink));

    const clientConfigured = Boolean(getClientId());
    const connectingNow = Boolean(connecting);
    connect.disabled = !clientConfigured || !identityReady || connectingNow || sending;
    connect.textContent = authorized ? '送信元のGmailを選び直す' : '送信元のGmailを連携';
    byId('mail-save').disabled = connectingNow || sending;
    retry.hidden = !entries.some(({ status }) => status === 'failed');
    retry.disabled = !authorized || sending || connectingNow;
    setNotice('mail-sender', !clientConfigured ? '先に「YouTube連携」でOAuthクライアントIDを入力してください。'
      : loadingIdentity ? 'Googleの認証を読み込んでいます…'
        : ready ? `送信元　${ready.sender}` : settings ? `保存済みの送信元　${settings.sender}（未認証）` : '送信元のGmailを選んでください。');
    if (dialog.open) {
      history.replaceChildren(...entries.map(({ video }) => {
        const item = document.createElement('li');
        item.textContent = `${video.title} · ${status(video.id)}`;
        return item;
      }));
      history.hidden = !entries.length;
      byId('mail-tab-note').hidden = !pending && !failed;
    }
    onChange();
  }

  byId('mail-settings').addEventListener('click', async () => {
    enabled.checked = Boolean(settings);
    recipient.value = settings?.recipient ?? currentAuthorization()?.sender ?? '';
    setNotice('mail-message', '');
    dialog.showModal();
    const loadIdentity = Boolean(getClientId()) && !identityReady;
    loadingIdentity = loadIdentity;
    render();
    if (loadIdentity) {
      try {
        await loadYouTubeIdentity();
        identityReady = true;
      } catch (error) {
        setNotice('mail-message', error.message, true);
      } finally {
        loadingIdentity = false;
        render();
      }
    }
  });
  byId('close-mail').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => connecting?.abort());

  connect.addEventListener('click', async () => {
    if (connect.disabled) return;
    const clientId = getClientId();
    const attempt = new AbortController();
    connecting = attempt;
    setNotice('mail-message', 'Googleで送信元のアカウントを選んでください。');
    render();
    try {
      const linked = await authorizeGmail(clientId, attempt.signal);
      attempt.signal.throwIfAborted();
      if (clientId !== getClientId()) return;
      authorization = linked;
      if (!recipient.value) recipient.value = linked.sender;
      const differentSender = settings && !sameAddress(settings.sender, linked.sender);
      setNotice('mail-message', differentSender
        ? '保存済みの送信元と異なります。このアカウントを使う場合は通知設定を保存してください。'
        : 'Gmailを連携しました。');
      if (!differentSender) await outbox.deliver();
    } catch (error) {
      if (!attempt.signal.aborted) setNotice('mail-message', error.message, error.name !== 'AbortError');
    } finally {
      if (connecting === attempt) connecting = undefined;
      render();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (byId('mail-save').disabled) return;
    let next = null;
    if (enabled.checked) {
      try {
        const address = mailAddress(recipient.value);
        const sender = currentAuthorization()?.sender ?? settings?.sender;
        if (!sender) throw new Error('送信元のGmailを連携してください。');
        next = { recipient: address, sender };
      } catch (error) {
        setNotice('mail-message', error.message, true);
        return;
      }
    }
    if (settings?.recipient !== next?.recipient || !sameAddress(settings?.sender, next?.sender)) outbox.cancelWaiting();
    settings = next;
    try {
      if (settings) localStorage.setItem(settingsKey, JSON.stringify(settings));
      else localStorage.removeItem(settingsKey);
      setNotice('mail-message', settings ? 'メール通知をオンにしました。' : 'メール通知をオフにしました。');
    } catch {
      setNotice('mail-message', 'このタブに設定しました。ブラウザに設定を保存できませんでした。');
    }
    render();
  });
  retry.addEventListener('click', () => { void outbox.retryFailed(); });

  // Only retain notification details in this tab. Warn while a Gmail send is in progress.
  window.addEventListener('beforeunload', (event) => {
    if (Array.from(outbox.entries.values()).some(({ status }) => status === 'sending' || status === 'pending')) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  render();
  return {
    posted(video) {
      if (outbox.enqueue(video, settings)) void outbox.deliver();
    },
    status,
    render,
  };
}

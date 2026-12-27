import { createHighlightPrompt, highlightTitle, jerseyNumber, mp4Folder, mp4Path, unquotePath } from './highlight-prompt.mjs';

function destination(name, id) {
  return name && id ? `${name}（${id}）` : name || id || '';
}

export function setupHighlightDialog() {
  const byId = (id) => document.getElementById('highlight-' + id);
  const dialog = byId('dialog');
  const form = byId('form');
  const path = byId('path');
  const picker = byId('picker');
  const save = byId('save');
  const preview = byId('prompt');
  const review = byId('review');
  const message = byId('message');
  const fields = form.elements;
  const drafts = new WeakMap();
  let folder = /^Win/i.test(navigator.platform) ? '%USERPROFILE%\\Downloads' : '~/Downloads';
  let lastNumber = '';
  let source;
  let defaults;
  let picked;

  function notice(text, error = false) {
    message.textContent = text;
    message.dataset.error = String(error);
  }

  function refresh() {
    const values = Object.fromEntries(new FormData(form));
    const { player, matchup, detail } = highlightTitle(values);
    byId('player').textContent = player;
    byId('matchup').textContent = matchup;
    byId('detail').textContent = detail;
    byId('destination').textContent = [
      fields.privacy.selectedOptions[0].textContent,
      values.channel.trim() || '投稿時にチャンネルを確認',
      values.playlist.trim(),
    ].filter(Boolean).join(' · ');
    notice('自チームのスタッツと相手の合計点を集計し、ハイライトだけを投稿する依頼文です。');
    if (source.key) {
      // If the original match is posted later, reflect its destination on
      // reopen unless the user chose a different one for the highlight.
      const draft = { ...values };
      if (draft.channel === defaults.channel) {
        delete draft.channel;
        if (draft.playlist === defaults.playlist) delete draft.playlist;
      }
      if (draft.privacy === defaults.privacy) delete draft.privacy;
      drafts.set(source.key, draft);
    }
    const size = source.size ?? (picked?.path === unquotePath(values.path) ? picked.size : undefined);
    try {
      preview.value = createHighlightPrompt(values, { size, titleDuration: source.titleDuration });
    } catch (error) {
      if (!error.field) throw error;
      preview.value = '';
      preview.placeholder = error.message;
      return error;
    }
  }

  document.getElementById('close-highlight').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    source = null;
    defaults = null;
    picked = null;
    preview.value = '';
    save.removeAttribute('href');
    form.reset();
  });
  byId('select').addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const file = picker.files[0];
    picker.value = '';
    if (!file) return;
    if (!file.size || !/\.mp4$/i.test(file.name)) {
      notice('空でないMP4ファイルを選んでください。', true);
      return;
    }
    if (source.size && file.size !== source.size) {
      notice('この試合の書き出しサイズと異なります。保存が完了したMP4を確認してください。', true);
      return;
    }
    path.value = mp4Path(mp4Folder(path.value) || folder, file.name);
    picked = { path: path.value, size: file.size };
    refresh();
    notice('ファイル名を反映しました。保存先のフォルダも確認してください。');
  });
  form.addEventListener('input', (event) => {
    if (event.target === fields.channel) fields.playlist.value = '';
    if (event.target !== picker) refresh();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    path.value = unquotePath(path.value);
    const error = refresh();
    if (error) {
      notice(error.message, true);
      fields.namedItem(error.field).focus();
      return;
    }
    const prompt = preview.value;
    const current = source;
    const unchanged = () => dialog.open && current === source && prompt === preview.value;
    lastNumber = jerseyNumber(fields.number.value);
    folder = mp4Folder(path.value);
    try {
      await navigator.clipboard.writeText(prompt);
      if (unchanged()) notice('コピーしました。MP4を保存したPCのCodexに貼り付けて送信してください。');
    } catch {
      if (!unchanged()) return;
      review.open = true;
      preview.focus();
      preview.select();
      notice('依頼文を選択しました。コピーしてCodexに貼り付けてください。');
    }
  });

  return function openHighlight(options = {}) {
    source = options;
    picked = null;
    const { key, filename = '', match = {}, youtube = {}, downloadUrl } = options;
    const draft = key && drafts.get(key);
    defaults = {
      path: mp4Path(folder, filename), number: lastNumber, team: match.team,
      opponent: match.opponent, date: match.date, round: match.round, title: match.title,
      channel: destination(youtube.channelTitle, youtube.channelId),
      playlist: destination(youtube.playlistTitle, youtube.playlistId),
      privacy: youtube.privacy === 'private' ? 'private' : 'unlisted',
    };
    form.reset();
    for (const [key, value] of Object.entries({ ...defaults, ...draft })) fields.namedItem(key).value = value ?? '';
    for (const section of form.querySelectorAll('details')) section.open = false;
    save.hidden = !downloadUrl;
    if (downloadUrl) {
      save.href = downloadUrl;
      save.download = filename;
    }
    refresh();
    dialog.showModal();
    (filename ? fields.number : path).focus();
    form.querySelector('.dialog-content').scrollTop = 0;
  };
}

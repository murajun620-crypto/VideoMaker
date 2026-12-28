import { createHighlightPrompt, highlightTitle, jerseyNumber, mp4Folder, mp4Path, unquotePath } from './highlight-prompt.mjs';
import { legacyMp4Match, matchFields, readMp4Match } from './mp4-match.mjs';

function destination(name, id) {
  return name && id ? `${name}（${id}）` : name || id || '';
}

export function setupHighlightDialog({ getDestination, getDefaultDestination }) {
  const byId = (id) => document.getElementById('highlight-' + id);
  const dialog = byId('dialog');
  const form = byId('form');
  const path = byId('path');
  const picker = byId('picker');
  const save = byId('save');
  const preview = byId('prompt');
  const review = byId('review');
  const message = byId('message');
  const matchNote = byId('match-note');
  const copy = byId('copy');
  const fields = form.elements;
  const drafts = new WeakMap();
  let folder = /^Win/i.test(navigator.platform) ? '%USERPROFILE%\\Downloads' : '~/Downloads';
  let lastNumber = '';
  let source;
  let defaults;
  let picked;
  let reading;
  let destinationHint;
  let destinationEdited;
  let privacyEdited;

  function destinationFields(youtube) {
    const chosen = youtube?.channelId ? youtube : null;
    const target = chosen ?? getDefaultDestination();
    destinationHint = chosen ? 'このMP4の投稿先' : target.channelId ? '前回の投稿先（要確認）' : '';
    return {
      channel: destination(target.channelTitle, target.channelId),
      playlist: destination(target.playlistTitle, target.playlistId),
      privacy: youtube?.privacy === 'private' ? 'private' : 'unlisted',
    };
  }

  function notice(text, error = false) {
    message.textContent = text;
    message.dataset.error = String(error);
  }

  function showMatchNote(text = '') {
    matchNote.textContent = text;
    matchNote.hidden = !text;
  }

  function setReading(request = null) {
    reading = request;
    copy.disabled = Boolean(request);
    for (const key of ['path', 'channel', 'playlist', 'privacy', ...matchFields]) {
      fields.namedItem(key).disabled = Boolean(request);
    }
  }

  function refresh() {
    if (reading) return;
    const values = Object.fromEntries(new FormData(form));
    const { player, matchup, detail } = highlightTitle(values);
    byId('player').textContent = player;
    byId('matchup').textContent = matchup;
    byId('detail').textContent = detail;
    byId('destination').textContent = [
      destinationEdited ? '' : destinationHint,
      fields.privacy.selectedOptions[0].textContent,
      values.channel.trim() || '投稿時にチャンネルを確認',
      values.playlist.trim(),
    ].filter(Boolean).join(' · ');
    notice('自チームのスタッツと相手の合計点を集計し、ハイライトだけを投稿する依頼文です。');
    if (source.key) {
      // If the original match is posted later, reflect its destination on
      // reopen unless the user chose a different one for the highlight.
      const draft = { ...values };
      if (draft.channel === defaults.channel && draft.playlist === defaults.playlist) {
        delete draft.channel;
        delete draft.playlist;
      }
      if (draft.privacy === defaults.privacy) delete draft.privacy;
      drafts.set(source.key, draft);
    }
    const sameFile = picked?.filename === unquotePath(values.path).split(/[\\/]/).at(-1);
    const size = source.size ?? (sameFile ? picked.size : undefined);
    try {
      preview.value = createHighlightPrompt(values, { size, titleDuration: picked?.titleDuration ?? source.titleDuration });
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
    setReading();
    source = null;
    defaults = null;
    picked = null;
    preview.value = '';
    save.removeAttribute('href');
    form.reset();
  });
  byId('select').addEventListener('click', () => picker.click());
  picker.addEventListener('change', async () => {
    const file = picker.files[0];
    picker.value = '';
    if (!file || !dialog.open) return;
    setReading();
    refresh();
    if (!file.size || !/\.mp4$/i.test(file.name)) {
      notice('空でないMP4ファイルを選んでください。', true);
      return;
    }
    if (source.size && file.size !== source.size) {
      notice('この試合の書き出しサイズと異なります。保存が完了したMP4を確認してください。', true);
      return;
    }
    // A second selection or closing the dialog cancels the first result.
    const request = {};
    setReading(request);
    preview.value = '';
    notice('MP4から試合情報を読み込んでいます…');
    let info, youtube;
    try {
      info = await readMp4Match(file);
      if (reading === request && !source.key) youtube = await getDestination(file);
    } catch {
      if (reading !== request) return;
      setReading();
      refresh();
      notice('MP4を読み込めませんでした。保存が完了してから選び直してください。', true);
      return;
    }
    if (reading !== request || !dialog.open) return;
    setReading();
    if (source.key && info && matchFields.some(key => info.match[key] !== source.match[key])) {
      refresh();
      notice('書き出した試合と情報が異なります。別の試合は画面上部の「ハイライト」から選んでください。', true);
      return;
    }
    if (!source.key) {
      const { match, from } = info ? { match: info.match, from: 'mp4' } : legacyMp4Match(file.name, source.match);
      const changed = picked && (picked.filename !== file.name || picked.size !== file.size
        || picked.channelId !== youtube?.channelId || picked.playlistId !== youtube?.playlistId);
      if (changed) {
        for (const key of ['color', 'awayColor', 'periods', 'reference']) fields.namedItem(key).value = '';
        destinationEdited = false;
        privacyEdited = false;
      }
      const target = destinationFields(youtube);
      if (!destinationEdited) {
        fields.channel.value = target.channel;
        fields.playlist.value = target.playlist;
      }
      if (!privacyEdited) fields.privacy.value = target.privacy;
      for (const key of matchFields) fields.namedItem(key).value = match[key];
      showMatchNote({
        mp4: 'MP4から書き出し時の試合情報を読み込みました。',
        filename: 'ファイル名から試合情報を推定しました。試合日などを確認してください。',
        editor: 'MP4に試合情報がないため、編集中の内容を仮入力しました。試合が合っているか確認してください。',
        none: 'MP4に試合情報がありません。自チームや対戦相手を入力してください。',
      }[from]);
    }
    path.value = mp4Path(mp4Folder(path.value) || folder, file.name);
    picked = {
      filename: file.name, size: file.size, titleDuration: info?.titleDuration,
      channelId: youtube?.channelId, playlistId: youtube?.playlistId,
    };
    refresh();
    notice('ファイル名を反映しました。保存先のフォルダも確認してください。');
  });
  form.addEventListener('input', (event) => {
    if (event.target === fields.channel) fields.playlist.value = '';
    if (event.target === fields.channel || event.target === fields.playlist) destinationEdited = true;
    if (event.target === fields.privacy) privacyEdited = true;
    if (event.target !== picker) refresh();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (reading) return;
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
    setReading();
    showMatchNote();
    source = options;
    picked = null;
    const { key, filename = '', match = {}, youtube = {}, downloadUrl } = options;
    const draft = key && drafts.get(key);
    destinationEdited = draft?.channel !== undefined || draft?.playlist !== undefined;
    privacyEdited = draft?.privacy !== undefined;
    defaults = {
      path: mp4Path(folder, filename), number: lastNumber, team: match.team,
      opponent: match.opponent, date: match.date, round: match.round, title: match.title,
      ...destinationFields(youtube),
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

import { compareClips, getDroppedFiles, isVideoFile, readCaptureTime } from './clips.mjs';
import { createYouTubeMetadata, getTitleLines, getTitleOpacity } from './match-details.mjs?v=3';
import { exportVideo } from './media-export.mjs?v=3';
import {
  loadYouTubeIdentity, requestYouTubeAccess, revokeYouTubeAccess, uploadToYouTube, validateYouTubeUpload,
} from './youtube.mjs';

const byId = (id) => document.getElementById(id);
const clipList = byId('clip-list');
const video = byId('preview-video');
const titleOverlay = byId('title-overlay');
const titleDuration = byId('title-duration');
const matchDate = byId('match-date');
const exportButton = byId('export-button');
const teamSelect = byId('team-select');
const teamDialog = byId('team-dialog');
const teamName = byId('team-name');
const teamList = byId('team-list');
const youtubeDialog = byId('youtube-dialog');
const youtubeForm = byId('youtube-form');
const youtubeClient = byId('youtube-client');
const youtubeConsent = byId('youtube-consent');
const titleInputs = ['event-title', 'round', 'opponent'].map(byId);
const renderOptions = [titleDuration, byId('transition'), byId('resolution')];
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'medium' });
const timeSources = { recorded: '撮影日時', container: '動画の作成日時', modified: 'ファイルの更新日時' };
const privacyLabels = { private: '非公開', unlisted: '限定公開', public: '公開' };
const clientIdKey = 'matchcut-youtube-client-id';
const teamsKey = 'matchcut-teams';

let clips = [];
let nextClipId = 0;
let pendingImports = 0;
let previewClip = null;
let previewUrl = '';
let previewingResult = false;
let previewTitleEnabled = false;
let titleEndsWithClip = false;
let titleFrame = 0;
let matchDateEdited = false;
let exportController = null;
let result = null;
let uploadController = null;
let youtubeToken = '';
let identityReady = false;
let identityLoading = false;
let identityError = '';
let revoking = false;
let uploadDraft = null;
let teamSettings = loadTeamSettings();
let editingTeam = '';

function setNotice(id, message, isError = false) {
  const node = byId(id);
  if (node.textContent !== message) node.textContent = message;
  node.hidden = !message;
  node.dataset.error = String(isError);
}

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toLocaleString('ja-JP', { maximumFractionDigits: 1 })} MB`;
}

function getTitle() {
  const [title, round, opponent] = titleInputs.map((input) => input.value.trim());
  return { title, date: matchDate.value, round, team: teamSettings.selected, opponent };
}

function syncMatchDate(clip) {
  if (matchDateEdited) return;
  if ((clip?.source !== 'recorded' && clip?.source !== 'container') || !Number.isFinite(clip.timestamp)) {
    matchDate.value = '';
    return;
  }

  const date = new Date(clip.timestamp);
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  matchDate.value = `${year}-${month}-${day}`;
}

function teamKey(name) {
  return name.normalize('NFKC').toLowerCase();
}

function loadTeamSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(teamsKey));
    if (Array.isArray(saved?.teams)) {
      const teams = saved.teams.filter((name) => typeof name === 'string' && name.trim() && name.length <= 60);
      return { teams, selected: teams.includes(saved.selected) ? saved.selected : '' };
    }
  } catch { /* Storage is optional. */ }
  return { teams: [], selected: '' };
}

function renderTeamSelect() {
  teamSelect.replaceChildren(new Option('指定なし', ''), ...teamSettings.teams.map((name) => new Option(name, name)));
  teamSelect.value = teamSettings.selected;
}

function saveTeamSettings(teams, selected) {
  const selectionChanged = selected !== teamSettings.selected;
  teamSettings = { teams, selected };
  let saved = true;
  try {
    localStorage.setItem(teamsKey, JSON.stringify(teamSettings));
  } catch {
    saved = false;
  }
  renderTeamSelect();
  if (selectionChanged) {
    markEdited();
    updateTitlePreview();
  }
  return saved;
}

function setTeamEditor(name = '') {
  editingTeam = name;
  teamName.value = name;
  byId('team-save').textContent = name ? '変更を保存' : '登録';
  byId('team-edit-cancel').hidden = !name;
  teamName.focus();
  if (name) teamName.select();
}

function renderTeamList() {
  const rows = teamSettings.teams.map((name) => {
    const row = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = name;
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'button button-secondary';
    rename.textContent = '名前を変更';
    rename.setAttribute('aria-label', `${name} の名前を変更`);
    rename.addEventListener('click', () => {
      setNotice('team-message', '');
      setTeamEditor(name);
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button button-quiet';
    remove.textContent = '削除';
    remove.setAttribute('aria-label', `${name} を削除`);
    remove.addEventListener('click', () => {
      const teams = teamSettings.teams.filter((team) => team !== name);
      const selected = teamSettings.selected === name ? '' : teamSettings.selected;
      const saved = saveTeamSettings(teams, selected);
      if (editingTeam === name) setTeamEditor();
      renderTeamList();
      teamName.focus();
      setNotice('team-message', saved ? 'チームを削除しました。' : 'このブラウザではチームの変更を保存できません。', !saved);
    });
    row.append(label, rename, remove);
    return row;
  });
  teamList.replaceChildren(...rows);
  teamList.hidden = !rows.length;
  byId('team-empty').hidden = Boolean(rows.length);
}

function selectedClips() {
  return clips.filter((clip) => clip.selected);
}

function buildIcon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function updateTitleOpacity() {
  const opacity = previewTitleEnabled
    ? (video.hidden ? 1 : getTitleOpacity(video.currentTime, titleDuration.value, titleEndsWithClip ? video.duration : Infinity))
    : 0;
  titleOverlay.hidden = opacity === 0;
  titleOverlay.style.opacity = String(opacity);
}

function animateTitle() {
  updateTitleOpacity();
  titleFrame = video.paused || video.ended ? 0 : requestAnimationFrame(animateTitle);
}

function updateTitlePreview() {
  const selection = selectedClips();
  syncMatchDate(selection[0]);
  const { stage, main, detail } = getTitleLines(getTitle());
  for (const [id, text] of [['overlay-round', stage], ['overlay-title', main], ['overlay-details', detail]]) {
    const line = byId(id);
    line.textContent = text;
    line.hidden = !text;
  }
  const opening = !previewClip || previewClip === selection[0];
  previewTitleEnabled = !previewingResult && opening && byId('show-title').checked && Boolean(main);
  titleEndsWithClip = selection.length === 1;
  updateTitleOpacity();
}

function updatePreviewHighlight() {
  for (const row of clipList.children) {
    const active = row.dataset.clipId === String(previewClip?.id) && !previewingResult;
    row.classList.toggle('is-preview', active);
    row.querySelector('.clip-preview').setAttribute('aria-pressed', String(active));
  }
}

function showPreview(clip = null, exported = null) {
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = clip ? URL.createObjectURL(clip.file) : '';
  previewingResult = Boolean(exported);
  previewClip = clip;
  byId('show-title').disabled = previewingResult;
  const url = exported?.url || previewUrl;
  video.hidden = !url;
  byId('preview-placeholder').hidden = Boolean(url);
  byId('preview-message').textContent = '動画を追加するとここに表示されます';
  const label = exported ? `書き出し動画 · ${exported.filename}` : clip?.file.name || '素材プレビュー';
  byId('preview-label').textContent = label;
  byId('preview-label').title = label;
  if (url) video.src = url;
  updatePreviewHighlight();
  updateTitlePreview();
}

video.addEventListener('play', () => {
  if (!titleFrame) titleFrame = requestAnimationFrame(animateTitle);
});
for (const event of ['timeupdate', 'loadedmetadata', 'seeking', 'seeked', 'pause', 'ended']) {
  video.addEventListener(event, updateTitleOpacity);
}
video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  video.hidden = true;
  byId('preview-placeholder').hidden = false;
  byId('preview-message').textContent = previewingResult
    ? 'このブラウザで再生できません。MP4を保存してご確認ください。'
    : 'このブラウザで素材を再生できません。書き出して確認できます。';
  updateTitleOpacity();
});

function updateEditorControls() {
  const selected = selectedClips().length;
  const exporting = Boolean(exportController);
  const importing = pendingImports > 0;
  exportButton.disabled = exporting || importing || !selected;
  byId('clip-count').textContent = `${clips.length}件`;
  byId('selected-count').textContent = `${selected}件を書き出しに使用`;
  byId('select-all').checked = selected > 0 && selected === clips.length;
  byId('select-all').indeterminate = selected > 0 && selected < clips.length;
  for (const control of [...titleInputs, matchDate, ...renderOptions, teamSelect, byId('manage-teams'), byId('select-all'), byId('add-files'), byId('add-folder')]) {
    control.disabled = exporting;
  }
  for (const control of clipList.querySelectorAll('input, .clip-remove')) control.disabled = exporting;
  byId('clip-list-panel').hidden = !clips.length;
  updateTitlePreview();
}

function markEdited() {
  if (result && !result.edited) {
    result.edited = true;
    setNotice('export-message', `前回の書き出し · ${result.filename} · ${formatSize(result.blob.size)}`);
  }
}

function renderClips() {
  const rows = clips.map((clip) => {
    const row = document.createElement('li');
    row.className = 'clip-row';
    row.dataset.clipId = String(clip.id);

    const label = document.createElement('label');
    label.className = 'check-label';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = clip.selected;
    checkbox.setAttribute('aria-label', `${clip.file.name} を書き出しに含める`);
    checkbox.addEventListener('change', () => {
      clip.selected = checkbox.checked;
      markEdited();
      updateEditorControls();
    });
    label.append(checkbox);

    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'clip-preview';
    play.setAttribute('aria-label', `${clip.file.name} をプレビュー`);
    play.addEventListener('click', () => {
      if (previewClip !== clip || previewingResult) showPreview(clip);
      void video.play().catch(() => {});
    });
    const icon = document.createElement('span');
    icon.className = 'clip-preview-icon';
    icon.append(buildIcon('play'));
    const details = document.createElement('span');
    details.className = 'clip-details';
    const name = document.createElement('span');
    name.className = 'clip-name';
    name.textContent = clip.file.name;
    name.title = clip.file.webkitRelativePath || clip.file.name;
    const time = document.createElement('span');
    time.className = 'clip-time';
    time.textContent = clip.timestamp === null ? '日時不明' : `${dateFormat.format(clip.timestamp)} · ${timeSources[clip.source]}`;
    details.append(name, time);
    play.append(icon, details);

    const size = document.createElement('span');
    size.className = 'clip-size';
    size.textContent = formatSize(clip.file.size);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-button clip-remove';
    remove.setAttribute('aria-label', `${clip.file.name} を一覧から外す`);
    remove.append(buildIcon('close'));
    remove.addEventListener('click', () => {
      const index = clips.indexOf(clip);
      clips.splice(index, 1);
      if (previewClip === clip) showPreview(clips[Math.min(index, clips.length - 1)]);
      markEdited();
      renderClips();
      (clipList.children[Math.min(index, clips.length - 1)]?.querySelector('.clip-remove') || byId('add-files')).focus();
    });
    row.append(label, play, size, remove);
    return row;
  });
  clipList.replaceChildren(...rows);
  updatePreviewHighlight();
  updateEditorControls();
}

async function importFiles(filesOrPromise) {
  pendingImports += 1;
  setNotice('import-message', '素材の撮影時刻を読み取っています…');
  updateEditorControls();
  try {
    const files = (await filesOrPromise).filter(isVideoFile);
    if (!files.length) {
      setNotice('import-message', '動画が見つかりませんでした。MOVやMP4が入ったフォルダを選んでください。', true);
      return;
    }
    const imported = await Promise.all(files.map(async (file) => ({
      id: ++nextClipId, file, selected: true, ...await readCaptureTime(file),
    })));
    const wasEmpty = !clips.length;
    clips.push(...imported);
    clips.sort(compareClips);
    markEdited();
    if (wasEmpty && !previewingResult) showPreview(clips[0]);
    renderClips();
    if (pendingImports === 1) setNotice('import-message', '');
  } catch {
    setNotice('import-message', '素材を読み込めませんでした。ファイルを選び直してください。', true);
  } finally {
    pendingImports -= 1;
    updateEditorControls();
  }
}

for (const [buttonId, pickerId] of [['add-files', 'file-picker'], ['add-folder', 'folder-picker']]) {
  const picker = byId(pickerId);
  byId(buttonId).addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const files = Array.from(picker.files);
    picker.value = '';
    if (files.length && !exportController) void importFiles(files);
  });
}

const dropZone = byId('drop-zone');
window.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const accepting = dropZone.contains(event.target) && !exportController;
  event.dataTransfer.dropEffect = accepting ? 'copy' : 'none';
  dropZone.classList.toggle('is-dragging', accepting);
});
dropZone.addEventListener('dragleave', (event) => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('is-dragging');
});
window.addEventListener('drop', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  dropZone.classList.remove('is-dragging');
  if (dropZone.contains(event.target) && !exportController) void importFiles(getDroppedFiles(event.dataTransfer));
});

byId('select-all').addEventListener('change', (event) => {
  for (const [index, clip] of clips.entries()) {
    clip.selected = event.target.checked;
    clipList.children[index].querySelector('input').checked = clip.selected;
  }
  markEdited();
  updateEditorControls();
});
for (const input of [...titleInputs, ...renderOptions]) {
  input.addEventListener('input', () => {
    markEdited();
    updateTitlePreview();
  });
}
matchDate.addEventListener('input', () => {
  matchDateEdited = true;
  markEdited();
  updateTitlePreview();
});
byId('show-title').addEventListener('change', updateTitlePreview);

renderTeamSelect();
updateTitlePreview();
teamSelect.addEventListener('change', () => {
  const saved = saveTeamSettings(teamSettings.teams, teamSelect.value);
  if (!saved) setNotice('team-message', 'このブラウザではチームの選択を保存できません。', true);
});
byId('manage-teams').addEventListener('click', () => {
  setNotice('team-message', '');
  renderTeamList();
  teamDialog.showModal();
  setTeamEditor();
});
byId('close-teams').addEventListener('click', () => teamDialog.close());
byId('team-edit-cancel').addEventListener('click', () => {
  setNotice('team-message', '');
  setTeamEditor();
});
byId('team-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = teamName.value.trim();
  if (!name) {
    setNotice('team-message', 'チーム名を入力してください。', true);
    return;
  }
  if (teamSettings.teams.some((team) => team !== editingTeam && teamKey(team) === teamKey(name))) {
    setNotice('team-message', '同じ名前のチームがすでに登録されています。', true);
    return;
  }
  const renaming = Boolean(editingTeam);
  const teams = renaming ? teamSettings.teams.map((team) => team === editingTeam ? name : team) : [...teamSettings.teams, name];
  const selected = !renaming || teamSettings.selected === editingTeam ? name : teamSettings.selected;
  const saved = saveTeamSettings(teams, selected);
  renderTeamList();
  setTeamEditor();
  const successMessage = renaming ? 'チーム名を変更しました。' : 'チームを登録して選択しました。';
  setNotice('team-message', saved ? successMessage : 'このブラウザではチームの変更を保存できません。', !saved);
});

function showProgress(kind, fraction) {
  const percent = Math.max(0, Math.min(100, Math.floor(fraction * 100)));
  byId(`${kind}-progress`).value = fraction;
  byId(`${kind}-percent`).textContent = `${percent}%`;
}

function revealPanel(id) {
  const panel = byId(id);
  panel.hidden = false;
  panel.scrollIntoView({ block: 'nearest' });
}

function setResultButtons(visible) {
  for (const id of ['download-mp4', 'play-result', 'upload-youtube']) byId(id).hidden = !visible;
}

exportButton.addEventListener('click', async () => {
  const selection = selectedClips();
  if (!selection.length || exportController || pendingImports) return;
  exportController = new AbortController();
  updateEditorControls();
  const title = getTitle();
  if (previewingResult) showPreview(selection[0]);
  if (result) URL.revokeObjectURL(result.url);
  result = null;
  uploadDraft = null;
  video.pause();
  setResultButtons(false);
  byId('cancel-export').hidden = false;
  byId('export-progress-row').hidden = false;
  showProgress('export', 0);
  setNotice('export-message', '書き出しを準備中…');
  revealPanel('export-panel');
  try {
    const blob = await exportVideo({
      clips: selection, ...title,
      titleDuration: Number(titleDuration.value),
      transitionDuration: Number(byId('transition').value),
      resolution: Number(byId('resolution').value),
      signal: exportController.signal,
      onProgress: ({ progress, stage }) => {
        showProgress('export', progress);
        setNotice('export-message', stage);
      },
    });
    const youtubeMetadata = createYouTubeMetadata(title);
    const filename = `${[...youtubeMetadata.title].slice(0, 90).join('').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim() || '試合動画'}.mp4`;
    result = { blob, url: URL.createObjectURL(blob), filename, youtubeMetadata };
    for (const link of [byId('download-mp4'), byId('studio-download')]) {
      link.href = result.url;
      link.download = result.filename;
    }
    showProgress('export', 1);
    setNotice('export-message', `書き出し完了 · ${filename} · ${formatSize(blob.size)}`);
    setResultButtons(true);
  } catch (error) {
    const cancelled = exportController.signal.aborted;
    setNotice('export-message', cancelled ? '書き出しをキャンセルしました。' : error.message, !cancelled);
  } finally {
    byId('cancel-export').hidden = true;
    byId('export-progress-row').hidden = true;
    exportController = null;
    updateEditorControls();
  }
});

byId('cancel-export').addEventListener('click', () => exportController?.abort());
byId('play-result').addEventListener('click', () => {
  if (!result) return;
  showPreview(null, result);
  byId('preview-frame').scrollIntoView({ block: 'nearest' });
  void video.play().catch(() => {});
});

function configuredClient() {
  return /^[\w-]+\.apps\.googleusercontent\.com$/.test(youtubeClient.value.trim());
}

function updateYoutubeControls() {
  const busy = Boolean(uploadController || revoking);
  const configured = configuredClient();
  const hasResult = Boolean(result);
  const hasConsent = youtubeConsent.checked;
  youtubeForm.hidden = !hasResult;
  byId('youtube-direct-options').hidden = !configured;
  byId('studio-option').hidden = !hasResult;
  byId('youtube-submit').disabled = busy || !configured || !hasConsent || !identityReady;
  byId('cancel-upload').hidden = !uploadController;
  byId('close-youtube').disabled = busy;
  byId('revoke-youtube').hidden = !youtubeToken;
  byId('revoke-youtube').disabled = busy;
  for (const input of [youtubeClient, youtubeConsent, byId('youtube-title'), byId('youtube-description'), byId('youtube-privacy'), byId('youtube-audience'), byId('copy-youtube-title'), byId('copy-youtube-description')]) {
    input.disabled = busy;
  }
  let settingsMessage = '';
  let settingsError = false;
  if (!hasResult) settingsMessage = 'MP4を書き出すとアップロードできます。';
  else if (!configured && youtubeClient.value.trim()) {
    settingsMessage = 'ウェブアプリ用のクライアントIDを入力してください。';
    settingsError = true;
  } else if (configured && hasConsent) {
    settingsMessage = identityLoading ? 'Googleの認証を読み込んでいます…' : identityError;
    settingsError = Boolean(identityError);
  }
  setNotice('youtube-settings-message', settingsMessage, settingsError);
}

function prepareYoutubeIdentity() {
  if (!result || !configuredClient() || !youtubeConsent.checked || identityReady || identityLoading) return;
  identityLoading = true;
  identityError = '';
  updateYoutubeControls();
  void loadYouTubeIdentity().then(() => {
    identityReady = true;
  }).catch((error) => {
    identityError = error.message;
  }).finally(() => {
    identityLoading = false;
    updateYoutubeControls();
  });
}

function clearUploadResult() {
  byId('youtube-result').hidden = true;
  byId('youtube-result').removeAttribute('href');
  setNotice('upload-message', '');
}

function openYoutubeDialog(configure = false) {
  if (result && uploadDraft !== result) {
    uploadDraft = result;
    byId('youtube-title').value = result.youtubeMetadata.title;
    byId('youtube-description').value = result.youtubeMetadata.description;
    byId('youtube-privacy').value = 'private';
    byId('youtube-audience').value = 'no';
    clearUploadResult();
  }
  setNotice('youtube-copy-message', '');
  byId('youtube-config').open = configure || !configuredClient();
  updateYoutubeControls();
  youtubeDialog.showModal();
  prepareYoutubeIdentity();
}

byId('youtube-origin').textContent = location.origin;
try { youtubeClient.value = localStorage.getItem(clientIdKey) || ''; } catch { /* Storage is optional. */ }
byId('youtube-settings').addEventListener('click', () => openYoutubeDialog(true));
byId('upload-youtube').addEventListener('click', () => openYoutubeDialog());
for (const [buttonId, inputId, label] of [
  ['copy-youtube-title', 'youtube-title', 'タイトル'],
  ['copy-youtube-description', 'youtube-description', '概要'],
]) {
  byId(buttonId).addEventListener('click', async () => {
    const input = byId(inputId);
    try {
      await navigator.clipboard.writeText(input.value);
      setNotice('youtube-copy-message', `${label}をコピーしました。`);
    } catch {
      input.focus();
      input.select();
      setNotice('youtube-copy-message', `${label}を選択しました。ブラウザのコピー操作を使ってください。`);
    }
  });
}
byId('close-youtube').addEventListener('click', () => youtubeDialog.close());
youtubeDialog.addEventListener('cancel', (event) => {
  if (uploadController || revoking) event.preventDefault();
});
youtubeClient.addEventListener('input', () => {
  try {
    if (configuredClient()) localStorage.setItem(clientIdKey, youtubeClient.value.trim());
    else localStorage.removeItem(clientIdKey);
  } catch { /* Storage is optional. */ }
  updateYoutubeControls();
  prepareYoutubeIdentity();
});
youtubeConsent.addEventListener('change', () => {
  updateYoutubeControls();
  prepareYoutubeIdentity();
});

youtubeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!result || uploadController || !configuredClient() || !youtubeConsent.checked || !identityReady) return;
  const audience = byId('youtube-audience').value;
  const request = {
    title: byId('youtube-title').value.trim(),
    description: byId('youtube-description').value,
    privacy: byId('youtube-privacy').value,
    madeForKids: audience === '' ? undefined : audience === 'yes',
  };
  clearUploadResult();
  try {
    validateYouTubeUpload(request);
  } catch (error) {
    setNotice('upload-message', error.message, true);
    return;
  }

  uploadController = new AbortController();
  const { signal } = uploadController;
  updateYoutubeControls();
  setNotice('upload-message', 'Googleでの認証を待っています…');
  try {
    youtubeToken = await requestYouTubeAccess(youtubeClient.value.trim(), { signal });
    byId('upload-progress-row').hidden = false;
    setNotice('upload-message', 'YouTubeにアップロード中…');
    const uploaded = await uploadToYouTube({
      ...request, blob: result.blob, accessToken: youtubeToken, signal,
      onProgress: (progress) => showProgress('upload', progress),
    });
    const link = byId('youtube-result');
    link.href = uploaded.url;
    link.hidden = false;
    setNotice('upload-message', `アップロード完了 · ${privacyLabels[uploaded.privacy] || uploaded.privacy}`);
  } catch (error) {
    const cancelled = signal.aborted || error.name === 'AbortError';
    setNotice('upload-message', cancelled ? 'アップロードをキャンセルしました。' : error.message, !cancelled);
  } finally {
    uploadController = null;
    byId('upload-progress-row').hidden = true;
    updateYoutubeControls();
  }
});

byId('cancel-upload').addEventListener('click', () => uploadController?.abort());
byId('revoke-youtube').addEventListener('click', async () => {
  revoking = true;
  updateYoutubeControls();
  const token = youtubeToken;
  youtubeToken = '';
  youtubeConsent.checked = false;
  clearUploadResult();
  let message = 'YouTube連携を解除しました。';
  let failed = false;
  try {
    await revokeYouTubeAccess(token);
  } catch (error) {
    message = error.message;
    failed = true;
  } finally {
    revoking = false;
    updateYoutubeControls();
    setNotice('youtube-settings-message', message, failed);
  }
});

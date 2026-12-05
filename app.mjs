import { compareClips, getDroppedSources, isVideoFile, readCaptureTime } from './clips.mjs?v=2';
import { createYouTubeMetadata, getTitleLines, getTitleOpacity } from './match-details.mjs?v=4';
import { exportVideo } from './media-export.mjs?v=6';
import { createProject, getFilePath, matchProjectClips, parseProject } from './project.mjs?v=2';
import { setupUpdateCheck } from './update.mjs';
import {
  addVideoToPlaylist, getYouTubeChannel, listYouTubePlaylists, loadYouTubeIdentity,
  requestYouTubeAccess, revokeYouTubeAccess, uploadToYouTube, validateYouTubeUpload,
} from './youtube.mjs?v=4';

const byId = (id) => document.getElementById(id);
const clipList = byId('clip-list');
const video = byId('preview-video');
const titleOverlay = byId('title-overlay');
const titleDuration = byId('title-duration');
const matchDate = byId('match-date');
const exportButton = byId('export-button');
const openProjectButton = byId('open-project');
const saveProjectButton = byId('save-project');
const projectPicker = byId('project-picker');
const relinkPicker = byId('relink-picker');
const teamSelect = byId('team-select');
const teamDialog = byId('team-dialog');
const teamName = byId('team-name');
const teamList = byId('team-list');
const youtubeDialog = byId('youtube-dialog');
const youtubeForm = byId('youtube-form');
const youtubeClient = byId('youtube-client');
const youtubeConsent = byId('youtube-consent');
const youtubeChannel = byId('youtube-channel');
const youtubePlaylist = byId('youtube-playlist');
const titleInputs = ['event-title', 'round', 'opponent'].map(byId);
const encodingMode = byId('encoding-mode');
const renderOptions = [titleDuration, byId('transition'), byId('resolution'), encodingMode];
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'medium' });
const timeSources = { recorded: '撮影日時', container: '動画の作成日時', modified: 'ファイルの更新日時' };
const privacyLabels = { private: '非公開', unlisted: '限定公開', public: '公開' };
const clientIdKey = 'matchcut-youtube-client-id';
const teamsKey = 'matchcut-teams';
const youtubeChannels = new Map();
const uploadReceipts = new Map();

let clips = [];
let nextClipId = 0;
let pendingImports = 0;
let relinkTarget = null;
let savedProjectSnapshot = '';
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
let playlistAccess = null;
let uploadReceipt = null;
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

function getOutputSettings() {
  return {
    titleDuration: Number(titleDuration.value),
    transitionDuration: Number(byId('transition').value),
    resolution: Number(byId('resolution').value),
    encodingMode: encodingMode.value,
  };
}

function getProjectData() {
  return createProject({
    title: { ...getTitle(), dateEdited: matchDateEdited },
    output: getOutputSettings(),
    clips,
  });
}

function fileStem(name, fallback) {
  return [...name].slice(0, 90).join('').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim() || fallback;
}

function syncMatchDate(clip) {
  if (matchDateEdited || (clip && !clip.file)) return;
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

function clipName(clip) {
  return clip.path.split('/').at(-1);
}

function editorBusy() {
  return Boolean(exportController || pendingImports || uploadController);
}

function firstConnectedClip() {
  return clips.find((clip) => clip.selected && clip.file) ?? clips.find((clip) => clip.file);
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
  if (!clip?.file) clip = null;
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
  byId('preview-message').textContent = clips.some((source) => !source.file)
    ? '素材を再指定するとここに表示されます'
    : '動画を追加するとここに表示されます';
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
  const selection = selectedClips();
  const selected = selection.length;
  const exporting = Boolean(exportController);
  const busy = editorBusy();
  const missing = clips.filter((clip) => !clip.file).length;
  const missingSelected = selection.filter((clip) => !clip.file).length;
  exportButton.disabled = busy || !selected || Boolean(missingSelected);
  openProjectButton.disabled = busy;
  saveProjectButton.disabled = busy;
  byId('clip-count').textContent = `${clips.length}件`;
  byId('selected-count').textContent = missingSelected
    ? `${selected}件を選択 · ${missingSelected}件が未接続`
    : `${selected}件を書き出しに使用`;
  byId('drop-heading').textContent = missing
    ? '素材を再指定するフォルダやファイルをドロップ'
    : '動画やフォルダをドラッグ＆ドロップ';
  setNotice('relink-message', missing ? `素材${missing}件が未接続です。元のフォルダを選ぶか、一覧の各素材を押して再指定してください。` : '');
  byId('select-all').checked = selected > 0 && selected === clips.length;
  byId('select-all').indeterminate = selected > 0 && selected < clips.length;
  for (const control of [...titleInputs, matchDate, ...renderOptions, teamSelect, byId('manage-teams'), byId('select-all')]) {
    control.disabled = exporting;
  }
  for (const control of [byId('add-files'), byId('add-folder'), ...clipList.querySelectorAll('input, .clip-remove, .clip-relink')]) {
    control.disabled = busy;
  }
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
    const filename = clipName(clip);
    const row = document.createElement('li');
    row.className = 'clip-row';
    row.dataset.clipId = String(clip.id);

    const label = document.createElement('label');
    label.className = 'check-label';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = clip.selected;
    checkbox.setAttribute('aria-label', `${filename} を書き出しに含める`);
    checkbox.addEventListener('change', () => {
      clip.selected = checkbox.checked;
      markEdited();
      updateEditorControls();
    });
    label.append(checkbox);

    const play = document.createElement('button');
    play.type = 'button';
    play.className = clip.file ? 'clip-preview' : 'clip-preview clip-relink';
    play.setAttribute('aria-label', `${filename} を${clip.file ? 'プレビュー' : '再指定'}`);
    play.addEventListener('click', () => {
      if (!clip.file) {
        relinkTarget = clip;
        relinkPicker.click();
        return;
      }
      if (previewClip !== clip || previewingResult) showPreview(clip);
      void video.play().catch(() => {});
    });
    const icon = document.createElement('span');
    icon.className = 'clip-preview-icon';
    icon.append(buildIcon(clip.file ? 'play' : 'folder'));
    const details = document.createElement('span');
    details.className = 'clip-details';
    const name = document.createElement('span');
    name.className = 'clip-name';
    name.textContent = filename;
    name.title = clip.path;
    const time = document.createElement('span');
    time.className = 'clip-time';
    time.textContent = !clip.file ? '未接続 · 再指定' : clip.timestamp === null
      ? '日時不明' : `${dateFormat.format(clip.timestamp)} · ${timeSources[clip.source]}`;
    details.append(name, time);
    play.append(icon, details);

    const size = document.createElement('span');
    size.className = 'clip-size';
    size.textContent = clip.file ? formatSize(clip.file.size) : '';

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-button clip-remove';
    remove.setAttribute('aria-label', `${filename} を一覧から外す`);
    remove.append(buildIcon('close'));
    remove.addEventListener('click', () => {
      const index = clips.indexOf(clip);
      clips.splice(index, 1);
      if (previewClip === clip) showPreview(firstConnectedClip());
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

function pickedSources(files) {
  return Array.from(files, (file) => ({ file, path: getFilePath(file) }));
}

async function importSources(sourcesOrPromise, target = null) {
  pendingImports += 1;
  setNotice('import-message', '素材の撮影時刻を読み取っています…');
  updateEditorControls();
  try {
    const sources = (await sourcesOrPromise).filter(({ file }) => isVideoFile(file));
    if (!sources.length) {
      setNotice('import-message', '動画が見つかりませんでした。MOVやMP4が入ったフォルダを選んでください。', true);
      return;
    }
    const missing = clips.filter((clip) => !clip.file);
    if (missing.length) {
      const matches = target
        ? [{ clip: target, candidate: sources[0] }]
        : matchProjectClips(clips, sources).filter(({ clip }) => !clip.file);
      if (!matches.length) {
        setNotice('import-message', '対応する素材を特定できません。同名の素材は一覧から個別に再指定してください。', true);
        return;
      }
      const attached = await Promise.all(matches.map(async ({ clip, candidate }) => ({
        clip, file: candidate.file, path: candidate.path, ...await readCaptureTime(candidate.file),
      })));
      for (const { clip, file, path, timestamp, source } of attached) {
        // A flat picker provides only the name. Keep a known directory when this name still matches.
        if (path.includes('/') || path !== clipName(clip)) clip.path = path;
        Object.assign(clip, { file, timestamp, source });
      }
      setNotice('import-message', `${attached.length}件の素材を再接続しました。`);
    } else {
      const imported = await Promise.all(sources.map(async ({ file, path }) => ({
        id: ++nextClipId, file, path, selected: true, ...await readCaptureTime(file),
      })));
      clips.push(...imported);
      clips.sort(compareClips);
      setNotice('import-message', '');
    }
    markEdited();
    if (!previewClip && !previewingResult) showPreview(firstConnectedClip());
    renderClips();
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
    const sources = pickedSources(picker.files);
    picker.value = '';
    if (sources.length && !editorBusy()) void importSources(sources);
  });
}

relinkPicker.addEventListener('change', () => {
  const sources = pickedSources(relinkPicker.files);
  const target = relinkTarget;
  relinkTarget = null;
  relinkPicker.value = '';
  if (sources.length && target && clips.includes(target) && !target.file && !editorBusy()) {
    void importSources(sources, target);
  }
});

const dropZone = byId('drop-zone');
window.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const accepting = dropZone.contains(event.target) && !editorBusy();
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
  if (dropZone.contains(event.target) && !editorBusy()) void importSources(getDroppedSources(event.dataTransfer));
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
savedProjectSnapshot = JSON.stringify(getProjectData());

setupUpdateCheck({
  versionLabel: byId('app-version'),
  checkButton: byId('check-update'),
  notice: byId('update-message'),
  updateLink: byId('open-update'),
});

openProjectButton.addEventListener('click', () => {
  if (!editorBusy()) projectPicker.click();
});

saveProjectButton.addEventListener('click', () => {
  if (editorBusy()) return;
  try {
    const project = getProjectData();
    const filename = `${fileStem(project.title.title || project.title.date, 'MatchCut')}.matchcut.json`;
    const blob = new Blob([JSON.stringify(project, null, 2), '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    savedProjectSnapshot = JSON.stringify(project);
    setNotice('project-message', `${filename} のダウンロードを開始しました。`);
  } catch (error) {
    setNotice('project-message', error.message || 'プロジェクトの保存に失敗しました。', true);
  }
});

function restoreProject(project) {
  if (result) URL.revokeObjectURL(result.url);
  result = null;
  uploadDraft = null;
  clearYoutubePlaylists();
  clearUploadResult();
  setResultButtons(false);
  byId('export-panel').hidden = true;
  setNotice('import-message', '');

  const { title, output } = project;
  for (const [index, value] of [title.title, title.round, title.opponent].entries()) titleInputs[index].value = value;
  matchDate.value = title.date;
  matchDateEdited = title.dateEdited;
  titleDuration.value = String(output.titleDuration);
  byId('transition').value = String(output.transitionDuration);
  byId('resolution').value = String(output.resolution);
  encodingMode.value = output.encodingMode;
  clips = project.clips.map(({ path, selected }) => ({
    id: ++nextClipId, path, selected, file: null, timestamp: null, source: 'unknown',
  }));

  const teams = !title.team || teamSettings.teams.includes(title.team)
    ? teamSettings.teams : [...teamSettings.teams, title.team];
  saveTeamSettings(teams, title.team);
  showPreview();
  renderClips();
  savedProjectSnapshot = JSON.stringify(getProjectData());
}

projectPicker.addEventListener('change', async () => {
  const file = projectPicker.files[0];
  projectPicker.value = '';
  if (!file || editorBusy()) return;

  pendingImports += 1;
  setNotice('project-message', 'プロジェクトを読み込んでいます…');
  updateEditorControls();
  try {
    const project = parseProject(await file.text());
    if (JSON.stringify(getProjectData()) !== savedProjectSnapshot
      && !window.confirm('現在の編集内容に未保存の変更があります。新しいプロジェクトを開きますか？')) {
      setNotice('project-message', '');
      return;
    }
    restoreProject(project);
    setNotice('project-message', `${file.name} を開きました。`);
  } catch (error) {
    setNotice('project-message', error.message || 'プロジェクトを読み込めませんでした。', true);
  } finally {
    pendingImports -= 1;
    updateEditorControls();
  }
});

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
  if (editorBusy() || !selection.length || selection.some((clip) => !clip.file)) return;
  exportController = new AbortController();
  updateEditorControls();
  const title = getTitle();
  if (previewingResult) showPreview(selection[0]);
  if (result) URL.revokeObjectURL(result.url);
  result = null;
  uploadDraft = null;
  clearYoutubePlaylists();
  clearUploadResult();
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
      ...getOutputSettings(),
      signal: exportController.signal,
      onProgress: ({ progress, stage }) => {
        showProgress('export', progress);
        setNotice('export-message', stage);
      },
    });
    const youtubeMetadata = createYouTubeMetadata(title);
    const filename = `${fileStem(youtubeMetadata.title, '試合動画')}.mp4`;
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

function activeYoutubeChannel() {
  return youtubeChannels.get(youtubeChannel.value);
}

function channelLabel(channel) {
  return `${channel.title}（${channel.handle || channel.id}）`;
}

function renderYoutubeChannels(selected = '') {
  youtubeChannel.replaceChildren(new Option('選択してください', ''),
    ...Array.from(youtubeChannels.values(), (channel) => new Option(channelLabel(channel), channel.id)));
  youtubeChannel.value = selected;
}

function clearYoutubePlaylists() {
  playlistAccess = null;
  youtubePlaylist.replaceChildren(new Option('指定なし', ''));
  setNotice('youtube-playlist-message', '');
}

function clearReceiptPlaylistTokens() {
  for (const receipt of uploadReceipts.values()) receipt.playlistToken = '';
}

function clearYoutubeCredentials() {
  uploadController?.abort();
  youtubeChannels.clear();
  renderYoutubeChannels();
  clearYoutubePlaylists();
  clearReceiptPlaylistTokens();
  setNotice('youtube-channel-message', '');
}

function removeExpiredYoutubeToken(accessToken) {
  const selected = youtubeChannel.value;
  const previousSize = youtubeChannels.size;
  for (const [id, channel] of youtubeChannels) {
    if (channel.accessToken === accessToken) youtubeChannels.delete(id);
  }
  if (youtubeChannels.size !== previousSize) renderYoutubeChannels(youtubeChannels.has(selected) ? selected : '');
  if (selected && !youtubeChannels.has(selected)) {
    clearYoutubePlaylists();
    setNotice('youtube-channel-message', '認証の有効期限が切れました。Googleでチャンネルを選択し直してください。', true);
  } else if (playlistAccess?.accessToken === accessToken) {
    clearYoutubePlaylists();
    setNotice('youtube-playlist-message', '認証の有効期限が切れました。再生リストを読み込み直してください。', true);
  }
  for (const receipt of uploadReceipts.values()) {
    if (receipt.playlistToken === accessToken) receipt.playlistToken = '';
  }
}

function youtubeOperationAvailable() {
  return Boolean(result && !uploadController && !revoking && configuredClient() && youtubeConsent.checked && identityReady);
}

function beginYoutubeOperation() {
  const controller = new AbortController();
  uploadController = controller;
  updateYoutubeControls();
  updateEditorControls();
  return { controller, signal: controller.signal, clientId: youtubeClient.value.trim(), exported: result };
}

function requireCurrentYoutubeOperation(operation) {
  operation.signal.throwIfAborted();
  if (operation.exported !== result || operation.clientId !== youtubeClient.value.trim() || !youtubeConsent.checked) {
    throw new DOMException('YouTubeの設定が変わったため中止しました。', 'AbortError');
  }
}

function endYoutubeOperation(operation) {
  if (uploadController !== operation.controller) return;
  uploadController = null;
  byId('upload-progress-row').hidden = true;
  updateYoutubeControls();
  updateEditorControls();
}

function updateYoutubeControls() {
  const busy = Boolean(uploadController || revoking);
  const configured = configuredClient();
  const hasResult = Boolean(result);
  const hasConsent = youtubeConsent.checked;
  const canOperate = youtubeOperationAvailable();
  const channel = activeYoutubeChannel();
  const completedUpload = channel ? uploadReceipts.has(channel.id) : Boolean(uploadReceipt);
  const needPlaylistRetry = Boolean(uploadReceipt?.playlist && !uploadReceipt.playlistAdded);
  youtubeForm.hidden = !hasResult;
  byId('youtube-direct-options').hidden = !configured;
  byId('studio-option').hidden = !hasResult;
  youtubeChannel.disabled = !canOperate || !youtubeChannels.size;
  const connectChannel = byId('connect-youtube-channel');
  connectChannel.disabled = !canOperate;
  connectChannel.textContent = channel ? 'Googleで別のチャンネルを選択' : 'Googleでチャンネルを選択';
  byId('load-youtube-playlists').disabled = !canOperate || !channel || completedUpload;
  youtubePlaylist.disabled = !canOperate || !playlistAccess?.playlists.length || completedUpload;
  byId('youtube-submit').hidden = completedUpload;
  byId('youtube-submit').disabled = !canOperate || !channel || completedUpload;
  byId('retry-youtube-playlist').hidden = !needPlaylistRetry;
  byId('retry-youtube-playlist').disabled = !canOperate || uploadReceipt?.clientId !== youtubeClient.value.trim();
  byId('youtube-follow-up').hidden = !uploadController && !needPlaylistRetry;
  byId('cancel-upload').hidden = !uploadController;
  byId('close-youtube').disabled = busy;
  byId('revoke-youtube').hidden = !channel;
  byId('revoke-youtube').disabled = busy;
  for (const input of [youtubeClient, youtubeConsent, byId('youtube-title'), byId('youtube-description'), byId('youtube-privacy'), byId('youtube-audience'), byId('copy-youtube-title'), byId('copy-youtube-description')]) {
    input.disabled = busy;
  }
  if (completedUpload) {
    for (const id of ['youtube-title', 'youtube-description', 'youtube-privacy', 'youtube-audience']) byId(id).disabled = true;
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

function showYoutubeReceipt(channelId) {
  uploadReceipt = uploadReceipts.get(channelId) ?? null;
  const link = byId('youtube-result');
  link.hidden = !uploadReceipt;
  if (uploadReceipt) {
    const { channelTitle, privacy, playlistMessage, playlistError } = uploadReceipt;
    link.href = `https://studio.youtube.com/channel/${encodeURIComponent(uploadReceipt.channelId)}/videos`;
    setNotice('upload-message', `アップロード完了 · ${channelTitle} · ${privacyLabels[privacy] || privacy}`);
    setNotice('youtube-playlist-result-message', playlistMessage || '', playlistError);
  } else {
    link.removeAttribute('href');
    setNotice('upload-message', '');
    setNotice('youtube-playlist-result-message', '');
  }
}

function clearUploadResult() {
  uploadReceipts.clear();
  showYoutubeReceipt();
}

function openYoutubeDialog(configure = false) {
  if (result && uploadDraft !== result) {
    uploadDraft = result;
    byId('youtube-title').value = result.youtubeMetadata.title;
    byId('youtube-description').value = result.youtubeMetadata.description;
    byId('youtube-privacy').value = 'private';
    byId('youtube-audience').value = 'no';
    clearYoutubePlaylists();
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
  clearYoutubeCredentials();
  try {
    if (configuredClient()) localStorage.setItem(clientIdKey, youtubeClient.value.trim());
    else localStorage.removeItem(clientIdKey);
  } catch { /* Storage is optional. */ }
  updateYoutubeControls();
  prepareYoutubeIdentity();
});
youtubeConsent.addEventListener('change', () => {
  clearYoutubeCredentials();
  updateYoutubeControls();
  prepareYoutubeIdentity();
});

youtubeChannel.addEventListener('change', () => {
  uploadController?.abort();
  clearYoutubePlaylists();
  clearReceiptPlaylistTokens();
  const channel = activeYoutubeChannel();
  if (channel) showYoutubeReceipt(channel.id);
  setNotice('youtube-channel-message', channel ? `投稿先は ${channelLabel(channel)} です。` : '');
  updateYoutubeControls();
});

byId('connect-youtube-channel').addEventListener('click', async () => {
  if (!youtubeOperationAvailable()) return;
  youtubeChannel.value = '';
  clearYoutubePlaylists();
  clearReceiptPlaylistTokens();
  const operation = beginYoutubeOperation();
  const { clientId, signal } = operation;
  setNotice('youtube-channel-message', 'Googleで投稿チャンネルを選択してください。');
  try {
    const accessToken = await requestYouTubeAccess(clientId, { signal, channel: true });
    requireCurrentYoutubeOperation(operation);
    const channel = await getYouTubeChannel({ accessToken, signal });
    requireCurrentYoutubeOperation(operation);
    youtubeChannels.set(channel.id, { ...channel, accessToken });
    renderYoutubeChannels(channel.id);
    showYoutubeReceipt(channel.id);
    setNotice('youtube-channel-message', `投稿先は ${channelLabel(channel)} です。`);
  } catch (error) {
    const cancelled = signal.aborted || error.name === 'AbortError';
    setNotice('youtube-channel-message', cancelled ? 'チャンネルの選択をキャンセルしました。' : error.message, !cancelled);
  } finally {
    endYoutubeOperation(operation);
  }
});

byId('load-youtube-playlists').addEventListener('click', async () => {
  const channel = activeYoutubeChannel();
  if (!youtubeOperationAvailable() || !channel || uploadReceipts.has(channel.id)) return;
  clearYoutubePlaylists();
  const operation = beginYoutubeOperation();
  const { clientId, signal } = operation;
  setNotice('youtube-playlist-message', 'Googleで再生リストへのアクセスを許可してください。');
  try {
    const accessToken = await requestYouTubeAccess(clientId, { signal, playlists: true });
    requireCurrentYoutubeOperation(operation);
    const authorizedChannel = await getYouTubeChannel({ accessToken, signal });
    requireCurrentYoutubeOperation(operation);
    if (authorizedChannel.id !== channel.id) {
      throw new Error(`再生リストの認証は投稿先の ${channelLabel(channel)} を選択してください。`);
    }
    setNotice('youtube-playlist-message', '投稿先チャンネルの再生リストを読み込んでいます…');
    const playlists = await listYouTubePlaylists({ accessToken, signal });
    requireCurrentYoutubeOperation(operation);
    playlistAccess = { channelId: channel.id, accessToken, playlists };
    youtubePlaylist.replaceChildren(new Option('指定なし', ''),
      ...playlists.map(({ id, title }) => new Option(title, id)));
    setNotice('youtube-playlist-message', playlists.length ? '' : 'このチャンネルには再生リストがありません。');
  } catch (error) {
    const cancelled = signal.aborted || error.name === 'AbortError';
    setNotice('youtube-playlist-message', cancelled ? '再生リストの読み込みをキャンセルしました。' : error.message, !cancelled);
  } finally {
    endYoutubeOperation(operation);
  }
});

async function addUploadedVideoToPlaylist(receipt, operation, checkExisting) {
  const { clientId, signal } = operation;
  const showProgress = (message) => {
    if (uploadReceipt === receipt) setNotice('youtube-playlist-result-message', message);
  };
  let accessToken = receipt.playlistToken;
  try {
    requireCurrentYoutubeOperation(operation);
    if (!accessToken) {
      showProgress('Googleで投稿したチャンネルを選択してください。');
      accessToken = await requestYouTubeAccess(clientId, { signal, playlists: true });
      requireCurrentYoutubeOperation(operation);
      const channel = await getYouTubeChannel({ accessToken, signal });
      requireCurrentYoutubeOperation(operation);
      if (channel.id !== receipt.channelId) throw new Error(`投稿先の ${receipt.channelTitle} を選択してください。`);
      const playlists = await listYouTubePlaylists({ accessToken, signal });
      requireCurrentYoutubeOperation(operation);
      if (!playlists.some((playlist) => playlist.id === receipt.playlist.id)) {
        throw new Error('選択した再生リストを投稿先チャンネルで確認できませんでした。');
      }
      receipt.playlistToken = accessToken;
    }
    showProgress(`「${receipt.playlist.title}」に動画を追加しています…`);
    await addVideoToPlaylist({ accessToken, playlistId: receipt.playlist.id, videoId: receipt.id, signal, checkExisting });
    receipt.playlistAdded = true;
    receipt.playlistMessage = `「${receipt.playlist.title}」に追加しました。`;
    receipt.playlistError = false;
  } catch (error) {
    if (error.status === 401) removeExpiredYoutubeToken(accessToken);
    const cancelled = signal.aborted || error.name === 'AbortError';
    receipt.playlistMessage = cancelled ? '再生リストへの追加をキャンセルしました。' : `再生リストへの追加に失敗しました。${error.message || ''}`;
    receipt.playlistError = !cancelled;
  }
  if (uploadReceipt === receipt) setNotice('youtube-playlist-result-message', receipt.playlistMessage, receipt.playlistError);
}

youtubeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const channel = activeYoutubeChannel();
  if (!youtubeOperationAvailable() || !channel || uploadReceipts.has(channel.id)) return;
  const playlist = playlistAccess?.channelId === channel.id
    ? playlistAccess.playlists.find(({ id }) => id === youtubePlaylist.value) : undefined;
  if (youtubePlaylist.value && !playlist) {
    clearYoutubePlaylists();
    setNotice('youtube-playlist-message', 'このチャンネルの再生リストを読み込み直してください。', true);
    updateYoutubeControls();
    return;
  }
  const audience = byId('youtube-audience').value;
  const request = {
    title: byId('youtube-title').value.trim(),
    description: byId('youtube-description').value,
    privacy: byId('youtube-privacy').value,
    madeForKids: audience === '' ? undefined : audience === 'yes',
  };
  try {
    validateYouTubeUpload(request);
  } catch (error) {
    setNotice('upload-message', error.message, true);
    return;
  }

  const accessToken = playlist ? playlistAccess.accessToken : channel.accessToken;
  const operation = beginYoutubeOperation();
  const { clientId, exported, signal } = operation;
  let uploading = false;
  setNotice('upload-message', 'YouTubeの投稿先を確認しています…');
  try {
    const authorizedChannel = await getYouTubeChannel({ accessToken, signal });
    requireCurrentYoutubeOperation(operation);
    if (authorizedChannel.id !== channel.id) {
      clearYoutubePlaylists();
      if (!playlist) {
        youtubeChannels.delete(channel.id);
        renderYoutubeChannels();
      }
      throw new Error('認証したチャンネルが投稿先と一致しません。投稿先を選択し直してください。');
    }
    uploading = true;
    byId('upload-progress-row').hidden = false;
    setNotice('upload-message', 'YouTubeにアップロード中…');
    const uploaded = await uploadToYouTube({
      ...request, blob: exported.blob, accessToken, signal,
      onProgress: (progress) => showProgress('upload', progress),
    });
    if (result !== exported) return;
    const receipt = {
      ...uploaded, clientId, channelId: channel.id, channelTitle: channel.title,
      playlist, playlistToken: playlist ? accessToken : '', playlistAdded: false,
    };
    uploadReceipts.set(channel.id, receipt);
    if (!youtubeChannel.value || youtubeChannel.value === channel.id) showYoutubeReceipt(channel.id);
    byId('upload-progress-row').hidden = true;
    updateYoutubeControls();
    if (playlist) await addUploadedVideoToPlaylist(receipt, operation, false);
  } catch (error) {
    if (error.status === 401) removeExpiredYoutubeToken(accessToken);
    if (signal.aborted || error.name === 'AbortError') {
      const message = uploading
        ? 'アップロードをキャンセルしました。投稿状況はYouTube Studioで確認できます。'
        : '投稿先の確認をキャンセルしました。';
      setNotice('upload-message', message);
    } else {
      setNotice('upload-message', error.message, true);
    }
  } finally {
    endYoutubeOperation(operation);
  }
});

byId('retry-youtube-playlist').addEventListener('click', async () => {
  const receipt = uploadReceipt;
  if (!youtubeOperationAvailable() || !receipt?.playlist || receipt.playlistAdded
    || receipt.clientId !== youtubeClient.value.trim()) return;
  const operation = beginYoutubeOperation();
  try {
    await addUploadedVideoToPlaylist(receipt, operation, true);
  } finally {
    endYoutubeOperation(operation);
  }
});

byId('cancel-upload').addEventListener('click', () => uploadController?.abort());
byId('revoke-youtube').addEventListener('click', async () => {
  const channel = activeYoutubeChannel();
  if (!channel || uploadController || revoking) return;
  const accessToken = playlistAccess?.channelId === channel.id ? playlistAccess.accessToken : channel.accessToken;
  revoking = true;
  youtubeChannels.delete(channel.id);
  renderYoutubeChannels();
  clearYoutubePlaylists();
  const receipt = uploadReceipts.get(channel.id);
  if (receipt) receipt.playlistToken = '';
  setNotice('youtube-channel-message', '');
  updateYoutubeControls();
  let message = `${channel.title} との連携を解除しました。`;
  let failed = false;
  try {
    await revokeYouTubeAccess(accessToken);
  } catch (error) {
    message = error.message;
    failed = true;
  } finally {
    revoking = false;
    updateYoutubeControls();
    setNotice('youtube-settings-message', message, failed);
  }
});

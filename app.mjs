import { compareClips, getDroppedSources, getHandleSources, isVideoFile, readCaptureTime } from './clips.mjs?v=4';
import { createYouTubeMetadata, getTitleLines, getTitleOpacity } from './match-details.mjs?v=4';
import { exportVideo, inspectExportRoute } from './media-export.mjs?v=25';
import { getVideoBitrate, GPU_BOOST_BITRATE_60, gpuFixedBitrates, usesFixedVideoBitrate } from './export-timeline.mjs?v=7';
import { createProject, getFilePath, matchProjectClips, parseProject } from './project.mjs?v=8';
import { rememberProjectSources, resolveProjectSources } from './project-sources.mjs';
import { setupUpdateCheck } from './update.mjs';
import { DEFAULT_GROUP_GAP_MINUTES, groupClips, isGroupGapMinutes } from './grouping.mjs';
import { setupBatchPanel } from './batch-ui.mjs?v=11';
import { setupHighlightDialog } from './highlight-ui.mjs?v=3';
import { createHighlightDestinations } from './highlight-destinations.mjs';
import { createYouTubeShareControls } from './youtube-share.mjs';
import { DirectUpload } from './direct-upload.mjs?v=2';
import { createWakeLock } from './wake-lock.mjs';
import { setupUploadMail } from './mail-notifications.mjs';
import {
  addVideoToPlaylist, DEFAULT_YOUTUBE_PRIVACY, getYouTubeChannel, listYouTubePlaylists, loadYouTubeIdentity,
  requestYouTubeAccess, revokeYouTubeAccess, uploadToYouTube, validateYouTubeUpload,
} from './youtube.mjs?v=9';

const byId = (id) => document.getElementById(id);
const clipList = byId('clip-list');
const groupGapInput = byId('group-gap-minutes');
const video = byId('preview-video');
const titleOverlay = byId('title-overlay');
const titleDuration = byId('title-duration');
const matchDate = byId('match-date');
const exportButton = byId('export-button');
const newProjectButton = byId('new-project');
const openProjectButton = byId('open-project');
const saveProjectButton = byId('save-project');
const projectPicker = byId('project-picker');
const relinkPicker = byId('relink-picker');
const sourcePermissionButton = byId('allow-project-sources');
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
const directShare = createYouTubeShareControls();
byId('youtube-share').replaceWith(directShare.element);
directShare.element.id = 'youtube-share';
const titleInputs = ['event-title', 'round', 'opponent'].map(byId);
const resolution = byId('resolution');
const frameRate = byId('frame-rate');
const qualityProfile = byId('quality-profile');
const encodingMode = byId('encoding-mode');
const renderOptions = [titleDuration, byId('transition'), resolution, frameRate, qualityProfile, encodingMode];
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'medium' });
const timeSources = { recorded: '撮影日時', container: '動画の作成日時', modified: 'ファイルの更新日時' };
const privacyLabels = { private: '非公開', unlisted: '限定公開', public: '公開' };
const clientIdKey = 'matchcut-youtube-client-id';
const teamsKey = 'matchcut-teams';
const youtubeChannels = new Map();

let clips = [];
let clipGroups = [];
let groupGapMinutes = DEFAULT_GROUP_GAP_MINUTES;
let nextClipId = 0;
let pendingImports = 0;
let relinkTarget = null;
let sourcePermissionRequests = [];
let savedProjectSnapshot = '';
let previewClip = null;
let previewUrl = '';
let previewingResult = false;
let previewTitleEnabled = false;
let titleEndsWithClip = false;
let titleFrame = 0;
let matchDateEdited = false;
let exportController = null;
let inspectionController = null;
let result = null;
let uploadController = null;
let playlistAccess = null;
let uploadReceipt = null;
let identityReady = false;
let identityLoading = false;
let identityError = '';
let revoking = false;
let mailNotifications;
let uploadDraft = null;
let savedUpload = null;
let directUploading = false;
let teamSettings = loadTeamSettings();
let editingTeam = '';
let batchPanel;

let wakeState = 'idle';
function showWorkStatus() {
  const notice = {
    active: '画面の自動消灯を抑止中です。処理が終わるまでこのタブを前面にしてください。',
    pending: '画面の自動消灯を防ぐ設定を確認しています…',
    hidden: 'このタブを前面に戻すと、自動消灯の抑止を再試行します。',
    unavailable: '自動消灯を抑止できません。長時間の処理ではPCのスリープ設定をご確認ください。',
  }[wakeState] ?? '';
  const uploadNotice = navigator.onLine === false ? `オフラインです。投稿時に接続の回復を待ち、再試行します。 ${notice}` : notice;
  setNotice('export-wake', exportController ? notice : '');
  setNotice('batch-wake', batchPanel?.running ? uploadNotice : '');
  setNotice('upload-wake', directUploading ? uploadNotice : '');
}
const wakeLock = createWakeLock({
  onState(state) {
    wakeState = state;
    showWorkStatus();
  },
});
window.addEventListener('online', showWorkStatus);
window.addEventListener('offline', showWorkStatus);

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
    resolution: Number(resolution.value),
    frameRate: frameRate.value === 'auto' ? 'auto' : Number(frameRate.value),
    qualityProfile: qualityProfile.value,
    encodingMode: encodingMode.value,
  };
}

function updateVideoBitrate() {
  const { resolution: height, frameRate: fps, qualityProfile: profile, encodingMode: mode } = getOutputSettings();
  const target = (rate) => {
    const mbps = getVideoBitrate(height, rate, profile) / 1_000_000;
    const fixed = usesFixedVideoBitrate(height, rate, profile);
    if (fixed && profile === 'gpu-balanced' && mode !== 'compatible') {
      const rates = gpuFixedBitrates(rate).map((value) => value / 1_000_000).join('・');
      const variable = rate === 60 ? `${mbps}〜${GPU_BOOST_BITRATE_60 / 1_000_000}` : mbps;
      return `固定${rates} Mbpsを優先（非対応時は可変${variable} Mbps目標）`;
    }
    return `${fixed ? '固定' : '可変'}${mbps} Mbps`;
  };
  const rates = fps === 'auto' ? `30 fpsで${target(30)}、60 fpsで${target(60)}` : target(fps);
  byId('video-bitrate').textContent = `映像ビットレートの目安 ${rates}`;
}

function getProjectData() {
  return createProject({
    title: { ...getTitle(), dateEdited: matchDateEdited },
    output: getOutputSettings(),
    grouping: { gapMinutes: groupGapMinutes },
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
  return Boolean(exportController || inspectionController || pendingImports || uploadController || batchPanel?.running);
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
  for (const row of clipList.querySelectorAll('.clip-row')) {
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
  wakeLock.setActive(Boolean(exportController || batchPanel?.running || directUploading));
  const selection = selectedClips();
  const selected = selection.length;
  const exporting = Boolean(exportController || inspectionController);
  const busy = editorBusy();
  const missing = clips.filter((clip) => !clip.file).length;
  const missingSelected = selection.filter((clip) => !clip.file).length;
  exportButton.disabled = busy || !selected || Boolean(missingSelected);
  byId('inspect-encoder').disabled = !inspectionController && exportButton.disabled;
  byId('youtube-settings').disabled = busy;
  byId('upload-saved-mp4').disabled = busy;
  byId('upload-youtube').disabled = Boolean(batchPanel?.running);
  batchPanel?.refreshControls();
  newProjectButton.disabled = busy;
  openProjectButton.disabled = busy;
  saveProjectButton.disabled = busy;
  byId('clip-count').textContent = `${clips.length}件`;
  byId('selected-count').textContent = missingSelected
    ? `${selected}件を選択 · ${missingSelected}件が未接続`
    : `${selected}件を書き出しに使用`;
  byId('drop-heading').textContent = missing
    ? '素材を再指定するフォルダやファイルをドロップ'
    : '動画やフォルダをドラッグ＆ドロップ';
  const canGrantStoredAccess = missing > 0 && sourcePermissionRequests.length > 0;
  sourcePermissionButton.hidden = !canGrantStoredAccess;
  sourcePermissionButton.disabled = busy;
  const reconnectHint = canGrantStoredAccess ? '保存した素材へのアクセスを許可すると再接続できます。'
    : '元のフォルダを選ぶと、保存したパスから一括で再接続できます。';
  setNotice('relink-message', missing ? `素材${missing}件が未接続です。${reconnectHint}` : '');
  byId('select-all').checked = selected > 0 && selected === clips.length;
  byId('select-all').indeterminate = selected > 0 && selected < clips.length;
  byId('clear-selection').disabled = busy || !selected;
  groupGapInput.disabled = busy;
  const resetGroups = byId('reset-clip-groups');
  resetGroups.hidden = !clips.some((clip) => clip.groupBoundary !== undefined);
  resetGroups.disabled = busy;
  for (const [index, input] of clipList.querySelectorAll('.clip-row input').entries()) input.checked = clips[index].selected;
  for (const [index, button] of clipList.querySelectorAll('.clip-group-select').entries()) {
    const group = clipGroups[index];
    button.setAttribute('aria-pressed', String(group.clips.length === selected && group.clips.every((clip) => clip.selected)));
  }
  for (const control of [...titleInputs, matchDate, ...renderOptions, teamSelect, byId('manage-teams')]) {
    control.disabled = exporting;
  }
  for (const control of [byId('add-files'), byId('add-folder'), byId('select-all'),
    ...clipList.querySelectorAll('input, .clip-remove, .clip-relink, .clip-group-select, [data-group-boundary]')]) {
    control.disabled = busy;
  }
  byId('clip-list-panel').hidden = !clips.length;
  updateTitlePreview();
}

function markEdited() {
  setNotice('encoder-inspection', '');
  if (result && !result.edited) {
    result.edited = true;
    setNotice('export-message', `前回の書き出し · ${result.summary}`);
  }
}

function applyClipSelection(matches, openingClip = null) {
  if (editorBusy()) return;
  let changed = false;
  for (const clip of clips) {
    const selected = matches(clip);
    if (clip.selected !== selected) {
      clip.selected = selected;
      changed = true;
    }
  }
  if (changed) markEdited();
  if (openingClip && (openingClip !== previewClip || previewingResult)) showPreview(openingClip);
  updateEditorControls();
}

function groupBoundaryButton(clip, split) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `button button-secondary ${split ? 'clip-group-split' : 'clip-group-merge'}`;
  button.dataset.groupBoundary = String(clip.id);
  button.textContent = split ? 'ここから別の試合' : '前の試合と結合';
  button.addEventListener('click', () => {
    if (editorBusy()) return;
    clip.groupBoundary = split;
    renderClips();
    clipList.querySelector(`[data-group-boundary="${clip.id}"]`)?.focus();
  });
  return button;
}

function renderGroupHeading(group, index) {
  const row = document.createElement('li');
  row.className = 'clip-group-header';
  const startClip = group.clips[0];
  const label = document.createElement('strong');
  label.id = `clip-group-${startClip.id}`;
  label.textContent = `試合 ${index + 1}`;
  const info = document.createElement('span');
  info.className = 'clip-group-summary';
  const time = group.startTime === null ? '日時不明' : dateFormat.format(group.startTime);
  info.textContent = `${group.clips.length}件 · ${time}`;

  const actions = document.createElement('div');
  actions.className = 'clip-group-actions';
  const select = document.createElement('button');
  select.type = 'button';
  select.className = 'button button-secondary clip-group-select';
  select.textContent = 'この試合を選択';
  select.setAttribute('aria-describedby', label.id);
  select.addEventListener('click', () => {
    const members = new Set(group.clips);
    applyClipSelection((clip) => members.has(clip), group.clips.find((clip) => clip.file));
  });
  actions.append(select);
  if (index > 0) actions.append(groupBoundaryButton(startClip, false));
  row.append(label, info, actions);
  return row;
}

function renderClips() {
  clipGroups = groupClips(clips, groupGapMinutes);
  const rows = new Map(clips.map((clip) => {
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
        chooseSources(relinkPicker, { target: clip });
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
      (clipList.querySelectorAll('.clip-remove')[Math.min(index, clips.length - 1)] || byId('add-files')).focus();
    });
    row.append(label, play, size, remove);
    return [clip, row];
  }));
  const groupedRows = clipGroups.flatMap((group, groupIndex) => [
    renderGroupHeading(group, groupIndex),
    ...group.clips.map((clip, index) => {
      const row = rows.get(clip);
      if (index > 0) row.insertBefore(groupBoundaryButton(clip, true), row.querySelector('.clip-remove'));
      return row;
    }),
  ]);
  clipList.replaceChildren(...groupedRows);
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
      const candidates = await rememberProjectSources(matches.map(({ candidate }) => candidate));
      const attached = await Promise.all(candidates.map(async (candidate, index) => ({
        ...candidate, clip: matches[index].clip, ...await readCaptureTime(candidate.file),
      })));
      for (const { clip, file, path, sourceId, timestamp, source, durationMs } of attached) {
        // A flat picker provides only the name. Keep a known directory when this name still matches.
        if (path.includes('/') || path !== clipName(clip)) clip.path = path;
        Object.assign(clip, { file, timestamp, source, durationMs });
        if (sourceId) clip.sourceId = sourceId;
        else delete clip.sourceId;
      }
      if (sourcePermissionRequests.length) await reconnectStoredSources();
      setNotice('import-message', `${attached.length}件の素材を再接続しました。`);
    } else {
      const remembered = await rememberProjectSources(sources);
      const imported = await Promise.all(remembered.map(async ({ file, path, sourceId }) => ({
        id: ++nextClipId, file, path, sourceId, selected: true, ...await readCaptureTime(file),
      })));
      clips.push(...imported);
      clips.sort(compareClips);
      setNotice('import-message', '');
    }
    markEdited();
    if (!previewClip && !previewingResult) showPreview(firstConnectedClip());
    renderClips();
  } catch (error) {
    if (error.name === 'AbortError') setNotice('import-message', '');
    else setNotice('import-message', '素材を読み込めませんでした。ファイルを選び直してください。', true);
  } finally {
    pendingImports -= 1;
    updateEditorControls();
  }
}

function chooseSources(picker, { folder = false, target = null } = {}) {
  if (editorBusy()) return;
  const select = folder ? window.showDirectoryPicker : window.showOpenFilePicker;
  if (typeof select !== 'function') {
    if (target) relinkTarget = target;
    picker.click();
    return;
  }
  const options = folder ? { mode: 'read' } : {
    multiple: !target,
    types: [{ description: '動画', accept: { 'video/*': ['.mov', '.mp4', '.m4v', '.webm'] } }],
  };
  void importSources((async () => {
    const selection = await select.call(window, options);
    return getHandleSources(folder ? [selection] : selection);
  })(), target);
}

for (const [buttonId, pickerId] of [['add-files', 'file-picker'], ['add-folder', 'folder-picker']]) {
  const picker = byId(pickerId);
  byId(buttonId).addEventListener('click', () => chooseSources(picker, { folder: pickerId === 'folder-picker' }));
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
  applyClipSelection(() => event.target.checked);
});
byId('clear-selection').addEventListener('click', () => applyClipSelection(() => false));
groupGapInput.addEventListener('input', () => {
  const minutes = Number(groupGapInput.value);
  if (!editorBusy() && isGroupGapMinutes(minutes) && minutes !== groupGapMinutes) {
    groupGapMinutes = minutes;
    renderClips();
  }
});
groupGapInput.addEventListener('change', () => { groupGapInput.value = String(groupGapMinutes); });
byId('reset-clip-groups').addEventListener('click', () => {
  if (editorBusy()) return;
  for (const clip of clips) delete clip.groupBoundary;
  renderClips();
  groupGapInput.focus();
});
for (const input of [...titleInputs, ...renderOptions]) {
  input.addEventListener('input', () => {
    markEdited();
    updateTitlePreview();
  });
}
for (const input of [resolution, frameRate, qualityProfile, encodingMode]) input.addEventListener('input', updateVideoBitrate);
updateVideoBitrate();
matchDate.addEventListener('input', () => {
  matchDateEdited = true;
  markEdited();
  updateTitlePreview();
});
byId('show-title').addEventListener('change', updateTitlePreview);

renderTeamSelect();
updateTitlePreview();
const initialProject = getProjectData();
savedProjectSnapshot = JSON.stringify(initialProject);

setupUpdateCheck({
  versionLabel: byId('app-version'),
  checkButton: byId('check-update'),
  notice: byId('update-message'),
  updateLink: byId('open-update'),
});

openProjectButton.addEventListener('click', () => {
  if (!editorBusy()) projectPicker.click();
});

newProjectButton.addEventListener('click', () => {
  if (editorBusy() || !canDiscardExport()) return;
  if (projectHasChanges() && !window.confirm('現在の編集内容に未保存の変更があります。新規プロジェクトを作成しますか？')) return;
  restoreProject({ ...initialProject, title: { ...initialProject.title, team: '' } });
  setNotice('project-message', '新規プロジェクトを作成しました。');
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
  sourcePermissionRequests = [];
  setNotice('encoder-inspection', '');
  showExportRoute();
  discardExport();
  setResultButtons(false);
  byId('export-panel').hidden = true;
  setNotice('import-message', '');

  const { title, output } = project;
  for (const [index, value] of [title.title, title.round, title.opponent].entries()) titleInputs[index].value = value;
  matchDate.value = title.date;
  matchDateEdited = title.dateEdited;
  titleDuration.value = String(output.titleDuration);
  byId('transition').value = String(output.transitionDuration);
  resolution.value = String(output.resolution);
  frameRate.value = String(output.frameRate);
  qualityProfile.value = output.qualityProfile;
  encodingMode.value = output.encodingMode;
  updateVideoBitrate();
  groupGapMinutes = project.grouping?.gapMinutes ?? DEFAULT_GROUP_GAP_MINUTES;
  groupGapInput.value = String(groupGapMinutes);
  clips = project.clips.map(({ path, selected, groupBoundary, sourceId }) => ({
    id: ++nextClipId, path, selected, groupBoundary, sourceId, file: null, timestamp: null, durationMs: null, source: 'unknown',
  }));

  const teams = !title.team || teamSettings.teams.includes(title.team)
    ? teamSettings.teams : [...teamSettings.teams, title.team];
  saveTeamSettings(teams, title.team);
  showPreview();
  renderClips();
  savedProjectSnapshot = JSON.stringify(getProjectData());
}

async function reconnectStoredSources() {
  const { matches, requests } = await resolveProjectSources(clips.filter((clip) => !clip.file));
  sourcePermissionRequests = requests;
  await Promise.all(matches.map(async ({ clip, file }) => {
    const captureTime = await readCaptureTime(file);
    Object.assign(clip, { file, ...captureTime });
  }));
  if (matches.length && !previewClip) showPreview(firstConnectedClip());
  renderClips();
  return matches.length;
}

sourcePermissionButton.addEventListener('click', async () => {
  const handle = sourcePermissionRequests[0];
  if (editorBusy() || !handle) return;
  pendingImports += 1;
  updateEditorControls();
  try {
    const permission = await handle.requestPermission({ mode: 'read' });
    const connected = await reconnectStoredSources();
    setNotice('import-message', connected ? `素材${connected}件を再接続しました。`
      : permission === 'granted' ? '元のファイルが見つかりませんでした。素材のフォルダを選んでください。'
        : '素材へのアクセス許可を確認できませんでした。', !connected);
  } catch {
    setNotice('import-message', '保存した素材を開けませんでした。元のフォルダを選んでください。', true);
  } finally {
    pendingImports -= 1;
    updateEditorControls();
  }
});

function projectHasChanges() {
  return JSON.stringify(getProjectData()) !== savedProjectSnapshot;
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
    if (!canDiscardExport() || (projectHasChanges()
      && !window.confirm('現在の編集内容に未保存の変更があります。新しいプロジェクトを開きますか？'))) {
      setNotice('project-message', '');
      return;
    }
    restoreProject(project);
    const connected = await reconnectStoredSources();
    setNotice('project-message', `${file.name} を開きました。${connected ? ` 素材${connected}件を再接続しました。` : ''}`);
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
  for (const id of ['download-mp4', 'play-result', 'upload-youtube', 'highlight-result']) byId(id).hidden = !visible;
}

function showExportRoute(note = '') {
  setNotice('export-route', note);
}

byId('inspect-encoder').addEventListener('click', async () => {
  if (inspectionController) {
    inspectionController.abort();
    return;
  }
  if (editorBusy() || exportButton.disabled) return;
  const controller = new AbortController();
  inspectionController = controller;
  const button = byId('inspect-encoder');
  button.textContent = '確認を中止';
  updateEditorControls();
  setNotice('encoder-inspection', '選択中の素材と書き出し設定を確認しています…');
  try {
    const result = await inspectExportRoute({
      clips: selectedClips(), ...getOutputSettings(), signal: controller.signal,
      onProgress: ({ stage }) => setNotice('encoder-inspection', stage),
    });
    setNotice('encoder-inspection', result.summary);
  } catch (error) {
    setNotice('encoder-inspection', controller.signal.aborted ? '確認を中止しました。' : error.message, !controller.signal.aborted);
  } finally {
    inspectionController = null;
    button.textContent = 'GPU利用を確認';
    updateEditorControls();
  }
});

function formatEncoderRoute(info) {
  if (info.method === 'hardware') {
    return ['映像圧縮はWebCodecs（GPU優先）', info.routeNote].filter(Boolean).join(' · ');
  }
  const method = info.unitConcurrency > 1 ? `映像圧縮はCPU（${info.unitConcurrency}区間並列・各${info.threads}スレッド）`
    : info.threads > 1 ? `映像圧縮はCPU（${info.threads}スレッド）` : '映像圧縮はCPU';
  return [method, info.routeNote].filter(Boolean).join(' · ');
}

function formatVideoRate({ frameRate: fps, videoBitrate } = {}, height) {
  return [
    Number.isFinite(fps) && fps > 0 ? `${height}p・${fps} fps` : '',
    Number.isFinite(videoBitrate) && videoBitrate > 0 ? `映像実測 ${(videoBitrate / 1_000_000).toFixed(2)} Mbps` : '',
  ].filter(Boolean).join(' · ');
}

exportButton.addEventListener('click', async () => {
  const selection = selectedClips();
  if (editorBusy() || !selection.length || selection.some((clip) => !clip.file) || !canDiscardExport()) return;
  exportController = new AbortController();
  updateEditorControls();
  const title = getTitle();
  const output = getOutputSettings();
  let videoInfo;
  if (previewingResult) showPreview(selection[0]);
  discardExport();
  video.pause();
  setResultButtons(false);
  byId('cancel-export').hidden = false;
  byId('export-progress-row').hidden = false;
  showProgress('export', 0);
  setNotice('export-message', '書き出しを準備中…');
  showExportRoute();
  revealPanel('export-panel');
  try {
    const blob = await exportVideo({
      clips: selection, ...title,
      ...output,
      signal: exportController.signal,
      onVideoInfo: (info) => {
        videoInfo = info;
        showExportRoute(formatEncoderRoute(info));
      },
      onRouteNote: showExportRoute,
      onProgress: ({ progress, stage }) => {
        showProgress('export', progress);
        setNotice('export-message', stage);
      },
    });
    const youtubeMetadata = createYouTubeMetadata(title);
    const filename = `${fileStem(youtubeMetadata.title, '試合動画')}.mp4`;
    const summary = [filename, formatSize(blob.size), formatVideoRate(videoInfo, output.resolution)].filter(Boolean).join(' · ');
    result = {
      blob, url: URL.createObjectURL(blob), filename, upload: new DirectUpload(blob, youtubeMetadata), summary,
      match: title, titleDuration: output.titleDuration,
    };
    for (const link of [byId('download-mp4'), byId('studio-download')]) {
      link.href = result.url;
      link.download = result.filename;
    }
    showProgress('export', 1);
    setNotice('export-message', `書き出し完了 · ${summary}`);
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
const highlightDestinations = createHighlightDestinations();
const openHighlight = setupHighlightDialog({
  getDestination: file => highlightDestinations.lookup(file),
  getDefaultDestination() {
    const last = highlightDestinations.latest();
    if (last) return last;
    const channel = youtubeChannels.get(preferredYoutubeChannel());
    return { channelTitle: channel?.title, channelId: channel?.id };
  },
});
byId('highlight-saved').addEventListener('click', () => {
  openHighlight({ match: getTitle(), titleDuration: Number(titleDuration.value) });
});
byId('highlight-result').addEventListener('click', () => {
  if (!result) return;
  const { upload, match, filename, titleDuration, url, blob } = result;
  const channelId = upload.pending?.channelId || upload.channelId;
  const receipt = upload.receipts.get(channelId) ?? upload.pending;
  const playlist = receipt ? receipt.playlist : youtubePlaylistsByChannel.get(channelId)?.playlists.find(({ id }) => id === upload.playlistId);
  openHighlight({
    key: result, filename, size: blob.size, match, titleDuration, downloadUrl: url,
    youtube: {
      channelId, channelTitle: receipt?.channelTitle ?? youtubeChannels.get(channelId)?.title,
      playlistId: playlist?.id, playlistTitle: playlist?.title, privacy: receipt?.privacy ?? upload.fields.privacy,
    },
  });
});
batchPanel = setupBatchPanel({
  canAdd: () => !exportButton.disabled,
  isBusy: editorBusy,
  getDraft: () => ({
    clips: selectedClips().map(clip => clip.file),
    title: getTitle(),
    output: getOutputSettings(),
  }),
  configureYoutube: openQueueYoutubeDialog,
  openHighlight,
  editJob: (input, onSave) => openQueueYoutubeDialog(input.youtube,
    (youtube, changes) => onSave({ ...changes, youtube }), { edit: input }),
  renderVideo: async ({ clips, title, output, youtube }, { signal, onProgress, onRouteNote }) => {
    const blob = await exportVideo({
      clips, ...title, ...output, signal, onProgress, onRouteNote,
      onVideoInfo: (info) => {
        onRouteNote([formatEncoderRoute(info), formatVideoRate(info, output.resolution)].filter(Boolean).join(' · '));
      },
    });
    if (youtubeConsent.checked && youtube.clientId === youtubeClient.value.trim()) {
      await highlightDestinations.remember(youtube, { file: blob, latest: false });
    }
    return blob;
  },
  uploadVideo: ({ youtube }, context) => uploadQueueVideo({ ...context, settings: youtube }),
  onBusyChange: updateEditorControls,
});
byId('play-result').addEventListener('click', () => {
  if (!result) return;
  showPreview(null, result);
  byId('preview-frame').scrollIntoView({ block: 'nearest' });
  void video.play().catch(() => {});
});

const youtubeMetadataFields = ['youtube-title', 'youtube-description', 'youtube-privacy', 'youtube-audience'];
const youtubePlaylistsByChannel = new Map();
let preferredYoutubeChannelId = '';
let queueYoutubeDraft = null;
let youtubePlaylistDiscovery = null;
const queueTitleFields = {
  title: byId('queue-edit-title'), round: byId('queue-edit-round'), team: byId('queue-edit-team'),
  opponent: byId('queue-edit-opponent'), date: byId('queue-edit-date'),
};
const queueOutputFields = [
  ['titleDuration', 'title-duration'], ['transitionDuration', 'transition'], ['resolution', 'resolution'],
  ['frameRate', 'frame-rate'], ['qualityProfile', 'quality-profile'], ['encodingMode', 'encoding-mode'],
].map(([key, id]) => [key, byId(`queue-edit-${id}`), byId(id)]);

function showQueueEditClips(files) {
  byId('queue-edit-clip-count').textContent = `素材 ${files.length}件`;
  byId('queue-edit-clip-list').replaceChildren(...files.map((file) => {
    const item = document.createElement('li');
    item.textContent = file.name;
    return item;
  }));
}

function showQueueEditor(input) {
  const teams = new Set(teamSettings.teams);
  if (input.title.team) teams.add(input.title.team);
  queueTitleFields.team.replaceChildren(new Option('指定なし', ''), ...Array.from(teams, (name) => new Option(name, name)));
  for (const [key, field] of Object.entries(queueTitleFields)) field.value = input.title[key];
  for (const [key, field, editor] of queueOutputFields) {
    field.replaceChildren(...Array.from(editor.options, ({ text, value }) => new Option(text, value)));
    field.value = String(input.output[key]);
  }
  byId('queue-edit-materials').open = false;
  const selection = selectedClips();
  byId('queue-edit-use-selection').disabled = !selection.length || selection.some((clip) => !clip.file);
  showQueueEditClips(input.clips);
}

function readQueueTitle() {
  return Object.fromEntries(Object.entries(queueTitleFields).map(([key, field]) => [key, field.value.trim()]));
}

function readQueueEdit(draft) {
  const output = Object.fromEntries(queueOutputFields.map(([key, field]) =>
    [key, ['titleDuration', 'transitionDuration', 'resolution'].includes(key) || (
      key === 'frameRate' && field.value !== 'auto'
    ) ? Number(field.value) : field.value],
  ));
  const { title, output: validOutput } = createProject({
    title: { ...readQueueTitle(), dateEdited: true }, output, clips: [],
  });
  return { clips: draft.editedClips, title, output: validOutput };
}

byId('queue-edit-use-selection').addEventListener('click', () => {
  const selection = selectedClips();
  if (!queueYoutubeDraft?.edit || !selection.length || selection.some((clip) => !clip.file)) return;
  queueYoutubeDraft.editedClips = selection.map((clip) => clip.file);
  showQueueEditClips(queueYoutubeDraft.editedClips);
  byId('queue-edit-materials').open = true;
});

byId('queue-edit-generate-youtube').addEventListener('click', () => {
  const metadata = createYouTubeMetadata(readQueueTitle());
  byId('youtube-title').value = metadata.title;
  byId('youtube-description').value = metadata.description;
});

function configuredClient() {
  return /^[\w-]+\.apps\.googleusercontent\.com$/.test(youtubeClient.value.trim());
}

function activeYoutubeChannel() {
  return youtubeChannels.get(youtubeChannel.value);
}

function pendingDirectUpload() {
  return queueYoutubeDraft ? null : uploadDraft?.pending;
}

function preferredYoutubeChannel() {
  if (!youtubeConsent.checked) return '';
  if (youtubeChannels.has(preferredYoutubeChannelId)) return preferredYoutubeChannelId;
  return youtubeChannels.size === 1 ? youtubeChannels.keys().next().value : '';
}

function channelLabel(channel) {
  return `${channel.title}（${channel.handle || channel.id}）`;
}

function renderYoutubeChannels(selected = '') {
  const saved = queueYoutubeDraft?.edit && queueYoutubeDraft.metadata;
  youtubeChannel.replaceChildren(new Option('選択してください', ''),
    ...Array.from(youtubeChannels.values(), (channel) => new Option(channelLabel(channel), channel.id)));
  if (saved?.channelId && !youtubeChannels.has(saved.channelId)) {
    youtubeChannel.add(new Option(`${saved.channelTitle || saved.channelId}（保存済み）`, saved.channelId));
  }
  youtubeChannel.value = selected;
}

function clearYoutubePlaylists() {
  cancelYoutubePlaylistDiscovery();
  renderYoutubePlaylists(null);
  setNotice('youtube-playlist-message', '');
}

function renderYoutubePlaylists(access, selected = '') {
  const pending = pendingDirectUpload();
  if (pending) {
    access = null;
    selected = pending.playlist?.id ?? '';
  }
  playlistAccess = access ?? null;
  youtubePlaylist.replaceChildren(new Option('指定なし', ''),
    ...(playlistAccess?.playlists ?? []).map(({ id, title }) => new Option(title, id)));
  const saved = queueYoutubeDraft?.edit && queueYoutubeDraft.metadata;
  if (pending?.playlist) youtubePlaylist.add(new Option(pending.playlist.title, selected));
  if (saved?.playlistId && youtubeChannel.value === saved.channelId
    && !playlistAccess?.playlists.some(({ id }) => id === saved.playlistId)) {
    youtubePlaylist.add(new Option(`${saved.playlistTitle || saved.playlistId}（保存済み）`, saved.playlistId));
  }
  youtubePlaylist.value = Array.from(youtubePlaylist.options).some(({ value }) => value === selected) ? selected : '';
}

function cancelYoutubePlaylistDiscovery() {
  if (!youtubePlaylistDiscovery) return;
  youtubePlaylistDiscovery.abort();
  youtubePlaylistDiscovery = null;
  setNotice('youtube-playlist-message', '');
}

async function discoverYoutubePlaylists(channel, initialSelection = '') {
  if (!channel || !youtubeDialog.open || !youtubeOperationAvailable()
    || pendingDirectUpload() || (!queueYoutubeDraft && uploadDraft?.receipts.has(channel.id))) return;
  cancelYoutubePlaylistDiscovery();
  const controller = new AbortController();
  const { signal } = controller;
  const selectionAtStart = youtubePlaylist.value;
  youtubePlaylistDiscovery = controller;
  updateYoutubeControls();
  setNotice('youtube-playlist-message', '投稿先チャンネルの再生リストを読み込んでいます…');
  try {
    const playlists = await listYouTubePlaylists({ accessToken: channel.accessToken, signal });
    if (youtubePlaylistDiscovery !== controller) return;
    const access = { channelId: channel.id, playlists };
    youtubePlaylistsByChannel.set(channel.id, access);
    const selected = queueYoutubeDraft?.reconnect ? queueYoutubeDraft.metadata.playlistId
      : youtubePlaylist.value === selectionAtStart ? selectionAtStart || initialSelection : youtubePlaylist.value;
    renderYoutubePlaylists(access, selected);
    if (queueYoutubeDraft?.reconnect && selected && youtubePlaylist.value !== selected) {
      setNotice('youtube-playlist-message', '保存されている再生リストを投稿先チャンネルで確認できませんでした。', true);
    } else {
      setNotice('youtube-playlist-message', playlists.length ? '' : 'このチャンネルには再生リストがありません。');
    }
  } catch (error) {
    if (youtubePlaylistDiscovery !== controller || signal.aborted) return;
    if (error.status === 401) {
      removeExpiredYoutubeToken(channel.accessToken);
      updateYoutubeControls();
    } else {
      setNotice('youtube-playlist-message', `再生リストを読み込めませんでした。${error.message}`, true);
    }
  } finally {
    if (youtubePlaylistDiscovery === controller) {
      youtubePlaylistDiscovery = null;
      updateYoutubeControls();
    }
  }
}

function queueYoutubeAccessToken(settings) {
  if (!youtubeConsent.checked || settings.clientId !== youtubeClient.value.trim()) return '';
  return youtubeChannels.get(settings.channelId)?.accessToken ?? '';
}

function clearYoutubeCredentials() {
  uploadController?.abort();
  highlightDestinations.clear();
  youtubeChannels.clear();
  youtubePlaylistsByChannel.clear();
  preferredYoutubeChannelId = '';
  const saved = queueYoutubeDraft?.edit && queueYoutubeDraft.metadata;
  renderYoutubeChannels(saved?.channelId);
  clearYoutubePlaylists();
  if (saved) renderYoutubePlaylists(null, saved.playlistId);
  setNotice('youtube-channel-message', '');
}

function removeExpiredYoutubeToken(accessToken) {
  const selected = youtubeChannel.value;
  const previousSize = youtubeChannels.size;
  for (const [id, channel] of youtubeChannels) {
    if (channel.accessToken !== accessToken) continue;
    youtubeChannels.delete(id);
    youtubePlaylistsByChannel.delete(id);
    if (preferredYoutubeChannelId === id) preferredYoutubeChannelId = '';
  }
  if (youtubeChannels.size !== previousSize) renderYoutubeChannels(youtubeChannels.has(selected) ? selected : '');
  if (selected && !youtubeChannels.has(selected)) {
    clearYoutubePlaylists();
    const saved = queueYoutubeDraft?.edit && queueYoutubeDraft.metadata;
    if (saved?.channelId === selected) {
      youtubeChannel.value = selected;
      renderYoutubePlaylists(null, saved.playlistId);
    }
    setNotice('youtube-channel-message', '認証の有効期限が切れました。Googleでチャンネルを選択し直してください。', true);
  }
}

function youtubeOperationAvailable() {
  const resume = queueYoutubeDraft?.reconnect ? queueYoutubeDraft.metadata : pendingDirectUpload();
  const sameClient = !resume || resume.clientId === youtubeClient.value.trim();
  return Boolean((queueYoutubeDraft || uploadDraft) && !uploadController && !revoking && configuredClient()
    && youtubeConsent.checked && identityReady && sameClient);
}

function beginYoutubeOperation({ upload = false } = {}) {
  cancelYoutubePlaylistDiscovery();
  const controller = new AbortController();
  uploadController = controller;
  directUploading = upload;
  updateYoutubeControls();
  updateEditorControls();
  return { controller, signal: controller.signal, clientId: youtubeClient.value.trim(), exported: uploadDraft, queueDraft: queueYoutubeDraft };
}

function requireCurrentYoutubeOperation(operation) {
  operation.signal.throwIfAborted();
  if (operation.queueDraft !== queueYoutubeDraft || (!queueYoutubeDraft && operation.exported !== uploadDraft)
    || operation.clientId !== youtubeClient.value.trim() || !youtubeConsent.checked) {
    throw new DOMException('YouTubeの設定が変わったため中止しました。', 'AbortError');
  }
}

function endYoutubeOperation(operation) {
  if (uploadController !== operation.controller) return;
  uploadController = null;
  directUploading = false;
  byId('upload-progress-row').hidden = true;
  updateYoutubeControls();
  updateEditorControls();
}

function updateYoutubeControls() {
  const busy = Boolean(uploadController || revoking);
  byId('forget-highlight-destinations').disabled = busy || !highlightDestinations.hasHistory;
  const configured = configuredClient();
  const hasResult = Boolean(uploadDraft);
  const queued = Boolean(queueYoutubeDraft);
  const reconnect = Boolean(queueYoutubeDraft?.reconnect);
  const pending = pendingDirectUpload();
  const resume = reconnect ? queueYoutubeDraft.metadata : pending;
  const savedFile = !queued && hasResult && uploadDraft === savedUpload;
  const editing = Boolean(queueYoutubeDraft?.edit);
  const savedDestination = savedQueueDestination();
  const hasConsent = youtubeConsent.checked;
  const canOperate = youtubeOperationAvailable();
  const channel = activeYoutubeChannel();
  const reconnectReady = !resume || channel?.id === resume.channelId;
  const completedUpload = !queued && (channel ? uploadDraft?.receipts.has(channel.id) : Boolean(uploadReceipt));
  const needPlaylistRetry = !queued && Boolean(uploadReceipt?.playlist && !uploadReceipt.playlistAdded);
  youtubeForm.hidden = !hasResult && !queued;
  byId('youtube-direct-options').hidden = !configured && !editing;
  const queueEditor = byId('queue-edit-settings');
  queueEditor.hidden = !editing;
  queueEditor.disabled = busy;
  byId('studio-option').hidden = queued || !hasResult;
  byId('studio-download').hidden = savedFile;
  byId('studio-help').hidden = savedFile;
  byId('change-saved-mp4').hidden = !savedFile;
  byId('change-saved-mp4').disabled = busy;
  const savedName = savedFile ? `${uploadDraft.blob.name}（${formatSize(uploadDraft.blob.size)}）` : '';
  setNotice('saved-mp4-note', savedFile && !completedUpload && !pending && !directUploading
    ? `${savedName}を再書き出しせずに投稿します。新規投稿の前に、YouTube Studioで同じ動画がないか確認してください。`
    : savedName);
  setNotice('resume-upload-note', pending && !directUploading
    ? `「${pending.channelTitle}」への投稿を中断しています。同じチャンネルで受信状況を確認してから続きを送ります。このタブを閉じると再開情報が消えます。`
    : '');
  byId('youtube-dialog-heading').textContent = editing ? 'キューの試合を編集'
    : reconnect ? 'キューのYouTube再認証' : queued ? 'キューのYouTube投稿設定' : 'YouTubeへのアップロード';
  youtubeChannel.disabled = !canOperate || !youtubeChannels.size || Boolean(resume);
  const connectChannel = byId('connect-youtube-channel');
  connectChannel.disabled = !canOperate;
  connectChannel.textContent = resume ? 'Googleで同じチャンネルを選択' : channel ? 'Googleで別のチャンネルを選択' : 'Googleでチャンネルを選択';
  byId('load-youtube-playlists').disabled = !canOperate || !channel || completedUpload || Boolean(pending || youtubePlaylistDiscovery);
  youtubePlaylist.disabled = !canOperate || !playlistAccess?.playlists.length || completedUpload || Boolean(resume);
  byId('youtube-submit').hidden = completedUpload;
  byId('youtube-submit').disabled = editing ? busy || (!savedDestination && (!canOperate || !channel))
    : !canOperate || !channel || completedUpload || !reconnectReady;
  byId('youtube-submit').textContent = editing ? '変更を保存' : reconnect ? '再認証を確認'
    : queued ? '投稿設定を保存' : pending ? '投稿を再開' : 'アップロード';
  youtubeConsent.required = !savedDestination;
  byId('retry-youtube-playlist').hidden = !needPlaylistRetry;
  byId('retry-youtube-playlist').disabled = !canOperate || !channel || uploadReceipt?.channelId !== channel.id
    || uploadReceipt.clientId !== youtubeClient.value.trim();
  byId('youtube-follow-up').hidden = !uploadController && !needPlaylistRetry;
  byId('cancel-upload').hidden = !uploadController;
  byId('close-youtube').disabled = busy;
  byId('revoke-youtube').hidden = !channel || reconnect;
  byId('revoke-youtube').disabled = busy;
  for (const input of [youtubeClient, youtubeConsent, byId('youtube-title'), byId('youtube-description'), byId('youtube-privacy'), byId('youtube-audience'), byId('copy-youtube-title'), byId('copy-youtube-description')]) {
    input.disabled = busy;
  }
  if (completedUpload || resume) {
    for (const id of youtubeMetadataFields) byId(id).disabled = true;
  }
  let settingsMessage = '';
  let settingsError = false;
  if (resume && resume.clientId !== youtubeClient.value.trim()) {
    settingsMessage = `この投稿を設定したときのクライアントIDを入力してください（${resume.clientId}）。`;
    settingsError = true;
  } else if (!hasResult && !queued) settingsMessage = 'MP4を書き出すか、画面上部の「保存済みMP4を投稿」から動画を選んでください。';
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
  if ((!uploadDraft && !queueYoutubeDraft) || !configuredClient() || !youtubeConsent.checked || identityReady || identityLoading) return;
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
  uploadReceipt = uploadDraft?.receipts.get(channelId) ?? null;
  directShare.setVideo(uploadReceipt);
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
  showDirectMailStatus();
}

function showDirectMailStatus() {
  const message = queueYoutubeDraft ? '' : mailNotifications?.status(uploadReceipt?.id) ?? '';
  setNotice('youtube-mail-status', message);
}

function canDiscardExport() {
  return !result?.upload.pending || window.confirm('前の書き出し動画の投稿が中断しています。再開情報を破棄して続けますか？');
}

function discardExport() {
  if (!result) return;
  URL.revokeObjectURL(result.url);
  if (uploadDraft === result.upload) {
    uploadDraft = null;
    clearYoutubePlaylists();
    showYoutubeReceipt();
  }
  result = null;
}

function openYoutubeDialog(configure = false, draft = result?.upload) {
  uploadDraft = draft ?? null;
  clearYoutubePlaylists();
  if (draft) {
    const fields = draft.pending?.request ?? draft.fields;
    byId('youtube-title').value = fields.title;
    byId('youtube-description').value = fields.description;
    byId('youtube-privacy').value = fields.privacy;
    byId('youtube-audience').value = fields.madeForKids ? 'yes' : 'no';
  }
  const selected = draft?.pending?.channelId || draft?.channelId || preferredYoutubeChannel();
  renderYoutubeChannels(selected);
  const channel = activeYoutubeChannel();
  showYoutubeReceipt(selected);
  renderYoutubePlaylists(youtubePlaylistsByChannel.get(channel?.id), draft?.playlistId);
  setNotice('youtube-channel-message', channel ? `投稿先は ${channelLabel(channel)} です。` : '');
  setNotice('youtube-copy-message', '');
  byId('youtube-config').open = configure || !configuredClient();
  updateYoutubeControls();
  if (!youtubeDialog.open) youtubeDialog.showModal();
  prepareYoutubeIdentity();
  void discoverYoutubePlaylists(channel, draft?.playlistId);
}

function openQueueYoutubeDialog(metadata, onSave, { reconnect = false, edit } = {}) {
  if (youtubeDialog.open || uploadController || revoking) return false;
  const direct = {
    fields: youtubeMetadataFields.map((id) => byId(id).value),
    channelId: youtubeChannel.value,
    playlistId: youtubePlaylist.value,
    receiptChannelId: uploadReceipt?.channelId,
  };
  queueYoutubeDraft = { metadata, onSave, reconnect, direct, edit, editedClips: edit?.clips };
  if (edit) showQueueEditor(edit);
  if (reconnect && !youtubeClient.value.trim()) youtubeClient.value = metadata.clientId;
  byId('youtube-title').value = metadata.title;
  byId('youtube-description').value = metadata.description ?? '';
  byId('youtube-privacy').value = metadata.privacy ?? DEFAULT_YOUTUBE_PRIVACY;
  byId('youtube-audience').value = metadata.madeForKids ? 'yes' : 'no';
  renderYoutubeChannels(reconnect ? metadata.channelId : (metadata.channelId || preferredYoutubeChannel()));
  renderYoutubePlaylists(youtubePlaylistsByChannel.get(youtubeChannel.value), metadata.playlistId);
  byId('youtube-config').open = !configuredClient() || (reconnect && metadata.clientId !== youtubeClient.value.trim());
  byId('youtube-result').hidden = true;
  setNotice('youtube-mail-status', '');
  directShare.setVideo();
  for (const id of ['upload-message', 'youtube-copy-message', 'youtube-playlist-result-message', 'youtube-channel-message', 'youtube-playlist-message']) {
    setNotice(id, '');
  }
  const destination = metadata.channelHandle || metadata.channelId;
  const playlist = metadata.playlistId ? `・再生リスト「${metadata.playlistTitle}」` : '';
  setNotice('queue-youtube-message', edit ? '' : reconnect
    ? `再認証する投稿先は ${metadata.channelTitle}（${destination}）${playlist} です。`
    : 'この項目の書き出しが完了した後、指定したチャンネルへ投稿します。');
  updateYoutubeControls();
  youtubeDialog.showModal();
  prepareYoutubeIdentity();
  void discoverYoutubePlaylists(activeYoutubeChannel(), metadata.playlistId);
  return true;
}

function savedQueueDestination() {
  const saved = queueYoutubeDraft?.edit && queueYoutubeDraft.metadata;
  if (!saved || youtubeChannel.value !== saved.channelId || youtubePlaylist.value !== saved.playlistId) return null;
  if (activeYoutubeChannel() && youtubeOperationAvailable() && youtubeClient.value.trim() !== saved.clientId) return null;
  return saved;
}

function restoreDirectYoutubeDialog() {
  if (!queueYoutubeDraft) return;
  const { direct } = queueYoutubeDraft;
  queueYoutubeDraft = null;
  youtubeMetadataFields.forEach((id, index) => { byId(id).value = direct.fields[index]; });
  renderYoutubeChannels(direct.channelId);
  renderYoutubePlaylists(youtubePlaylistsByChannel.get(youtubeChannel.value), direct.playlistId);
  showYoutubeReceipt(direct.receiptChannelId);
  setNotice('queue-youtube-message', '');
  setNotice('youtube-channel-message', '');
  setNotice('youtube-playlist-message', '');
  updateYoutubeControls();
}

byId('youtube-origin').textContent = location.origin;
try { youtubeClient.value = localStorage.getItem(clientIdKey) || ''; } catch { /* Storage is optional. */ }
mailNotifications = setupUploadMail({
  getClientId: () => configuredClient() ? youtubeClient.value.trim() : '',
  setNotice,
  onChange: showDirectMailStatus,
});
byId('youtube-settings').addEventListener('click', () => openYoutubeDialog(true, uploadDraft ?? result?.upload));
byId('forget-highlight-destinations').addEventListener('click', () => {
  highlightDestinations.clear();
  updateYoutubeControls();
  setNotice('youtube-settings-message', 'このブラウザのハイライト用の投稿先履歴を消去しました。');
});
byId('upload-youtube').addEventListener('click', () => openYoutubeDialog());
const savedPicker = byId('saved-mp4-picker');
byId('upload-saved-mp4').addEventListener('click', () => {
  if (editorBusy()) return;
  setNotice('saved-mp4-error', '');
  if (savedUpload) openYoutubeDialog(false, savedUpload);
  else savedPicker.click();
});
byId('change-saved-mp4').addEventListener('click', () => savedPicker.click());
savedPicker.addEventListener('change', () => {
  const file = savedPicker.files[0];
  savedPicker.value = '';
  if (!file || editorBusy() || queueYoutubeDraft || revoking) return;
  let draft;
  try {
    draft = new DirectUpload(file);
  } catch (error) {
    setNotice(youtubeDialog.open ? 'upload-message' : 'saved-mp4-error', error.message, true);
    return;
  }
  if (savedUpload?.pending && !window.confirm('MP4を変更すると前の投稿の再開情報が消えます。YouTube Studioで投稿状況を確認しましたか？')) return;
  savedUpload = draft;
  setNotice('saved-mp4-error', '');
  openYoutubeDialog(false, draft);
});
window.addEventListener('beforeunload', (event) => {
  if (directUploading || result?.upload.pending || savedUpload?.pending) {
    event.preventDefault();
    event.returnValue = '';
  }
});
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
youtubeDialog.addEventListener('close', () => {
  if (!youtubeDialog.open) {
    cancelYoutubePlaylistDiscovery();
    if (uploadDraft && !queueYoutubeDraft) {
      uploadDraft.fields = readYoutubeUploadFields();
      uploadDraft.channelId = youtubeChannel.value || uploadReceipt?.channelId || '';
      uploadDraft.playlistId = youtubePlaylist.value;
    }
    restoreDirectYoutubeDialog();
  }
});
youtubeDialog.addEventListener('cancel', (event) => {
  if (uploadController || revoking) event.preventDefault();
});
youtubeClient.addEventListener('input', () => {
  youtubeConsent.checked = false;
  clearYoutubeCredentials();
  try {
    if (configuredClient()) localStorage.setItem(clientIdKey, youtubeClient.value.trim());
    else localStorage.removeItem(clientIdKey);
  } catch { /* Storage is optional. */ }
  mailNotifications.render();
  updateYoutubeControls();
  prepareYoutubeIdentity();
});
youtubeConsent.addEventListener('change', () => {
  if (!youtubeConsent.checked) clearYoutubeCredentials();
  updateYoutubeControls();
  prepareYoutubeIdentity();
});

function rememberDirectDestination() {
  const channel = activeYoutubeChannel();
  if (queueYoutubeDraft || !uploadDraft || !channel || !youtubeConsent.checked) return;
  const saved = uploadDraft.receipts.get(channel.id) ?? uploadDraft.pending;
  const playlist = saved ? saved.playlist : playlistAccess?.channelId === channel.id
    ? playlistAccess.playlists.find(item => item.id === youtubePlaylist.value) : null;
  if (youtubePlaylist.value && !playlist) return;
  void highlightDestinations.remember({
    channelId: channel.id, channelTitle: channel.title, playlistId: playlist?.id, playlistTitle: playlist?.title,
    privacy: saved?.privacy ?? saved?.request?.privacy ?? byId('youtube-privacy').value,
  }, { file: uploadDraft.blob });
}

youtubeChannel.addEventListener('change', () => {
  uploadController?.abort();
  clearYoutubePlaylists();
  const channel = activeYoutubeChannel();
  const saved = queueYoutubeDraft?.edit && queueYoutubeDraft.metadata;
  const playlistId = youtubeChannel.value === saved?.channelId ? saved.playlistId : '';
  renderYoutubePlaylists(youtubePlaylistsByChannel.get(channel?.id), playlistId);
  if (channel) {
    preferredYoutubeChannelId = channel.id;
    if (!queueYoutubeDraft) showYoutubeReceipt(channel.id);
    rememberDirectDestination();
  }
  setNotice('youtube-channel-message', channel ? `投稿先は ${channelLabel(channel)} です。` : '');
  updateYoutubeControls();
  void discoverYoutubePlaylists(channel);
});
youtubePlaylist.addEventListener('change', () => {
  rememberDirectDestination();
  updateYoutubeControls();
});
byId('youtube-privacy').addEventListener('change', rememberDirectDestination);

byId('connect-youtube-channel').addEventListener('click', async () => {
  if (!youtubeOperationAvailable()) return;
  const editingQueue = Boolean(queueYoutubeDraft?.edit);
  const previousChannel = youtubeChannel.value;
  const previousPlaylist = youtubePlaylist.value;
  youtubeChannel.value = '';
  clearYoutubePlaylists();
  const operation = beginYoutubeOperation();
  const { clientId, signal } = operation;
  let connected;
  setNotice('youtube-channel-message', 'Googleで投稿チャンネルを選択してください。');
  try {
    const accessToken = await requestYouTubeAccess(clientId, { signal });
    requireCurrentYoutubeOperation(operation);
    const channel = await getYouTubeChannel({ accessToken, signal });
    requireCurrentYoutubeOperation(operation);
    const resume = queueYoutubeDraft?.reconnect ? queueYoutubeDraft.metadata : pendingDirectUpload();
    if (resume && channel.id !== resume.channelId) {
      throw new Error(`投稿先の ${resume.channelTitle} を選択してください。`);
    }
    connected = { ...channel, accessToken };
    youtubeChannels.set(channel.id, connected);
    preferredYoutubeChannelId = channel.id;
    renderYoutubeChannels(channel.id);
    renderYoutubePlaylists(youtubePlaylistsByChannel.get(channel.id), queueYoutubeDraft?.metadata.playlistId);
    if (!queueYoutubeDraft) showYoutubeReceipt(channel.id);
    rememberDirectDestination();
    setNotice('youtube-channel-message', `投稿先は ${channelLabel(channel)} です。`);
  } catch (error) {
    if (editingQueue) {
      renderYoutubeChannels(previousChannel);
      renderYoutubePlaylists(youtubePlaylistsByChannel.get(previousChannel), previousPlaylist);
    }
    const cancelled = signal.aborted || error.name === 'AbortError';
    setNotice('youtube-channel-message', cancelled ? 'チャンネルの選択をキャンセルしました。' : error.message, !cancelled);
  } finally {
    endYoutubeOperation(operation);
  }
  if (connected) void discoverYoutubePlaylists(connected, queueYoutubeDraft?.metadata.playlistId);
});

byId('load-youtube-playlists').addEventListener('click', () => {
  void discoverYoutubePlaylists(activeYoutubeChannel());
});

async function addUploadedVideoToPlaylist(receipt, channel, operation, checkExisting) {
  const { signal } = operation;
  const { accessToken } = channel;
  const showProgress = (message) => {
    if (uploadReceipt === receipt) setNotice('youtube-playlist-result-message', message);
  };
  try {
    requireCurrentYoutubeOperation(operation);
    if (checkExisting) {
      showProgress('投稿したチャンネルと再生リストを確認しています…');
      await verifyYoutubeDestination(channel, receipt.playlist.id, operation);
      requireCurrentYoutubeOperation(operation);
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

function readYoutubeUploadFields() {
  const audience = byId('youtube-audience').value;
  return {
    title: byId('youtube-title').value.trim(),
    description: byId('youtube-description').value,
    privacy: byId('youtube-privacy').value,
    madeForKids: audience === '' ? undefined : audience === 'yes',
  };
}

function queueYoutubeAuthError(message = '保存した投稿先でYouTube連携を再認証してください。') {
  return Object.assign(new Error(message), { code: 'YOUTUBE_AUTH_REQUIRED' });
}

async function verifyYoutubeDestination(channel, playlistId, operation) {
  const { signal } = operation;
  const { accessToken } = channel;
  const authorized = await getYouTubeChannel({ accessToken, signal });
  requireCurrentYoutubeOperation(operation);
  if (authorized.id !== channel.id) {
    removeExpiredYoutubeToken(accessToken);
    throw new Error(`認証したチャンネルが投稿先と一致しません。${channelLabel(channel)} を選択してください。`);
  }
  if (playlistId) {
    const playlists = await listYouTubePlaylists({ accessToken, signal });
    requireCurrentYoutubeOperation(operation);
    if (!playlists.some(({ id }) => id === playlistId)) {
      throw new Error('選択した再生リストを投稿先チャンネルで確認できませんでした。');
    }
  }
}

async function verifyQueueYoutubeAccess(settings, signal, { verifyPlaylist = false } = {}) {
  signal?.throwIfAborted();
  const accessToken = queueYoutubeAccessToken(settings);
  if (!accessToken) throw queueYoutubeAuthError();
  try {
    const channel = await getYouTubeChannel({ accessToken, signal });
    signal?.throwIfAborted();
    if (channel.id !== settings.channelId) {
      removeExpiredYoutubeToken(accessToken);
      throw queueYoutubeAuthError(`保存したチャンネル「${settings.channelTitle}」で再認証してください。`);
    }
    if (verifyPlaylist && settings.playlistId) {
      const playlists = await listYouTubePlaylists({ accessToken, signal });
      if (!playlists.some(({ id }) => id === settings.playlistId)) {
        throw queueYoutubeAuthError(`投稿先の「${settings.playlistTitle}」を確認できませんでした。`);
      }
    }
    signal?.throwIfAborted();
    if (queueYoutubeAccessToken(settings) !== accessToken) throw queueYoutubeAuthError();
    return accessToken;
  } catch (error) {
    if (error.status !== 401) throw error;
    removeExpiredYoutubeToken(accessToken);
    throw queueYoutubeAuthError(error.message);
  }
}

async function saveQueueYoutubeDraft() {
  const draft = queueYoutubeDraft;
  const channel = activeYoutubeChannel();
  const savedDestination = savedQueueDestination();
  if (!draft || uploadController || revoking || (!savedDestination && (!channel || !youtubeOperationAvailable()))) return;
  if (draft.reconnect && channel.id !== draft.metadata.channelId) return;
  const playlist = channel && playlistAccess?.channelId === channel.id
    ? playlistAccess.playlists.find(({ id }) => id === youtubePlaylist.value) : undefined;
  if (!draft.reconnect && !savedDestination && youtubePlaylist.value && !playlist) {
    setNotice('youtube-playlist-message', 'このチャンネルの再生リストを読み込み直してください。', true);
    return;
  }
  const settings = draft.reconnect ? draft.metadata : Object.freeze({
    ...(savedDestination ?? {
      channelId: channel.id,
      channelTitle: channel.title,
      channelHandle: channel.handle,
      playlistId: playlist?.id ?? '',
      playlistTitle: playlist?.title ?? '',
      clientId: youtubeClient.value.trim(),
      consented: youtubeConsent.checked,
    }),
    ...readYoutubeUploadFields(),
  });
  let edit;
  try {
    validateYouTubeUpload(settings);
    if (draft.edit) edit = readQueueEdit(draft);
  } catch (error) {
    setNotice('upload-message', error.message, true);
    return;
  }
  if (savedDestination) {
    finishQueueYoutubeDraft(draft, settings, edit);
    return;
  }
  const operation = beginYoutubeOperation();
  setNotice('upload-message', 'YouTubeの投稿先を確認しています…');
  try {
    await verifyYoutubeDestination(channel, settings.playlistId, operation);
    requireCurrentYoutubeOperation(operation);
  } catch (error) {
    if (error.status === 401) removeExpiredYoutubeToken(channel.accessToken);
    const cancelled = operation.signal.aborted || error.name === 'AbortError';
    setNotice('upload-message', cancelled ? '投稿先の確認をキャンセルしました。' : error.message, !cancelled);
    return;
  } finally {
    endYoutubeOperation(operation);
  }
  finishQueueYoutubeDraft(draft, settings, edit);
}

function finishQueueYoutubeDraft(draft, settings, edit) {
  if (draft.edit && draft.onSave(settings, edit) === false) {
    setNotice('upload-message', 'この試合の処理状況が変わりました。キューで確認してください。', true);
    return;
  }
  if (!draft.reconnect && youtubeConsent.checked && settings.clientId === youtubeClient.value.trim()) {
    void highlightDestinations.remember(settings);
  }
  restoreDirectYoutubeDialog();
  youtubeDialog.close();
  if (!draft.edit) draft.onSave(settings);
}

async function uploadQueueVideo({
  settings, blob, receipt, session, signal, onProgress, onUploaded, onSession, onUploadNotStarted, onTransferStarted,
}) {
  try {
    signal?.throwIfAborted();
    if (settings.consented !== true || !settings.channelId) throw queueYoutubeAuthError();
  } catch (error) {
    if (!receipt && !session) onUploadNotStarted?.();
    throw error;
  }
  const uploadKey = JSON.stringify([
    settings.clientId, settings.channelId, settings.playlistId, settings.title,
    settings.description, settings.privacy, settings.madeForKids,
  ]);
  if (receipt && (receipt.channelId !== settings.channelId || receipt.playlistId !== settings.playlistId)) {
    throw new Error('投稿結果が保存した投稿先と一致しません。YouTube Studioで投稿状況を確認してください。');
  }
  if (receipt && (!settings.playlistId || receipt.playlistAdded)) return receipt;
  if (!receipt && session && (session.size !== blob?.size || session.uploadKey !== uploadKey || !session.url)) {
    throw Object.assign(new Error('前回と同じMP4・投稿設定で再開してください。'), { code: 'YOUTUBE_UPLOAD_UNCERTAIN' });
  }
  let accessToken;
  try {
    accessToken = await verifyQueueYoutubeAccess(settings, signal, { verifyPlaylist: Boolean(settings.playlistId) });
  } catch (error) {
    if (!receipt && !session) onUploadNotStarted?.();
    throw error;
  }
  let completed = receipt;
  try {
    if (!completed) {
      if (session) onTransferStarted?.();
      const uploaded = await uploadToYouTube({
        ...settings, blob, accessToken, signal, onProgress, sessionUrl: session?.url,
        onSession: (url) => {
          onSession?.(Object.freeze({ url, size: blob.size, uploadKey }));
          onTransferStarted?.();
        },
      });
      completed = Object.freeze({
        ...uploaded, channelId: settings.channelId, playlistId: settings.playlistId, playlistAdded: false,
      });
      onUploaded?.(completed);
      mailNotifications.posted({
        id: completed.id, title: settings.title, channelTitle: settings.channelTitle, privacy: completed.privacy,
      });
    }
    if (!settings.playlistId) return completed;
    signal?.throwIfAborted();
    await addVideoToPlaylist({
      accessToken, playlistId: settings.playlistId, videoId: completed.id, signal, checkExisting: Boolean(receipt),
    });
    return Object.freeze({ ...completed, playlistAdded: true });
  } catch (error) {
    if (error.status !== 401) throw error;
    removeExpiredYoutubeToken(accessToken);
    throw queueYoutubeAuthError(error.message);
  }
}

youtubeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (queueYoutubeDraft) {
    await saveQueueYoutubeDraft();
    return;
  }
  const channel = activeYoutubeChannel();
  if (!youtubeOperationAvailable() || !channel || uploadDraft.receipts.has(channel.id)) return;
  const pending = pendingDirectUpload();
  if (pending && pending.channelId !== channel.id) return;
  const playlist = pending ? pending.playlist : playlistAccess?.channelId === channel.id
    ? playlistAccess.playlists.find(({ id }) => id === youtubePlaylist.value) : undefined;
  if (youtubePlaylist.value && !playlist) {
    clearYoutubePlaylists();
    setNotice('youtube-playlist-message', 'このチャンネルの再生リストを読み込み直してください。', true);
    updateYoutubeControls();
    return;
  }
  const request = pending?.request ?? readYoutubeUploadFields();
  try {
    validateYouTubeUpload(request);
  } catch (error) {
    setNotice('upload-message', error.message, true);
    return;
  }

  const operation = beginYoutubeOperation({ upload: true });
  const { clientId, exported, signal } = operation;
  const { accessToken } = channel;
  let uploading = false;
  setNotice('upload-message', 'YouTubeの投稿先を確認しています…');
  try {
    await verifyYoutubeDestination(channel, playlist?.id, operation);
    requireCurrentYoutubeOperation(operation);
    rememberDirectDestination();
    uploading = true;
    byId('upload-progress-row').hidden = false;
    setNotice('upload-message', pending ? '受信状況を確認して投稿を再開しています…' : 'YouTubeにアップロード中…');
    const receipt = await exported.send({
      clientId, channel, request, playlist, signal,
      onProgress: (progress) => showProgress('upload', progress),
    });
    if (uploadDraft !== exported) return;
    mailNotifications.posted({
      id: receipt.id, title: request.title, channelTitle: receipt.channelTitle, privacy: receipt.privacy,
    });
    if (!youtubeChannel.value || youtubeChannel.value === channel.id) showYoutubeReceipt(channel.id);
    byId('upload-progress-row').hidden = true;
    updateYoutubeControls();
    if (playlist) await addUploadedVideoToPlaylist(receipt, channel, operation, false);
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
  const channel = activeYoutubeChannel();
  if (!youtubeOperationAvailable() || !channel || !receipt?.playlist || receipt.playlistAdded || receipt.channelId !== channel.id
    || receipt.clientId !== youtubeClient.value.trim()) return;
  const operation = beginYoutubeOperation({ upload: true });
  try {
    await addUploadedVideoToPlaylist(receipt, channel, operation, true);
  } finally {
    endYoutubeOperation(operation);
  }
});

byId('cancel-upload').addEventListener('click', () => uploadController?.abort());
byId('revoke-youtube').addEventListener('click', async () => {
  const channel = activeYoutubeChannel();
  if (!channel || uploadController || revoking) return;
  const { accessToken } = channel;
  revoking = true;
  highlightDestinations.clear(channel.id);
  youtubeChannels.delete(channel.id);
  youtubePlaylistsByChannel.delete(channel.id);
  if (preferredYoutubeChannelId === channel.id) preferredYoutubeChannelId = '';
  renderYoutubeChannels();
  clearYoutubePlaylists();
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

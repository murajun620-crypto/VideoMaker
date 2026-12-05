import { BatchQueue } from './batch-queue.mjs?v=3';
import { createYouTubeMetadata } from './match-details.mjs?v=4';

const statusLabels = {
  queued: '待機中', rendering: '書き出し中', saving: 'MP4のダウンロードを準備中', uploading: '投稿中',
  paused: '一時停止', failed: '要確認', completed: '投稿完了',
};
const privacyLabels = { private: '非公開', unlisted: '限定公開', public: '公開' };
const qualityLabels = { high: '高画質', 'gpu-balanced': 'GPU向け自動', youtube: 'YouTube推奨' };

function downloadMp4(blob, title) {
  const stem = [...title].slice(0, 90).join('').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim();
  const filename = `${stem || '試合動画'}.mp4`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return { filename };
}

export function setupBatchPanel({ canAdd, isBusy, getDraft, configureYoutube, renderVideo, uploadVideo, onBusyChange }) {
  const byId = (id) => document.getElementById(id);
  const list = byId('batch-list');
  const rows = new Map();
  let wasRunning = false;
  const queue = new BatchQueue({
    renderVideo,
    saveVideo: ({ youtube }, { blob, signal }) => {
      signal.throwIfAborted();
      return downloadMp4(blob, youtube.title);
    },
    uploadVideo,
    onChange: render,
  });

  function button(text, action) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'button button-secondary';
    node.textContent = text;
    node.addEventListener('click', action);
    return node;
  }

  function retry(job) {
    if (isBusy()) return;
    const resume = () => {
      if (!queue.running) {
        queue.retry(job.id);
        void queue.start();
      }
    };
    if (job.error?.code === 'YOUTUBE_AUTH_REQUIRED') {
      configureYoutube(job.input.youtube, resume, { reconnect: true });
    } else {
      resume();
    }
  }

  function createRow(job) {
    const row = document.createElement('li');
    row.className = 'batch-row';
    const info = document.createElement('div');
    info.className = 'batch-info';
    const title = document.createElement('strong');
    const { clips, output, youtube } = job.input;
    title.textContent = youtube.title;
    const detail = document.createElement('span');
    const rate = output.frameRate ?? 'auto';
    detail.textContent = [
      `素材${clips.length}件`, `${output.resolution}p`, rate === 'auto' ? 'フレームレート自動' : `${rate} fps`,
      qualityLabels[output.qualityProfile] ?? qualityLabels.high,
      output.encodingMode === 'compatible' ? 'CPU互換' : 'GPU優先',
      youtube.channelTitle, youtube.playlistTitle, privacyLabels[youtube.privacy],
      youtube.madeForKids ? '子ども向け' : '子ども向けではない',
    ].filter(Boolean).join(' · ');
    const status = document.createElement('span');
    status.className = 'batch-status';
    const route = document.createElement('span');
    route.hidden = true;
    const download = document.createElement('span');
    download.hidden = true;
    const progress = document.createElement('progress');
    progress.max = 1;
    progress.setAttribute('aria-label', `${youtube.title} の進捗`);
    info.append(title, detail, status, route, progress, download);
    const actions = document.createElement('div');
    actions.className = 'result-actions';
    const resume = button('再試行', () => retry(job));
    const save = button('MP4を保存', () => {
      if (job.blob) downloadMp4(job.blob, youtube.title);
    });
    const remove = button('外す', () => queue.remove(job.id));
    remove.setAttribute('aria-label', `${youtube.title} をキューから外す`);
    const studio = document.createElement('a');
    studio.className = 'button button-secondary';
    studio.textContent = 'Studioでコンテンツを開く';
    studio.href = `https://studio.youtube.com/channel/${encodeURIComponent(youtube.channelId)}/videos`;
    studio.target = '_blank';
    studio.rel = 'noopener noreferrer';
    actions.append(resume, save, studio, remove);
    row.append(info, actions);
    list.append(row);
    return { row, status, route, progress, download, resume, save, remove, studio };
  }

  function refreshControls() {
    byId('batch-add').disabled = !canAdd() || queue.running;
    byId('batch-start').disabled = isBusy() || !queue.jobs.some(job => job.status === 'queued' || job.status === 'paused');
    for (const ui of rows.values()) ui.resume.disabled = queue.running || isBusy();
  }

  function render() {
    const { jobs, running } = queue;
    const count = jobs.length;
    const completed = jobs.filter(job => job.status === 'completed').length;
    const jobIds = new Set(jobs.map(job => job.id));
    for (const [id, ui] of rows) {
      if (!jobIds.has(id)) {
        ui.row.remove();
        rows.delete(id);
      }
    }
    for (const job of jobs) {
      if (!rows.has(job.id)) rows.set(job.id, createRow(job));
      const ui = rows.get(job.id);
      ui.route.hidden = !job.routeNote;
      if (job.routeNote && ui.route.textContent !== job.routeNote) ui.route.textContent = job.routeNote;
      const active = job.status === 'rendering' || job.status === 'uploading';
      ui.progress.hidden = !active;
      ui.progress.value = job.progress || 0;
      ui.download.hidden = !job.saved;
      if (job.saved && !ui.download.textContent) ui.download.textContent = `ダウンロードを開始 · ${job.saved.filename}`;
      const message = active
        ? `${job.stage || statusLabels[job.status]} · ${Math.floor(ui.progress.value * 100)}%`
        : job.error?.message || job.stage || statusLabels[job.status];
      if (message !== ui.status.textContent) ui.status.textContent = message;
      ui.status.dataset.error = String(job.status === 'failed');
      ui.resume.hidden = job.status !== 'failed';
      ui.resume.textContent = job.error?.code === 'YOUTUBE_AUTH_REQUIRED' ? '再認証して再開'
        : job.error?.code === 'YOUTUBE_UPLOAD_UNCERTAIN' ? '投稿状況を再確認' : '再試行';
      ui.save.hidden = !job.blob || !['paused', 'failed'].includes(job.status);
      ui.remove.disabled = running;
      ui.studio.hidden = !job.receipt && job.status !== 'completed' && job.error?.code !== 'YOUTUBE_UPLOAD_UNCERTAIN';
    }
    byId('batch-empty').hidden = count > 0;
    list.hidden = !count;
    byId('batch-actions').hidden = !count;
    byId('batch-download-note').hidden = count === completed;
    byId('batch-start').hidden = running;
    byId('batch-start').textContent = jobs.some(job => job.status === 'paused') ? '一括処理を再開'
      : jobs.some(job => job.status === 'failed') ? '待機中の試合を開始' : '一括書き出し・保存・投稿を開始';
    byId('batch-pause').hidden = !running;
    byId('batch-pause').disabled = queue.pausing;
    byId('batch-tab-note').hidden = count === completed;
    const summary = `${completed} / ${count} 試合の投稿が完了`;
    if (byId('batch-count').textContent !== summary) byId('batch-count').textContent = summary;
    refreshControls();
    if (wasRunning !== running) {
      wasRunning = running;
      onBusyChange();
    }
  }

  byId('batch-add').addEventListener('click', () => {
    if (!canAdd()) return;
    const draft = getDraft();
    configureYoutube(createYouTubeMetadata(draft.title), (youtube) => {
      queue.add({ ...draft, youtube });
    });
  });
  byId('batch-start').addEventListener('click', () => {
    if (!isBusy()) void queue.start();
  });
  byId('batch-pause').addEventListener('click', () => queue.pause());
  window.addEventListener('beforeunload', (event) => {
    if (queue.jobs.some(job => job.status !== 'completed')) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  refreshControls();
  return { refreshControls, get running() { return queue.running; } };
}

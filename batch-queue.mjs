const waiting = new Set(['queued', 'paused']);
const editable = new Set(['queued', 'paused', 'failed']);

function snapshot(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot));
  if (value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, snapshot(entry)])));
  }
  // File and Blob values are immutable and may represent large inputs.
  return value;
}

function jobError(cause) {
  if (cause instanceof Error) return cause;
  const message = typeof cause === 'string' ? cause : cause?.message;
  const error = new Error(typeof message === 'string' && message ? message : '処理に失敗しました。', { cause });
  if (cause?.code !== undefined) error.code = cause.code;
  if (cause?.status !== undefined) error.status = cause.status;
  return error;
}

function snapshotInput({ clips, title, output, youtube }) {
  if (!Array.isArray(clips) || !clips.length) throw new Error('書き出す動画を選択してください。');
  return snapshot({ clips, title, output, youtube });
}

export class BatchQueue {
  #jobs = [];
  #inputs = new WeakMap();
  #uploadAttempts = new WeakSet();
  #nextId = 1;
  #run = null;
  #renderVideo;
  #saveVideo;
  #uploadVideo;
  #onChange;

  constructor({ renderVideo, saveVideo, uploadVideo, onChange = () => {} }) {
    if (typeof renderVideo !== 'function' || typeof uploadVideo !== 'function' || typeof onChange !== 'function'
      || (saveVideo !== undefined && typeof saveVideo !== 'function')) {
      throw new TypeError('BatchQueue requires renderVideo and uploadVideo functions. saveVideo and onChange are optional functions.');
    }
    this.#renderVideo = renderVideo;
    this.#saveVideo = saveVideo;
    this.#uploadVideo = uploadVideo;
    this.#onChange = onChange;
  }

  get jobs() { return [...this.#jobs]; }
  get running() { return Boolean(this.#run); }
  get pausing() { return Boolean(this.#run?.paused); }

  add(input) {
    const settings = snapshotInput(input);
    const job = {
      status: 'queued', progress: 0, stage: '', error: null, routeNote: '',
      blob: null, saved: null, session: null, receipt: null, result: null,
    };
    Object.defineProperties(job, {
      id: { value: this.#nextId++, enumerable: true },
      input: { get: () => this.#inputs.get(job), enumerable: true },
    });
    this.#inputs.set(job, settings);
    this.#jobs.push(job);
    this.#notify();
    return job;
  }

  canEdit(jobOrId) {
    const job = typeof jobOrId === 'number' ? this.#jobs.find(({ id }) => id === jobOrId) : jobOrId;
    return !this.#run && this.#jobs.includes(job) && editable.has(job.status)
      && !job.session && !job.receipt && !job.result && job.error?.code !== 'YOUTUBE_UPLOAD_UNCERTAIN'
      && !this.#uploadAttempts.has(job);
  }

  update(id, input) {
    const job = this.#jobs.find((entry) => entry.id === id);
    if (!this.canEdit(job)) return false;
    this.#inputs.set(job, snapshotInput(input));
    Object.assign(job, { status: 'queued', progress: 0, stage: '', error: null, routeNote: '', blob: null, saved: null });
    this.#notify();
    return true;
  }

  remove(id) {
    const index = this.#jobs.findIndex((job) => job.id === id);
    if (index < 0 || this.#run?.attempt?.job === this.#jobs[index]) return false;
    const [job] = this.#jobs.splice(index, 1);
    job.blob = null;
    this.#notify();
    return true;
  }

  retry(id) {
    const job = this.#jobs.find((entry) => entry.id === id);
    if (!job || (job.status !== 'failed' && job.status !== 'paused')) return false;
    Object.assign(job, { status: 'queued', progress: 0, stage: '', error: null });
    this.#notify();
    return true;
  }

  start() {
    if (this.#run) return this.#run.promise;
    // Jobs added while this run is active wait for another explicit start.
    const jobs = this.#jobs.filter((job) => waiting.has(job.status));
    if (!jobs.length) return Promise.resolve();

    const run = { paused: false, attempt: null, promise: null };
    this.#run = run;
    run.promise = Promise.resolve().then(() => this.#process(run, jobs)).finally(() => {
      this.#run = null;
      this.#notify();
    });
    this.#notify();
    return run.promise;
  }

  pause() {
    if (!this.#run || this.#run.paused) return false;
    this.#run.paused = true;
    this.#run.attempt?.controller.abort();
    this.#notify();
    return true;
  }

  cancelActive() { return this.pause(); }

  #notify() {
    try {
      this.#onChange(this.jobs, this);
    } catch (error) {
      // A display error must not turn a successful upload into a retryable job.
      console.error(error);
    }
  }

  async #process(run, jobs) {
    for (const job of jobs) {
      if (run.paused) break;
      if (!this.#jobs.includes(job) || !waiting.has(job.status)) continue;
      const status = await this.#runJob(run, job);
      if (status === 'failed') break;
    }
  }

  #beginStage(job, status, stage) {
    Object.assign(job, { status, stage, progress: 0, error: null });
    this.#notify();
  }

  async #runJob(run, job) {
    const attempt = { job, controller: new AbortController() };
    const { signal } = attempt.controller;
    run.attempt = attempt;
    let uploadAttempted = false;
    let uploadNotStarted = false;
    const current = () => run.attempt === attempt;
    const progressFor = (status) => (update, stage) => {
      if (!current() || job.status !== status || signal.aborted) return;
      const progress = typeof update === 'number' ? update : update?.progress;
      const label = typeof update === 'number' ? stage : update?.stage;
      if (Number.isFinite(progress)) job.progress = Math.min(1, Math.max(0, progress));
      if (typeof label === 'string') job.stage = label;
      this.#notify();
    };
    const onSession = (session) => {
      if (!current() || job.status !== 'uploading' || job.receipt) return;
      job.session = session == null ? null : snapshot(session);
      if (job.session) this.#uploadAttempts.add(job);
      this.#notify();
    };
    const onUploadNotStarted = () => {
      if (current() && job.status === 'uploading') uploadNotStarted = true;
    };
    const onUploaded = (receipt) => {
      if (!current() || job.status !== 'uploading' || !receipt?.id || (job.receipt && job.receipt.id !== receipt.id)) return;
      job.receipt = snapshot(receipt);
      job.session = null;
      job.blob = null;
      this.#notify();
    };

    let status;
    try {
      if (!job.blob && !job.receipt) {
        this.#beginStage(job, 'rendering', 'MP4を書き出し中');
        signal.throwIfAborted();
        job.routeNote = '';
        const onRouteNote = (note) => {
          if (!current() || signal.aborted || !note || note === job.routeNote) return;
          job.routeNote = note;
          this.#notify();
        };
        const blob = await this.#renderVideo(job.input, { signal, onProgress: progressFor('rendering'), onRouteNote });
        if (!(blob instanceof Blob) || !blob.size) throw new Error('書き出したMP4が空です。');
        job.blob = blob;
      }

      if (this.#saveVideo && job.saved === null && !job.receipt) {
        signal.throwIfAborted();
        this.#beginStage(job, 'saving', 'MP4を保存中');
        signal.throwIfAborted();
        const saved = await this.#saveVideo(job.input, { blob: job.blob, signal });
        job.saved = snapshot(saved ?? true);
      }

      signal.throwIfAborted();
      const stage = job.receipt ? '再生リストへの追加を再試行中' : 'YouTubeにアップロード中';
      this.#beginStage(job, 'uploading', stage);
      signal.throwIfAborted();
      uploadAttempted = true;
      const result = await this.#uploadVideo(job.input, {
        blob: job.blob, session: job.session, receipt: job.receipt, signal,
        onProgress: progressFor('uploading'), onSession, onUploaded, onUploadNotStarted,
      });
      job.result = result ?? job.receipt;
      job.blob = null;
      job.session = null;
      Object.assign(job, { status: 'completed', progress: 1, stage: '' });
    } catch (error) {
      // Without an explicit preflight failure, a rejected upload can still have reached YouTube.
      if ((uploadAttempted && !uploadNotStarted) || error?.code === 'YOUTUBE_UPLOAD_UNCERTAIN') {
        this.#uploadAttempts.add(job);
      }
      job.status = signal.aborted ? 'paused' : 'failed';
      job.stage = '';
      job.error = signal.aborted ? null : jobError(error);
    } finally {
      status = job.status;
      run.attempt = null;
      this.#notify();
    }
    return status;
  }
}

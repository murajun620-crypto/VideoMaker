import { getTitleLines, getTitleTiming } from './match-details.mjs?v=3';
import { Mp4OutputFile } from './mp4-output.mjs';
import { appendMp4Match } from './mp4-match.mjs';
import { openExportWorker } from './export-worker.mjs?v=3';
import { cpuUnitConcurrency, CpuUnitQueue, planCpuExportUnits } from './cpu-export-plan.mjs?v=3';
import { CPU_SEGMENT_TIMESCALE, makeCpuJoinCommand } from './cpu-segment-join.mjs';
import { cleanupCpuExportStorage, createCpuExportStorage, openCpuHelperWriter } from './cpu-export-storage.mjs?v=4';
import {
  chooseExportFrameRate, DEFAULT_QUALITY_PROFILE, EXPORT_AUDIO_BITRATE, EXPORT_SAMPLE_RATE as SAMPLE_RATE,
  getVideoBitrate, planExportTimeline, usesFixedVideoBitrate, validateExportFrameRate, validateQualityProfile,
} from './export-timeline.mjs?v=7';

const CORE_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js';
const PARALLEL_CORE_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/esm/ffmpeg-core.js';
const OUTPUT_PATH = '/output.mp4';
const SEGMENT_PATH = '/segment.mov';
const OVERLAY_PATH = '/title.png';
const PROBE_PATH = '/probe.json';
const TITLE_TYPEFACE = '"Noto Sans JP"';
const TITLE_WEIGHT = 300;
const FONT_FAMILY = `${TITLE_TYPEFACE}, "Yu Gothic", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif`;

export function drawTitleOverlay(context, { title = '', date = '', round = '', team = '', opponent = '' } = {}) {
  const { stage, main, detail } = getTitleLines({ title, date, round, team, opponent });
  if (!stage && !main && !detail) return false;

  const { width, height } = context.canvas;
  const left = width * 0.055;
  const padding = width * 0.017;
  const maxWidth = width * 0.89;
  const gap = width * 0.004;
  const stageSize = width * 0.023;
  const mainSize = width * 0.036;
  const detailSize = width * 0.019;
  const lines = [
    { text: stage, font: `${TITLE_WEIGHT} ${stageSize}px ${FONT_FAMILY}`, size: stageSize, color: '#ddd2ff' },
    { text: main, font: `${TITLE_WEIGHT} ${mainSize}px ${FONT_FAMILY}`, size: mainSize, color: '#ffffff' },
    { text: detail, font: `${TITLE_WEIGHT} ${detailSize}px ${FONT_FAMILY}`, size: detailSize, color: '#e0d8f5' },
  ].filter(({ text }) => text);

  context.save();
  let contentWidth = 0;
  let cardHeight = padding * 2 + gap * (lines.length - 1);
  for (const line of lines) {
    context.font = line.font;
    contentWidth = Math.max(contentWidth, context.measureText(line.text).width);
    cardHeight += line.size * 1.2;
  }
  const top = height * 0.93 - cardHeight;
  const cardWidth = Math.min(maxWidth, contentWidth + padding * 2);
  context.fillStyle = 'rgba(18, 18, 28, 0.86)';
  context.fillRect(left, top, cardWidth, cardHeight);
  context.fillStyle = '#a78bfa';
  context.fillRect(left, top, Math.max(2, width * 0.0032), cardHeight);
  context.textBaseline = 'middle';

  let y = top + padding;
  for (const line of lines) {
    context.font = line.font;
    context.fillStyle = line.color;
    context.fillText(line.text, left + padding, y + line.size * 0.6, cardWidth - padding * 2);
    y += line.size * 1.2 + gap;
  }
  context.restore();
  return true;
}

async function makeOverlay(width, height, text, signal, onProgress) {
  const { stage, main, detail } = getTitleLines(text);
  const glyphs = [stage, main, detail].filter(Boolean).join(' ');
  if (!glyphs) return null;

  onProgress({ progress: 0, stage: 'テロップの細字フォントを読み込み中…' });
  let cancel;
  try {
    // Pass the displayed text so FontFaceSet loads the relevant Unicode subsets.
    const loading = document.fonts.load(`${TITLE_WEIGHT} 16px ${TITLE_TYPEFACE}`, `A ${glyphs}`);
    const faces = signal ? await Promise.race([
      loading,
      new Promise((_, reject) => {
        cancel = () => reject(abortError(signal));
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
      }),
    ]) : await loading;
    if (faces.length === 0) throw new Error('No matching web font is registered.');
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    throw new Error('Noto Sans JP Light を読み込めませんでした。通信状況を確認して再試行してください。', { cause: error });
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
  if (signal?.aborted) throw abortError(signal);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('テロップを描画できませんでした。');
  if (!drawTitleOverlay(context, text)) return null;
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('テロップの画像を作成できませんでした。');
  return blob;
}

function abortError(signal) {
  return signal.reason ?? new DOMException('書き出しを中止しました。', 'AbortError');
}

function exportInputs({ clips, resolution = 1080, frameRate = 'auto', qualityProfile = DEFAULT_QUALITY_PROFILE, encodingMode = 'auto', signal }) {
  if (signal?.aborted) throw abortError(signal);
  if (!clips?.length) throw new Error('書き出す動画を選択してください。');

  const height = Number.parseInt(resolution, 10);
  const width = new Map([[480, 854], [720, 1280], [1080, 1920]]).get(height);
  if (!width) throw new Error('書き出し解像度を選択してください。');
  validateExportFrameRate(frameRate);
  validateQualityProfile(qualityProfile);
  const files = clips.map((clip) => clip.file ?? clip);
  return { files, width, height, frameRate, qualityProfile, encodingMode };
}

async function runVideoWorker(request, { signal, onProgress = () => {}, onRouteNote }) {
  if (signal?.aborted) throw abortError(signal);

  const worker = await openExportWorker(new URL(import.meta.url), signal, { showProgress: !request.inspectOnly });
  let cancel;
  try {
    if (signal?.aborted) throw abortError(signal);
    return await new Promise((resolve, reject) => {
      cancel = () => reject(abortError(signal));
      signal?.addEventListener('abort', cancel, { once: true });
      worker.addEventListener('error', (event) => {
        reject(new Error('変換処理を起動できませんでした。HTTPS または localhost から開いてください。', { cause: event }));
      });
      worker.addEventListener('messageerror', () => reject(new Error('書き出し結果を受け取れませんでした。')));
      worker.addEventListener('message', ({ data }) => {
        if (data.type === 'route') onRouteNote?.(data.note);
        if (data.type === 'progress') onProgress({ progress: Math.min(0.99, data.progress), stage: data.stage });
        if (data.type === 'inspection' && request.inspectOnly) resolve(data.result);
        if (data.type === 'done') {
          if (data.blob instanceof Blob && data.blob.size) resolve(data);
          else reject(new Error('書き出したMP4を受け取れませんでした。'));
        }
        if (data.type === 'error') {
          if (data.detail) console.warn('MatchCut export:', data.detail);
          reject(new Error(data.message, { cause: data.detail }));
        }
      });
      worker.postMessage(request);
    });
  } finally {
    signal?.removeEventListener('abort', cancel);
    worker.terminate();
    if (request.exportId) {
      for (const purpose of [undefined, 'video', 'audio']) {
        void cleanupCpuExportStorage(request.exportId, purpose).catch(console.warn);
      }
    }
  }
}

export async function exportVideo(options) {
  const settings = exportInputs(options);
  const { titleDuration = 3, transitionDuration = 0.25, signal, onProgress = () => {} } = options;
  const overlay = titleDuration > 0
    ? await makeOverlay(settings.width, settings.height, options, signal, onProgress)
    : null;
  const { blob, videoInfo } = await runVideoWorker({
    ...settings, titleDuration, transitionDuration, overlay, exportId: globalThis.crypto?.randomUUID?.(),
  }, options);
  if (videoInfo) options.onVideoInfo?.(videoInfo);
  onProgress({ progress: 1, stage: '書き出し完了' });
  return appendMp4Match(blob, options);
}

export async function inspectExportRoute(options) {
  const settings = exportInputs(options);
  if (settings.encodingMode === 'compatible') {
    return { method: 'compatible', summary: '「CPU互換」が選択されています。GPUを試すには「GPU優先」を選んでください。' };
  }
  return runVideoWorker({ ...settings, transitionDuration: options.transitionDuration ?? 0.25, inspectOnly: true }, options);
}

function progress(progress, stage) {
  self.postMessage({ type: 'progress', progress, stage });
}

function probeClip(engine, path, name) {
  engine.ffprobe(
    '-v', 'error',
    '-show_entries', 'stream=index,codec_type,width,height,start_time,duration,color_transfer,avg_frame_rate,r_frame_rate,nb_frames:stream_disposition=attached_pic:format=start_time,duration',
    '-of', 'json', '-o', PROBE_PATH, path,
  );
  engine.reset();
  let probe;
  try {
    probe = JSON.parse(engine.FS.readFile(PROBE_PATH, { encoding: 'utf8' }));
    engine.FS.unlink(PROBE_PATH);
  } catch (error) {
    throw new Error(`「${name}」の動画情報を読み取れませんでした。`, { cause: error });
  }

  const video = probe.streams?.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video) throw new Error(`「${name}」に映像トラックがありません。`);
  const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
  const videoStart = Number(video.start_time) || 0;
  const fileStart = Number(probe.format?.start_time) || 0;
  const duration = Number(video.duration) || Number(probe.format?.duration) - (videoStart - fileStart);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`「${name}」の動画の長さを取得できませんでした。`);
  }
  const frameCount = Number(video.nb_frames);
  const averageRate = parseFrameRate(video.avg_frame_rate) || (Number.isFinite(frameCount) ? frameCount / duration : 0);
  const nominalRate = parseFrameRate(video.r_frame_rate);

  return {
    path,
    videoIndex: video.index,
    audioIndex: audio?.index,
    audioOffset: videoStart - fileStart,
    duration,
    pixels: Number(video.width) * Number(video.height),
    sourceRate: nominalRate <= 60.1 ? Math.max(averageRate, nominalRate) : (averageRate || nominalRate),
    hdr: ['smpte2084', 'arib-std-b67'].includes(video.color_transfer),
  };
}

function parseFrameRate(value) {
  const [frames, seconds = 1] = String(value ?? '').split('/').map(Number);
  const rate = frames / seconds;
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

function scaleVideoFilter(width, height, qualityProfile, hdr) {
  const scaleFlags = qualityProfile === 'youtube' ? '' : ':flags=lanczos';
  const scale = `scale=w='max(2,trunc(min(${width},${height}*dar)/2)*2)':h='max(2,trunc(min(${height},${width}/dar)/2)*2)'${scaleFlags}`;
  // Convert iPhone HLG or PQ before blending with SDR clips and the graphic.
  const color = hdr
    ? ',zscale=transfer=linear:npl=100,format=gbrpf32le,zscale=primaries=bt709,tonemap=tonemap=mobius,zscale=transfer=bt709:matrix=bt709:range=limited'
    : ':out_color_matrix=bt709:out_range=tv';
  return `${scale}${color}`;
}

function makeCommand(clips, {
  width, height, overlay, titleDuration, transitionDuration, frameRate, qualityProfile = DEFAULT_QUALITY_PROFILE, threads = 1,
}, unit) {
  const samplesPerFrame = SAMPLE_RATE / frameRate;
  const targetBitrate = getVideoBitrate(height, frameRate, qualityProfile);
  const bitrate = String(targetBitrate);
  const fixedBitrate = usesFixedVideoBitrate(height, frameRate, qualityProfile);
  const parallel = threads > 1;
  // Use a short, initially full VBV so short exports also stay near the target.
  const rateControl = fixedBitrate
    ? ['-b:v', bitrate, '-minrate', bitrate, '-maxrate', bitrate, '-bufsize', String(targetBitrate / 4)]
    : ['-b:v', bitrate];
  const x264Params = fixedBitrate ? ['filler=1', 'vbv-init=1'] : [];
  // Parallel lookahead in the pinned x264 Wasm build can trap in a worker callback.
  if (parallel) x264Params.push('lookahead-threads=1');
  if (x264Params.length) rateControl.push('-x264-params', x264Params.join(':'));
  const seconds = (frames) => (frames / frameRate).toFixed(6);
  const partTimeline = unit
    ? { overlaps: unit.overlap ? [unit.overlap] : [], totalFrames: unit.frames }
    : planExportTimeline(clips.map((clip) => clip.frames), transitionDuration, frameRate);
  const { slots, overlaps, totalFrames } = partTimeline;
  const useFade = overlaps.some((frames) => frames > 0);
  const hasHdr = clips.some(({ hdr }) => hdr);
  const useAlphaFade = Boolean(unit) && useFade && !hasHdr;
  // Keep the segment body in 4:2:0 and add alpha only to the incoming overlap.
  const workingFormat = useFade && !useAlphaFade ? 'yuv444p' : 'yuv420p';
  // Decode the main HD source in parallel. A dissolve needs only the first
  // few frames of its second source, so keep that decoder single-threaded.
  const inputThreads = parallel ? ['-threads:v', '1', '-thread_queue_size', '0'] : [];
  const inputs = clips.flatMap(({ path, hdr, pixels }, index) => {
    const dual = threads >= 8 && (unit || clips.length === 1) && index === 0 && !hdr && pixels <= 1920 * 1080;
    return [...(dual ? ['-threads:v', '2', '-thread_queue_size', '0'] : inputThreads), '-i', path];
  });
  // Use slice threading for HDR and for the bounded dissolve graph of a single export unit.
  const filterThreadCount = threads >= 8 && (unit?.overlap || hasHdr) ? 4 : 1;
  const filterThreads = parallel ? ['-filter_complex_threads', String(filterThreadCount)] : [];
  const encoderThreads = parallel ? ['-threads:v', String(threads)] : [];
  const filters = [];

  clips.forEach((clip, index) => {
    const startFrame = clip.startFrame ?? 0;
    const endFrame = clip.endFrame ?? clip.frames;
    filters.push(
      `[${index}:${clip.videoIndex}]setpts=PTS-STARTPTS,fps=${frameRate}:start_time=0:eof_action=pass,`
      + `${scaleVideoFilter(width, height, qualityProfile, clip.hdr)},format=${workingFormat},setsar=1,`
      + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,`
      + `tpad=stop_mode=clone:stop_duration=0.2,trim=start_frame=${startFrame}:end_frame=${endFrame},settb=1/${frameRate},setpts=N[v${index}]`,
    );

    const audioRange = `atrim=start_sample=${startFrame * samplesPerFrame}:end_sample=${endFrame * samplesPerFrame}`;
    const audio = clip.audioIndex === undefined
      ? `anullsrc=r=${SAMPLE_RATE}:cl=stereo`
      : `[${index}:${clip.audioIndex}]asetpts=PTS-(${clip.audioOffset.toFixed(6)})/TB,aresample=${SAMPLE_RATE}:async=1:first_pts=0,apad`;
    filters.push(`${audio},aformat=sample_fmts=fltp:sample_rates=${SAMPLE_RATE}:channel_layouts=stereo,${audioRange},asetpts=N/SR/TB[a${index}]`);
  });

  let video = '[v0]';
  let audio = '[a0]';
  for (const [index, overlap] of overlaps.entries()) {
    const next = index + 1;
    const mergedVideo = `[vj${next}]`;
    const mergedAudio = `[aj${next}]`;
    if (overlap > 0) {
      const offset = unit ? totalFrames - overlap : slots[next].startFrame;
      if (useAlphaFade) {
        const delayedVideo = `[delayed${next}]`;
        filters.push(`[v${next}]format=yuva420p,fade=t=in:s=0:n=${overlap}:alpha=1,setpts=PTS+${offset}${delayedVideo}`);
        filters.push(`${video}${delayedVideo}overlay=format=yuv420:eof_action=pass:repeatlast=0${mergedVideo}`);
      } else {
        filters.push(`${video}[v${next}]xfade=transition=fade:duration=${seconds(overlap)}:offset=${seconds(offset)}${mergedVideo}`);
      }
      filters.push(`${audio}[a${next}]acrossfade=ns=${overlap * samplesPerFrame}:c1=qsin:c2=qsin${mergedAudio}`);
    } else {
      filters.push(`${video}[v${next}]concat=n=2:v=1:a=0,settb=1/${frameRate}${mergedVideo}`);
      filters.push(`${audio}[a${next}]concat=n=2:v=0:a=1,asetpts=N/SR/TB${mergedAudio}`);
    }
    video = mergedVideo;
    audio = mergedAudio;
  }

  const { start, end, fade } = getTitleTiming(titleDuration, (unit?.timelineFrames ?? totalFrames) / frameRate);
  const firstFrame = unit?.startFrame ?? 0;
  const titleStartFrame = Math.round(start * frameRate);
  if (overlay && end > start && firstFrame < end * frameRate && firstFrame + totalFrames > titleStartFrame) {
    const duration = (end - start).toFixed(6);
    const ramp = fade.toFixed(6);
    const fadeOutStart = (end - start - fade).toFixed(6);
    const graphicStart = Math.max(0, firstFrame - titleStartFrame);
    const graphicEnd = firstFrame + totalFrames - titleStartFrame;
    const localStart = Math.max(0, titleStartFrame - firstFrame);
    inputs.push(...inputThreads);
    inputs.push('-framerate', String(frameRate), '-i', OVERLAY_PATH);
    // Keep the transparent graphic as a separate, finite stream on the video timeline.
    filters.push(
      `[${clips.length}:v:0]format=rgba,tpad=stop_mode=clone:stop_duration=${duration},trim=duration=${duration},`
      + `fade=t=in:st=0:d=${ramp}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${ramp}:alpha=1,`
      + `trim=start_frame=${graphicStart}:end_frame=${graphicEnd},settb=1/${frameRate},setpts=PTS-STARTPTS+${localStart}[titlegraphic]`,
    );
    filters.push(`${video}[titlegraphic]overlay=eof_action=pass:repeatlast=0:format=auto[vtitle]`);
    video = '[vtitle]';
  }

  return {
    totalFrames,
    args: [
      '-hide_banner', '-loglevel', 'error', ...inputs, ...filterThreads, '-filter_complex', filters.join(';'),
      '-map', video, '-map', audio, '-map_metadata', '-1', '-map_chapters', '-1',
      '-r', String(frameRate), '-c:v', 'libx264', ...encoderThreads, '-preset', 'veryfast',
      ...rateControl,
      '-profile:v', 'high', '-bf', unit ? '0' : '2', '-g', String(frameRate / 2), '-pix_fmt', 'yuv420p',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      ...(unit
        ? ['-c:a', 'pcm_s16le', '-video_track_timescale', String(CPU_SEGMENT_TIMESCALE),
          '-movie_timescale', String(CPU_SEGMENT_TIMESCALE), SEGMENT_PATH]
        : ['-c:a', 'aac', '-b:a', String(EXPORT_AUDIO_BITRATE), '-movflags', '+faststart', OUTPUT_PATH]),
    ],
  };
}

function mountFfmpegOutput(fs, output, path = OUTPUT_PATH) {
  const node = fs.create(path);
  const originalSetattr = node.node_ops.setattr;
  node.node_ops = {
    ...node.node_ops,
    setattr(file, { size, ...attributes }) {
      if (size !== undefined) {
        output.truncate(size);
        file.usedBytes = output.size;
      }
      originalSetattr(file, attributes);
    },
  };
  // +faststart reopens this file to read and shift existing bytes before writing the metadata.
  node.stream_ops = {
    llseek: node.stream_ops.llseek,
    read(_stream, buffer, offset, length, position) {
      return output.read(position, buffer.subarray(offset, offset + length));
    },
    write(stream, buffer, offset, length, position) {
      output.write(position, buffer.subarray(offset, offset + length));
      stream.node.usedBytes = output.size;
      stream.node.timestamp = Date.now();
      return length;
    },
  };
}

function getParallelThreadCount() {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer !== 'function') return 1;
  const logicalProcessors = navigator.hardwareConcurrency;
  // Reserve capacity for decoding, filters, x264 lookahead and the editor.
  if (logicalProcessors >= 16) return 8;
  return logicalProcessors >= 2 ? Math.min(4, Math.max(2, logicalProcessors - 1)) : 1;
}

async function loadParallelFfmpeg() {
  const [module, workerResponse] = await Promise.all([
    import(PARALLEL_CORE_URL),
    fetch(new URL('ffmpeg-core.worker.js', PARALLEL_CORE_URL), { signal: AbortSignal.timeout(30_000) }),
  ]);
  if (!workerResponse.ok) throw new Error(`FFmpeg thread loader returned ${workerResponse.status}.`);
  const workerURL = URL.createObjectURL(new Blob([await workerResponse.text()], { type: 'text/javascript' }));
  const wasmURL = new URL('ffmpeg-core.wasm', PARALLEL_CORE_URL).href;
  // The pinned FFmpeg bootstrap uses this fragment to resolve WASM and same-origin pthread scripts.
  const config = { mainScriptUrlOrBlob: `${PARALLEL_CORE_URL}#${btoa(JSON.stringify({ wasmURL, workerURL }))}` };
  const dispose = () => {
    try {
      const pool = config.PThread;
      if (pool) {
        // Emscripten's error callback rethrows child errors. Discard any queued errors from this pool.
        for (const worker of [...pool.runningWorkers, ...pool.unusedWorkers]) {
          worker.onerror = (event) => event.preventDefault();
        }
        pool.terminateAllThreads();
      }
    } finally {
      URL.revokeObjectURL(workerURL);
    }
  };

  let timeout;
  let threadError;
  try {
    const startupFailure = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('FFmpeg parallel startup timed out.')), 45_000);
      threadError = (event) => {
        event.preventDefault();
        reject(event.error ?? new Error(event.message || 'An FFmpeg parallel worker failed to start.'));
      };
      self.addEventListener('error', threadError);
    });
    const engine = await Promise.race([module.default(config), startupFailure]);
    return { engine, dispose };
  } catch (error) {
    dispose();
    throw error;
  } finally {
    clearTimeout(timeout);
    self.removeEventListener('error', threadError);
  }
}

async function loadSingleFfmpeg() {
  const { default: createEngine } = await import(CORE_URL);
  const wasmURL = new URL('ffmpeg-core.wasm', CORE_URL).href;
  return createEngine({ locateFile: () => wasmURL });
}

async function renderWithFfmpeg(options, onVideoInfo, fallbackMessage) {
  progress(0.01, fallbackMessage || '互換方式の変換エンジンを読み込み中');
  const parallelThreads = getParallelThreadCount();
  const overlayBytes = options.overlay ? new Uint8Array(await options.overlay.arrayBuffer()) : null;
  const parallelErrors = [];
  if (parallelThreads > 1) {
    progress(0.02, 'CPU並列処理の変換エンジンを読み込み中');
    for (const threads of parallelThreads > 4 ? [parallelThreads, 4] : [parallelThreads]) {
      let parallel;
      try {
        parallel = await loadParallelFfmpeg();
        return await renderWithFfmpegEngine(parallel.engine, options, onVideoInfo, threads, overlayBytes);
      } catch (error) {
        parallelErrors.push(error);
        // A core startup failure cannot be fixed by changing the encoder thread count.
        if (error?.code === 'CPU_FINALIZE_FAILED' || error?.name === 'QuotaExceededError') throw error;
        if (!parallel) break;
      } finally {
        parallel?.dispose();
      }
      if (threads > 4) progress(0.02, `CPU並列 ${threads}スレッドで続けられないため、4スレッドで再試行します`);
    }
    progress(0.03, 'CPU並列処理を利用できないため、通常の互換方式に切り替えます');
  }

  try {
    let engine;
    try {
      engine = await loadSingleFfmpeg();
    } catch (error) {
      throw new Error('変換エンジンを読み込めませんでした。ネット接続を確認して再試行してください。', { cause: error });
    }
    return await renderWithFfmpegEngine(engine, options, onVideoInfo, 1, overlayBytes);
  } catch (error) {
    if (!parallelErrors.length) throw error;
    const failures = [...parallelErrors, error];
    const detail = failures.map((failure) => [String(failure), failure?.cause].filter(Boolean).join('\n')).join('\n');
    throw new Error(error.message, { cause: new AggregateError(failures, detail) });
  }
}

function mountCpuSources(engine, files, overlayBytes) {
  const logs = [];
  engine.setLogger(({ message }) => {
    if (logs.length >= 20) logs.shift();
    logs.push(message);
  });
  engine.FS.mkdir('/clips');
  // Read from the original blobs as FFmpeg requests data, without copying the inputs into MEMFS.
  engine.FS.mount(engine.FS.filesystems.WORKERFS, {
    blobs: files.map((file, index) => ({ name: `clip-${index}`, data: file })),
  }, '/clips');
  if (overlayBytes) engine.FS.writeFile(OVERLAY_PATH, overlayBytes);
  return logs;
}

async function renderWithFfmpegEngine(engine, options, onVideoInfo, threads, overlayBytes) {
  const { files, frameRate: requestedFrameRate } = options;
  const logs = mountCpuSources(engine, files, overlayBytes);
  const sourceClips = files.map((file, index) => {
    progress(0.07 + 0.08 * index / files.length, `素材を確認中 (${index + 1}/${files.length})`);
    return probeClip(engine, `/clips/clip-${index}`, file.name);
  });

  const frameRate = requestedFrameRate === 'auto'
    ? chooseExportFrameRate(sourceClips.map((clip) => clip.sourceRate))
    : requestedFrameRate;
  // Each clip's video and audio use an identical frame-derived duration.
  const clips = sourceClips.map((clip) => ({ ...clip, frames: Math.max(1, Math.round(clip.duration * frameRate)) }));
  const settings = { ...options, frameRate, threads };
  const threadLabel = threads > 1 ? `・CPU並列 ${threads}スレッド` : '';
  const encodingStage = `互換方式で書き出し中（${frameRate} fps${threadLabel}）`;
  const frames = clips.map((clip) => clip.frames);
  const estimatedBytes = frames.reduce((sum, count) => sum + count, 0) / frameRate
    * (getVideoBitrate(options.height, frameRate, options.qualityProfile) + EXPORT_AUDIO_BITRATE) / 8;
  const result = clips.length > 4 || estimatedBytes >= 1_500_000_000
    ? await renderCpuExportUnits(engine, clips, settings, encodingStage, logs)
    : renderCpuExportDirect(engine, clips, settings, encodingStage, logs);
  onVideoInfo({ videoBitrate: result.videoBitrate, frameRate, method: 'compatible', threads, unitConcurrency: result.unitConcurrency ?? 1 });
  return result.blob;
}

function runFfmpeg(engine, args, logs, failureMessage) {
  engine.reset();
  logs.length = 0;
  engine.exec(...args);
  if (engine.ret !== 0) throw new Error(failureMessage, { cause: logs.join('\n') });
}

function readVideoBitrate(engine) {
  try {
    engine.reset();
    engine.ffprobe('-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=bit_rate',
      '-of', 'json', '-o', PROBE_PATH, OUTPUT_PATH);
    const { streams } = JSON.parse(engine.FS.readFile(PROBE_PATH, { encoding: 'utf8' }));
    const bitrate = Number(streams?.[0]?.bit_rate);
    if (Number.isFinite(bitrate) && bitrate > 0) return bitrate;
  } catch {
    // The completed file is usable even when FFprobe can't report the average rate.
  }
}

function formatProgressTime(seconds) {
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0');
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

export function reportFfmpegProgress(engine, frameRate, partFrames, stage, {
  startFrame = 0, totalFrames = partFrames, base = 0.15, span = 0.82, onProgress = progress,
} = {}) {
  const duration = formatProgressTime(Math.ceil(partFrames / frameRate));
  let previousSecond = -1;
  const report = (frames) => {
    const second = Math.floor(frames / frameRate);
    if (second <= previousSecond) return;
    previousSecond = second;
    const current = base + span * (startFrame + frames) / totalFrames;
    onProgress(current, `${stage}（処理済み ${formatProgressTime(second)} / ${duration}）`);
  };
  report(0);
  engine.setProgress(({ time }) => {
    // FFmpeg can report a very large sentinel before any output packet has a timestamp.
    if (Number.isSafeInteger(time) && time >= 0) report(Math.min(partFrames, time / 1_000_000 * frameRate));
  });
}

function renderCpuExportDirect(engine, clips, settings, stage, logs) {
  const command = makeCommand(clips, settings);
  reportFfmpegProgress(engine, settings.frameRate, command.totalFrames, stage);
  const output = new Mp4OutputFile();
  mountFfmpegOutput(engine.FS, output);
  runFfmpeg(engine, command.args, logs, '動画を書き出せませんでした。素材や出力解像度を変更して再試行してください。');
  progress(0.98, 'MP4を作成中');
  if (!output.size) throw new Error('作成したMP4が空です。素材を確認してください。');
  return { videoBitrate: readVideoBitrate(engine), blob: output.toBlob() };
}

async function encodeCpuUnit(engine, writer, job, index, logs, onFrames) {
  const { clips, settings, units, totalFrames, stage } = job;
  const unit = units[index];
  const sources = unit.sources.map(({ clipIndex, ...range }) => ({ ...clips[clipIndex], ...range }));
  const command = makeCommand(sources, settings, { ...unit, timelineFrames: totalFrames });
  const label = `素材 ${index + 1}/${units.length}`;
  reportFfmpegProgress(engine, settings.frameRate, unit.frames, `${stage} ${label}`, onFrames
    ? { base: 0, span: unit.frames, onProgress: onFrames }
    : { startFrame: unit.startFrame, totalFrames, span: 0.75 });
  const name = `segment-${index}.mov`;
  const output = await writer.createFile(name);
  try {
    mountFfmpegOutput(engine.FS, output, SEGMENT_PATH);
    runFfmpeg(engine, command.args, logs, `${label} の変換に失敗しました。`);
    if (!output.size) throw new Error(`${label} の変換結果が空です。`);
    return { name, data: await output.finish() };
  } finally {
    output.close();
    engine.FS.unlink(SEGMENT_PATH);
  }
}

async function consumeCpuUnits(engine, writer, job, queue, logs, notify) {
  for (let index = queue.claim(); index !== undefined; index = queue.claim()) {
    await encodeCpuUnit(engine, writer, job, index, logs, (frames) => {
      queue.report(index, frames);
      notify();
    });
    queue.finish(index);
    notify();
  }
}

async function assistCpuExport({ directory, job, counters }) {
  const writer = await openCpuHelperWriter(directory);
  let core;
  try {
    core = await loadParallelFfmpeg();
    const { files, overlay } = job.settings;
    const logs = mountCpuSources(core.engine, files, overlay && new Uint8Array(await overlay.arrayBuffer()));
    const queue = new CpuUnitQueue(job.units, counters);
    await consumeCpuUnits(core.engine, writer, job, queue, logs, () => self.postMessage({ type: 'advance' }));
  } finally {
    writer.close();
    core?.dispose();
  }
  self.postMessage({ type: 'finished' });
}

function startCpuHelper(number, request, notify) {
  let worker;
  try {
    worker = new Worker(import.meta.url, { type: 'module', name: `matchcut-encoder-${number}` });
  } catch {
    return undefined;
  }
  let assisted = false;
  let settled = false;
  let idleTimer;
  const stop = () => {
    clearTimeout(idleTimer);
    worker.terminate();
  };
  const helper = { failed: false, stop };
  const done = new Promise((resolve) => {
    const finish = (success) => {
      if (settled) return;
      settled = true;
      helper.failed = !success;
      stop();
      resolve(success && assisted);
      if (!success) notify();
    };
    // The parent may be busy inside a synchronous FFmpeg call. Start an
    // independent inactivity timer for each helper only when it can listen.
    const watch = () => {
      if (settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(false), 120_000);
    };
    helper.wait = () => { watch(); return done; };
    worker.onmessage = ({ data }) => {
      if (settled) return;
      if (data.type === 'advance') {
        assisted = true;
        if (idleTimer) watch();
        notify();
      } else {
        finish(data.type === 'finished');
      }
    };
    worker.onmessageerror = () => finish(false);
    worker.onerror = (event) => { event.preventDefault(); finish(false); };
  });
  try {
    worker.postMessage(request);
    return helper;
  } catch {
    stop();
    return undefined;
  }
}

async function encodeParallelCpuUnits(engine, storage, job, logs, concurrency) {
  const { units, totalFrames, settings } = job;
  const queue = new CpuUnitQueue(units);
  const helpers = [];
  let last = -1;
  let lastCount = -1;
  let lastConcurrency = 0;
  const notify = () => {
    const { frames, completed } = queue.progress();
    const available = 1 + helpers.filter((helper) => !helper.failed).length;
    if (frames < last || (frames === last && completed <= lastCount && available === lastConcurrency)) return;
    last = frames;
    lastCount = completed;
    lastConcurrency = available;
    const seconds = formatProgressTime(frames === totalFrames ? Math.ceil(frames / settings.frameRate) : Math.floor(frames / settings.frameRate));
    const duration = formatProgressTime(Math.ceil(totalFrames / settings.frameRate));
    const mode = available > 1 ? `${available}区間並列` : '1区間ずつ';
    progress(0.15 + 0.75 * frames / totalFrames,
      `CPU互換（${settings.frameRate} fps・${mode}・${settings.threads}スレッド/区間）素材 ${completed}/${units.length} 完了（処理済み ${seconds} / ${duration}）`);
  };
  try {
    const request = { type: 'assist', directory: storage.directory, job, counters: queue.counters };
    for (let number = 2; number <= concurrency; number++) {
      const helper = startCpuHelper(number, request, notify);
      if (!helper) break;
      helpers.push(helper);
    }
    if (!helpers.length) return undefined;
    await consumeCpuUnits(engine, storage, job, queue, logs, notify);
    const results = await Promise.all(helpers.map((helper) => helper.wait()));
    return { queue, unitConcurrency: 1 + results.filter(Boolean).length, notify };
  } finally {
    for (const helper of helpers) helper.stop();
  }
}

async function renderCpuExportUnits(engine, clips, settings, stage, logs) {
  const { frameRate, transitionDuration, exportId } = settings;
  const { units, totalFrames } = planCpuExportUnits(clips.map((clip) => clip.frames), transitionDuration, frameRate);
  const { FS: fs } = engine;
  const storage = await createCpuExportStorage(exportId);
  try {
    const job = { clips, settings, units, totalFrames, stage };
    const concurrency = storage.diskBacked
      ? cpuUnitConcurrency(clips, settings.threads, navigator.deviceMemory, navigator.hardwareConcurrency) : 1;
    const parallel = concurrency > 1 ? await encodeParallelCpuUnits(engine, storage, job, logs, concurrency) : undefined;
    const parts = [];
    for (const [index, unit] of units.entries()) {
      let part;
      if (parallel?.queue.finished(index)) {
        const name = `segment-${index}.mov`;
        const handle = await storage.directory.getFileHandle(name);
        part = { name, data: await handle.getFile() };
      } else if (parallel) {
        // Discard only the unfinished helper output before reclaiming its space.
        await storage.removeFile(`segment-${index}.mov`);
        part = await encodeCpuUnit(engine, storage, job, index, logs, (frames) => {
          parallel.queue.report(index, frames);
          parallel.notify();
        });
        parallel.queue.finish(index);
        parallel.notify();
      } else {
        part = await encodeCpuUnit(engine, storage, job, index, logs);
      }
      parts.push({ ...part, path: `/segments/${part.name}`, startFrame: unit.startFrame, frames: unit.frames });
    }

    progress(0.90, '変換した素材を1本のMP4に結合中');
    const join = makeCpuJoinCommand(parts, frameRate, OUTPUT_PATH);
    fs.mkdir('/segments');
    fs.mount(fs.filesystems.WORKERFS, { blobs: parts }, '/segments');
    fs.writeFile(join.manifestPath, join.manifest);
    const output = await storage.createFile('output.mp4');
    try {
      mountFfmpegOutput(fs, output);
      reportFfmpegProgress(engine, frameRate, totalFrames, '変換した素材を1本のMP4に結合中', { base: 0.9, span: 0.08 });
      try {
        runFfmpeg(engine, join.args, logs, '変換した素材をMP4に結合できませんでした。');
        if (!output.size) throw new Error('結合したMP4が空です。');
      } catch (error) {
        if (error?.name === 'QuotaExceededError') throw error;
        const failure = new Error(error.message, { cause: error.cause ?? error });
        failure.code = 'CPU_FINALIZE_FAILED';
        throw failure;
      }
      progress(0.98, 'MP4を保存できる形に準備中');
      const videoBitrate = readVideoBitrate(engine);
      const file = await output.finish();
      fs.unmount('/segments');
      for (const part of parts) await storage.removeFile(part.name);
      parts.length = 0;
      const blob = await storage.detachOutput(file);
      return { videoBitrate, blob, unitConcurrency: parallel?.unitConcurrency };
    } finally {
      output.close();
    }
  } finally {
    await storage.dispose();
  }
}

// Keep the original files for audio. Only video tracks needing CPU color conversion
// or an unavailable decoder get a high-quality, browser-readable intermediate.
function createVideoPreparer(options, onProgress) {
  let core;
  let storage;
  let threads = getParallelThreadCount();
  const releaseCore = () => {
    core?.dispose?.();
    core = undefined;
  };
  return {
    async prepareVideoClip({ file, index, frameRate, frames, width, height, hdr, last, onProgress: onClipProgress }) {
      if (!core) {
        if (threads > 1) {
          try { core = await loadParallelFfmpeg(); }
          catch { threads = 1; }
        }
        core ??= { engine: await loadSingleFfmpeg() };
        core.engine.FS.mkdir('/source');
      }
      storage ??= await createCpuExportStorage(options.exportId, 'video');
      const { engine } = core;
      const { FS: fs } = engine;
      const logs = [];
      engine.setLogger(({ message }) => {
        if (logs.length >= 10) logs.shift();
        logs.push(message);
      });
      const output = await storage.createFile(`input-${index}.mp4`);
      fs.mount(fs.filesystems.WORKERFS, { blobs: [{ name: 'input', data: file }] }, '/source');
      try {
        mountFfmpegOutput(fs, output);
        const source = probeClip(engine, '/source/input', file.name);
        const filter = [
          'setpts=PTS-STARTPTS', `fps=${frameRate}:start_time=0:eof_action=pass`,
          scaleVideoFilter(width, height, options.qualityProfile, source.hdr || hdr),
          'format=yuv420p', 'setsar=1', `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
          'tpad=stop_mode=clone:stop=-1',
        ].join(',');
        const stage = `GPU用に素材 ${index + 1}/${options.files.length} の映像をCPUで準備中`;
        reportFfmpegProgress(engine, frameRate, frames, stage, {
          base: 0, span: 1, onProgress: onClipProgress || onProgress,
        });
        runFfmpeg(engine, [
          '-hide_banner', '-loglevel', 'error', '-threads:v', '1', '-i', '/source/input',
          '-map', `0:${source.videoIndex}`, '-an', '-map_metadata', '-1', '-map_chapters', '-1',
          '-filter_threads', String(threads >= 8 ? 4 : 1), '-vf', filter, '-frames:v', String(frames),
          '-c:v', 'libx264', '-threads:v', String(threads), '-preset', 'ultrafast', '-crf', '12',
          '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-bf', '0', '-g', String(frameRate),
          '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
          '-color_range', 'tv', '-video_track_timescale', String(CPU_SEGMENT_TIMESCALE), OUTPUT_PATH,
        ], logs, 'GPU用の中間映像を作成できませんでした。');
        if (!output.size) throw new Error('GPU用の中間映像が空です。');
        return await output.finish();
      } finally {
        output.close();
        fs.unmount('/source');
        if (fs.analyzePath(OUTPUT_PATH).exists) fs.unlink(OUTPUT_PATH);
        if (last) releaseCore();
      }
    },
    async releaseVideoClip(index) {
      await storage?.removeFile(`input-${index}.mp4`);
    },
    async dispose() {
      releaseCore();
      await storage?.dispose();
    },
  };
}

async function renderInWorker(options) {
  let frameRate = options.frameRate ?? 'auto';
  const { qualityProfile = DEFAULT_QUALITY_PROFILE } = options;
  validateExportFrameRate(frameRate);
  validateQualityProfile(qualityProfile);
  let blob;
  let videoInfo;
  let fallbackMessage;
  const onVideoInfo = (info) => { videoInfo = info; };
  const showRoute = (note) => self.postMessage({ type: 'route', note });
  if (options.encodingMode !== 'compatible' && typeof VideoEncoder === 'function'
    && typeof VideoDecoder === 'function' && typeof OffscreenCanvas === 'function') {
    let hardwareFraction = 0;
    const onHardwareProgress = (fraction, stage, routeNote) => {
      if (routeNote && !options.inspectOnly) showRoute(`映像圧縮はWebCodecs（GPU優先） · ${routeNote}`);
      hardwareFraction = Math.max(hardwareFraction, fraction);
      progress(0.04 + 0.93 * hardwareFraction, stage);
    };
    const preparer = createVideoPreparer(options, onHardwareProgress);
    try {
      progress(0.01, 'ハードウェア支援を確認中');
      const { renderHardwareVideo } = await import('./hardware-export.mjs?v=12');
      const output = await renderHardwareVideo({
        ...options,
        frameRate,
        qualityProfile,
        prepareVideoClip: preparer.prepareVideoClip,
        releaseVideoClip: preparer.releaseVideoClip,
        onVideoInfo,
        onFrameRate: (selectedFrameRate) => { frameRate = selectedFrameRate; },
        onProgress: onHardwareProgress,
      });
      if (options.inspectOnly) {
        self.postMessage({ type: 'inspection', result: output });
        return;
      }
      blob = output;
      if (!blob.size) throw new Error('書き出したMP4が空です。');
    } catch (error) {
      blob = undefined;
      const reason = error?.routeReason || error?.message || 'GPU処理を開始できませんでした';
      fallbackMessage = reason;
    } finally {
      await preparer.dispose();
    }
  } else if (options.encodingMode !== 'compatible') {
    fallbackMessage = 'このブラウザではGPU用の映像処理APIを利用できません';
  }

  if (options.inspectOnly) {
    self.postMessage({ type: 'inspection', result: { method: 'compatible', summary: `CPU互換の見込み · ${fallbackMessage}` } });
    return;
  }
  if (!blob) {
    const cpuStage = fallbackMessage ? `映像圧縮はCPU · ${fallbackMessage}` : '映像圧縮はCPU';
    showRoute(cpuStage);
    blob = await renderWithFfmpeg({ ...options, frameRate, qualityProfile }, onVideoInfo, cpuStage);
    if (fallbackMessage) videoInfo.routeNote = fallbackMessage;
  }
  self.postMessage({ type: 'done', blob, videoInfo });
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.addEventListener('message', ({ data }) => {
    const task = data.type === 'assist' ? assistCpuExport(data) : renderInWorker(data);
    void task.catch((error) => {
      self.postMessage({ type: 'error', message: error.message, detail: String(error.cause ?? '') });
    });
  }, { once: true });
}

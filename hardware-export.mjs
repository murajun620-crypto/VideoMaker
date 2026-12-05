import { prepareHardwareAudio } from './hardware-audio.mjs';
import { EXPORT_FRAME_RATE, planExportTimeline } from './export-timeline.mjs';
import { getTitleOpacity } from './match-details.mjs?v=3';

const MEDIABUNNY_URL = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.5/dist/bundles/mediabunny.min.mjs';

function* sourceTimestamps(clip) {
  for (let frame = 0; frame < clip.frames; frame++) {
    yield clip.firstTimestamp + frame / EXPORT_FRAME_RATE;
  }
}

async function drawFrame(stream, context) {
  const { value: sample } = await stream.iterator.next();
  if (!sample) throw new Error('A video frame was unavailable for hardware export.');
  try {
    context.fillStyle = '#000';
    context.fillRect(0, 0, context.canvas.width, context.canvas.height);
    sample.drawWithFit(context, { fit: 'contain' });
  } finally {
    sample.close();
  }
}

async function renderFrames({
  media, clips, timeline, context, source, overlayImage, titleDuration, hardwareAcceleration, onProgress,
}) {
  const { width, height } = context.canvas;
  const scratch = timeline.overlaps.some((overlap) => overlap > 0) ? new OffscreenCanvas(width, height) : null;
  const scratchContext = scratch?.getContext('2d', { alpha: false });
  if (scratch && !scratchContext) throw new Error('A canvas for the dissolve could not be created.');

  const active = [];
  const { totalFrames, slots } = timeline;
  let nextClip = 0;
  const progressInterval = Math.max(1, Math.floor(totalFrames / 100));

  try {
    for (let frame = 0; frame < totalFrames; frame++) {
      if (active[0]?.slot.endFrame === frame) {
        await active.shift().iterator.return();
      }
      if (slots[nextClip]?.startFrame === frame) {
        const clip = clips[nextClip];
        const sink = new media.VideoSampleSink(clip.track, { hardwareAcceleration });
        const iterator = sink.samplesAtTimestamps(sourceTimestamps(clip));
        active.push({ slot: slots[nextClip], iterator });
        nextClip++;
      }

      await drawFrame(active[0], context);
      const incoming = active[1];
      if (incoming) {
        await drawFrame(incoming, scratchContext);
        context.globalAlpha = (frame - incoming.slot.startFrame) / incoming.slot.fadeIn;
        context.drawImage(scratch, 0, 0);
        context.globalAlpha = 1;
      }

      const time = frame / EXPORT_FRAME_RATE;
      if (overlayImage) {
        const opacity = getTitleOpacity(time, titleDuration, totalFrames / EXPORT_FRAME_RATE);
        if (opacity > 0) {
          context.globalAlpha = opacity;
          context.drawImage(overlayImage, 0, 0);
          context.globalAlpha = 1;
        }
      }

      await source.add(time, 1 / EXPORT_FRAME_RATE);
      if (frame % progressInterval === 0) {
        onProgress(0.15 + 0.8 * (frame + 1) / totalFrames, '動画を書き出し中（ハードウェア優先）');
      }
    }
    source.close();
  } finally {
    await Promise.allSettled(active.map(({ iterator }) => iterator.return()));
  }
}

export async function renderHardwareVideo({
  files,
  width,
  height,
  overlay,
  titleDuration,
  transitionDuration,
  onProgress = () => {},
  hardwareAcceleration = 'prefer-hardware',
}) {
  if (typeof VideoDecoder !== 'function' || typeof VideoEncoder !== 'function' || typeof OffscreenCanvas !== 'function') {
    throw new Error('WebCodecs or OffscreenCanvas is unavailable.');
  }

  onProgress(0.02, 'ハードウェア変換に対応しているか確認中');
  const media = await import(MEDIABUNNY_URL);
  const bitrate = height <= 480 ? 3_000_000 : height <= 720 ? 6_000_000 : 10_000_000;
  const encoding = { bitrate, hardwareAcceleration, latencyMode: 'quality' };
  if (!await media.canEncodeVideo('avc', { width, height, ...encoding })) {
    throw new Error('H.264 encoding is unavailable for the requested hardware and dimensions.');
  }

  const inputs = [];
  let output;
  let overlayImage;
  try {
    const clips = [];
    for (const file of files) {
      const input = new media.Input({ formats: [media.MP4, media.QTFF], source: new media.BlobSource(file) });
      inputs.push(input);
      const track = await input.getPrimaryVideoTrack();
      if (!track) throw new Error('The hardware path requires a video track.');

      const [codec, hdr, color, config, first, end, audioTrack] = await Promise.all([
        track.getCodec(), track.hasHighDynamicRange(), track.getColorSpace(), track.getDecoderConfig(),
        track.getFirstTimestamp(), track.computeDuration(), input.getPrimaryAudioTrack(),
      ]);
      if ((codec !== 'avc' && codec !== 'hevc') || hdr || color.transfer === 'pq' || color.transfer === 'hlg') {
        throw new Error('The hardware path requires SDR H.264 or HEVC video.');
      }
      if (!config || !(await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration })).supported) {
        throw new Error('One of the clips cannot be decoded with the requested hardware settings.');
      }

      const firstTimestamp = Math.max(0, first);
      if (!Number.isFinite(firstTimestamp) || !Number.isFinite(end) || end <= firstTimestamp) {
        throw new Error('One of the clips has no usable presentation duration.');
      }
      const frames = Math.max(1, Math.round((end - firstTimestamp) * EXPORT_FRAME_RATE));
      clips.push({ track, audioTrack, firstTimestamp, frames });
    }

    const timeline = planExportTimeline(clips.map(({ frames }) => frames), transitionDuration);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('The hardware export canvas could not be created.');
    if (overlay) overlayImage = await createImageBitmap(overlay);

    const target = new media.BufferTarget();
    output = new media.Output({ format: new media.Mp4OutputFormat(), target });
    const source = new media.CanvasSource(canvas, { codec: 'avc', ...encoding });
    output.addVideoTrack(source, { frameRate: EXPORT_FRAME_RATE });

    const audio = await prepareHardwareAudio(media, clips);
    if (audio) output.addAudioTrack(audio.source);
    await output.start();
    await Promise.all([
      renderFrames({
        media, clips, timeline, context, source, overlayImage, titleDuration, hardwareAcceleration, onProgress,
      }),
      audio?.write(timeline),
    ]);

    onProgress(0.98, 'MP4を作成中');
    await output.finalize();
    if (!target.buffer?.byteLength) throw new Error('The hardware exporter produced an empty MP4.');
    return target.buffer;
  } catch (error) {
    await output?.cancel().catch(() => {});
    throw error;
  } finally {
    overlayImage?.close();
    for (const input of inputs) input.dispose();
  }
}

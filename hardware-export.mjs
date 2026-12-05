import { prepareHardwareAudio } from './hardware-audio.mjs?v=3';
import {
  chooseExportFrameRate, DEFAULT_QUALITY_PROFILE, EXPORT_SAMPLE_RATE, getVideoBitrate, planExportTimeline,
  usesFixedVideoBitrate, validateExportFrameRate, validateQualityProfile,
} from './export-timeline.mjs?v=5';
import { Mp4OutputFile } from './mp4-output.mjs';
import { getTitleOpacity } from './match-details.mjs?v=3';

const MEDIABUNNY_URL = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.5/dist/bundles/mediabunny.min.mjs';

function* sourceTimestamps(clip, frames, frameRate) {
  const lastReadableTime = Math.max(clip.firstTimestamp, clip.endTimestamp - 0.000001);
  for (let frame = 0; frame < frames; frame++) {
    // Sample the middle of the interval to avoid repeating a frame at rounded timestamp boundaries.
    yield Math.min(clip.firstTimestamp + (frame + 0.5) / frameRate, lastReadableTime);
  }
}

function preferredAvcCodecString(height, frameRate) {
  // The AVC level limits both frame dimensions and macroblocks processed per second.
  if (height <= 480) return 'avc1.64001f';
  if (height <= 720) return frameRate === 60 ? 'avc1.640020' : 'avc1.64001f';
  return frameRate === 60 ? 'avc1.64002a' : 'avc1.640028';
}

function fixedBitrateError(cause) {
  const error = new Error('GPU encoding could not sustain the requested fixed video bitrate.', { cause });
  error.code = 'GPU_FIXED_BITRATE_UNAVAILABLE';
  return error;
}

async function verifyFixedBitrate(media, context, encoding, frameRate) {
  const warmupSeconds = 1;
  const sampleSeconds = 3;
  const totalFrames = (warmupSeconds + sampleSeconds) * frameRate;
  const { canvas } = context;
  const markerSize = Math.floor(canvas.height / 18);
  let measuredBytes = 0;
  let measuredPackets = 0;
  let output;
  try {
    output = new media.Output({
      format: new media.Mp4OutputFormat({ fastStart: 'reserve' }),
      target: new media.NullTarget(),
    });
    const source = new media.CanvasSource(canvas, {
      codec: 'avc',
      ...encoding,
      onEncodedPacket(packet) {
        if (packet.timestamp >= warmupSeconds) {
          measuredBytes += packet.byteLength;
          measuredPackets++;
        }
      },
    });
    output.addVideoTrack(source, { frameRate, maximumPacketCount: totalFrames });
    await output.start();
    // A low-motion scene reveals drivers that accept the constant mode but omit its padding.
    for (let frame = 0; frame < totalFrames; frame++) {
      context.fillStyle = '#303830';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = '#454d45';
      context.fillRect(markerSize + frame, markerSize, markerSize, markerSize);
      await source.add(frame / frameRate, 1 / frameRate);
    }
    source.close();
    await output.finalize();
  } catch (cause) {
    await output?.cancel().catch(() => {});
    throw fixedBitrateError(cause);
  }

  const observedBitrate = measuredBytes * 8 / sampleSeconds;
  const bitrateRatio = observedBitrate / encoding.bitrate;
  if (measuredPackets !== sampleSeconds * frameRate || bitrateRatio < 0.9 || bitrateRatio > 1.1) {
    throw fixedBitrateError(new Error(`GPU probe measured ${Math.round(observedBitrate)} b/s from ${measuredPackets} packets.`));
  }
}

async function drawFrame(stream, context) {
  const { value: sample } = await stream.iterator.next();
  if (!sample) throw new Error('A video frame was unavailable for hardware export.');
  try {
    const { width, height } = context.canvas;
    context.fillStyle = '#000';
    context.fillRect(0, 0, width, height);
    sample.drawWithFit(context, { fit: 'contain' });
    if (stream.codec === 'hevc') {
      // Flush the draw before releasing a decoder surface the browser can reuse.
      context.getImageData(Math.floor(width / 2), Math.floor(height / 2), 1, 1);
    }
  } finally {
    sample.close();
  }
}

async function renderFrames({
  media, clips, timeline, frameRate, context, source, overlayImage, titleDuration, hardwareAcceleration, onProgress,
}) {
  const { width, height } = context.canvas;
  const scratch = timeline.overlaps.some((overlap) => overlap > 0) ? new OffscreenCanvas(width, height) : null;
  const scratchContext = scratch?.getContext('2d', { alpha: false, willReadFrequently: false });
  if (scratch && !scratchContext) throw new Error('A canvas for the dissolve could not be created.');
  if (scratchContext) scratchContext.imageSmoothingQuality = 'high';

  const active = [];
  const { totalFrames, slots } = timeline;
  const duration = totalFrames / frameRate;
  const frameDuration = 1 / frameRate;
  const encodingStage = `動画を書き出し中（ハードウェア優先・${frameRate} fps）`;
  let nextClip = 0;
  const progressInterval = Math.max(1, Math.floor(totalFrames / 100));

  try {
    for (let frame = 0; frame < totalFrames; frame++) {
      if (active[0]?.slot.endFrame === frame) {
        await active.shift().iterator.return();
      }
      if (slots[nextClip]?.startFrame === frame) {
        const clip = clips[nextClip];
        const slot = slots[nextClip];
        const sink = new media.VideoSampleSink(clip.track, { hardwareAcceleration });
        const iterator = sink.samplesAtTimestamps(sourceTimestamps(clip, slot.frames, frameRate));
        active.push({ slot, iterator, codec: clip.codec });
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

      const time = frame / frameRate;
      if (overlayImage) {
        const opacity = getTitleOpacity(time, titleDuration, duration);
        if (opacity > 0) {
          context.globalAlpha = opacity;
          context.drawImage(overlayImage, 0, 0);
          context.globalAlpha = 1;
        }
      }

      await source.add(time, frameDuration);
      if (frame % progressInterval === 0) {
        onProgress(0.15 + 0.8 * (frame + 1) / totalFrames, encodingStage);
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
  frameRate: requestedFrameRate = 'auto',
  qualityProfile = DEFAULT_QUALITY_PROFILE,
  onProgress = () => {},
  onFrameRate = () => {},
  onVideoInfo = () => {},
  hardwareAcceleration = 'prefer-hardware',
}) {
  validateExportFrameRate(requestedFrameRate);
  validateQualityProfile(qualityProfile);
  if (typeof VideoDecoder !== 'function' || typeof VideoEncoder !== 'function' || typeof OffscreenCanvas !== 'function') {
    throw new Error('WebCodecs or OffscreenCanvas is unavailable.');
  }

  onProgress(0.02, 'ハードウェア変換に対応しているか確認中');
  const media = await import(MEDIABUNNY_URL);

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

      const [codec, hdr, color, config, first, endTimestamp, audioTrack, rate] = await Promise.all([
        track.getCodec(), track.hasHighDynamicRange(), track.getColorSpace(), track.getDecoderConfig(),
        track.getFirstTimestamp(), track.computeDuration(), input.getPrimaryAudioTrack(),
        requestedFrameRate === 'auto' ? track.computeFrameRateMetrics() : null,
      ]);
      if ((codec !== 'avc' && codec !== 'hevc') || hdr || color.transfer === 'pq' || color.transfer === 'hlg') {
        throw new Error('The hardware path requires SDR H.264 or HEVC video.');
      }
      if (!config || !(await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration })).supported) {
        throw new Error('One of the clips cannot be decoded with the requested hardware settings.');
      }

      const firstTimestamp = Math.max(0, first);
      if (!Number.isFinite(firstTimestamp) || !Number.isFinite(endTimestamp) || endTimestamp <= firstTimestamp) {
        throw new Error('One of the clips has no usable presentation duration.');
      }
      const frameRateEstimate = rate?.bestGuessFrameRate || rate?.averageFrameRate;
      clips.push({ track, codec, audioTrack, firstTimestamp, endTimestamp, frameRateEstimate });
    }

    const frameRate = requestedFrameRate === 'auto'
      ? chooseExportFrameRate(clips.map((clip) => clip.frameRateEstimate))
      : requestedFrameRate;
    onFrameRate(frameRate);
    const fixedBitrate = usesFixedVideoBitrate(height, frameRate, qualityProfile);
    const encoding = {
      bitrate: getVideoBitrate(height, frameRate, qualityProfile),
      bitrateMode: fixedBitrate ? 'constant' : 'variable',
      hardwareAcceleration,
      latencyMode: 'quality', keyFrameInterval: 0.5,
    };
    const fullCodecString = preferredAvcCodecString(height, frameRate);
    const probe = { width, height, frameRate, ...encoding };
    if (await media.canEncodeVideo('avc', { ...probe, fullCodecString })) {
      encoding.fullCodecString = fullCodecString;
    } else if (!await media.canEncodeVideo('avc', probe)) {
      const error = new Error('H.264 encoding is unavailable for the requested hardware, dimensions and frame rate.');
      throw fixedBitrate ? fixedBitrateError(error) : error;
    }

    const frameCounts = clips.map((clip) => Math.max(1, Math.round((clip.endTimestamp - clip.firstTimestamp) * frameRate)));
    const timeline = planExportTimeline(frameCounts, transitionDuration, frameRate);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: false });
    if (!context) throw new Error('The hardware export canvas could not be created.');
    context.imageSmoothingQuality = 'high';
    if (fixedBitrate) {
      onProgress(0.1, 'GPUの固定ビットレートを確認中');
      await verifyFixedBitrate(media, context, encoding, frameRate);
    }
    if (overlay) overlayImage = await createImageBitmap(overlay);

    const file = new Mp4OutputFile();
    const target = new media.StreamTarget(new WritableStream({
      write({ position, data }) { file.write(position, data); },
    }), { chunked: true });
    output = new media.Output({ format: new media.Mp4OutputFormat({ fastStart: 'reserve' }), target });
    let videoBytes = 0;
    const source = new media.CanvasSource(canvas, {
      codec: 'avc',
      ...encoding,
      onEncodedPacket: (packet) => { videoBytes += packet.byteLength; },
    });
    output.addVideoTrack(source, { frameRate, maximumPacketCount: timeline.totalFrames });

    const audio = await prepareHardwareAudio(media, clips);
    if (audio) {
      // Reserve space for short AAC packets as well as encoder priming and padding.
      const totalSamples = timeline.totalFrames * EXPORT_SAMPLE_RATE / frameRate;
      output.addAudioTrack(audio.source, { maximumPacketCount: Math.ceil(totalSamples / 512) + 2 });
    }
    await output.start();
    await Promise.all([
      renderFrames({
        media, clips, timeline, frameRate, context, source, overlayImage, titleDuration, hardwareAcceleration, onProgress,
      }),
      audio?.write(timeline, frameRate),
    ]);

    onProgress(0.98, 'MP4を作成中');
    await output.finalize();
    if (!file.size) throw new Error('The hardware exporter produced an empty MP4.');
    const videoBitrate = Math.round(videoBytes * 8 * frameRate / timeline.totalFrames);
    onVideoInfo({ videoBitrate, frameRate, method: 'hardware' });
    return file.toBlob();
  } catch (error) {
    await output?.cancel().catch(() => {});
    throw error;
  } finally {
    overlayImage?.close();
    for (const input of inputs) input.dispose();
  }
}

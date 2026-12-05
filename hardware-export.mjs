import { prepareHardwareAudio } from './hardware-audio.mjs?v=4';
import {
  chooseExportFrameRate, DEFAULT_QUALITY_PROFILE, EXPORT_SAMPLE_RATE, getVideoBitrate, planExportTimeline,
  usesFixedVideoBitrate, validateExportFrameRate, validateQualityProfile,
} from './export-timeline.mjs?v=5';
import { Mp4OutputFile } from './mp4-output.mjs';
import { getTitleOpacity } from './match-details.mjs?v=3';

const MEDIABUNNY_URL = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.5/dist/bundles/mediabunny.min.mjs';

function* sourceTimestamps(clip, frames, frameRate, startFrame) {
  const first = clip.videoFirstTimestamp ?? clip.firstTimestamp;
  const end = clip.videoEndTimestamp ?? clip.endTimestamp;
  const lastReadableTime = Math.max(first, end - 0.000001);
  for (let frame = startFrame; frame < frames; frame++) {
    // Sample the middle of the interval to avoid repeating a frame at rounded timestamp boundaries.
    yield Math.min(first + (frame + 0.5) / frameRate, lastReadableTime);
  }
}

function routeError(reason, cause) {
  return Object.assign(new Error(reason, { cause }), { routeReason: reason });
}

async function supportsVideoDecoder(config, preference) {
  if (!config) return false;
  try {
    return (await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: preference })).supported;
  } catch {
    return false;
  }
}

async function videoDecoderPreference(config, preferred) {
  if (await supportsVideoDecoder(config, preferred)) return preferred;
  if (preferred !== 'prefer-software' && await supportsVideoDecoder(config, 'prefer-software')) return 'prefer-software';
  return undefined;
}

async function probeVideoClip(input, file, label, requestedFrameRate, preferred) {
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw routeError(`${label}の映像トラックを読み取れません。`);
    const [first, endTimestamp, audioTrack, rate] = await Promise.all([
      track.getFirstTimestamp(), track.computeDuration(), input.getPrimaryAudioTrack(),
      requestedFrameRate === 'auto' ? track.computeFrameRateMetrics().catch(() => null) : null,
    ]);
    const firstTimestamp = Math.max(0, first);
    if (!Number.isFinite(firstTimestamp) || !Number.isFinite(endTimestamp) || endTimestamp <= firstTimestamp) {
      throw routeError(`${label}の映像の長さを確認できません。`);
    }

    const frameRateEstimate = rate?.bestGuessFrameRate || rate?.averageFrameRate;
    const clip = { file, label, track, audioTrack, firstTimestamp, endTimestamp, frameRateEstimate };
    try {
      const [codec, hdr, color] = await Promise.all([track.getCodec(), track.hasHighDynamicRange(), track.getColorSpace()]);
      clip.codec = codec;
      clip.hdr = Boolean(hdr || color?.transfer === 'pq' || color?.transfer === 'hlg');
      if (clip.hdr) {
        clip.prepareReason = `${label}のHDR映像はSDRへの色変換が必要です。`;
      } else if (codec !== 'avc' && codec !== 'hevc') {
        clip.prepareReason = `${label}の映像形式${codec ? `（${codec.toUpperCase()}）` : ''}はGPU書き出し経路に対応していません。`;
      } else {
        clip.decoderConfig = await track.getDecoderConfig();
        clip.decoderPreference = await videoDecoderPreference(clip.decoderConfig, preferred);
        if (!clip.decoderPreference) {
          clip.prepareReason = `${label}の映像をブラウザーのGPU・ソフトウェアデコーダーで読み込めません。`;
        }
      }
    } catch {
      clip.prepareReason = `${label}の映像形式または色の情報を確認できません。`;
    }
    return clip;
  } catch (cause) {
    if (cause?.routeReason) throw cause;
    throw routeError(`${label}の素材情報を読み取れません。`, cause);
  }
}

function preferredAvcCodecString(height, frameRate) {
  // The AVC level limits both frame dimensions and macroblocks processed per second.
  if (height <= 480) return 'avc1.64001f';
  if (height <= 720) return frameRate === 60 ? 'avc1.640020' : 'avc1.64001f';
  return frameRate === 60 ? 'avc1.64002a' : 'avc1.640028';
}

function videoRouteNote(clips, audioNote) {
  const prepared = clips.filter((clip) => clip.videoFirstTimestamp !== undefined)
    .map((clip) => clip.prepareReason.replace(/。$/, ''));
  const software = clips.filter((clip) => clip.decoderPreference === 'prefer-software').map((clip) => clip.label);
  return [
    prepared.length ? `映像CPU前処理 ${prepared.length}本（${prepared.join('、')}）` : '',
    software.length ? `映像ソフトウェアデコード ${software.length}本（${software.join('、')}）` : '',
    audioNote,
  ].filter(Boolean).join(' · ') || undefined;
}

function fixedBitrateError(cause) {
  const error = routeError('GPUで映像の固定ビットレート16 Mbpsを維持できません。', cause);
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

function makeVideoIterator(media, stream, frameRate, startFrame) {
  const { slot, clip } = stream;
  const sink = new media.VideoSampleSink(clip.track, { hardwareAcceleration: clip.decoderPreference });
  return sink.samplesAtTimestamps(sourceTimestamps(clip, slot.frames, frameRate, startFrame));
}

async function readVideoSample(media, stream, frameRate, frame, onSoftwareDecode) {
  const { clip, slot } = stream;
  const startFrame = frame - slot.startFrame;
  try {
    stream.iterator ??= makeVideoIterator(media, stream, frameRate, startFrame);
    const { value } = await stream.iterator.next();
    if (value) return value;
    throw new Error('Requested video sample is missing.');
  } catch (error) {
    if (clip.decoderPreference !== 'prefer-software' && await supportsVideoDecoder(clip.decoderConfig, 'prefer-software')) {
      try {
        await stream.iterator?.return().catch(() => {});
        clip.decoderPreference = 'prefer-software';
        stream.iterator = makeVideoIterator(media, stream, frameRate, startFrame);
        const { value } = await stream.iterator.next();
        if (value) {
          onSoftwareDecode(frame);
          return value;
        }
      } catch (cause) {
        throw routeError(`${clip.label}の映像デコード中にエラーが発生しました。`, cause);
      }
    }
    throw routeError(`${clip.label}の映像デコード中にエラーが発生しました。`, error);
  }
}

async function drawFrame(media, stream, context, frameRate, frame, onSoftwareDecode) {
  const sample = await readVideoSample(media, stream, frameRate, frame, onSoftwareDecode);
  try {
    const { width, height } = context.canvas;
    context.fillStyle = '#000';
    context.fillRect(0, 0, width, height);
    sample.drawWithFit(context, { fit: 'contain' });
    if (stream.clip.codec === 'hevc') {
      // Flush the draw before releasing a decoder surface the browser can reuse.
      context.getImageData(Math.floor(width / 2), Math.floor(height / 2), 1, 1);
    }
  } catch (cause) {
    throw routeError(`${stream.clip.label}の映像を描画できません。`, cause);
  } finally {
    sample.close();
  }
}

async function renderFrames({
  media, clips, timeline, frameRate, context, source, overlayImage, titleDuration, onProgress, audioNote,
}) {
  const { width, height } = context.canvas;
  const scratch = timeline.overlaps.some((overlap) => overlap > 0) ? new OffscreenCanvas(width, height) : null;
  const scratchContext = scratch?.getContext('2d', { alpha: false, willReadFrequently: false });
  if (scratch && !scratchContext) throw routeError('GPU書き出しのフェード用の描画領域を作成できません。');
  if (scratchContext) scratchContext.imageSmoothingQuality = 'high';

  const active = [];
  const { totalFrames, slots } = timeline;
  const duration = totalFrames / frameRate;
  const frameDuration = 1 / frameRate;
  const encodingStage = `動画を書き出し中（ハードウェア優先・${frameRate} fps）`;
  let nextClip = 0;
  const progressInterval = Math.max(1, Math.floor(totalFrames / 100));
  const frameProgress = (frame) => 0.15 + 0.8 * (frame + 1) / totalFrames;
  const onSoftwareDecode = (frame) => onProgress(frameProgress(frame), encodingStage, videoRouteNote(clips, audioNote));

  try {
    for (let frame = 0; frame < totalFrames; frame++) {
      if (active[0]?.slot.endFrame === frame) {
        const ended = active.shift();
        await ended.iterator?.return().catch(() => {});
      }
      if (slots[nextClip]?.startFrame === frame) {
        const clip = clips[nextClip];
        const slot = slots[nextClip];
        active.push({ slot, clip });
        nextClip++;
      }

      await drawFrame(media, active[0], context, frameRate, frame, onSoftwareDecode);
      const incoming = active[1];
      if (incoming) {
        await drawFrame(media, incoming, scratchContext, frameRate, frame, onSoftwareDecode);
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

      try {
        await source.add(time, frameDuration);
      } catch (cause) {
        throw routeError('GPUのH.264エンコード中にエラーが発生しました。', cause);
      }
      if (frame % progressInterval === 0) {
        onProgress(frameProgress(frame), encodingStage);
      }
    }
    source.close();
  } finally {
    await Promise.allSettled(active.map(({ iterator }) => iterator?.return()));
  }
}

export async function renderHardwareVideo({
  files,
  width,
  height,
  overlay,
  exportId,
  titleDuration,
  transitionDuration,
  frameRate: requestedFrameRate = 'auto',
  qualityProfile = DEFAULT_QUALITY_PROFILE,
  onProgress = () => {},
  onFrameRate = () => {},
  prepareVideoClip,
  onVideoInfo = () => {},
  hardwareAcceleration = 'prefer-hardware',
}) {
  validateExportFrameRate(requestedFrameRate);
  validateQualityProfile(qualityProfile);
  if (typeof VideoDecoder !== 'function' || typeof VideoEncoder !== 'function' || typeof OffscreenCanvas !== 'function') {
    throw routeError('このブラウザーではGPU書き出しに必要な機能を利用できません。');
  }

  onProgress(0.02, 'ハードウェア変換に対応しているか確認中');
  let media;
  try {
    media = await import(MEDIABUNNY_URL);
  } catch (cause) {
    throw routeError('GPU書き出しに必要なライブラリを読み込めません。', cause);
  }

  const inputs = [];
  let output;
  let audio;
  let overlayImage;
  try {
    const clips = [];
    for (const [index, file] of files.entries()) {
      const label = `素材 ${index + 1}/${files.length}（${file.name || '名前なし'}）`;
      try {
        const input = new media.Input({ formats: [media.MP4, media.QTFF], source: new media.BlobSource(file) });
        inputs.push(input);
        clips.push(await probeVideoClip(input, file, label, requestedFrameRate, hardwareAcceleration));
      } catch (cause) {
        if (cause?.routeReason) throw cause;
        throw routeError(`${label}を開けません。`, cause);
      }
    }
    const needsPreparation = clips.flatMap((clip, index) => clip.prepareReason ? [index] : []);
    if (needsPreparation.length) {
      const firstReason = clips[needsPreparation[0]].prepareReason;
      if (needsPreparation.length === clips.length) {
        throw routeError(`選択した全${clips.length}本の映像にCPU互換処理が必要です。${firstReason}`);
      }
      if (!prepareVideoClip) throw routeError(firstReason);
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
      throw routeError('選択した書き出し設定ではGPUのH.264エンコードを利用できません。');
    }

    const frameCounts = clips.map((clip) => Math.max(1, Math.round((clip.endTimestamp - clip.firstTimestamp) * frameRate)));
    const timeline = planExportTimeline(frameCounts, transitionDuration, frameRate);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: false });
    if (!context) throw routeError('GPU書き出し用の描画領域を作成できません。');
    context.imageSmoothingQuality = 'high';
    if (fixedBitrate) {
      onProgress(0.1, 'GPUの固定ビットレートを確認中');
      await verifyFixedBitrate(media, context, encoding, frameRate);
    }
    for (const [position, index] of needsPreparation.entries()) {
      const clip = clips[index];
      const frames = frameCounts[index];
      onProgress(0.11 + 0.02 * position / needsPreparation.length, `映像をCPUで準備中 · ${clip.label}`);
      try {
        const prepared = await prepareVideoClip({
          file: files[index], index, frameRate, frames, width, height, hdr: clip.hdr,
          reason: clip.prepareReason, last: position === needsPreparation.length - 1,
        });
        const input = new media.Input({ formats: [media.MP4], source: new media.BlobSource(prepared) });
        inputs.push(input);
        const track = await input.getPrimaryVideoTrack();
        const codec = await track?.getCodec();
        if (codec !== 'avc') throw new Error('The prepared file does not contain H.264 video.');
        const decoderConfig = await track.getDecoderConfig();
        const decoderPreference = await videoDecoderPreference(decoderConfig, hardwareAcceleration);
        if (!decoderPreference) throw new Error('The prepared H.264 video cannot be decoded.');
        // Audio stays on the source clock. Only the prepared video starts at zero.
        Object.assign(clip, { track, codec, decoderConfig, decoderPreference, videoFirstTimestamp: 0, videoEndTimestamp: frames / frameRate });
      } catch (cause) {
        throw routeError(`${clip.prepareReason} GPU書き出し用の映像を準備できませんでした。`, cause);
      }
    }
    const videoNote = videoRouteNote(clips);
    if (videoNote) onProgress(0.13, 'GPU書き出し用の映像を確認しました', videoNote);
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

    audio = await prepareHardwareAudio(media, clips, {
      files, timeline, frameRate, exportId,
      onProgress: (fraction, stage, audioNote) => onProgress(0.13 + 0.019 * fraction, stage, videoRouteNote(clips, audioNote)),
    });
    if (audio) {
      // Reserve space for short AAC packets as well as encoder priming and padding.
      const totalSamples = timeline.totalFrames * EXPORT_SAMPLE_RATE / frameRate;
      output.addAudioTrack(audio.source, { maximumPacketCount: Math.ceil(totalSamples / 512) + 2 });
    }
    await output.start();
    await Promise.all([
      renderFrames({
        media, clips, timeline, frameRate, context, source, overlayImage, titleDuration, onProgress, audioNote: audio?.routeNote,
      }),
      audio?.write(timeline, frameRate),
    ]);

    const routeNote = videoRouteNote(clips, audio?.routeNote);
    onProgress(0.98, 'MP4を作成中', routeNote);
    await output.finalize();
    if (!file.size) throw routeError('GPUで作成したMP4が空です。');
    const videoBitrate = Math.round(videoBytes * 8 * frameRate / timeline.totalFrames);
    onVideoInfo({ videoBitrate, frameRate, method: 'hardware', routeNote });
    return file.toBlob();
  } catch (error) {
    await output?.cancel().catch(() => {});
    if (error?.routeReason) throw error;
    throw routeError('GPUでの書き出しを完了できませんでした。', error);
  } finally {
    await audio?.dispose?.();
    overlayImage?.close();
    for (const input of inputs) input.dispose();
  }
}

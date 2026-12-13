import { inspectHardwareAudio, prepareHardwareAudio } from './hardware-audio.mjs?v=5';
import {
  chooseExportFrameRate, DEFAULT_QUALITY_PROFILE, EXPORT_SAMPLE_RATE, getVideoBitrate, GPU_BOOST_BITRATE_60, gpuFixedBitrates, planExportTimeline,
  usesFixedVideoBitrate, validateExportFrameRate, validateQualityProfile,
} from './export-timeline.mjs?v=7';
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

function videoRouteNote(clips, audioNote, bitrateNote) {
  const prepared = clips.filter((clip) => clip.prepareReason)
    .map((clip) => clip.prepareReason.replace(/。$/, ''));
  const software = clips.filter((clip) => clip.decoderPreference === 'prefer-software').map((clip) => clip.label);
  const preparationDetail = prepared.length > 4 && clips.every((clip) => clip.hdr)
    ? '全素材のHDR映像をSDRに変換'
    : prepared.join('、');
  return [
    bitrateNote,
    prepared.length ? `映像CPU前処理 ${prepared.length}本（${preparationDetail}）` : '',
    software.length ? `映像ソフトウェアデコード ${software.length}本（${software.join('、')}）` : '',
    audioNote,
  ].filter(Boolean).join(' · ') || undefined;
}

function probeMeasurement({ observedBitrate, measuredPackets, sampleSeconds }) {
  return `${(observedBitrate / 1_000_000).toFixed(2)} Mbps（${sampleSeconds}秒・${measuredPackets}パケット）`;
}

function representativeClip(clips) {
  const eligible = (clip, seconds) => !clip.prepareReason && clip.endTimestamp - clip.firstTimestamp >= seconds;
  return clips.find((clip) => eligible(clip, 4)) ?? clips.find((clip) => eligible(clip, 2));
}

function fixedBitrateError(cause, requestedBitrate, measurement) {
  const target = requestedBitrate / 1_000_000;
  const reason = measurement
    ? `GPUの固定レート試験で${target} Mbpsの基準を満たせませんでした。実測 ${probeMeasurement(measurement)}。`
    : `GPUの固定${target} Mbpsエンコード試験を完了できませんでした。`;
  const error = routeError(reason, cause);
  error.code = 'GPU_FIXED_BITRATE_UNAVAILABLE';
  error.measurement = measurement;
  return error;
}

async function runEncoderProbe(media, context, encoding, frameRate, fixedBitrate, sampleClip) {
  const clipFrames = sampleClip ? Math.floor((sampleClip.endTimestamp - sampleClip.firstTimestamp) * frameRate) : 0;
  const stream = clipFrames >= 2 * frameRate
    ? { clip: sampleClip, slot: { frames: clipFrames, startFrame: 0 } }
    : null;
  const warmupSeconds = fixedBitrate || stream ? 1 : 0;
  const sampleFrames = stream ? Math.min(3, Math.floor(clipFrames / frameRate) - 1) * frameRate
    : fixedBitrate ? 3 * frameRate : 4;
  const sampleSeconds = sampleFrames / frameRate;
  const totalFrames = warmupSeconds * frameRate + sampleFrames;
  const firstFrame = Math.max(0, Math.floor((clipFrames - totalFrames) / 2));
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
    for (let frame = 0; frame < totalFrames; frame++) {
      if (stream) {
        await drawFrame(media, stream, context, frameRate, firstFrame + frame, () => {});
      } else {
        // A low-motion scene reveals drivers that accept constant mode but omit its padding.
        context.fillStyle = '#303830';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#454d45';
        context.fillRect(markerSize + frame, markerSize, markerSize, markerSize);
      }
      await source.add(frame / frameRate, 1 / frameRate);
    }
    source.close();
    await output.finalize();
  } catch (cause) {
    await output?.cancel().catch(() => {});
    if (cause?.routeReason) throw cause;
    if (fixedBitrate) throw fixedBitrateError(cause, encoding.bitrate);
    throw routeError('GPU優先の短いH.264エンコード試験に失敗しました。', cause);
  } finally {
    await stream?.iterator?.return().catch(() => {});
  }

  const observedBitrate = measuredBytes * 8 / sampleSeconds;
  const bitrateRatio = observedBitrate / encoding.bitrate;
  const measurement = { observedBitrate, measuredPackets, sampleSeconds, sampleLabel: stream?.clip.label };
  if (fixedBitrate && (measuredPackets !== sampleFrames || bitrateRatio < 0.9 || bitrateRatio > 1.1)) {
    throw fixedBitrateError(undefined, encoding.bitrate, measurement);
  }
  if (measuredPackets !== sampleFrames || !measuredBytes) {
    throw routeError(`GPU優先の短いH.264試験で${sampleFrames}フレームを書き出せませんでした。`);
  }
  return measurement;
}

async function availableAvcEncoding(media, context, settings, frameRate) {
  const { width, height } = context.canvas;
  const fullCodecString = preferredAvcCodecString(height, frameRate);
  const probe = { width, height, frameRate, ...settings };
  if (await media.canEncodeVideo('avc', { ...probe, fullCodecString })) return { ...settings, fullCodecString };
  if (await media.canEncodeVideo('avc', probe)) return settings;
  throw routeError('選択した書き出し設定ではGPUのH.264エンコードを利用できません。');
}

async function tryRate(media, context, settings, frameRate, onProgress, sampleClip) {
  const { bitrate, bitrateMode } = settings;
  const fixed = bitrateMode === 'constant';
  const target = bitrate / 1_000_000;
  const settingNote = fixed ? `固定${target} Mbps` : `可変${target} Mbps目標`;
  onProgress(0.1, fixed ? `GPUの固定ビットレートを確認中（${target} Mbps）` : `GPUの短いH.264エンコードを確認中（${settingNote}）`);
  let encoding;
  try {
    encoding = await availableAvcEncoding(media, context, settings, frameRate);
  } catch (error) {
    return { error, note: `${settingNote}はGPUのH.264設定を利用できません` };
  }
  try {
    const measurement = await runEncoderProbe(media, context, encoding, frameRate, fixed, sampleClip);
    // A busy scene alone can make variable output look like constant bitrate.
    if (fixed && sampleClip) await runEncoderProbe(media, context, encoding, frameRate, true);
    let note = `${settingNote}でGPU優先のH.264出力を確認（${measurement.measuredPackets}フレーム）`;
    if (fixed) note = `${settingNote}に合格（実測 ${probeMeasurement(measurement)}）`;
    if (measurement.sampleLabel) {
      const seconds = Number(measurement.sampleSeconds.toFixed(2));
      const observed = (measurement.observedBitrate / 1_000_000).toFixed(2);
      note = `${settingNote}の実素材試験は${measurement.sampleLabel}の${seconds}秒で実測${observed} Mbps`;
      if (!fixed) note += '。全編の平均は映像の動きで変わります';
    }
    return { encoding, note, measurement };
  } catch (error) {
    const note = error.measurement
      ? `${settingNote}は基準外（実測 ${probeMeasurement(error.measurement)}）`
      : `${settingNote}はエンコード試験に失敗`;
    return { error, note };
  }
}

async function chooseHardwareEncoding(media, context, settings, frameRate, { inspectOnly, balanced, onProgress, sampleClip }) {
  if (settings.bitrateMode !== 'constant') {
    const bitrateNote = balanced ? `GPUの可変${settings.bitrate / 1_000_000} Mbps目標` : undefined;
    if (!inspectOnly) return { bitrateNote, encoding: await availableAvcEncoding(media, context, settings, frameRate) };
    const variable = await tryRate(media, context, settings, frameRate, onProgress, sampleClip);
    if (variable.error) throw variable.error;
    return { encoding: variable.encoding, encoderNote: variable.note, bitrateNote };
  }

  // At 1080p60 the driver may accept 24 Mbps but deliver much less on a match.
  // Probe the same section for every candidate, before opening the final MP4.
  const matchSample = frameRate === 60 ? sampleClip : undefined;
  const primary = await tryRate(media, context, settings, frameRate, onProgress, matchSample);
  if (primary.encoding) {
    const target = settings.bitrate / 1_000_000;
    return {
      encoding: primary.encoding,
      encoderNote: matchSample ? primary.note : `GPUの固定${target} Mbps事前試験に合格。実測 ${probeMeasurement(primary.measurement)}`,
      bitrateNote: `GPUの固定${target} Mbps設定`,
    };
  }
  if (!inspectOnly && !balanced) throw primary.error;

  const notes = [primary.note];
  let successful;
  const fixedRates = gpuFixedBitrates(frameRate);
  for (const bitrate of fixedRates.slice(1)) {
    const trial = await tryRate(media, context, { ...settings, bitrate }, frameRate, onProgress, matchSample);
    notes.push(trial.note);
    if (trial.encoding) {
      successful = trial;
      break;
    }
  }
  if (!successful) {
    const representative = inspectOnly ? sampleClip : matchSample;
    const variable = await tryRate(media, context, { ...settings, bitrateMode: 'variable' }, frameRate, onProgress, representative);
    notes.push(variable.note);
    if (variable.encoding) successful = variable;
    // Only request more bits if this driver undershoots on the actual clip.
    // Keep the original setting if the higher target has no meaningful effect.
    if (matchSample && variable.measurement?.observedBitrate < fixedRates.at(-1)) {
      const boosted = await tryRate(media, context, {
        ...settings, bitrate: GPU_BOOST_BITRATE_60, bitrateMode: 'variable',
      }, frameRate, onProgress, matchSample);
      notes.push(boosted.note);
      if (boosted.measurement?.observedBitrate > variable.measurement.observedBitrate * 1.1) successful = boosted;
    }
  }
  const encoderNote = `GPUレート試験（${notes.join(' · ')}）`;
  if (!successful) throw routeError(encoderNote, primary.error);
  const target = successful.encoding.bitrate / 1_000_000;
  const setting = successful.encoding.bitrateMode === 'constant' ? `GPUの固定${target} Mbps設定` : `GPUの可変${target} Mbps目標`;
  const lowRate = matchSample && successful.measurement.observedBitrate < fixedRates.at(-1) * 0.9;
  if (!balanced) {
    if (lowRate) throw routeError(`${encoderNote} · GPUの実測値が低いため「高画質」ではCPUで固定24 Mbpsを使います。`, primary.error);
    throw routeError(`${encoderNote} · 画質を「GPU向け自動」にすると${setting}で書き出せる見込みです。`, primary.error);
  }
  const warning = lowRate ? ' · 試験の実測値が低めです。固定24 Mbpsには「高画質」と「CPU互換」を選んでください。' : '';
  return { encoding: successful.encoding, encoderNote: `${setting}を選択 · ${encoderNote}${warning}`, bitrateNote: setting };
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

async function inspectVideoDecoding(media, clips, frameRate, onProgress) {
  const directClips = clips.filter((clip) => !clip.prepareReason);
  for (const [index, clip] of directClips.entries()) {
    onProgress(0.12 + 0.73 * index / directClips.length, `${clip.label}の先頭フレームを確認中`);
    const stream = { clip, slot: { frames: 1, startFrame: 0 } };
    try {
      const sample = await readVideoSample(media, stream, frameRate, 0, () => {});
      sample.close();
    } catch (cause) {
      throw routeError(`${clip.label}の先頭フレームをブラウザーのデコーダーで確認できませんでした。`, cause);
    } finally {
      await stream.iterator?.return().catch(() => {});
    }
  }
  return directClips.length;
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

async function prepareVideoStream({
  media, stream, width, height, frameRate, last, hardwareAcceleration, prepareVideoClip, onProgress, signal,
}) {
  const { clip, index, slot: { frames } } = stream;
  stream.preparationStarted = true;
  try {
    const prepared = await prepareVideoClip({
      file: clip.file, index, frameRate, frames, width, height, hdr: clip.hdr,
      reason: clip.prepareReason, last, onProgress, signal,
    });
    signal.throwIfAborted();
    const input = new media.Input({ formats: [media.MP4], source: new media.BlobSource(prepared) });
    stream.preparedInput = input;
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    if (codec !== 'avc') throw new Error('The prepared file does not contain H.264 video.');
    const decoderConfig = await track.getDecoderConfig();
    const decoderPreference = await videoDecoderPreference(decoderConfig, hardwareAcceleration);
    if (!decoderPreference) throw new Error('The prepared H.264 video cannot be decoded.');
    // Audio stays on the source clock. Only the prepared video starts at zero.
    Object.assign(clip, { track, codec, decoderConfig, decoderPreference, videoFirstTimestamp: 0, videoEndTimestamp: frames / frameRate });
  } catch (cause) {
    if (cause?.name === 'QuotaExceededError') throw routeError(`${clip.prepareReason} ${cause.message}`, cause);
    throw routeError(`${clip.prepareReason} GPU書き出し用の映像を準備できませんでした。`, cause);
  }
}

async function closeVideoStream(stream, releaseVideoClip) {
  await stream.iterator?.return().catch(() => {});
  if (!stream.preparationStarted) return;
  const { clip } = stream;
  try {
    stream.preparedInput?.dispose();
  } finally {
    stream.iterator = undefined;
    stream.preparedInput = undefined;
    clip.track = undefined;
    clip.decoderConfig = undefined;
    try {
      await releaseVideoClip?.(stream.index);
    } catch (cause) {
      throw routeError(`${clip.label}のGPU用一時ファイルを解放できませんでした。`, cause);
    }
  }
}

async function renderFrames({
  media, clips, timeline, frameRate, context, source, overlayImage, titleDuration, onProgress, audioNote, bitrateNote,
  needsPreparation, prepareVideoClip, releaseVideoClip, hardwareAcceleration, signal,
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
  let preparedFrames = 0;
  const totalWork = totalFrames + needsPreparation.reduce((sum, index) => sum + slots[index].frames, 0);
  const progressInterval = Math.max(1, Math.floor(totalFrames / 100));
  const frameProgress = (frames) => 0.15 + 0.8 * (frames + preparedFrames) / totalWork;
  const onSoftwareDecode = (frame) => onProgress(frameProgress(frame + 1), encodingStage, videoRouteNote(clips, audioNote, bitrateNote));

  try {
    for (let frame = 0; frame < totalFrames; frame++) {
      signal.throwIfAborted();
      if (active[0]?.slot.endFrame === frame) {
        await closeVideoStream(active.shift(), releaseVideoClip);
      }
      if (slots[nextClip]?.startFrame === frame) {
        const index = nextClip++;
        const stream = { index, clip: clips[index], slot: slots[index] };
        active.push(stream);
        if (stream.clip.prepareReason) {
          const stage = `映像をCPUで準備中 · ${stream.clip.label}`;
          const onPreparationProgress = (fraction, message = stage) => {
            if (signal.aborted) return;
            const completed = Math.min(1, Math.max(0, fraction)) * stream.slot.frames;
            onProgress(frameProgress(frame + completed), message, videoRouteNote(clips, audioNote, bitrateNote));
          };
          onPreparationProgress(0);
          await prepareVideoStream({
            media, stream, width, height, frameRate, hardwareAcceleration, prepareVideoClip, signal,
            last: index === needsPreparation.at(-1), onProgress: onPreparationProgress,
          });
          preparedFrames += stream.slot.frames;
          onProgress(frameProgress(frame), encodingStage, videoRouteNote(clips, audioNote, bitrateNote));
        }
      }

      signal.throwIfAborted();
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

      signal.throwIfAborted();
      try {
        await source.add(time, frameDuration);
      } catch (cause) {
        throw routeError('GPUのH.264エンコード中にエラーが発生しました。', cause);
      }
      if (frame % progressInterval === 0) {
        onProgress(frameProgress(frame + 1), encodingStage);
      }
    }
    source.close();
  } finally {
    await Promise.allSettled(active.map((stream) => closeVideoStream(stream, releaseVideoClip)));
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
  releaseVideoClip,
  onVideoInfo = () => {},
  hardwareAcceleration = 'prefer-hardware',
  inspectOnly = false,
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
  let tracksWriting;
  const stopWriting = new AbortController();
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
      if (needsPreparation.length === clips.length && qualityProfile !== 'gpu-balanced') {
        throw routeError(`選択した全${clips.length}本の映像にCPU互換処理が必要です。${firstReason} 画質「GPU向け自動」で最終映像のGPU圧縮を試せます。`);
      }
      if (!prepareVideoClip) throw routeError(firstReason);
    }

    const frameRate = requestedFrameRate === 'auto'
      ? chooseExportFrameRate(clips.map((clip) => clip.frameRateEstimate))
      : requestedFrameRate;
    onFrameRate(frameRate);
    const fixedBitrate = usesFixedVideoBitrate(height, frameRate, qualityProfile);
    const settings = {
      bitrate: getVideoBitrate(height, frameRate, qualityProfile),
      bitrateMode: fixedBitrate ? 'constant' : 'variable',
      hardwareAcceleration,
      latencyMode: 'quality', keyFrameInterval: 0.5,
    };
    const frameCounts = clips.map((clip) => Math.max(1, Math.round((clip.endTimestamp - clip.firstTimestamp) * frameRate)));
    const timeline = planExportTimeline(frameCounts, transitionDuration, frameRate);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: false });
    if (!context) throw routeError('GPU書き出し用の描画領域を作成できません。');
    context.imageSmoothingQuality = 'high';
    const { encoding, encoderNote, bitrateNote } = await chooseHardwareEncoding(media, context, settings, frameRate, {
      inspectOnly, balanced: qualityProfile === 'gpu-balanced', onProgress,
      sampleClip: inspectOnly || (fixedBitrate && frameRate === 60) ? representativeClip(clips) : undefined,
    });
    if (inspectOnly) {
      const checkedClips = await inspectVideoDecoding(media, clips, frameRate, onProgress);
      onProgress(0.9, '音声の互換性を確認中');
      const { routeNote: audioNote } = await inspectHardwareAudio(media, clips);
      const summary = [
        `GPU優先で書き出せる見込みです（${height}p・${frameRate} fps）`,
        encoderNote,
        checkedClips ? `素材${checkedClips}本の先頭フレームを確認` : '素材の色変換とデコードは書き出し時に確認します',
        videoRouteNote(clips, audioNote),
      ].filter(Boolean).join(' · ');
      return { method: 'hardware', frameRate, summary };
    }
    const videoNote = videoRouteNote(clips, undefined, bitrateNote);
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
      onProgress: (fraction, stage, audioNote) => onProgress(0.13 + 0.019 * fraction, stage, videoRouteNote(clips, audioNote, bitrateNote)),
    });
    if (audio) {
      // Reserve space for short AAC packets as well as encoder priming and padding.
      const totalSamples = timeline.totalFrames * EXPORT_SAMPLE_RATE / frameRate;
      output.addAudioTrack(audio.source, { maximumPacketCount: Math.ceil(totalSamples / 512) + 2 });
    }
    await output.start();
    tracksWriting = [
      renderFrames({
        media, clips, timeline, frameRate, context, source, overlayImage, titleDuration, onProgress, audioNote: audio?.routeNote, bitrateNote,
        needsPreparation, prepareVideoClip, releaseVideoClip, hardwareAcceleration, signal: stopWriting.signal,
      }),
      audio?.write(timeline, frameRate),
    ];
    await Promise.all(tracksWriting);

    let routeNote = videoRouteNote(clips, audio?.routeNote, bitrateNote);
    onProgress(0.98, 'MP4を作成中', routeNote);
    await output.finalize();
    if (!file.size) throw routeError('GPUで作成したMP4が空です。');
    const videoBitrate = Math.round(videoBytes * 8 * frameRate / timeline.totalFrames);
    if (fixedBitrate && frameRate === 60 && videoBitrate < gpuFixedBitrates(frameRate).at(-1) * 0.9) {
      routeNote += ' · GPUの実測値が低めです。固定24 Mbpsには「高画質」と「CPU互換」を選んでください。';
    }
    onVideoInfo({ videoBitrate, frameRate, method: 'hardware', routeNote });
    return file.toBlob();
  } catch (error) {
    stopWriting.abort();
    await output?.cancel().catch(() => {});
    if (tracksWriting) await Promise.allSettled(tracksWriting);
    if (error?.routeReason) throw error;
    throw routeError('GPUでの書き出しを完了できませんでした。', error);
  } finally {
    await audio?.dispose?.();
    overlayImage?.close();
    for (const input of inputs) input.dispose();
  }
}

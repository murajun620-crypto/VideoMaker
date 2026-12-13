export const EXPORT_FRAME_RATE = 30;
export const EXPORT_SAMPLE_RATE = 48_000;
export const EXPORT_AUDIO_BITRATE = 384_000;
export const DEFAULT_QUALITY_PROFILE = 'high';
const STANDARD_FRAME_RATES = [24, 25, 30, 48, 50, 60];

export function validateExportFrameRate(frameRate) {
  if (frameRate !== 'auto' && frameRate !== 30 && frameRate !== 60) {
    throw new Error('フレームレートは自動、30 fps、60 fps から選択してください。');
  }
}

export function validateQualityProfile(qualityProfile) {
  if (!['high', 'gpu-balanced', 'youtube'].includes(qualityProfile)) {
    throw new Error('画質は高画質、GPU向け自動、YouTube推奨から選択してください。');
  }
}

export function chooseExportFrameRate(rates) {
  const highest = rates.reduce((maximum, rate) => Number.isFinite(rate) ? Math.max(maximum, rate) : maximum, 0);
  const closestRate = STANDARD_FRAME_RATES.reduce((closest, rate) =>
    Math.abs(rate - highest) <= Math.abs(closest - highest) ? rate : closest,
  );
  return closestRate > EXPORT_FRAME_RATE ? 60 : EXPORT_FRAME_RATE;
}

export function getVideoBitrate(height, frameRate, qualityProfile = DEFAULT_QUALITY_PROFILE) {
  validateQualityProfile(qualityProfile);
  const multiplier = qualityProfile === 'youtube' ? 1 : 2;
  const highFrameRate = frameRate === 60;
  if (height <= 480) return multiplier * (highFrameRate ? 4_000_000 : 2_500_000);
  if (height <= 720) return multiplier * (highFrameRate ? 7_500_000 : 5_000_000);
  return multiplier * (highFrameRate ? 12_000_000 : 8_000_000);
}

export function usesFixedVideoBitrate(height, frameRate, qualityProfile) {
  return height === 1080 && (frameRate === 30 || frameRate === 60)
    && (qualityProfile === 'high' || qualityProfile === 'gpu-balanced');
}

export function gpuFixedBitrates(frameRate) {
  const target = getVideoBitrate(1080, frameRate, 'gpu-balanced');
  return frameRate === 60 ? [target, 20_000_000, 16_000_000] : [target, 12_000_000, 10_000_000, 8_000_000];
}

export const GPU_BOOST_BITRATE_60 = 40_000_000;

export function planExportTimeline(frameCounts, transitionDuration, frameRate = EXPORT_FRAME_RATE) {
  const transitionFrames = Math.max(0, Math.round(Number(transitionDuration) * frameRate) || 0);
  const overlaps = frameCounts.slice(1).map((frames, index) =>
    Math.min(transitionFrames, Math.floor(Math.min(frameCounts[index], frames) / 2)),
  );

  let nextStart = 0;
  const slots = frameCounts.map((frames, index) => {
    const startFrame = nextStart;
    const endFrame = startFrame + frames;
    const fadeIn = overlaps[index - 1] ?? 0;
    const fadeOut = overlaps[index] ?? 0;
    nextStart = endFrame - fadeOut;
    return { frames, startFrame, endFrame, fadeIn, fadeOut };
  });

  return { slots, overlaps, totalFrames: nextStart };
}

export const EXPORT_FRAME_RATE = 30;
export const EXPORT_SAMPLE_RATE = 48_000;
const STANDARD_FRAME_RATES = [24, 25, 30, 48, 50, 60];

export function chooseExportFrameRate(rates) {
  const highest = rates.reduce((maximum, rate) => Number.isFinite(rate) ? Math.max(maximum, rate) : maximum, 0);
  if (highest <= 0) return EXPORT_FRAME_RATE;
  return STANDARD_FRAME_RATES.reduce((closest, rate) =>
    Math.abs(rate - highest) <= Math.abs(closest - highest) ? rate : closest,
  );
}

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

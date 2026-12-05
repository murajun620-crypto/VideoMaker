export const EXPORT_FRAME_RATE = 30;
export const EXPORT_SAMPLE_RATE = 48_000;

export function planExportTimeline(frameCounts, transitionDuration) {
  const transitionFrames = Math.max(0, Math.round(Number(transitionDuration) * EXPORT_FRAME_RATE) || 0);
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

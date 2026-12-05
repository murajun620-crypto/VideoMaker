import { planExportTimeline } from './export-timeline.mjs?v=5';

export function planCpuExportUnits(frameCounts, transitionDuration, frameRate) {
  const { slots, totalFrames } = planExportTimeline(frameCounts, transitionDuration, frameRate);
  const units = slots.map((slot, clipIndex) => {
    // The previous unit already renders this clip's incoming dissolve.
    const sources = [{ clipIndex, startFrame: slot.fadeIn, endFrame: slot.frames }];
    if (slot.fadeOut) {
      sources.push({ clipIndex: clipIndex + 1, startFrame: 0, endFrame: slot.fadeOut });
    }
    return {
      startFrame: slot.startFrame + slot.fadeIn,
      frames: slot.frames - slot.fadeIn,
      sources,
      overlap: slot.fadeOut,
    };
  });
  return { totalFrames, units };
}

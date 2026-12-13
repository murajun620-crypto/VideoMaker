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

// Each threaded FFmpeg instance reserves 1 GiB. Keep both the second instance
// and extra decoder surfaces off smaller devices and high-resolution inputs.
export function canPairCpuUnits(clips, threads, memoryGB) {
  return threads >= 8 && memoryGB >= 8 && clips.length >= 4
    && clips.every((clip) => !clip.hdr && clip.pixels > 0 && clip.pixels <= 1920 * 1080);
}

// Only the counters cross threads. A unit is complete once its MOV has been
// flushed and closed. The parent can recover a claimed but unfinished unit.
export class CpuUnitQueue {
  constructor(units, counters = new Int32Array(new SharedArrayBuffer((units.length + 1) * 4))) {
    this.units = units;
    this.counters = counters;
  }

  claim() {
    const index = Atomics.add(this.counters, 0, 1);
    return index < this.units.length ? index : undefined;
  }

  report(index, frames) {
    Atomics.store(this.counters, index + 1, Math.min(this.units[index].frames, Math.floor(frames)));
  }

  finish(index) {
    Atomics.store(this.counters, index + 1, -1);
  }

  finished(index) {
    return Atomics.load(this.counters, index + 1) === -1;
  }

  progress() {
    let frames = 0;
    let completed = 0;
    for (const [index, unit] of this.units.entries()) {
      const value = Atomics.load(this.counters, index + 1);
      if (value === -1) completed++;
      frames += value === -1 ? unit.frames : value;
    }
    return { frames, completed };
  }
}

export const DEFAULT_GROUP_GAP_MINUTES = 20;

export function isGroupGapMinutes(value) {
  return Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 60_000);
}

export function groupClips(orderedClips, gapMinutes = DEFAULT_GROUP_GAP_MINUTES) {
  const gap = (isGroupGapMinutes(gapMinutes) ? gapMinutes : DEFAULT_GROUP_GAP_MINUTES) * 60_000;
  const groups = [];
  let group;

  for (const clip of orderedClips) {
    const start = Number.isFinite(clip.timestamp) ? clip.timestamp : null;
    const duration = Number.isFinite(clip.durationMs) && clip.durationMs > 0 ? clip.durationMs : 0;
    const end = start === null ? null : start + duration;
    const automatic = group?.endTime != null && start !== null && start - group.endTime >= gap;
    const split = clip.groupBoundary ?? automatic;

    if (!group || split) {
      group = { clips: [], startTime: null, endTime: null };
      groups.push(group);
    }
    group.clips.push(clip);
    if (start !== null) group.startTime = Math.min(group.startTime ?? start, start);
    if (end !== null) group.endTime = Math.max(group.endTime ?? end, end);
  }

  return groups;
}

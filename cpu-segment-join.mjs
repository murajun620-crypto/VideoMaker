import { EXPORT_AUDIO_BITRATE, EXPORT_SAMPLE_RATE } from './export-timeline.mjs?v=5';

export const CPU_JOIN_MANIFEST_PATH = '/segments.ffconcat';
export const CPU_SEGMENT_TIMESCALE = 90_000;

const AAC_FRAME_SAMPLES = 1024;
const MP4_HEADER_BYTES = 65_536;
const MP4_TABLE_BYTES_PER_PACKET = 64;
const MICROSECONDS_PER_SECOND = 1_000_000;

export function makeCpuJoinCommand(units, frameRate, outputPath) {
  if (!units.length || (frameRate !== 30 && frameRate !== 60)) {
    throw new Error('A CPU export join needs at least one segment and a resolved frame rate.');
  }

  const boundaryTime = (frame) => Math.round(frame * MICROSECONDS_PER_SECOND / frameRate);
  const manifest = ['ffconcat version 1.0'];
  let endFrame = 0;
  for (const { path, startFrame, frames } of units) {
    if (!/^\/segments\/segment-\d+\.mov$/.test(path) || startFrame !== endFrame
      || !Number.isSafeInteger(frames) || frames < 1) {
      throw new Error('CPU export segments must have sequential frames and valid file paths.');
    }
    endFrame = startFrame + frames;
    const duration = (boundaryTime(endFrame) - boundaryTime(startFrame)) / MICROSECONDS_PER_SECOND;
    manifest.push(`file '${path}'`, `duration ${duration.toFixed(6)}`);
  }

  // Reserve the front MP4 tables so writing fast-start metadata doesn't move the video data.
  const audioPackets = Math.ceil(endFrame * EXPORT_SAMPLE_RATE / frameRate / AAC_FRAME_SAMPLES) + 1;
  const moovBytes = MP4_HEADER_BYTES + MP4_TABLE_BYTES_PER_PACKET * (endFrame + audioPackets);
  return {
    manifestPath: CPU_JOIN_MANIFEST_PATH,
    manifest: `${manifest.join('\n')}\n`,
    args: [
      '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', CPU_JOIN_MANIFEST_PATH,
      '-map', '0:v:0', '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
      '-c:v', 'copy',
      '-video_track_timescale', String(CPU_SEGMENT_TIMESCALE), '-movie_timescale', String(CPU_SEGMENT_TIMESCALE),
      '-af', 'asetpts=N/SR/TB', '-c:a', 'aac', '-b:a', String(EXPORT_AUDIO_BITRATE),
      '-moov_size', String(moovBytes), outputPath,
    ],
  };
}

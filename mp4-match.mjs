import { createYouTubeMetadata } from './match-details.mjs?v=4';

// Final top-level ISO BMFF 'uuid' box. Its user type identifies MatchCut.
// Appending it preserves the existing moov/mdat positions and media samples.
const UUID = 0x75756964;
const MATCH_TYPE = Uint8Array.of(
  0x28, 0xd8, 0x0c, 0xea, 0xa5, 0x56, 0x48, 0xb8, 0xa2, 0x97, 0xd3, 0x66, 0x3d, 0x86, 0x0f, 0x26,
);
const HEADER = 8 + MATCH_TYPE.length;
const MAX_BOX = 4096;
const limits = { title: 80, round: 40, date: 10, team: 60, opponent: 80 };
export const matchFields = Object.keys(limits);

// Both writing and reading use this whitelist. Never serialize the export
// options or apply arbitrary keys from an external MP4 to the highlight form.
function matchInfo(input, titleDuration) {
  if (!input || ![2, 3, 5, 8].includes(titleDuration)) return null;
  const match = {};
  for (const key of matchFields) {
    const value = input[key];
    if (typeof value !== 'string' || value.length > limits[key] || /[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return null;
    match[key] = value.trim();
  }
  if (match.date) {
    const day = new Date(match.date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(match.date) || match.date.startsWith('0000')
      || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match.date) return null;
  }
  return { match, titleDuration };
}

export function appendMp4Match(blob, { title = '', round = '', date = '', team = '', opponent = '', titleDuration = 3 }) {
  const info = matchInfo({ title, round, date, team, opponent }, titleDuration);
  if (!info) return blob;
  const payload = new TextEncoder().encode(JSON.stringify({ version: 1, ...info }));
  if (HEADER + payload.length > MAX_BOX) return blob;
  const header = new Uint8Array(HEADER);
  const view = new DataView(header.buffer);
  view.setUint32(0, HEADER + payload.length);
  view.setUint32(4, UUID);
  header.set(MATCH_TYPE, 8);
  return new Blob([blob, header, payload], { type: 'video/mp4' });
}

export async function readMp4Match(file) {
  // Even for multi-GB matches, read just the last 4 KiB.
  const tail = new Uint8Array(await file.slice(-MAX_BOX).arrayBuffer());
  const view = new DataView(tail.buffer);
  for (let offset = 0; offset + HEADER < tail.length; offset++) {
    if (view.getUint32(offset) !== tail.length - offset || view.getUint32(offset + 4) !== UUID
      || !MATCH_TYPE.every((byte, i) => byte === tail[offset + 8 + i])) continue;
    try {
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(tail.subarray(offset + HEADER)));
      return record?.version === 1 ? matchInfo(record.match, record.titleDuration) : null;
    } catch {
      return null;
    }
  }
  return null;
}

// Earlier releases used "大会名 ラウンド｜自チーム vs 対戦相手".
// A download timestamp is not the match date.
export function legacyMp4Match(filename, editor = {}) {
  const stem = filename.replace(/\.mp4$/i, '').replace(/ \(\d+\)$/, '').trim();
  const current = Object.fromEntries(matchFields.map(key => [key, editor[key] ?? '']));
  const expected = [...createYouTubeMetadata(current).title].slice(0, 90).join('')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').trim();
  if (stem === expected && (current.title || current.round || current.opponent)) {
    return { match: current, from: 'editor' };
  }
  const parts = stem.split('｜');
  const card = parts.pop().trim();
  const teams = card.split(/\s+vs\.?\s+/i);
  const away = card.match(/^対戦相手\s+(.+)$/);
  const hasCard = parts.length === 1 || teams.length === 2 || away;
  const heading = hasCard ? parts[0]?.trim() || '' : stem;
  const round = heading.match(/(?:^|\s)(第?[0-9０-９一二三四五六七八九十]+回戦|準々?決勝|決勝|[0-9０-９]+位決定戦|予選(?:リーグ)?|決勝トーナメント)$/);
  if (parts.length <= 1 && teams.length <= 2 && (hasCard || round)) {
    const match = {
      title: round ? heading.slice(0, round.index).trim() : heading,
      round: round?.[1] ?? '', date: '',
      team: !hasCard || away ? '' : teams[0], opponent: away?.[1] ?? teams[1] ?? '',
    };
    const info = matchInfo(match, 3);
    if (info) return { match: info.match, from: 'filename' };
  }
  return { match: current, from: Object.values(current).some(Boolean) ? 'editor' : 'none' };
}

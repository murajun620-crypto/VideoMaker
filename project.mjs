import { isGroupGapMinutes } from './grouping.mjs';
import { validateExportFrameRate, validateQualityProfile } from './export-timeline.mjs?v=6';

const FORMAT = 'matchcut-project';
const VERSION = 1;
const SOURCE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const OUTPUT_CHOICES = {
  titleDuration: [2, 3, 5, 8],
  transitionDuration: [0, 0.25, 0.5],
  resolution: [720, 1080],
};

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePath(value) {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const path = value.replaceAll('\\', '/');
  if (/^[a-z]:\//i.test(path)) return null;
  if (path.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return path;
}

function requirePath(value) {
  const path = normalizePath(value);
  if (path === null) throw new Error('素材の相対パスが無効です。');
  return path;
}

export function getFilePath(file) {
  return requirePath(file?.webkitRelativePath || file?.name);
}

function titleText(value, limit) {
  if (typeof value !== 'string' || value.length > limit) {
    throw new Error('プロジェクトのテロップ設定が無効です。');
  }
  return value;
}

function titleDate(value) {
  if (value === '') return value;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000-')) {
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value) return value;
  }
  throw new Error('プロジェクトの試合日が無効です。');
}

export function createProject({ title, output, grouping, clips } = {}) {
  if (!isRecord(title) || typeof title.dateEdited !== 'boolean') {
    throw new Error('プロジェクトのテロップ設定が無効です。');
  }
  if (!isRecord(output) || Object.entries(OUTPUT_CHOICES).some(([key, choices]) => !choices.includes(output[key]))) {
    throw new Error('プロジェクトの書き出し設定が無効です。');
  }
  const encodingMode = output.encodingMode ?? 'auto';
  if (encodingMode !== 'auto' && encodingMode !== 'compatible') {
    throw new Error('プロジェクトの書き出し方式が無効です。');
  }
  const frameRate = output.frameRate === undefined ? 'auto' : output.frameRate;
  validateExportFrameRate(frameRate);
  const qualityProfile = output.qualityProfile === undefined ? 'high' : output.qualityProfile;
  validateQualityProfile(qualityProfile);
  if (!Array.isArray(clips)) throw new Error('プロジェクトの素材一覧が無効です。');
  if (grouping !== undefined && (!isRecord(grouping) || !isGroupGapMinutes(grouping.gapMinutes))) {
    throw new Error('プロジェクトの試合を分ける間隔が無効です。');
  }

  return {
    format: FORMAT,
    version: VERSION,
    title: {
      title: titleText(title.title, 80),
      date: titleDate(title.date),
      round: titleText(title.round, 40),
      team: titleText(title.team, 60),
      opponent: titleText(title.opponent, 80),
      dateEdited: title.dateEdited,
    },
    output: {
      titleDuration: output.titleDuration,
      transitionDuration: output.transitionDuration,
      resolution: output.resolution,
      frameRate,
      qualityProfile,
      encodingMode,
    },
    ...(grouping ? { grouping: { gapMinutes: grouping.gapMinutes } } : {}),
    clips: Array.from(clips, (clip) => {
      if (!isRecord(clip) || typeof clip.selected !== 'boolean') {
        throw new Error('プロジェクトの素材の選択状態が無効です。');
      }
      if (clip.groupBoundary !== undefined && typeof clip.groupBoundary !== 'boolean') {
        throw new Error('プロジェクトの試合の区切りが無効です。');
      }
      let sourceId;
      if (clip.sourceId !== undefined) {
        if (typeof clip.sourceId !== 'string' || clip.sourceId.length !== 36 || !SOURCE_ID.test(clip.sourceId)) {
          throw new Error('プロジェクトの素材IDが無効です。');
        }
        sourceId = clip.sourceId.toLowerCase();
      }
      return {
        path: requirePath(clip.path),
        selected: clip.selected,
        ...(clip.groupBoundary === undefined ? {} : { groupBoundary: clip.groupBoundary }),
        ...(sourceId === undefined ? {} : { sourceId }),
      };
    }),
  };
}

export function parseProject(json) {
  let project;
  try {
    if (typeof json !== 'string') throw new TypeError();
    project = JSON.parse(json.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('プロジェクトファイルを読み取れませんでした。');
  }
  if (!isRecord(project) || project.format !== FORMAT) {
    throw new Error('MatchCutのプロジェクトファイルを選んでください。');
  }
  if (project.version !== VERSION) throw new Error('このプロジェクトのバージョンには対応していません。');
  return createProject(project);
}

function addToIndex(index, key, entry) {
  const entries = index.get(key);
  if (entries) entries.push(entry);
  else index.set(key, [entry]);
}

function indexBy(entries, keyOf) {
  const index = new Map();
  for (const entry of entries) addToIndex(index, keyOf(entry), entry);
  return index;
}

function unique(entries) {
  return entries?.length === 1 ? entries[0] : null;
}

function makeEntries(items) {
  return items.flatMap((item) => {
    const path = normalizePath(item?.path);
    if (path === null) return [];
    const segments = path.split('/');
    const suffixes = [];
    for (let index = 0; index < segments.length - 1; index++) {
      suffixes.push(segments.slice(index).join('/'));
    }
    return [{ item, path, suffixes, basename: segments.at(-1) }];
  });
}

function indexSuffixes(entries) {
  const index = new Map();
  for (const entry of entries) {
    for (const suffix of entry.suffixes) addToIndex(index, suffix, entry);
  }
  return index;
}

function bestSuffix(entry, opposite) {
  for (const suffix of entry.suffixes) {
    if (opposite.has(suffix)) return unique(opposite.get(suffix));
  }
  return null;
}

export function matchProjectClips(unresolvedClips, candidates) {
  const clips = makeEntries(unresolvedClips);
  const candidateEntries = makeEntries(candidates);
  const remainingClips = new Set(clips);
  const remainingCandidates = new Set(candidateEntries);
  const matches = new Map();
  const clipsByPath = indexBy(remainingClips, (entry) => entry.path);
  const candidatesByPath = indexBy(remainingCandidates, (entry) => entry.path);
  const isAmbiguous = (path) =>
    (clipsByPath.get(path)?.length ?? 0) > 1 || (candidatesByPath.get(path)?.length ?? 0) > 1;

  function match(clip, candidate) {
    if (isAmbiguous(clip.path) || isAmbiguous(candidate.path)) return;
    matches.set(clip, candidate);
    remainingClips.delete(clip);
    remainingCandidates.delete(candidate);
  }

  for (const [path, entries] of clipsByPath) {
    const clip = unique(entries);
    const candidate = unique(candidatesByPath.get(path));
    if (clip && candidate) match(clip, candidate);
  }

  // Longer shared tails preserve the intended subfolder after a top-level folder is renamed.
  const clipSuffixes = indexSuffixes(remainingClips);
  const candidateSuffixes = indexSuffixes(remainingCandidates);
  for (const clip of remainingClips) {
    const candidate = bestSuffix(clip, candidateSuffixes);
    if (candidate && bestSuffix(candidate, clipSuffixes) === clip) match(clip, candidate);
  }

  const clipsByName = indexBy(clips, (entry) => entry.basename);
  const candidatesByName = indexBy(candidateEntries, (entry) => entry.basename);
  for (const [name, entries] of clipsByName) {
    const clip = unique(entries);
    const candidate = unique(candidatesByName.get(name));
    if (remainingClips.has(clip) && remainingCandidates.has(candidate)) match(clip, candidate);
  }

  return clips.flatMap((clip) => {
    const candidate = matches.get(clip);
    return candidate ? [{ clip: clip.item, candidate: candidate.item }] : [];
  });
}

const TITLE_START = 0.5;
const TITLE_FADE = 0.3;

export function getTitleTiming(duration, videoDuration = Infinity) {
  const seconds = Number(duration);
  const length = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const limit = Number.isFinite(videoDuration) ? videoDuration : Infinity;
  const end = Math.min(TITLE_START + length, limit);
  const fade = Math.max(0, Math.min(TITLE_FADE, (end - TITLE_START) / 2));
  return { start: TITLE_START, end, fade };
}

export function getTitleOpacity(time, duration, videoDuration) {
  const { start, end, fade } = getTitleTiming(duration, videoDuration);
  if (!fade || time <= start || time >= end) return 0;
  return Math.min(1, (time - start) / fade, (end - time) / fade);
}

export function formatMatchup({ team = '', opponent = '' }) {
  if (team && opponent) return `${team} vs ${opponent}`;
  return team || (opponent && `対戦相手 ${opponent}`);
}

function formatMatchDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return '';
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return '';
  return `${day.getUTCFullYear()}年${day.getUTCMonth() + 1}月${day.getUTCDate()}日`;
}

export function getTitleLines({ title = '', date = '', round = '', team = '', opponent = '' } = {}) {
  const event = title.trim();
  const stage = round.trim();
  const matchup = formatMatchup({ team: team.trim(), opponent: opponent.trim() });
  const day = formatMatchDate(date);

  if (matchup || stage) {
    return {
      stage: matchup ? stage : '',
      main: matchup || stage,
      detail: [event, day].filter(Boolean).join('  /  '),
    };
  }
  return { stage: '', main: event || day, detail: event ? day : '' };
}

function youtubeText(value) {
  return value.trim().replaceAll('<', '＜').replaceAll('>', '＞');
}

function shorten(text, limit) {
  const characters = [...text];
  if (characters.length <= limit) return text;
  return `${characters.slice(0, limit - 1).join('')}…`;
}

function joinWithin(first, second, separator, limit) {
  if (!first || !second) return shorten(first || second, limit);
  const available = limit - [...separator].length;
  const firstLength = [...first].length;
  const secondLength = [...second].length;
  if (firstLength + secondLength <= available) return `${first}${separator}${second}`;

  const firstLimit = Math.min(firstLength, Math.max(Math.floor(available / 2), available - secondLength));
  return `${shorten(first, firstLimit)}${separator}${shorten(second, available - firstLimit)}`;
}

export function createYouTubeMetadata({ title = '', date = '', round = '', team = '', opponent = '' }) {
  const [event, stage, home, away] = [title, round, team, opponent].map(youtubeText);
  const matchup = formatMatchup({ team: home, opponent: away });
  const headline = [event, stage].filter(Boolean).join(' ');
  const matchLimit = headline ? Math.max(49, 99 - [...headline].length) : 100;
  const match = home && away ? joinWithin(home, away, ' vs ', matchLimit) : shorten(matchup, matchLimit);
  const headlineLimit = match ? 99 - [...match].length : 100;
  const heading = headline ? joinWithin(event, stage, ' ', headlineLimit) : '';
  const description = [
    ['大会名', event],
    ['試合日', formatMatchDate(date)],
    ['ラウンド', stage],
    ['チーム', home],
    ['対戦相手', away],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}：${value}`)
    .join('\n');

  return { title: [heading, match].filter(Boolean).join('｜') || '試合動画', description: description || '試合動画' };
}

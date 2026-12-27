import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createHighlightPrompt, highlightTitle, jerseyNumber, mp4Folder, mp4Path, unquotePath,
} from '../highlight-prompt.mjs';

const match = {
  path: '"D:\\試合 動画\\冬季大会 (1).mp4"',
  number: '＃２４番', team: 'ホーム', color: '白', opponent: 'ビジター', awayColor: '紺',
  periods: '３', round: '準決勝', date: '2026-12-27', title: '冬季大会',
};

test('local filenames keep Japanese text, spaces, quotes around Explorer paths and download suffixes unambiguous', () => {
  const file = '冬季大会 (1).mp4';
  const folder = mp4Folder(match.path);
  assert.equal(folder, 'D:\\試合 動画\\');
  assert.equal(mp4Path(folder, file), unquotePath(match.path));
  assert.equal(mp4Path('%USERPROFILE%\\Downloads', file), '%USERPROFILE%\\Downloads\\冬季大会 (1).mp4');
  assert.equal(mp4Path('~/Downloads/', file), '~/Downloads/冬季大会 (1).mp4');
  assert.equal(mp4Path('/Users/coach/Desktop', file), '/Users/coach/Desktop/冬季大会 (1).mp4');
  for (const folder of ['C:\\', '%USERPROFILE%\\Downloads', '~/Downloads', '/Users/coach/Downloads']) {
    const path = mp4Path(folder, '試合 2.MP4');
    assert.ok(createHighlightPrompt({ ...match, path }).includes(path));
  }
});

test('refuses incomplete, fake, remote or non-MP4 paths and ambiguous player details', () => {
  for (const path of ['', '試合.mp4', 'blob:https://local/video.mp4', 'https://example.test/v.mp4', 'C:\\fakepath\\試合.mp4',
    'C:\\Downloads\\', 'D:\\a.mov', 'C:\\a.mp4.crdownload', 'C:\\bad\nline.mp4', '"D:\\a.mp4" "D:\\b.mp4"']) {
    assert.throws(() => createHighlightPrompt({ ...match, path }), { field: 'path' });
  }
  for (const number of ['', '24,25', '-1', '3.5', 'XX']) {
    assert.throws(() => createHighlightPrompt({ ...match, number }), { field: 'number' });
  }
  assert.throws(() => createHighlightPrompt({ ...match, periods: '0' }), { field: 'periods' });
  assert.throws(() => createHighlightPrompt({ ...match, team: ' ', color: '' }), { field: 'team' });
});

test('preview and prompt agree on the player, round, matchup and date, including zero jerseys', () => {
  assert.equal(jerseyNumber('０'), '0');
  assert.equal(jerseyNumber('＃００ 番'), '00');
  assert.deepEqual(highlightTitle(match), {
    player: 'Yutaro #24', matchup: '準決勝　ホーム vs ビジター', detail: '冬季大会  /  2026年12月27日',
  });
  const partial = { ...match, number: '00', periods: '', team: '' };
  const text = createHighlightPrompt(partial);
  assert.equal(highlightTitle(partial).matchup, '準決勝　白ユニフォーム vs ビジター');
  assert.ok(text.includes(highlightTitle(partial).matchup));
  assert.match(text, /自チームの00番（Yutaro #00）/);
  assert.match(text, /ピリオド　映像から判定/);
  assert.match(text, /Yutaro_00_ハイライト\.mp4/);
  assert.doesNotMatch(text, /#24|undefined|null/);
});

test('one play log drives own-team stats, opponent final score and verified highlights', () => {
  const prompt = createHighlightPrompt(match, { size: 15_000_000_123, titleDuration: 5 });
  for (const expected of [
    '15000000123 バイト', unquotePath(match.path), 'ホーム　ユニフォーム　白', 'ビジター　ユニフォーム　紺',
    '3ピリオド', '自チームの24番', 'Yutaro #24', '冒頭テロップ', 'Noto Sans JP Light',
    '開始0.5秒後から5秒間', '0.3秒のフェード', '成功FT', 'リバウンド', 'スティール', 'アシスト', 'ブロック', '被ファウル',
    '1920×1080', 'スタッツ.xlsx', '「チーム別」「選手別」「プレー記録」「要確認」',
    '対戦相手は試合の最終合計点のみ', '各カットをプレーIDと照合', '未確定件数', '取り消し・保留',
    'ハイライトMP4だけを1回アップロード', 'YouTube視聴URL', '投稿を保留', '再送せずStudioで照合',
  ]) assert.ok(prompt.includes(expected), expected);
});

test('YouTube metadata is separate from local references, credentials and the full-game upload', () => {
  const values = {
    ...match, reference: 'D:\\確認用\\名簿.xlsx', channel: 'バスケ（UC_EXAMPLE）', playlist: '試合（PL_TEST）',
    accessToken: 'do-not-copy-token', clientId: 'client.apps.googleusercontent.com', session: 'private-upload-session',
    description: 'full-game-description', privacy: 'public',
  };
  const text = createHighlightPrompt(values);
  assert.match(text, /投稿先チャンネル　バスケ（UC_EXAMPLE）/);
  assert.match(text, /再生リスト　試合（PL_TEST）/);
  assert.match(text, /限定公開 ／ 子ども向けではない/);
  assert.match(createHighlightPrompt({ ...values, privacy: 'private' }), /公開設定　非公開/);
  assert.doesNotMatch(text, /do-not-copy-token|apps\.googleusercontent|private-upload-session|full-game-description/);
  assert.ok(text.includes(values.reference));
  const metadata = text.split('動画タイトル　')[1].split('【入力ここまで】')[0];
  assert.match(metadata, /^Yutaro #24 ハイライト｜冬季大会 準決勝｜ホーム vs ビジター｜2026-12-27/);
  assert.match(metadata, /試合日：2026年12月27日/);
  assert.doesNotMatch(metadata, /D:\\|名簿|PL_TEST|UC_EXAMPLE/);
  const long = createHighlightPrompt({ ...values, title: '大会<>'.repeat(20), opponent: 'あ'.repeat(80) });
  const title = long.match(/動画タイトル　(.+)/)[1];
  assert.ok([...title].length <= 100 && title.startsWith('Yutaro #24') && !/[<>]/.test(title));
});

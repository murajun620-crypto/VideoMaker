import assert from 'node:assert/strict';
import test from 'node:test';
import { appendMp4Match, legacyMp4Match, readMp4Match } from '../mp4-match.mjs';

const match = {
  title: '冬季大会 2026 🏀', round: '準決勝', date: '2026-12-01',
  team: 'ホーム', opponent: 'ビジター',
};
const blob = new Blob(['original mp4 bytes'], { type: 'video/mp4' });

test('renaming an MP4 preserves the five match fields and title duration without modifying media bytes', async () => {
  const output = appendMp4Match(blob, {
    ...match, titleDuration: 5, clips: [{ path: 'sensitive.mov' }], dateEdited: true,
    youtube: { accessToken: 'token', channelId: 'UC_TEST' }, reference: '名簿.xlsx',
  });
  assert.equal(output.type, 'video/mp4');
  assert.equal(await output.slice(0, blob.size).text(), await blob.text());
  const box = new DataView(await output.slice(blob.size).arrayBuffer());
  assert.equal(box.getUint32(0), box.byteLength);
  assert.equal(box.getUint32(4), 0x75756964);
  assert.doesNotMatch(await output.text(), /sensitive|名簿|token|UC_TEST|dateEdited/);
  const renamed = new File([output], '別名 (2).MP4');
  assert.deepEqual(await readMp4Match(renamed), { match, titleDuration: 5 });
});

test('only the final 4 KiB is requested from a simulated multi-GB file', async () => {
  // Model the end of a large File without using Node's 32-bit Blob.slice offsets.
  const tail = appendMp4Match(new Blob([new Uint8Array(8192)]), match);
  const reads = [];
  const info = await readMp4Match({
    size: 15_000_000_000,
    slice(start, end) {
      assert.equal(start, -4096);
      assert.equal(end, undefined);
      const part = tail.slice(start, end);
      reads.push(part.size);
      return part;
    },
  });
  assert.deepEqual(reads, [4096]);
  assert.deepEqual(info, { match, titleDuration: 3 });
});

test('missing fields stay empty, including dates that should not come from the file modification time', async () => {
  const output = appendMp4Match(blob, { team: 'ホーム' });
  const info = await readMp4Match(output);
  assert.deepEqual(info.match, { title: '', round: '', date: '', team: 'ホーム', opponent: '' });
  assert.equal(appendMp4Match(blob, { ...match, date: '2026-02-29' }), blob);
  assert.equal(appendMp4Match(blob, { ...match, titleDuration: 0 }), blob);
});

test('malformed, truncated and foreign metadata cannot set form values or a YouTube destination', async () => {
  const tagged = appendMp4Match(blob, match);
  const header = new Uint8Array(await tagged.slice(blob.size, blob.size + 24).arrayBuffer());
  function custom(fields, { version = 1, titleDuration = 5 } = {}) {
    const body = new TextEncoder().encode(JSON.stringify({ match: fields, version, titleDuration }));
    new DataView(header.buffer).setUint32(0, header.length + body.length);
    return new Blob([blob, header, body]);
  }
  const withExtras = custom({ ...match, channel: 'wrong', path: '/bad', number: '8', privacy: 'public' });
  assert.deepEqual(await readMp4Match(withExtras), { match, titleDuration: 5 });
  for (const invalid of [
    blob, new Blob(), tagged.slice(0, -1), new Blob([tagged.slice(0, -1), '!']),
    custom(match, { version: 2 }), custom(match, { titleDuration: 999 }),
    custom({ ...match, title: 'x'.repeat(81) }), custom({ ...match, date: '2026-02-31' }),
    custom({ ...match, team: 'A\nB' }), custom({ ...match, opponent: {} }),
  ]) assert.equal(await readMp4Match(invalid), null);
  header[8] ^= 1;
  assert.equal(await readMp4Match(custom(match)), null);
});

test('legacy automatic filenames recover matchup and stage without borrowing another match date', () => {
  const current = { ...match, title: '別大会', date: '2025-06-01' };
  for (const round of ['準決勝', '準々決勝', '決勝', '第２回戦', '1回戦', '3位決定戦']) {
    const name = '冬季大会 2026 🏀 ' + round + '｜ホーム vs ビジター (1).mp4';
    assert.deepEqual(legacyMp4Match(name, current), {
      from: 'filename', match: { ...match, round, date: '' },
    });
  }
  assert.deepEqual(legacyMp4Match('ホーム vs ビジター.MP4', current).match, {
    title: '', round: '', date: '', team: 'ホーム', opponent: 'ビジター',
  });
  assert.equal(legacyMp4Match('準決勝｜対戦相手 ビジター.mp4').match.opponent, 'ビジター');
  assert.equal(legacyMp4Match('冬季大会 予選｜ホーム.mp4').match.team, 'ホーム');
  assert.equal(legacyMp4Match('冬季大会 予選.mp4').match.round, '予選');
});

test('legacy matches use the loaded project when possible and distinguish it from embedded data', () => {
  assert.deepEqual(legacyMp4Match('冬季大会 2026 🏀 準決勝｜ホーム vs ビジター.mp4', match), {
    from: 'editor', match,
  });
  assert.deepEqual(legacyMp4Match('名前を変更.mp4', match), { from: 'editor', match });
  assert.equal(legacyMp4Match('IMG_0001.mp4').from, 'none');
});

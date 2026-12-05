import assert from 'node:assert/strict';
import test from 'node:test';
import { Mp4OutputFile } from '../mp4-output.mjs';

test('a small header and tail can be addressed on either side of 2 GiB', async () => {
  const file = new Mp4OutputFile();
  const end = 2 ** 31;
  file.write(0, Uint8Array.of(1, 2));
  const scratch = Uint8Array.of(3, 4, 5);
  file.write(end - 1, scratch);
  scratch.fill(9);
  file.write(end, Uint8Array.of(8));
  const result = file.toBlob();
  assert.equal(result.type, 'video/mp4');
  assert.equal(result.size, end + 2);
  const bytes = async (blob) => [...new Uint8Array(await blob.arrayBuffer())];
  assert.deepEqual(await bytes(result.slice(0, 3)), [1, 2, 0]);
  assert.deepEqual(await bytes(result.slice(end - 2)), [0, 3, 8, 5]);
  file.truncate(1);
  file.truncate(4);
  assert.deepEqual(await bytes(file.toBlob()), [1, 0, 0, 0]);
  assert.deepEqual(await bytes(result.slice(-1)), [5]);
  file.write(2 ** 32, Uint8Array.of(7));
  assert.equal(file.toBlob().size, 2 ** 32 + 1);
});

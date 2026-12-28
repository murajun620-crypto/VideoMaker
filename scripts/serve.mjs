import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const types = new Map([
  ['index.html', 'text/html'], ['privacy.html', 'text/html'], ['styles.css', 'text/css'],
  ['favicon.svg', 'image/svg+xml'], ['app.mjs', 'text/javascript'], ['clips.mjs', 'text/javascript'],
  ['match-details.mjs', 'text/javascript'], ['media-export.mjs', 'text/javascript'], ['youtube.mjs', 'text/javascript'],
  ['youtube-share.mjs', 'text/javascript'], ['direct-upload.mjs', 'text/javascript'], ['wake-lock.mjs', 'text/javascript'],
  ['gmail.mjs', 'text/javascript'], ['mail-notifications.mjs', 'text/javascript'],
  ['highlight-ui.mjs', 'text/javascript'], ['highlight-prompt.mjs', 'text/javascript'],
  ['highlight-destinations.mjs', 'text/javascript'],
  ['export-timeline.mjs', 'text/javascript'], ['hardware-export.mjs', 'text/javascript'], ['hardware-audio.mjs', 'text/javascript'],
  ['hybrid-audio.mjs', 'text/javascript'],
  ['project.mjs', 'text/javascript'], ['project-sources.mjs', 'text/javascript'], ['update.mjs', 'text/javascript'],
  ['mp4-output.mjs', 'text/javascript'], ['mp4-match.mjs', 'text/javascript'],
  ['cpu-export-plan.mjs', 'text/javascript'], ['cpu-segment-join.mjs', 'text/javascript'], ['cpu-export-storage.mjs', 'text/javascript'],
  ['batch-ui.mjs', 'text/javascript'], ['batch-queue.mjs', 'text/javascript'], ['grouping.mjs', 'text/javascript'],
  ['export-worker.mjs', 'text/javascript'], ['encoder-frame.html', 'text/html'],
  ['encoder-frame.mjs', 'text/javascript'], ['cpu-isolation-sw.js', 'text/javascript'],
]);
const port = Number(process.argv[2] || 4173);

createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const type = types.get(name);
  if (!type || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(404).end('Not found');
    return;
  }
  try {
    const bytes = await readFile(new URL(`../${name}`, import.meta.url));
    response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch {
    response.writeHead(500).end('Could not read asset');
  }
}).listen(port, 'localhost', () => {
  console.log(`MatchCut: http://localhost:${port}/`);
});

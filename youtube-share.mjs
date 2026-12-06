export function createYouTubeShareControls() {
  const template = document.getElementById('youtube-share-template');
  const element = template.content.firstElementChild.cloneNode(true);
  const link = element.querySelector('input');
  const status = element.querySelector('[role="status"]');

  element.querySelector('button').addEventListener('click', async () => {
    const url = link.value;
    if (!url) return;
    let message;
    try {
      await navigator.clipboard.writeText(url);
      message = '共有リンクをコピーしました。';
    } catch {
      if (link.value !== url) return;
      link.focus();
      link.select();
      message = '共有リンクを選択しました。ブラウザのコピー操作を使ってください。';
    }
    if (link.value !== url) return;
    status.textContent = message;
    status.hidden = false;
  });

  return {
    element,
    setVideo(video) {
      const id = video?.id;
      const url = typeof id === 'string' && /^[\w-]+$/.test(id) ? `https://youtu.be/${id}` : '';
      if (link.value === url) return;
      link.value = url;
      element.hidden = !url;
      status.textContent = '';
      status.hidden = true;
    },
  };
}

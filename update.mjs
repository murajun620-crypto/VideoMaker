const VERSION_SELECTOR = 'meta[name="matchcut-version"]';
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CHECK_TIMEOUT = 10_000;

function readVersion(page) {
  const version = page.querySelector(VERSION_SELECTOR)?.getAttribute('content')?.trim();
  return version && VERSION_PATTERN.test(version) ? version : null;
}

function compareVersions(left, right) {
  const otherParts = right.split('.').map(BigInt);
  for (const [index, part] of left.split('.').map(BigInt).entries()) {
    if (part > otherParts[index]) return 1;
    if (part < otherParts[index]) return -1;
  }
  return 0;
}

export function setupUpdateCheck({ versionLabel, checkButton, notice, updateLink }) {
  const currentVersion = readVersion(document);
  const pageUrl = window.location.href;
  let checks = 0;

  updateLink.hidden = true;
  updateLink.removeAttribute('href');
  updateLink.target = '_blank';
  updateLink.rel = 'noopener';
  if (!currentVersion) {
    versionLabel.textContent = 'バージョン不明';
    checkButton.disabled = true;
    notice.textContent = 'このページのバージョン情報を読み取れませんでした。';
    notice.hidden = false;
    return;
  }

  versionLabel.textContent = `v${currentVersion}`;
  checkButton.addEventListener('click', async () => {
    if (checkButton.disabled) return;
    checkButton.disabled = true;
    updateLink.hidden = true;
    updateLink.removeAttribute('href');
    notice.textContent = '更新を確認中…';
    notice.hidden = false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT);
    try {
      const indexUrl = new URL('./index.html', pageUrl);
      indexUrl.searchParams.set('_update', `${Date.now()}-${++checks}`);
      const response = await fetch(indexUrl, { cache: 'no-store', mode: 'same-origin', signal: controller.signal });
      if (!response.ok) throw new Error('Could not fetch the published page.');

      const publishedPage = new DOMParser().parseFromString(await response.text(), 'text/html');
      const publishedVersion = readVersion(publishedPage);
      if (!publishedVersion) {
        notice.textContent = '公開版のバージョン情報を読み取れませんでした。';
        return;
      }

      const comparison = compareVersions(publishedVersion, currentVersion);
      if (comparison > 0) {
        const updateUrl = new URL('./', pageUrl);
        updateUrl.searchParams.set('v', publishedVersion);
        updateLink.href = updateUrl.href;
        updateLink.hidden = false;
        notice.textContent = `新しいバージョン（v${publishedVersion}）があります。`;
      } else if (comparison === 0) {
        notice.textContent = `最新版です（v${currentVersion}）。`;
      } else {
        notice.textContent = 'このページは公開版より新しいバージョンです。';
      }
    } catch {
      notice.textContent = '更新を確認できませんでした。通信状況を確認して、もう一度お試しください。';
    } finally {
      clearTimeout(timer);
      checkButton.disabled = false;
    }
  });
}

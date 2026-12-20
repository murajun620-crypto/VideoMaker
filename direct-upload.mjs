import { DEFAULT_YOUTUBE_PRIVACY, uploadToYouTube } from './youtube.mjs?v=9';

// A session belongs to this exact Blob. Never identify a file by name or size on retry.
export class DirectUpload {
  receipts = new Map();
  pending = null;
  channelId = '';
  playlistId = '';
  #sending = false;

  constructor(blob, metadata) {
    this.blob = blob;
    if (!metadata) {
      if (!blob?.size || !/\.mp4$/i.test(blob.name)) {
        throw new Error('MP4ファイルを選んでください。空のファイルは投稿できません。');
      }
      const stem = blob.name.slice(0, -4).replace(/[<>\r\n]/g, ' ').trim();
      metadata = { title: [...stem].slice(0, 100).join('') || '試合動画', description: '' };
    }
    this.fields = { ...metadata, privacy: DEFAULT_YOUTUBE_PRIVACY, madeForKids: false };
  }

  async send({ clientId, channel, request, playlist, signal, onProgress }) {
    if (this.#sending || this.receipts.has(channel.id)) throw new Error('このチャンネルへの投稿は開始済みです。');
    const session = this.pending;
    if (session && (session.channelId !== channel.id || session.clientId !== clientId)) {
      throw new Error('中断した投稿と同じチャンネルで再認証してください。');
    }
    const fields = session?.request ?? Object.freeze({ ...request });
    const destination = session ? session.playlist : playlist && Object.freeze({ id: playlist.id, title: playlist.title });
    this.#sending = true;
    try {
      const uploaded = await uploadToYouTube({
        ...fields, blob: this.blob, accessToken: channel.accessToken, signal, onProgress,
        sessionUrl: session?.url,
        onSession: (url) => {
          this.pending = Object.freeze({
            url, clientId, channelId: channel.id, channelTitle: channel.title, request: fields, playlist: destination,
          });
        },
      });
      const receipt = {
        ...uploaded, clientId, channelId: channel.id, channelTitle: channel.title,
        playlist: destination, playlistAdded: false,
      };
      this.receipts.set(channel.id, receipt);
      this.pending = null;
      return receipt;
    } finally {
      this.#sending = false;
    }
  }
}

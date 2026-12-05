const PAGE_SIZE = 4 * 1024 * 1024;

// Both muxers seek back to fill in MP4 headers. Keep finished pages as immutable
// Blobs, so only the pages being read or edited need a JavaScript byte buffer.
export class Mp4OutputFile {
  #size = 0;
  #pages = new Map();
  #activeIndex = -1;
  #active;
  #reader;
  #readBlob;
  #readBytes;

  get size() { return this.#size; }

  #flush() {
    if (!this.#active) return;
    const length = Math.min(PAGE_SIZE, this.#size - this.#activeIndex * PAGE_SIZE);
    this.#pages.set(this.#activeIndex, new Blob([this.#active.subarray(0, length)]));
    this.#active = undefined;
    this.#activeIndex = -1;
  }

  #load(blob) {
    if (blob !== this.#readBlob) {
      this.#reader ??= new FileReaderSync();
      this.#readBytes = new Uint8Array(this.#reader.readAsArrayBuffer(blob));
      this.#readBlob = blob;
    }
    return this.#readBytes;
  }

  write(position, data) {
    let offset = 0;
    while (offset < data.byteLength) {
      const index = Math.floor(position / PAGE_SIZE);
      const within = position % PAGE_SIZE;
      const count = Math.min(PAGE_SIZE - within, data.byteLength - offset);
      if (this.#activeIndex !== index) {
        this.#flush();
        this.#activeIndex = index;
        this.#active = new Uint8Array(PAGE_SIZE);
        const previous = this.#pages.get(index);
        if (previous && count !== PAGE_SIZE) this.#active.set(this.#load(previous));
      }
      this.#active.set(data.subarray(offset, offset + count), within);
      offset += count;
      position += count;
      this.#size = Math.max(this.#size, position);
    }
    return offset;
  }

  read(position, target) {
    const length = Math.min(target.byteLength, Math.max(0, this.#size - position));
    let offset = 0;
    while (offset < length) {
      const index = Math.floor(position / PAGE_SIZE);
      const within = position % PAGE_SIZE;
      const count = Math.min(PAGE_SIZE - within, length - offset);
      const page = this.#pages.get(index);
      const bytes = index === this.#activeIndex ? this.#active : page && this.#load(page);
      if (!bytes || within + count > bytes.length) target.fill(0, offset, offset + count);
      if (bytes) target.set(bytes.subarray(within, within + count), offset);
      offset += count;
      position += count;
    }
    return length;
  }

  truncate(size) {
    if (size === this.#size) return;
    this.#flush();
    if (size < this.#size) {
      const end = Math.ceil(size / PAGE_SIZE);
      for (const index of this.#pages.keys()) {
        if (index >= end) this.#pages.delete(index);
      }
      const last = this.#pages.get(end - 1);
      if (last && size % PAGE_SIZE) this.#pages.set(end - 1, last.slice(0, size % PAGE_SIZE));
    }
    this.#size = size;
  }

  toBlob() {
    this.#flush();
    const parts = [];
    let zeroPage;
    for (let start = 0; start < this.#size; start += PAGE_SIZE) {
      const length = Math.min(PAGE_SIZE, this.#size - start);
      const page = this.#pages.get(start / PAGE_SIZE);
      if (page) parts.push(page);
      if (!page || page.size < length) {
        zeroPage ??= new Blob([new Uint8Array(PAGE_SIZE)]);
        parts.push(zeroPage.slice(0, length - (page?.size ?? 0)));
      }
    }
    return new Blob(parts, { type: 'video/mp4' });
  }
}

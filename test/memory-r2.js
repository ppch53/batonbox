import { createHash } from "node:crypto";

// An in-memory contract double, NOT the Cloudflare Workers runtime.
export class MemoryR2 {
  objects = new Map();
  uploads = new Map();
  async bytes(value) {
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof Uint8Array) return value.slice();
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  describe(key, value) {
    return { key, etag: value.etag, httpEtag: '"' + value.etag + '"', size: value.bytes.byteLength,
      customMetadata: structuredClone(value.options.customMetadata || {}), uploaded: new Date(),
      httpMetadata: structuredClone(value.options.httpMetadata || {}) };
  }
  async put(key, data, options = {}) {
    const bytes = await this.bytes(data);
    const old = this.objects.get(key);
    if (options.onlyIf?.etagMatches && old?.etag !== options.onlyIf.etagMatches) return null;
    if (options.onlyIf?.etagDoesNotMatch === "*" && old) return null;
    const value = { bytes, etag: createHash("md5").update(bytes).digest("hex"), options: structuredClone(options) };
    this.objects.set(key, value);
    return this.describe(key, value);
  }
  async get(key, options = {}) {
    const value = this.objects.get(key);
    if (!value) return null;
    let bytes = value.bytes.slice();
    if (options.range) bytes = bytes.slice(options.range.offset, options.range.offset + options.range.length);
    return { ...this.describe(key, value), body: new Blob([bytes]).stream(),
      json: async () => JSON.parse(new TextDecoder().decode(bytes)), text: async () => new TextDecoder().decode(bytes) };
  }
  async head(key) {
    const value = this.objects.get(key);
    return value ? this.describe(key, value) : null;
  }
  async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key); }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    const after = cursor ? Buffer.from(cursor, "base64url").toString() : "";
    const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix) && key > after).sort();
    const selected = keys.slice(0, limit);
    return { objects: selected.map(key => this.describe(key, this.objects.get(key))), truncated: keys.length > limit,
      cursor: keys.length > limit ? Buffer.from(selected.at(-1)).toString("base64url") : undefined };
  }
  async createMultipartUpload(key, options) {
    const uploadId = crypto.randomUUID();
    this.uploads.set(uploadId, { key, options, parts: new Map() });
    return this.resumeMultipartUpload(key, uploadId);
  }
  resumeMultipartUpload(key, uploadId) {
    const self = this;
    function lookup() {
      const item = self.uploads.get(uploadId);
      if (!item || item.key !== key) throw Error("NoSuchUpload");
      return item;
    }
    return { uploadId, key,
      async uploadPart(partNumber, body) {
        const data = await self.bytes(body);
        const etag = createHash("md5").update(data).digest("hex");
        lookup().parts.set(partNumber, { data, etag });
        return { partNumber, etag };
      },
      async complete(parts) {
        const item = lookup();
        const buffers = parts.map(part => {
          const stored = item.parts.get(part.partNumber);
          if (!stored || stored.etag !== part.etag) throw Error("InvalidPart");
          return stored.data;
        });
        const value = await self.put(key, Buffer.concat(buffers), item.options);
        self.uploads.delete(uploadId);
        return value;
      },
      async abort() { lookup(); self.uploads.delete(uploadId); },
    };
  }
}

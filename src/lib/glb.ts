/* Minimal GLB container reader/writer. Used to re-attach the VRM extension
 * block after glTF-Transform writes the optimized binary, because
 * glTF-Transform does not know the VRM extensions and drops them. */

export interface GlbContainer {
  json: Record<string, unknown> & {
    images?: Array<{ bufferView?: number; mimeType?: string; uri?: string }>;
    bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }>;
    textures?: Array<{ source?: number; sampler?: number; extensions?: Record<string, unknown> }>;
    buffers?: Array<{ byteLength: number; uri?: string }>;
    extensionsUsed?: string[];
    extensionsRequired?: string[];
    materials?: Array<{ name?: string; extensions?: Record<string, unknown> }>;
    nodes?: Array<{ name?: string; children?: number[] }>;
  };
  bin: Uint8Array;
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

export function isGlb(input: ArrayBuffer | Uint8Array): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return readU32(view, 0) === GLB_MAGIC;
}

export function parseGlb(input: ArrayBuffer | Uint8Array): GlbContainer {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) throw new Error('File is too small to be a GLB file.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readU32(view, 0) !== GLB_MAGIC) throw new Error('File does not start with the GLB signature.');
  const version = readU32(view, 4);
  if (version !== 2) throw new Error(`Unsupported GLB version ${version}. Only glTF 2.0 is supported.`);
  const totalLength = readU32(view, 8);
  const end = Math.min(totalLength, bytes.byteLength);

  let offset = 12;
  let json: GlbContainer['json'] | null = null;
  let bin = new Uint8Array(0);
  while (offset + 8 <= end) {
    const chunkLength = readU32(view, offset);
    const chunkType = readU32(view, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd > end) throw new Error('GLB file is truncated (chunk extends past the end of the file).');
    if (chunkType === CHUNK_JSON && !json) {
      const text = new TextDecoder('utf-8').decode(bytes.subarray(dataStart, dataEnd));
      json = JSON.parse(text) as GlbContainer['json'];
    } else if (chunkType === CHUNK_BIN && bin.byteLength === 0) {
      bin = bytes.slice(dataStart, dataEnd);
    }
    offset = dataEnd + ((4 - (chunkLength % 4)) % 4);
  }

  if (!json) throw new Error('GLB file has no JSON chunk.');
  if (!json.asset) throw new Error('GLB JSON has no "asset" block. The file is not valid glTF.');
  return { json, bin };
}

export function buildGlb(json: Record<string, unknown>, bin: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const jsonBytes = encoder.encode(JSON.stringify(json));
  const jsonPadded = new Uint8Array(Math.ceil((jsonBytes.byteLength + 1) / 4) * 4);
  jsonPadded.fill(0x20);
  jsonPadded.set(jsonBytes);

  const binPadded = new Uint8Array(Math.ceil(bin.byteLength / 4) * 4);
  binPadded.set(bin);

  const hasBin = binPadded.byteLength > 0;
  const total = 12 + 8 + jsonPadded.byteLength + (hasBin ? 8 + binPadded.byteLength : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);

  let offset = 12;
  view.setUint32(offset, jsonPadded.byteLength, true);
  view.setUint32(offset + 4, CHUNK_JSON, true);
  out.set(jsonPadded, offset + 8);
  offset += 8 + jsonPadded.byteLength;

  if (hasBin) {
    view.setUint32(offset, binPadded.byteLength, true);
    view.setUint32(offset + 4, CHUNK_BIN, true);
    out.set(binPadded, offset + 8);
  }
  return out;
}

export function textureImageIndex(textureDef: { source?: number; extensions?: Record<string, unknown> }): number | undefined {
  const webp = textureDef.extensions?.EXT_texture_webp as { source?: number } | undefined;
  return webp?.source ?? textureDef.source;
}

export function getImageBytes(container: GlbContainer, imageIndex: number): Uint8Array | null {
  const image = container.json.images?.[imageIndex];
  if (!image || image.bufferView === undefined) return null;
  const bufferView = container.json.bufferViews?.[image.bufferView];
  if (!bufferView) return null;
  const start = bufferView.byteOffset ?? 0;
  return container.bin.subarray(start, start + bufferView.byteLength);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Appends a texture definition that points at an existing image. */
export function appendTextureDef(
  container: GlbContainer,
  imageIndex: number,
  mimeType: string,
): { container: GlbContainer; textureIndex: number } {
  const json = container.json;
  json.textures = json.textures ?? [];
  const textureDef: NonNullable<GlbContainer['json']['textures']>[number] = {};
  if (mimeType === 'image/webp') {
    // glTF-Transform omits `source` for required EXT_texture_webp textures.
    textureDef.extensions = { EXT_texture_webp: { source: imageIndex } };
  } else {
    textureDef.source = imageIndex;
  }
  const textureIndex = json.textures.length;
  json.textures.push(textureDef);
  return { container, textureIndex };
}

/** Appends an image and a texture definition to a written GLB. */
export function appendImageTexture(
  container: GlbContainer,
  imageBytes: Uint8Array,
  mimeType: string,
): { container: GlbContainer; textureIndex: number } {
  const json = container.json;
  json.images = json.images ?? [];
  json.bufferViews = json.bufferViews ?? [];
  json.buffers = json.buffers ?? [{ byteLength: 0 }];

  const paddedOffset = Math.ceil(container.bin.byteLength / 4) * 4;
  const nextBin = new Uint8Array(paddedOffset + imageBytes.byteLength);
  nextBin.set(container.bin);
  nextBin.set(imageBytes, paddedOffset);

  const bufferViewIndex = json.bufferViews.length;
  json.bufferViews.push({
    buffer: 0,
    byteOffset: paddedOffset,
    byteLength: imageBytes.byteLength,
  });
  const imageIndex = json.images.length;
  json.images.push({ bufferView: bufferViewIndex, mimeType });
  json.buffers[0].byteLength = nextBin.byteLength;

  const appended = appendTextureDef({ json, bin: nextBin }, imageIndex, mimeType);
  return appended;
}

/* Streaming GLB texture optimizer worker.
 *
 * Memory strategy:
 *  - The File/Blob is never read into one ArrayBuffer.
 *  - Only the JSON chunk and individual texture bytes are read.
 *  - Untouched geometry is kept as Blob slices and copied into the output Blob
 *    by the browser, without entering the JS heap.
 *  - The rebuilt GLB is returned as a Blob, not a typed array.
 *
 * Only image bufferViews are rewritten. Every other bufferView byte, every
 * accessor, UV set, material, skin, animation and extension is preserved. */

import {
  mimeFromMagic,
  sniffImage,
  type EstimateResult,
  type ImageResult,
  type ProcessResult,
  type TextureSettings,
  type WorkerAnalysis,
  type WorkerImageInfo,
  type WorkerProgress,
} from '../lib/glbTextures';
import { readGlbJson, GlbStreamError, type GlbJsonInfo } from '../lib/glbStream';

interface Scope {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent) => void) | null;
}
const scope = self as unknown as Scope;

type Json = Record<string, unknown>;
interface BufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength?: number;
  byteStride?: number;
  extensions?: Record<string, { byteOffset?: number; byteLength?: number; [key: string]: unknown }>;
}
interface GlbImage {
  name?: string;
  bufferView?: number;
  mimeType?: string;
  uri?: string;
}

interface State {
  file: File;
  info: GlbJsonInfo;
  json: GlbJsonInfo['json'];
  bufferViews: BufferView[];
  images: GlbImage[];
  analysis: WorkerAnalysis;
  protectedImages: Set<number>;
  cache: Map<string, Encoded>;
}

interface Encoded {
  bytes: Uint8Array;
  mimeType: string;
  width: number | null;
  height: number | null;
  changed: boolean;
  note: string | null;
}

interface Planned {
  index: number;
  encoded: Encoded | null;
  outputBytes: number;
  outputWidth: number | null;
  outputHeight: number | null;
  outputMime: string;
  changed: boolean;
  note: string | null;
}

let state: State | null = null;
let queue: Promise<void> = Promise.resolve();
const cancelled = new Set<string>();

const CANCELLED = 'CANCELLED';

function send(message: unknown) {
  scope.postMessage(message);
}

function progress(requestId: string, event: WorkerProgress) {
  send({ type: 'progress', requestId, ...event });
}

function isMemoryError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /out of memory|allocation failed|array buffer allocation|cannot allocate|invalid image size|too large/i.test(text);
}

function checkCancelled(requestId: string) {
  if (cancelled.has(requestId)) throw new Error(CANCELLED);
}

function fail(requestId: string, error: unknown) {
  if (error instanceof Error && error.message === CANCELLED) {
    send({ type: 'cancelled', requestId });
    return;
  }
  const message =
    error instanceof GlbStreamError
      ? error.message
      : error instanceof Error
        ? error.message
        : String(error);
  send({
    type: 'error',
    requestId,
    kind: isMemoryError(error) ? 'memory' : 'file',
    message,
  });
}

async function readViewBytes(bv: BufferView): Promise<Uint8Array> {
  if (!state) throw new Error('No GLB is loaded.');
  const start = state.info.binStart + (bv.byteOffset ?? 0);
  return new Uint8Array(await state.file.slice(start, start + (bv.byteLength ?? 0)).arrayBuffer());
}

async function readHeaderBytes(file: File, info: GlbJsonInfo, bv: BufferView): Promise<Uint8Array> {
  const length = Math.min(bv.byteLength ?? 0, 262144);
  const start = info.binStart + (bv.byteOffset ?? 0);
  return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
}

function dataUriBytes(uri: string): Uint8Array | null {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
  if (!match) return null;
  const data = match[3];
  try {
    if (match[2]) {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }
    return new TextEncoder().encode(decodeURIComponent(data));
  } catch {
    return null;
  }
}

interface TextureUsage {
  name: string;
  textureIndices: number[];
}

function collectUsage(json: GlbJsonInfo['json']): Map<number, TextureUsage> {
  const byImage = new Map<number, TextureUsage>();
  const textures = json.textures ?? [];
  const materials = json.materials ?? [];

  const textureNames: string[] = textures.map((_, index) => `Texture ${index + 1}`);
  for (let mi = 0; mi < materials.length; mi++) {
    const material = materials[mi] as Json;
    const materialName =
      typeof material.name === 'string' && material.name.trim() ? material.name.trim() : `Material ${mi + 1}`;
    const visit = (value: unknown, key: string) => {
      if (Array.isArray(value)) {
        value.forEach((child, index) => visit(child, `${key}[${index}]`));
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const object = value as Json;
      if (key.toLowerCase().includes('texture') && typeof object.index === 'number') {
        const textureIndex = object.index;
        if (textureIndex >= 0 && textureIndex < textures.length) {
          const label = `${materialName} · ${key.replace(/Texture$/, '').replace(/([A-Z])/g, ' $1').trim()}`;
          if (!textureNames[textureIndex] || textureNames[textureIndex].startsWith('Texture ')) {
            textureNames[textureIndex] = label;
          }
        }
        return;
      }
      for (const [childKey, child] of Object.entries(object)) visit(child, childKey);
    };
    for (const [key, value] of Object.entries(material)) {
      if (key === 'extensions' || key === 'extras') {
        visit(value, 'extension');
      } else {
        visit(value, key);
      }
    }
  }

  textures.forEach((texture, textureIndex) => {
    const imageIndex =
      texture.extensions?.EXT_texture_webp?.source ??
      texture.extensions?.KHR_texture_basisu?.source ??
      texture.source;
    if (typeof imageIndex !== 'number') return;
    const entry = byImage.get(imageIndex) ?? {
      name: textureNames[textureIndex] || `Texture ${textureIndex + 1}`,
      textureIndices: [],
    };
    if (entry.name.startsWith('Texture ') && textureNames[textureIndex]) entry.name = textureNames[textureIndex];
    entry.textureIndices.push(textureIndex);
    byImage.set(imageIndex, entry);
  });
  return byImage;
}

function countTriangles(json: GlbJsonInfo['json']): { vertexCount: number; triangleCount: number } {
  const accessors = json.accessors ?? [];
  let vertexCount = 0;
  let triangleCount = 0;
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const attributes = primitive.attributes as Record<string, number> | undefined;
      const position = attributes?.POSITION;
      if (typeof position === 'number' && accessors[position]) vertexCount += accessors[position].count ?? 0;
      const indices = primitive.indices;
      const indexCount =
        typeof indices === 'number' ? accessors[indices]?.count ?? 0 : typeof position === 'number' ? accessors[position]?.count ?? 0 : 0;
      triangleCount += Math.floor(indexCount / 3);
    }
  }
  return { vertexCount, triangleCount };
}

async function analyze(requestId: string, file: File) {
  progress(requestId, { phase: 'read', detail: 'Reading GLB header and JSON chunk' });
  const info = await readGlbJson(file, (detail) => progress(requestId, { phase: 'read', detail }));
  const json = info.json;
  const bin = info.binLength;
  const bufferViews: BufferView[] = (json.bufferViews ?? []) as BufferView[];
  const images: GlbImage[] = (json.images ?? []) as GlbImage[];
  const usage = collectUsage(json);

  const protectedImages = new Set<number>();
  for (const texture of json.textures ?? []) {
    const basisu = texture.extensions?.KHR_texture_basisu;
    if (basisu && typeof basisu.source === 'number' && typeof texture.source === 'number') {
      // A PNG/JPEG fallback next to a KTX2 texture cannot become WebP too.
      protectedImages.add(texture.source);
    }
  }

  const imagesPerView = new Map<number, number>();
  for (const image of images) {
    if (image.bufferView === undefined) continue;
    imagesPerView.set(image.bufferView, (imagesPerView.get(image.bufferView) ?? 0) + 1);
  }

  const warnings: string[] = [];
  const fileSize = file.size;
  if (fileSize > 1024 * 1024 * 1024) {
    warnings.push(
      `This file is ${(fileSize / 1024 / 1024 / 1024).toFixed(1)} GB. Keep this tab in the foreground. Geometry streams from disk and is never loaded into one buffer.`,
    );
  }

  const imageInfos: WorkerImageInfo[] = [];
  let imageBytes = 0;
  const total = images.length;
  for (let index = 0; index < images.length; index++) {
    checkCancelled(requestId);
    const image = images[index];
    const view = image.bufferView !== undefined ? bufferViews[image.bufferView] : undefined;
    const bytes = view?.byteLength ?? 0;
    if (view) imageBytes += bytes;
    const headerBytes = view ? await readHeaderBytes(file, info, view) : image.uri ? dataUriBytes(image.uri) : null;
    const mimeType = (image.mimeType || (headerBytes ? mimeFromMagic(headerBytes) : null) || 'application/octet-stream').toLowerCase();
    const dims = headerBytes ? sniffImage(headerBytes, mimeType) : { width: null, height: null };
    const decodableMime =
      mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp' ||
      mimeType === 'image/gif' || mimeType === 'image/bmp';
    let note: string | null = null;
    if (!view && !image.uri) note = 'The image has no data.';
    else if (image.uri && !image.uri.startsWith('data:')) note = 'External image file; it stays unchanged.';
    else if (!decodableMime) {
      note =
        mimeType === 'image/ktx2'
          ? 'KTX2 textures need a transcoder; this tool keeps them unchanged.'
          : `The browser cannot decode ${mimeType}; this texture stays unchanged.`;
    }
    const sharedView = image.bufferView !== undefined && (imagesPerView.get(image.bufferView) ?? 0) > 1;
    if (sharedView) note = 'This image shares a buffer view; it stays unchanged to protect the other image.';
    if (protectedImages.has(index)) note = 'Used as a KTX2 fallback; it stays unchanged.';

    const used = usage.get(index);
    imageInfos.push({
      index,
      name: image.name || used?.name || `Image ${index + 1}`,
      mimeType,
      bytes,
      width: dims.width,
      height: dims.height,
      decodable: decodableMime && !sharedView && !protectedImages.has(index) && !note?.includes('External'),
      note,
      textureIndices: used?.textureIndices ?? [],
      sharedView,
    });
    progress(requestId, {
      phase: 'analyze',
      detail: `Reading texture headers ${index + 1}/${total}`,
      value: index + 1,
      total,
    });
  }

  const counts = countTriangles(json);
  const extensions = Array.isArray(json.extensionsUsed)
    ? json.extensionsUsed.filter((name): name is string => typeof name === 'string')
    : [];
  if (extensions.includes('EXT_meshopt_compression')) {
    warnings.push('EXT_meshopt_compression detected. Compressed buffer views are moved without being decoded.');
  }
  if (extensions.includes('KHR_draco_mesh_compression')) {
    warnings.push('Draco-compressed geometry detected. The compressed data is preserved byte-for-byte.');
  }
  if (imageInfos.some((image) => image.textureIndices.length === 0 && image.bytes > 0)) {
    warnings.push('Some embedded images are not used by any material texture. They are still preserved.');
  }

  const analysis: WorkerAnalysis = {
    fileSize,
    jsonBytes: info.jsonStart >= 0 ? file.size - bin : 0,
    binBytes: bin,
    imageBytes,
    geometryBytes: Math.max(0, bin - imageBytes),
    images: imageInfos,
    meshCount: json.meshes?.length ?? 0,
    nodeCount: json.nodes?.length ?? 0,
    materialCount: json.materials?.length ?? 0,
    animationCount: json.animations?.length ?? 0,
    skinCount: json.skins?.length ?? 0,
    textureCount: json.textures?.length ?? 0,
    vertexCount: counts.vertexCount,
    triangleCount: counts.triangleCount,
    extensions,
    generator: json.asset?.generator ?? null,
    warnings,
  };

  state = {
    file,
    info,
    json,
    bufferViews,
    images,
    analysis,
    protectedImages,
    cache: new Map(),
  };

  progress(requestId, { phase: 'analyze', detail: 'Analysis complete' });
  send({ type: 'analyzed', requestId, analysis });
}

function targetFor(settings: TextureSettings, imageIndex: number): number {
  if (settings.preserveOriginal) return 0;
  const override = settings.perTexture[imageIndex];
  if (typeof override === 'number') {
    return override === -1 ? settings.customSize : override;
  }
  return settings.maxSize === -1 ? settings.customSize : settings.maxSize;
}

async function encodeImage(
  requestId: string,
  image: GlbImage,
  imageInfo: WorkerImageInfo,
  settings: TextureSettings,
): Promise<Encoded | null> {
  if (!state) return null;
  // Images stored in a data URI cannot be replaced in place by this pipeline.
  if (image.bufferView === undefined) return null;
  const target = targetFor(settings, imageInfo.index);
  const format = settings.preserveOriginal ? 'keep' : settings.format;
  const quality = settings.quality;

  const originalMime = imageInfo.mimeType;
  const width = imageInfo.width;
  const height = imageInfo.height;
  const maxDimension = width && height ? Math.max(width, height) : null;
  const needsResize = target > 0 && maxDimension !== null && maxDimension > target;
  const needsFormat = format === 'webp' && originalMime !== 'image/webp';
  if (!needsResize && !needsFormat) return null;
  if (!imageInfo.decodable) return null;
  if (width === null || height === null) return null;

  const key = `${imageInfo.index}|${target}|${format}|${quality.toFixed(3)}|${originalMime}`;
  const cached = state.cache.get(key);
  if (cached) return cached;

  checkCancelled(requestId);
  const srcView = image.bufferView !== undefined ? state.bufferViews[image.bufferView] : undefined;
  let source: Uint8Array | null = null;
  if (srcView) source = await readViewBytes(srcView);
  else if (image.uri?.startsWith('data:')) source = dataUriBytes(image.uri);
  if (!source) return null;

  const scale = needsResize && maxDimension ? Math.min(1, target / maxDimension) : 1;
  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([source as BlobPart], { type: originalMime }));
  } catch (error) {
    const reason = isMemoryError(error)
      ? 'Not resized: this device ran out of memory while decoding it.'
      : 'Not resized: the browser could not decode this image.';
    const kept: Encoded = {
      bytes: source,
      mimeType: originalMime,
      width,
      height,
      changed: false,
      note: reason,
    };
    state.cache.set(key, kept);
    return kept;
  }

  try {
    if (typeof OffscreenCanvas === 'undefined') {
      const kept: Encoded = {
        bytes: source,
        mimeType: originalMime,
        width,
        height,
        changed: false,
        note: 'Not resized: this browser cannot process textures in a worker.',
      };
      state.cache.set(key, kept);
      return kept;
    }
    const canvas = new OffscreenCanvas(outWidth, outHeight);
    const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error('No 2D canvas context is available in this browser.');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, outWidth, outHeight);

    let outputMime = originalMime;
    if (needsFormat && (originalMime === 'image/png' || originalMime === 'image/jpeg' || originalMime === 'image/gif' || originalMime === 'image/bmp')) {
      outputMime = 'image/webp';
    }
    let blob: Blob;
    try {
      blob = await canvas.convertToBlob({
        type: outputMime,
        quality: outputMime === 'image/png' ? 1 : quality,
      });
    } catch {
      if (outputMime === 'image/webp') {
        outputMime = originalMime === 'image/gif' || originalMime === 'image/bmp' ? 'image/png' : originalMime;
        blob = await canvas.convertToBlob({ type: outputMime, quality: 1 });
      } else {
        throw new Error('The browser could not encode the resized image.');
      }
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error('The browser produced an empty image.');

    // Do not grow a texture when the only change is the format.
    if (!needsResize && bytes.byteLength >= source.byteLength) {
      const kept: Encoded = {
        bytes: source,
        mimeType: originalMime,
        width,
        height,
        changed: false,
        note: 'Kept original: the compressed file was larger.',
      };
      state.cache.set(key, kept);
      return kept;
    }

    const result: Encoded = {
      bytes,
      mimeType: blob.type || outputMime,
      width: outWidth,
      height: outHeight,
      changed: true,
      note: null,
    };
    state.cache.set(key, result);
    return result;
  } finally {
    bitmap.close();
  }
}

async function planImages(requestId: string, settings: TextureSettings): Promise<Map<number, Planned>> {
  if (!state) throw new Error('No GLB is loaded.');
  const planned = new Map<number, Planned>();
  const total = state.images.length;
  const current = state;

  if (settings.preserveOriginal) {
    for (const imageInfo of current.analysis.images) {
      planned.set(imageInfo.index, {
        index: imageInfo.index,
        encoded: null,
        outputBytes: imageInfo.bytes,
        outputWidth: imageInfo.width,
        outputHeight: imageInfo.height,
        outputMime: imageInfo.mimeType,
        changed: false,
        note: null,
      });
    }
    return planned;
  }

  for (const imageInfo of current.analysis.images) {
    checkCancelled(requestId);
    let encoded: Encoded | null = null;
    try {
      encoded = await encodeImage(requestId, current.images[imageInfo.index], imageInfo, settings);
    } catch (error) {
      if (error instanceof Error && error.message === CANCELLED) throw error;
      const reason = isMemoryError(error)
        ? 'Not resized: this device ran out of memory while encoding it.'
        : `Not resized: ${error instanceof Error ? error.message : String(error)}`;
      encoded = {
        bytes: new Uint8Array(0),
        mimeType: imageInfo.mimeType,
        width: imageInfo.width,
        height: imageInfo.height,
        changed: false,
        note: reason,
      };
    }
    const result = encoded;
    planned.set(imageInfo.index, {
      index: imageInfo.index,
      encoded: result,
      outputBytes: result && result.bytes.byteLength > 0 ? result.bytes.byteLength : imageInfo.bytes,
      outputWidth: result && result.changed ? result.width : imageInfo.width,
      outputHeight: result && result.changed ? result.height : imageInfo.height,
      outputMime: result?.mimeType ?? imageInfo.mimeType,
      changed: Boolean(result?.changed),
      note: result?.note ?? null,
    });
    progress(requestId, {
      phase: 'textures',
      detail: `Encoding texture ${imageInfo.index + 1}/${total} (${imageInfo.name})`,
      value: imageInfo.index + 1,
      total,
    });
  }
  return planned;
}

interface Layout {
  json: Json;
  parts: BlobPart[];
  binLength: number;
  jsonLength: number;
  totalSize: number;
  outputImageBytes: number;
  imageResults: ImageResult[];
  warnings: string[];
}

function assemble(requestId: string, planned: Map<number, Planned>): Layout {
  if (!state) throw new Error('No GLB is loaded.');
  progress(requestId, { phase: 'rebuild', detail: 'Rebuilding the GLB container' });
  const current = state;
  const json = JSON.parse(JSON.stringify(current.json)) as GlbJsonInfo['json'];
  const bufferViews = (json.bufferViews ?? []) as BufferView[];
  const images = (json.images ?? []) as GlbImage[];
  const warnings: string[] = [];

  const imagePlanByView = new Map<number, Planned>();
  for (const plan of planned.values()) {
    const image = images[plan.index];
    if (!image || image.bufferView === undefined) continue;
    if (!plan.changed || !plan.encoded) continue;
    if (imagePlanByView.has(image.bufferView)) {
      warnings.push('Two images share one buffer view, so they were kept unchanged.');
      continue;
    }
    imagePlanByView.set(image.bufferView, plan);
  }

  interface Region {
    offset: number;
    length: number;
    viewIndices: number[];
    plan: Planned | null;
  }
  const regions = new Map<string, Region>();
  const viewRegion: Array<{ region: Region; ext: boolean } | null> = new Array(bufferViews.length).fill(null);

  bufferViews.forEach((bv, viewIndex) => {
    const ext = bv.extensions?.EXT_meshopt_compression;
    const useExt = ext && typeof ext.byteOffset === 'number' && typeof ext.byteLength === 'number';
    const offset = useExt ? (ext.byteOffset as number) : bv.byteOffset ?? 0;
    const length = useExt ? (ext.byteLength as number) : bv.byteLength ?? 0;
    if (length <= 0) {
      bv.byteOffset = 0;
      return;
    }
    const key = `${offset}:${length}`;
    const plan = imagePlanByView.get(viewIndex) ?? null;
    let region = regions.get(key);
    if (!region) {
      region = { offset, length, viewIndices: [], plan };
      regions.set(key, region);
    }
    region.viewIndices.push(viewIndex);
    if (plan) region.plan = plan;
    viewRegion[viewIndex] = { region, ext: Boolean(useExt) };
  });

  for (const region of regions.values()) {
    if (region.plan && region.viewIndices.length > 1) {
      // The image shares its exact byte range with another buffer view.
      region.plan.changed = false;
      region.plan.encoded = null;
      region.plan.outputBytes = region.length;
      region.plan.note = 'Kept original: its byte range is shared with another buffer view.';
      warnings.push(region.plan.note);
      region.plan = null;
    }
  }

  const ordered = Array.from(regions.values()).sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  const parts: BlobPart[] = [];

  for (const region of ordered) {
    // Overlapping views are copied separately. That can add a few bytes but it
    // never changes the data any accessor or image points at.
    const pad = (4 - (cursor % 4)) % 4;
    if (pad > 0) {
      parts.push(new Uint8Array(pad));
      cursor += pad;
    }
    const newOffset = cursor;
    let part: BlobPart;
    let length = region.length;
    if (region.plan?.encoded) {
      part = region.plan.encoded.bytes as BlobPart;
      length = region.plan.encoded.bytes.byteLength;
    } else {
      part = current.file.slice(current.info.binStart + region.offset, current.info.binStart + region.offset + region.length);
    }
    parts.push(part);
    cursor += length;
    if (region.plan?.encoded) {
      for (const viewIndex of region.viewIndices) {
        bufferViews[viewIndex].byteLength = length;
      }
    }
    for (const viewIndex of region.viewIndices) {
      const bv = bufferViews[viewIndex];
      bv.byteOffset = newOffset;
      const ext = bv.extensions?.EXT_meshopt_compression;
      if (ext && typeof ext.byteOffset === 'number') ext.byteOffset = newOffset;
    }
  }

  const finalPad = (4 - (cursor % 4)) % 4;
  if (finalPad > 0) {
    parts.push(new Uint8Array(finalPad));
    cursor += finalPad;
  }
  const binLength = cursor;

  // Update image mime types and WebP texture extensions.
  let needsWebpExtension = false;
  for (const plan of planned.values()) {
    if (!plan.changed || !plan.encoded) continue;
    const image = images[plan.index];
    if (!image) continue;
    image.mimeType = plan.encoded.mimeType;
    if (plan.encoded.mimeType === 'image/webp') needsWebpExtension = true;
  }

  const converted = new Set<number>();
  for (const plan of planned.values()) {
    if (plan.changed && plan.encoded?.mimeType === 'image/webp') converted.add(plan.index);
  }
  for (const texture of json.textures ?? []) {
    const basisu = texture.extensions?.KHR_texture_basisu;
    if (basisu) continue;
    const webp = texture.extensions?.EXT_texture_webp;
    const currentExt = webp && typeof webp.source === 'number' ? webp.source : undefined;
    const source = texture.source;
    if (typeof source === 'number' && converted.has(source)) {
      if (currentExt !== undefined) {
        // A fallback exists; the fallback image can no longer be WebP.
        delete texture.source;
      } else {
        texture.extensions = texture.extensions ?? {};
        texture.extensions.EXT_texture_webp = { source };
        delete texture.source;
        needsWebpExtension = true;
      }
    }
    if (currentExt !== undefined) needsWebpExtension = true;
  }

  if (needsWebpExtension) {
    const used = new Set<string>(
      Array.isArray(json.extensionsUsed)
        ? json.extensionsUsed.filter((name): name is string => typeof name === 'string')
        : [],
    );
    used.add('EXT_texture_webp');
    json.extensionsUsed = Array.from(used);
    const required = new Set<string>(
      Array.isArray(json.extensionsRequired)
        ? json.extensionsRequired.filter((name): name is string => typeof name === 'string')
        : [],
    );
    required.add('EXT_texture_webp');
    json.extensionsRequired = Array.from(required);
  }

  if (json.buffers?.[0]) json.buffers[0].byteLength = binLength;

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = new Uint8Array(Math.ceil((jsonBytes.byteLength + 1) / 4) * 4);
  jsonPadded.fill(0x20);
  jsonPadded.set(jsonBytes);

  const header = new Uint8Array(20);
  const headerView = new DataView(header.buffer);
  const totalSize = 12 + 8 + jsonPadded.byteLength + 8 + binLength;
  headerView.setUint32(0, 0x46546c67, true);
  headerView.setUint32(4, 2, true);
  headerView.setUint32(8, totalSize, true);
  headerView.setUint32(12, jsonPadded.byteLength, true);
  headerView.setUint32(16, 0x4e4f534a, true);

  const binHeader = new Uint8Array(8);
  const binHeaderView = new DataView(binHeader.buffer);
  binHeaderView.setUint32(0, binLength, true);
  binHeaderView.setUint32(4, 0x004e4942, true);

  const outputParts: BlobPart[] = [header, jsonPadded, binHeader, ...parts];

  let outputImageBytes = 0;
  const imageResults: ImageResult[] = [];
  for (const imageInfo of current.analysis.images) {
    const plan = planned.get(imageInfo.index);
    if (!plan) continue;
    outputImageBytes += plan.outputBytes;
    imageResults.push({
      index: imageInfo.index,
      outputBytes: plan.outputBytes,
      outputWidth: plan.outputWidth,
      outputHeight: plan.outputHeight,
      outputMime: plan.outputMime,
      changed: plan.changed,
      note: plan.note,
    });
    if (plan.note) warnings.push(`${imageInfo.name}: ${plan.note}`);
  }

  return {
    json,
    parts: outputParts,
    binLength,
    jsonLength: jsonPadded.byteLength,
    totalSize,
    outputImageBytes,
    imageResults,
    warnings,
  };
}

async function estimate(requestId: string, settings: TextureSettings) {
  if (!state) throw new Error('No GLB is loaded.');
  const originalSize = state.info.fileSize;
  if (settings.preserveOriginal) {
    const images = state.analysis.images.map<ImageResult>((image) => ({
      index: image.index,
      outputBytes: image.bytes,
      outputWidth: image.width,
      outputHeight: image.height,
      outputMime: image.mimeType,
      changed: false,
      note: null,
    }));
    send({
      type: 'estimated',
      requestId,
      result: {
        originalSize,
        outputSize: originalSize,
        imageBytes: state.analysis.imageBytes,
        outputImageBytes: state.analysis.imageBytes,
        images,
        warnings: [],
      } satisfies EstimateResult,
    });
    return;
  }
  const planned = await planImages(requestId, settings);
  const layout = assemble(requestId, planned);
  progress(requestId, { phase: 'textures', detail: 'Estimate ready' });
  send({
    type: 'estimated',
    requestId,
    result: {
      originalSize,
      outputSize: layout.totalSize,
      imageBytes: state.analysis.imageBytes,
      outputImageBytes: layout.outputImageBytes,
      images: layout.imageResults,
      warnings: layout.warnings,
    } satisfies EstimateResult,
  });
}

async function process(requestId: string, settings: TextureSettings) {
  if (!state) throw new Error('No GLB is loaded.');
  const originalSize = state.info.fileSize;
  if (settings.preserveOriginal) {
    progress(requestId, { phase: 'done', detail: 'Original textures preserved' });
    send({
      type: 'processed',
      requestId,
      result: {
        originalSize,
        outputSize: originalSize,
        imageBytes: state.analysis.imageBytes,
        outputImageBytes: state.analysis.imageBytes,
        images: state.analysis.images.map<ImageResult>((image) => ({
          index: image.index,
          outputBytes: image.bytes,
          outputWidth: image.width,
          outputHeight: image.height,
          outputMime: image.mimeType,
          changed: false,
          note: null,
        })),
        warnings: [],
        blob: state.file,
      } satisfies ProcessResult,
    });
    return;
  }
  const planned = await planImages(requestId, settings);
  const layout = assemble(requestId, planned);
  const blob = new Blob(layout.parts, { type: 'model/gltf-binary' });
  if (blob.size !== layout.totalSize) {
    throw new Error(`The rebuilt GLB size is inconsistent (${blob.size} instead of ${layout.totalSize}).`);
  }
  progress(requestId, {
    phase: 'done',
    detail: `Wrote ${(layout.totalSize / 1024 / 1024).toFixed(1)} MB`,
  });
  send({
    type: 'processed',
    requestId,
    result: {
      originalSize,
      outputSize: layout.totalSize,
      imageBytes: state.analysis.imageBytes,
      outputImageBytes: layout.outputImageBytes,
      images: layout.imageResults,
      warnings: layout.warnings,
      blob,
    } satisfies ProcessResult,
  });
}

scope.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | { type: 'analyze'; requestId: string; file: File }
    | { type: 'estimate'; requestId: string; settings: TextureSettings }
    | { type: 'process'; requestId: string; settings: TextureSettings }
    | { type: 'cancel'; requestId: string }
    | { type: 'reset' };

  if (message.type === 'cancel') {
    cancelled.add(message.requestId);
    return;
  }
  if (message.type === 'reset') {
    state = null;
    cancelled.clear();
    return;
  }
  if (message.type === 'analyze') {
    state = null;
    cancelled.clear();
    queue = queue.then(() => analyze(message.requestId, message.file)).catch((error) => fail(message.requestId, error));
  } else if (message.type === 'estimate') {
    queue = queue.then(() => estimate(message.requestId, message.settings)).catch((error) => fail(message.requestId, error));
  } else if (message.type === 'process') {
    queue = queue.then(() => process(message.requestId, message.settings)).catch((error) => fail(message.requestId, error));
  }
};

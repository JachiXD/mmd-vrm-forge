/* Shared types and settings for the streaming GLB texture optimizer.
 * This module is imported by both the page and the Web Worker, so it must
 * stay free of DOM and React code. */

export type TextureFormat = 'keep' | 'webp';

export interface TextureSettings {
  /** Keep every texture byte-for-byte. Nothing is decoded or re-encoded. */
  preserveOriginal: boolean;
  /** Max width/height for every texture. 0 means original resolution. */
  maxSize: number;
  /** Value used by the "Custom" option. */
  customSize: number;
  format: TextureFormat;
  /** 0.1 – 1.0, used by lossy WebP encoding. */
  quality: number;
  /** Per-image override. Image index -> max size (0 = original). */
  perTexture: Record<number, number>;
}

export type PresetName = 'original' | 'high' | 'balanced' | 'maximum' | 'custom';

export const PRESET_LABELS: Record<PresetName, string> = {
  original: 'Original',
  high: 'High Quality',
  balanced: 'Balanced',
  maximum: 'Maximum Compression',
  custom: 'Custom',
};

export const TEXTURE_PRESETS: Record<Exclude<PresetName, 'custom'>, TextureSettings> = {
  original: {
    preserveOriginal: true,
    maxSize: 0,
    customSize: 2048,
    format: 'keep',
    quality: 0.9,
    perTexture: {},
  },
  high: {
    preserveOriginal: false,
    maxSize: 4096,
    customSize: 2048,
    format: 'keep',
    quality: 0.92,
    perTexture: {},
  },
  balanced: {
    preserveOriginal: false,
    maxSize: 2048,
    customSize: 2048,
    format: 'webp',
    quality: 0.85,
    perTexture: {},
  },
  maximum: {
    preserveOriginal: false,
    maxSize: 1024,
    customSize: 1024,
    format: 'webp',
    quality: 0.72,
    perTexture: {},
  },
};

export interface WorkerImageInfo {
  index: number;
  name: string;
  mimeType: string;
  bytes: number;
  width: number | null;
  height: number | null;
  decodable: boolean;
  note: string | null;
  textureIndices: number[];
  sharedView: boolean;
}

export interface WorkerAnalysis {
  fileSize: number;
  jsonBytes: number;
  binBytes: number;
  imageBytes: number;
  geometryBytes: number;
  images: WorkerImageInfo[];
  meshCount: number;
  nodeCount: number;
  materialCount: number;
  animationCount: number;
  skinCount: number;
  textureCount: number;
  vertexCount: number;
  triangleCount: number;
  extensions: string[];
  generator: string | null;
  warnings: string[];
}

export interface ImageResult {
  index: number;
  outputBytes: number;
  outputWidth: number | null;
  outputHeight: number | null;
  outputMime: string;
  changed: boolean;
  note: string | null;
}

export interface EstimateResult {
  originalSize: number;
  outputSize: number;
  imageBytes: number;
  outputImageBytes: number;
  images: ImageResult[];
  warnings: string[];
}

export interface ProcessResult extends EstimateResult {
  blob: Blob;
}

export type OptimizePhase = 'read' | 'analyze' | 'textures' | 'rebuild' | 'done';

export interface WorkerProgress {
  phase: OptimizePhase;
  detail: string;
  value?: number;
  total?: number;
}

export function mimeLabel(mimeType: string): string {
  switch (mimeType) {
    case 'image/png':
      return 'PNG';
    case 'image/jpeg':
      return 'JPEG';
    case 'image/webp':
      return 'WebP';
    case 'image/ktx2':
      return 'KTX2';
    case 'image/avif':
      return 'AVIF';
    case 'image/gif':
      return 'GIF';
    case 'image/bmp':
      return 'BMP';
    default:
      return mimeType.replace(/^image\//, '').toUpperCase() || 'Unknown';
  }
}

export function mimeFromMagic(bytes: Uint8Array): string | null {
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0xab && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x58 &&
    bytes[4] === 0x20 && bytes[5] === 0x32 && bytes[6] === 0x30 && bytes[7] === 0xbb
  ) {
    return 'image/ktx2';
  }
  if (bytes.length >= 12) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (box === 'ftyp') {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
  }
  return null;
}

/** Reads image dimensions from the file header only. No image is decoded. */
export function sniffImage(
  bytes: Uint8Array,
  mimeType: string,
): { width: number | null; height: number | null } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (mimeType === 'image/png' && bytes.length >= 24) {
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    if (mimeType === 'image/gif' && bytes.length >= 10) {
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
    if (mimeType === 'image/bmp' && bytes.length >= 26) {
      return { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
    }
    if (mimeType === 'image/webp' && bytes.length >= 30) {
      const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (chunk === 'VP8 ') {
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      }
      if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
        const b1 = bytes[21];
        const b2 = bytes[22];
        const b3 = bytes[23];
        const b4 = bytes[24];
        return {
          width: 1 + ((b1 | (b2 << 8)) & 0x3fff),
          height: 1 + (((b2 >> 6) | (b3 << 2) | (b4 << 10)) & 0x3fff),
        };
      }
      if (chunk === 'VP8X' && bytes.length >= 34) {
        return {
          width: 1 + (bytes[28] | (bytes[29] << 8) | (bytes[30] << 16)),
          height: 1 + (bytes[31] | (bytes[32] << 8) | (bytes[33] << 16)),
        };
      }
    }
    if (mimeType === 'image/ktx2' && bytes.length >= 28) {
      return { width: view.getUint32(20, true), height: view.getUint32(24, true) };
    }
    if (mimeType === 'image/jpeg') {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = bytes[offset + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = view.getUint16(offset + 2, false);
        if (length < 2) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof) {
          return { width: view.getUint16(offset + 7, false), height: view.getUint16(offset + 5, false) };
        }
        offset += 2 + length;
      }
    }
  } catch {
    return { width: null, height: null };
  }
  return { width: null, height: null };
}

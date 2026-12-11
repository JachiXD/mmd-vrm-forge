/* Browser-side texture processing: decode, resize on a canvas, re-encode.
 * Nothing leaves the page. KTX2 / Basis is intentionally NOT implemented. */

export class TextureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TextureError';
  }
}

export interface TransformedTexture {
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  resized: boolean;
  converted: boolean;
  originalWidth: number;
  originalHeight: number;
}

export function mimeFromFilename(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.avif')) return 'image/avif';
  return 'application/octet-stream';
}

let webpSupport: boolean | null = null;
export function supportsWebP(): boolean {
  if (webpSupport !== null) return webpSupport;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    webpSupport = canvas.toDataURL('image/webp').startsWith('data:image/webp');
  } catch {
    webpSupport = false;
  }
  return webpSupport;
}

async function decode(bytes: Uint8Array, mimeType: string): Promise<ImageBitmap> {
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: mimeType });
  try {
    return await createImageBitmap(blob);
  } catch {
    throw new TextureError('The browser could not decode this image. The file may be corrupt or an unsupported format.');
  }
}

export async function imageDimensions(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ width: number; height: number }> {
  const bitmap = await decode(bytes, mimeType);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

function canvasToBlob(canvas: HTMLCanvasElement | OffscreenCanvas, mimeType: string, quality: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas && canvas.convertToBlob) {
    return canvas.convertToBlob({ type: mimeType, quality });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (blob) => (blob ? resolve(blob) : reject(new TextureError(`The browser could not encode ${mimeType}.`))),
      mimeType,
      quality,
    );
  });
}

export async function transformTexture(
  bytes: Uint8Array,
  mimeType: string,
  options: { maxSize: number; format: 'keep' | 'webp'; quality: number },
): Promise<TransformedTexture> {
  const bitmap = await decode(bytes, mimeType);
  const originalWidth = bitmap.width;
  const originalHeight = bitmap.height;

  let scale = 1;
  if (options.maxSize > 0) {
    scale = Math.min(1, options.maxSize / Math.max(originalWidth, originalHeight));
  }
  const width = Math.max(1, Math.round(originalWidth * scale));
  const height = Math.max(1, Math.round(originalHeight * scale));
  const resized = scale < 1;

  let outputMime = mimeType;
  let converted = false;
  if (options.format === 'webp' && mimeType !== 'image/webp') {
    if (!supportsWebP()) {
      bitmap.close();
      throw new TextureError('This browser cannot encode WebP images. Use "Keep original" instead.');
    }
    outputMime = 'image/webp';
    converted = true;
  }

  if (!resized && !converted) {
    bitmap.close();
    return {
      bytes,
      mimeType,
      width: originalWidth,
      height: originalHeight,
      resized: false,
      converted: false,
      originalWidth,
      originalHeight,
    };
  }

  let canvas: HTMLCanvasElement | OffscreenCanvas;
  if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(width, height);
  } else {
    const element = document.createElement('canvas');
    element.width = width;
    element.height = height;
    canvas = element;
  }
  const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!context) {
    bitmap.close();
    throw new TextureError('The browser could not create a 2D canvas for texture processing.');
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const quality = outputMime === 'image/png' ? 1 : options.quality;
  const blob = await canvasToBlob(canvas, outputMime, quality);
  const out = new Uint8Array(await blob.arrayBuffer());
  if (out.byteLength === 0) throw new TextureError(`The browser produced an empty ${outputMime} image.`);
  return {
    bytes: out,
    mimeType: blob.type || outputMime,
    width,
    height,
    resized,
    converted,
    originalWidth,
    originalHeight,
  };
}

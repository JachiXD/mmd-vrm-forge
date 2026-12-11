/* Streaming GLB header/JSON reader.
 *
 * Only the 12-byte header, the small chunk headers and the JSON chunk are read
 * into memory. The BIN chunk is left inside the File/Blob and accessed with
 * slice() later, so a 500 MB model never becomes one big ArrayBuffer. */

export interface GlbJsonInfo {
  json: Record<string, unknown> & {
    buffers?: Array<{ byteLength?: number; uri?: string }>;
    bufferViews?: Array<{
      buffer?: number;
      byteOffset?: number;
      byteLength?: number;
      byteStride?: number;
      extensions?: Record<string, unknown>;
    }>;
    images?: Array<{ name?: string; bufferView?: number; mimeType?: string; uri?: string }>;
    textures?: Array<{
      source?: number;
      sampler?: number;
      extensions?: Record<string, { source?: number }>;
    }>;
    materials?: Array<Record<string, unknown>>;
    meshes?: Array<{ primitives?: Array<Record<string, unknown>> }>;
    nodes?: unknown[];
    skins?: unknown[];
    animations?: unknown[];
    accessors?: Array<{ count?: number }>;
    extensionsUsed?: string[];
    extensionsRequired?: string[];
    asset?: { generator?: string; version?: string };
  };
  /** Absolute offset of the JSON chunk payload in the Blob. */
  jsonStart: number;
  /** Absolute offset of the BIN chunk payload in the Blob (start of byte 0 of the binary buffer). */
  binStart: number;
  binLength: number;
  /** Declared GLB length. */
  totalLength: number;
  fileSize: number;
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const MAX_JSON_BYTES = 256 * 1024 * 1024;

export class GlbStreamError extends Error {}

export async function readGlbJson(
  blob: Blob,
  onDetail?: (detail: string) => void,
): Promise<GlbJsonInfo> {
  if (blob.size < 12) throw new GlbStreamError('The file is too small to be a GLB file.');

  const headerBytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const header = new DataView(headerBytes.buffer);
  if (header.getUint32(0, true) !== GLB_MAGIC) {
    throw new GlbStreamError('The file does not start with the GLB signature. Choose a .glb file.');
  }
  const version = header.getUint32(4, true);
  if (version !== 2) {
    throw new GlbStreamError(`Unsupported GLB version ${version}. Only glTF 2.0 binary files are supported.`);
  }
  const declared = header.getUint32(8, true);
  if (declared < 20) throw new GlbStreamError('The GLB header is invalid: the declared length is too small.');
  if (declared > blob.size) {
    throw new GlbStreamError(
      `The GLB file is truncated. It declares ${declared} bytes but only ${blob.size} bytes are available.`,
    );
  }

  let json: GlbJsonInfo['json'] | null = null;
  let jsonStart = 0;
  let binStart = 0;
  let binLength = 0;

  let offset = 12;
  while (offset + 8 <= declared) {
    const chunkHeader = new DataView(await blob.slice(offset, offset + 8).arrayBuffer());
    const chunkLength = chunkHeader.getUint32(0, true);
    const chunkType = chunkHeader.getUint32(4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd > declared) {
      throw new GlbStreamError('The GLB file is truncated: a chunk extends past the end of the file.');
    }
    if (chunkType === CHUNK_JSON && !json) {
      if (chunkLength > MAX_JSON_BYTES) {
        throw new GlbStreamError('The GLB JSON chunk is too large to process in a browser tab.');
      }
      onDetail?.('Reading the GLB JSON chunk');
      const bytes = new Uint8Array(await blob.slice(dataStart, dataEnd).arrayBuffer());
      try {
        json = JSON.parse(new TextDecoder('utf-8').decode(bytes)) as GlbJsonInfo['json'];
      } catch {
        throw new GlbStreamError('The GLB JSON chunk is not valid JSON. The file may be corrupt.');
      }
      jsonStart = dataStart;
    } else if (chunkType === CHUNK_BIN && binLength === 0) {
      binStart = dataStart;
      binLength = chunkLength;
    }
    offset = dataEnd + ((4 - (chunkLength % 4)) % 4);
  }

  if (!json) throw new GlbStreamError('The GLB file has no JSON chunk.');
  if (!json.asset) throw new GlbStreamError('The GLB JSON has no "asset" block. The file is not valid glTF.');

  const buffers = json.buffers ?? [];
  if (buffers.length > 1) {
    throw new GlbStreamError(
      'This GLB uses more than one binary buffer. Save it as a single self-contained .glb file and try again.',
    );
  }
  if (buffers.length === 1 && buffers[0].uri) {
    throw new GlbStreamError(
      'This GLB points at an external .bin file. Export it as a self-contained GLB with an embedded binary chunk.',
    );
  }
  if (binLength === 0) {
    throw new GlbStreamError('This GLB has no binary chunk, so there are no embedded textures to optimize.');
  }

  return {
    json,
    jsonStart,
    binStart,
    binLength,
    totalLength: declared,
    fileSize: blob.size,
  };
}

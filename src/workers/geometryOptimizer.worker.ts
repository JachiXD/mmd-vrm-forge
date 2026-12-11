/* Geometry optimizer worker.
 *
 * Uses the glTF-Transform pipeline: read -> cleanup -> simplify -> quantize /
 * compress -> write. The pipeline is structure-aware:
 *  - primitives with morph targets (facial expressions) are never simplified;
 *  - skins, joints, weights and inverse bind matrices are never touched;
 *  - Draco and Meshopt are never applied to the same geometry;
 *  - VRM metadata and MToon settings are written back after the document is
 *    written, because glTF-Transform does not know those extensions.
 *
 * Large files: the File is read once into an ArrayBuffer because the glTF
 * Transform document model needs random access. The texture section of the
 * page keeps its streaming path and is not changed by this worker. Files above
 * the safe limit stop with a clear memory message instead of crashing the tab.
 */

import { Logger, PropertyType, WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import {
  dedup,
  draco,
  meshopt,
  prune,
  quantize,
  reorder,
  simplifyPrimitive,
  weld,
} from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import dracoEncoderSource from 'draco3d/draco_encoder_nodejs.js?raw';
import dracoEncoderWasmUrl from 'draco3d/draco_encoder.wasm?url';
import type { GlbJsonInfo } from '../lib/glbStream';
import { readGlbJson, GlbStreamError } from '../lib/glbStream';
import {
  analyzeGeometryJson,
  simplifyRatio,
  type GeometrySettings,
} from '../lib/glbGeometry';
import { buildGlb, parseGlb, appendImageTexture, bytesEqual, getImageBytes, textureImageIndex } from '../lib/glb';
import {
  extractVrmData,
  hasVrmExtension,
  injectVrmData,
  remapVrmData,
} from '../lib/vrmPreserve';

interface Scope {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent) => void) | null;
}
const scope = self as unknown as Scope;

type Json = Record<string, unknown>;
type StepId = 'read' | 'cleanup' | 'simplify' | 'compress' | 'write' | 'done';

const CANCELLED = 'CANCELLED';
const MAX_FILE_BYTES = 1536 * 1024 * 1024;
const LARGE_FILE_BYTES = 600 * 1024 * 1024;

let queue: Promise<void> = Promise.resolve();
const cancelled = new Set<string>();
let dracoEncoder: Promise<unknown> | null = null;

function send(message: unknown) {
  scope.postMessage(message);
}

function progress(requestId: string, step: StepId, detail: string, value?: number, total?: number) {
  send({ type: 'progress', requestId, progress: { step, detail, value, total } });
}

function isMemoryError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /out of memory|allocation failed|array buffer allocation|cannot allocate|invalid array|too large/i.test(text);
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

function createIO() {
  const io = new WebIO();
  io.registerExtensions(ALL_EXTENSIONS);
  io.registerDependencies({
    'meshopt.decoder': MeshoptDecoder,
    'meshopt.encoder': MeshoptEncoder,
  });
  return io;
}

function silence(io: WebIO) {
  const logger = new Logger(Logger.Verbosity.WARN);
  const warn = logger.warn.bind(logger);
  logger.warn = (message: string) => {
    if (/VRM|mtoon|KHR_materials_mtoon/i.test(message)) return;
    warn(message);
  };
  io.setLogger(logger);
}

/** Loads the Draco encoder from a local wasm file. Nothing is downloaded. */
async function loadDracoEncoder(): Promise<unknown> {
  if (!dracoEncoder) {
    dracoEncoder = (async () => {
      const response = await fetch(dracoEncoderWasmUrl);
      if (!response.ok) throw new Error('The Draco encoder file is missing from this build.');
      const wasmBinary = await response.arrayBuffer();
      const factory = new Function(
        `${dracoEncoderSource}\nreturn typeof DracoEncoderModule !== "undefined" ? DracoEncoderModule : null;`,
      )() as ((options: { wasmBinary: ArrayBuffer }) => Promise<unknown>) | null;
      if (!factory) throw new Error('The Draco encoder could not be loaded.');
      return factory({ wasmBinary });
    })().catch((error) => {
      dracoEncoder = null;
      throw error;
    });
  }
  return dracoEncoder;
}

async function readOriginalTexture(
  file: File,
  info: GlbJsonInfo,
  json: GlbJsonInfo['json'],
  textureIndex: number,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const def = (json.textures ?? [])[textureIndex] as
    | { source?: number; extensions?: { EXT_texture_webp?: { source?: number } } }
    | undefined;
  if (!def) return null;
  const imageIndex = def.extensions?.EXT_texture_webp?.source ?? def.source;
  if (typeof imageIndex !== 'number') return null;
  const image = (json.images ?? [])[imageIndex] as { bufferView?: number; mimeType?: string } | undefined;
  if (!image || image.bufferView === undefined) return null;
  const view = (json.bufferViews ?? [])[image.bufferView] as { byteOffset?: number; byteLength?: number } | undefined;
  if (!view) return null;
  const start = info.binStart + (view.byteOffset ?? 0);
  const bytes = new Uint8Array(await file.slice(start, start + (view.byteLength ?? 0)).arrayBuffer());
  return { bytes, mimeType: image.mimeType ?? 'image/png' };
}

function simplifyError(settings: GeometrySettings): number {
  const ratio = simplifyRatio(settings);
  if (ratio <= 0) return 0;
  if (settings.simplify === 'light') return 0.0005;
  if (settings.simplify === 'medium') return 0.001;
  if (settings.simplify === 'heavy') return 0.005;
  return Math.min(0.02, 0.0005 + ratio * 0.01);
}

async function analyze(requestId: string, file: File) {
  progress(requestId, 'read', 'Reading the GLB header and JSON chunk');
  const info = await readGlbJson(file, (detail) => progress(requestId, 'read', detail));
  const analysis = analyzeGeometryJson(info.json, file.size, info.binLength);
  send({ type: 'analyzed', requestId, analysis });
}

async function process(requestId: string, file: File, settings: GeometrySettings) {
  if (file.size > MAX_FILE_BYTES) {
    throw Object.assign(
      new Error(
        `This file is ${(file.size / 1024 / 1024).toFixed(0)} MB. Geometry optimization needs the whole file in memory, so the limit is 1536 MB. Use the Texture optimization section, which streams the file, or split the model first.`,
      ),
      { name: 'MemoryError' },
    );
  }

  progress(requestId, 'read', 'Reading the GLB and checking its structure');
  const info: GlbJsonInfo = await readGlbJson(file);
  const before = analyzeGeometryJson(info.json, file.size, info.binLength);

  if (before.hasDraco) {
    throw new Error(
      'This GLB already uses Draco compression. The geometry tools need the uncompressed model. Optimize the original export instead.',
    );
  }

  const isVrm = hasVrmExtension(info.json);
  const vrm = extractVrmData(info.json);

  const originalJson = info.json;
  const oldNodes = (originalJson.nodes ?? []) as Json[];
  const oldMaterials = (originalJson.materials ?? []) as Json[];

  progress(requestId, 'read', `Loading ${(file.size / 1024 / 1024).toFixed(1)} MB into the geometry pipeline`);
  const io = createIO();
  silence(io);

  if (settings.compression === 'draco') {
    progress(requestId, 'compress', 'Loading the Draco encoder');
    io.registerDependencies({ 'draco3d.encoder': await loadDracoEncoder() });
  }

  await MeshoptDecoder.ready;
  await MeshoptEncoder.ready;
  await MeshoptSimplifier.ready;

  const buffer = await file.arrayBuffer();
  let bytes = new Uint8Array(buffer);
  const doc = await io.readBinary(bytes);
  // Drop the extra reference as soon as the document owns its data.
  bytes = new Uint8Array(0);

  const root = doc.getRoot();
  const nodeObjects = root.listNodes();
  const materialObjects = root.listMaterials();

  const morphBefore = countMorphs(doc);
  const verticesBefore = countVertices(doc);
  const trianglesBefore = countTriangles(doc);

  checkCancelled(requestId);

  // ---- 1. Cleanup, attribute removal and buffer layout ----
  progress(requestId, 'cleanup', 'Removing unused data and duplicate vertices');
  if (settings.removeUnusedAttributes || settings.removeUnusedData) {
    await doc.transform(
      prune({
        propertyTypes: [
          PropertyType.ACCESSOR,
          PropertyType.MESH,
          PropertyType.SKIN,
          PropertyType.ANIMATION,
          PropertyType.CAMERA,
        ],
        // Keep every attribute that a primitive declares. This option only
        // removes accessors that no primitive or animation points at.
        keepAttributes: !settings.removeUnusedAttributes,
      }),
    );
  }
  if (settings.removeRedundant) {
    await doc.transform(dedup({ propertyTypes: [PropertyType.ACCESSOR] }));
  }
  if (settings.mergeVertices) {
    await doc.transform(weld({ overwrite: false }));
  }
  checkCancelled(requestId);

  // ---- 2. Simplify, one primitive at a time ----
  const ratioToRemove = simplifyRatio(settings);
  if (ratioToRemove > 0) {
    if (!MeshoptSimplifier.supported) {
      throw new Error('Mesh simplification is not supported in this browser. Turn simplification off.');
    }
    const error = simplifyError(settings);
    let simplified = 0;
    let skippedMorphs = 0;
    const meshes = root.listMeshes();
    let done = 0;
    for (const mesh of meshes) {
      checkCancelled(requestId);
      for (const primitive of mesh.listPrimitives()) {
        if (primitive.getMode() !== 4) continue;
        // Morph targets are facial expressions. A changed vertex set breaks
        // them, so those primitives keep their exact topology.
        if (primitive.listTargets().length > 0) {
          skippedMorphs += 1;
          continue;
        }
        if ((primitive.getAttribute('POSITION')?.getCount() ?? 0) < 32) continue;
        try {
          simplifyPrimitive(primitive, {
            simplifier: MeshoptSimplifier,
            ratio: Math.max(0.05, 1 - ratioToRemove),
            error,
            lockBorder: true,
          });
          simplified += 1;
        } catch {
          // A primitive that cannot be simplified safely is kept as it is.
        }
      }
      done += 1;
      progress(requestId, 'simplify', `Simplifying mesh ${done}/${meshes.length}`, done, meshes.length);
    }
    if (simplified === 0 && skippedMorphs > 0) {
      progress(requestId, 'simplify', 'Every mesh has morph targets, so no mesh was simplified');
    }
  } else {
    progress(requestId, 'simplify', 'Simplification disabled');
  }

  checkCancelled(requestId);

  // ---- 3. Quantize and compress ----
  if (settings.compression === 'meshopt') {
    progress(requestId, 'compress', 'Applying meshopt compression and quantization');
    await doc.transform(
      meshopt({
        encoder: MeshoptEncoder,
        level: 'medium',
        quantizePosition: settings.positionBits,
        quantizeNormal: settings.normalBits,
        quantizeTexcoord: settings.uvBits,
        quantizeColor: 8,
        quantizeWeight: 8,
        quantizeGeneric: 12,
      }),
    );
  } else if (settings.compression === 'draco') {
    progress(requestId, 'compress', 'Applying Draco compression');
    await doc.transform(
      draco({
        method: 'edgebreaker',
        encodeSpeed: 5,
        decodeSpeed: 5,
        quantizePosition: settings.positionBits,
        quantizeNormal: settings.normalBits,
        quantizeTexcoord: settings.uvBits,
        quantizeColor: 8,
        quantizeGeneric: 12,
      }),
    );
  } else {
    progress(requestId, 'compress', `Quantizing to ${settings.positionBits}-bit positions`);
    await doc.transform(
      quantize({
        quantizePosition: settings.positionBits,
        quantizeNormal: settings.normalBits,
        quantizeTexcoord: settings.uvBits,
        quantizeColor: 8,
        quantizeWeight: 8,
        quantizeGeneric: 12,
      }),
    );
    if (settings.optimizeIndices) {
      await doc.transform(reorder({ encoder: MeshoptEncoder, target: 'size' }));
    }
  }

  checkCancelled(requestId);

  // ---- 4. Safety checks: rigging and expressions must survive ----
  const morphAfter = countMorphs(doc);
  if (morphBefore > 0 && morphAfter < morphBefore) {
    throw new Error(
      `The optimizer would remove ${morphBefore - morphAfter} morph target(s) (facial expressions). The download was blocked. Turn simplification off and try again.`,
    );
  }
  const skinsBefore = before.skinCount;
  const skinsAfter = root.listSkins().length;
  if (skinsBefore > 0 && skinsAfter < skinsBefore) {
    throw new Error('The optimizer would remove a skin (armature). The download was blocked. Turn off "Remove unused data" and try again.');
  }
  const bonesBefore = before.boneCount;
  let bonesAfter = 0;
  for (const skin of root.listSkins()) bonesAfter += skin.listJoints().length;
  if (bonesBefore > 0 && bonesAfter === 0) {
    throw new Error('The optimizer would remove all bones. The download was blocked.');
  }

  // ---- 5. Write ----
  progress(requestId, 'write', 'Writing the optimized GLB');
  const written = await io.writeBinary(doc);
  let container = parseGlb(written);

  const warnings: string[] = [];
  if (isVrm && vrm.extName) {
    progress(requestId, 'write', 'Restoring VRM metadata and MToon settings');
    const newNodeList = root.listNodes();
    const newMaterialList = root.listMaterials();
    const nodeMap = oldNodes.map((_, index) => {
      const object = nodeObjects[index];
      if (!object) return null;
      const next = newNodeList.indexOf(object);
      return next >= 0 ? next : null;
    });
    const materialMap = oldMaterials.map((_, index) => {
      const object = materialObjects[index];
      if (!object) return null;
      const next = newMaterialList.indexOf(object);
      return next >= 0 ? next : null;
    });
    // Textures that only the VRM block uses (for example MToon shade maps) are
    // not written by glTF-Transform. Map them by image bytes and add them back
    // so every VRM texture index stays valid.
    const oldTextureCount = (originalJson.textures ?? []).length;
    const textureMap: Array<number | null> = Array.from({ length: oldTextureCount }, (_, index) => index);
    for (const oldIndex of vrm.textureIndices) {
      const source = await readOriginalTexture(file, info, originalJson, oldIndex).catch(() => null);
      if (!source) continue;
      let found = -1;
      for (let index = 0; index < (container.json.textures?.length ?? 0); index++) {
        const def = container.json.textures?.[index];
        if (!def) continue;
        const imageIndex = textureImageIndex(def);
        if (typeof imageIndex !== 'number') continue;
        const bytes = getImageBytes(container, imageIndex);
        if (bytes && bytesEqual(bytes, source.bytes)) {
          found = index;
          break;
        }
      }
      if (found === -1) {
        const appended = appendImageTexture(container, source.bytes, source.mimeType);
        container = appended.container;
        found = appended.textureIndex;
      }
      textureMap[oldIndex] = found;
    }
    const remapped = remapVrmData(vrm, { nodes: nodeMap, materials: materialMap, textures: textureMap });
    if (!remapped) throw new Error('The VRM metadata could not be restored. The download was blocked.');
    const json = injectVrmData(container.json, remapped);
    container = { json: json as typeof container.json, bin: container.bin };
  }

  // Report extension names that glTF-Transform could not write.
  const beforeExtensions = new Set(before.extensions);
  const afterExtensions = new Set(
    Array.isArray(container.json.extensionsUsed)
      ? (container.json.extensionsUsed as string[])
      : [],
  );
  if (isVrm && vrm.extName) afterExtensions.add(vrm.extName);
  const lost = [...beforeExtensions].filter((name) => !afterExtensions.has(name));
  if (lost.length > 0) {
    warnings.push(
      `These extensions are not supported by the optimizer and were not written: ${lost.join(', ')}. Use the Texture section, or the VRM Optimizer for VRM avatars.`,
    );
  }

  const output = buildGlb(container.json as Json, container.bin);
  const blob = new Blob([output as BlobPart], { type: 'model/gltf-binary' });
  const after = analyzeGeometryJson(
    container.json as GlbJsonInfo['json'],
    blob.size,
    container.bin.byteLength,
  );

  const vertexAfter = countVertices(doc);
  const triangleAfter = countTriangles(doc);
  if (verticesBefore > 0 && vertexAfter === 0) {
    throw new Error('The optimizer produced an empty mesh. The download was blocked.');
  }

  if (file.size > LARGE_FILE_BYTES) {
    warnings.push(
      'Geometry optimization holds the whole model in memory. Close other tabs before you run it again on a file this large.',
    );
  }
  if (morphBefore > 0) {
    warnings.push(`${morphBefore} morph target(s) were checked and kept.`);
  }
  if (blob.size >= file.size) {
    warnings.push(
      'The optimized file is not smaller than the original. Its geometry is already compact, so the container overhead wins. Keep the original file.',
    );
  }

  const reduced = trianglesBefore > 0 ? 1 - triangleAfter / trianglesBefore : 0;
  const notes: string[] = [];
  if (triangleAfter < trianglesBefore) notes.push(`removed ${Math.round(reduced * 100)}% of triangles`);
  else notes.push('no triangle reduction (morph-target meshes kept their exact topology)');
  if (settings.compression !== 'none') {
    notes.push(`${settings.compression === 'draco' ? 'Draco' : 'Meshopt'} compression`);
  } else {
    notes.push('no geometry compression');
  }
  notes.push(`${settings.positionBits}-bit positions`);
  notes.push(`${settings.normalBits}-bit normals`);
  notes.push(`${settings.uvBits}-bit UVs`);
  const lowest = Math.min(settings.positionBits, settings.normalBits, settings.uvBits);
  const quality: 'none' | 'very low' | 'low' | 'medium' | 'high' = triangleAfter === trianglesBefore
    ? lowest >= 14
      ? 'low'
      : lowest >= 10
        ? 'medium'
        : 'high'
    : reduced >= 0.5 || lowest <= 8
      ? 'high'
      : reduced >= 0.25
        ? 'medium'
        : 'low';

  progress(requestId, 'done', `Wrote ${(blob.size / 1024 / 1024).toFixed(1)} MB`);
  send({
    type: 'processed',
    requestId,
    result: {
      blob,
      before,
      after,
      originalSize: file.size,
      outputSize: blob.size,
      geometryBefore: Math.max(0, before.binBytes - before.breakdown.textures),
      geometryAfter: Math.max(0, after.binBytes - after.breakdown.textures),
      vertexBefore: verticesBefore,
      vertexAfter,
      triangleBefore: trianglesBefore,
      triangleAfter,
      quality,
      qualityNote: notes.join(', '),
      warnings,
      preserved: {
        skins: after.skinCount,
        bones: after.boneCount,
        morphTargets: after.morphTargetCount,
        materials: after.materialCount,
        animations: after.animationCount,
      },
      settings,
    },
  });
}

function countMorphs(doc: { getRoot: () => { listMeshes: () => Array<{ listPrimitives: () => Array<{ listTargets: () => unknown[] }> }> } }): number {
  let count = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) count += primitive.listTargets().length;
  }
  return count;
}

function countVertices(doc: { getRoot: () => { listMeshes: () => Array<{ listPrimitives: () => Array<{ getAttribute: (name: string) => { getCount: () => number } | null }> }> } }): number {
  let count = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      count += primitive.getAttribute('POSITION')?.getCount() ?? 0;
    }
  }
  return count;
}

function countTriangles(doc: { getRoot: () => { listMeshes: () => Array<{ listPrimitives: () => Array<{ getMode: () => number; getIndices: () => { getCount: () => number } | null; getAttribute: (name: string) => { getCount: () => number } | null }> }> } }): number {
  let count = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getMode() !== 4) continue;
      const indices = primitive.getIndices();
      const position = primitive.getAttribute('POSITION');
      count += Math.floor((indices?.getCount() ?? position?.getCount() ?? 0) / 3);
    }
  }
  return count;
}

scope.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | { type: 'ganalyze'; requestId: string; file: File }
    | { type: 'gprocess'; requestId: string; file: File; settings: GeometrySettings }
    | { type: 'gcancel'; requestId: string };

  if (message.type === 'gcancel') {
    cancelled.add(message.requestId);
    return;
  }
  if (message.type === 'ganalyze') {
    cancelled.clear();
    queue = queue.then(() => analyze(message.requestId, message.file)).catch((error) => fail(message.requestId, error));
  } else if (message.type === 'gprocess') {
    queue = queue.then(() => process(message.requestId, message.file, message.settings)).catch((error) => fail(message.requestId, error));
  }
};

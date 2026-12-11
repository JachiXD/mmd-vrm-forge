import { Parser } from 'mmd-parser';
import { normalizePath } from './mapping';

export class PmxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PmxError';
  }
}

export type SlotKind = 'diffuse' | 'sphere' | 'toon';

export interface MaterialSlot {
  id: string;
  materialIndex: number;
  materialName: string;
  kind: SlotKind;
  /** Normalized path exactly as stored in the PMX texture table. */
  path: string | null;
  /** Shared toon texture (toonFlag !== 0) is built into three.js. */
  builtIn: boolean;
  note?: string;
}

export interface PmxMorphSummary {
  total: number;
  byType: Record<string, number>;
  vertexMorphs: number;
  unsupportedMorphs: number;
}

export interface PmxInfo {
  version: number;
  encoding: 'UTF-16LE' | 'UTF-8';
  globalsCount: number;
  vertexCount: number;
  faceCount: number;
  materialCount: number;
  boneCount: number;
  morph: PmxMorphSummary;
  additionalUvCount: number;
  texturePaths: string[];
  slots: MaterialSlot[];
  materialNames: string[];
  sphereMaterialCount: number;
  toonMaterialCount: number;
  outlineMaterialCount: number;
  ikCount: number;
  rigidBodyCount: number;
  constraintCount: number;
  tgaTextureCount: number;
}

interface RawMaterial {
  name?: string;
  textureIndex?: number;
  envTextureIndex?: number;
  envFlag?: number;
  toonIndex?: number;
  toonFlag?: number;
  edgeSize?: number;
  flag?: number;
}

interface RawMorph {
  type?: number;
}

interface RawPmxData {
  metadata?: {
    format?: string;
    vertexCount?: number;
    faceCount?: number;
    materialCount?: number;
    boneCount?: number;
    morphCount?: number;
    rigidBodyCount?: number;
    constraintCount?: number;
    additionalUVCount?: number;
  };
  vertices?: unknown[];
  faces?: unknown[];
  materials?: RawMaterial[];
  bones?: unknown[];
  morphs?: RawMorph[];
  textures?: string[];
  rigidBodies?: unknown[];
  constraints?: unknown[];
}

const MORPH_TYPE_NAMES: Record<number, string> = {
  0: 'Group',
  1: 'Vertex',
  2: 'Bone',
  3: 'UV',
  4: 'Additional UV1',
  5: 'Additional UV2',
  6: 'Additional UV3',
  7: 'Additional UV4',
  8: 'Material',
  9: 'Flip',
  10: 'Impulse',
};

interface PmxHeader {
  version: number;
  encoding: 'UTF-16LE' | 'UTF-8';
  globalsCount: number;
  additionalUvCount: number;
}

function readHeader(buffer: ArrayBuffer, filename: string): PmxHeader {
  if (buffer.byteLength < 17) {
    throw new PmxError(`"${filename}" is too small to be a PMX file (truncated header).`);
  }
  const bytes = new Uint8Array(buffer, 0, 4);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic === 'PMD ') {
    throw new PmxError(`"${filename}" is a PMD file. This converter accepts PMX only.`);
  }
  if (magic !== 'PMX ') {
    throw new PmxError(`"${filename}" is not a PMX file (missing PMX signature).`);
  }
  const version = new DataView(buffer).getFloat32(4, true);
  if (!(version >= 2.0 && version <= 2.1)) {
    throw new PmxError(
      `"${filename}" has unsupported PMX version ${version.toFixed(2)}. Supported versions are 2.0 and 2.1.`,
    );
  }
  const globalsCount = new Uint8Array(buffer)[8];
  if (globalsCount !== 8) {
    throw new PmxError(`"${filename}" has a malformed PMX header (${globalsCount} globals, expected 8).`);
  }
  const encodingByte = new Uint8Array(buffer)[9];
  if (encodingByte !== 0 && encodingByte !== 1) {
    throw new PmxError(
      `"${filename}" uses unsupported text encoding ${encodingByte}. Only UTF-16LE (0) and UTF-8 (1) are valid PMX encodings.`,
    );
  }
  if (encodingByte === 1) {
    throw new PmxError(
      `"${filename}" uses UTF-8 text. The bundled mmd-parser reads UTF-16LE text only, so this file cannot be parsed safely. Re-export the PMX with UTF-16LE text encoding.`,
    );
  }
  const additionalUvCount = new Uint8Array(buffer)[10];
  return {
    version,
    encoding: encodingByte === 0 ? 'UTF-16LE' : 'UTF-8',
    globalsCount,
    additionalUvCount,
  };
}

export function parsePmxBuffer(buffer: ArrayBuffer, filename: string): { info: PmxInfo; data: RawPmxData } {
  const header = readHeader(buffer, filename);

  let data: RawPmxData;
  try {
    const parser = new Parser();
    data = parser.parsePmx(buffer, true) as RawPmxData;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PmxError(
      `Could not parse "${filename}". The file may be truncated or corrupt. Parser detail: ${message}`,
    );
  }

  const textures = (data.textures ?? []).map((path) => normalizePath(path));
  const materials = data.materials ?? [];
  const morphs = data.morphs ?? [];

  const slots: MaterialSlot[] = [];
  const materialNames: string[] = [];
  let sphereMaterialCount = 0;
  let toonMaterialCount = 0;
  let outlineMaterialCount = 0;

  materials.forEach((material, materialIndex) => {
    const name = material.name?.trim() || `Material ${materialIndex}`;
    materialNames.push(name);

    const diffuseIndex = material.textureIndex ?? -1;
    const diffusePath = diffuseIndex >= 0 ? textures[diffuseIndex] ?? null : null;
    if (diffusePath) {
      slots.push({
        id: `${materialIndex}:diffuse`,
        materialIndex,
        materialName: name,
        kind: 'diffuse',
        path: diffusePath,
        builtIn: false,
      });
    }

    const envIndex = material.envTextureIndex ?? -1;
    const envFlag = material.envFlag ?? 0;
    if (envIndex >= 0 && (envFlag === 1 || envFlag === 2 || envFlag === 3)) {
      sphereMaterialCount += 1;
      const spherePath = textures[envIndex] ?? null;
      slots.push({
        id: `${materialIndex}:sphere`,
        materialIndex,
        materialName: name,
        kind: 'sphere',
        path: spherePath,
        builtIn: false,
        note: envFlag === 1 ? 'Multiply sphere map' : envFlag === 2 ? 'Add sphere map' : 'Sub-texture map',
      });
    }

    const toonIndex = material.toonIndex ?? -1;
    const toonFlag = material.toonFlag ?? 0;
    const isSharedToon = toonFlag !== 0;
    if (isSharedToon) {
      toonMaterialCount += 1;
      slots.push({
        id: `${materialIndex}:toon`,
        materialIndex,
        materialName: name,
        kind: 'toon',
        path: null,
        builtIn: true,
        note: 'Shared toon ramp built into three.js',
      });
    } else if (toonIndex >= 0 && textures[toonIndex]) {
      toonMaterialCount += 1;
      slots.push({
        id: `${materialIndex}:toon`,
        materialIndex,
        materialName: name,
        kind: 'toon',
        path: textures[toonIndex],
        builtIn: false,
        note: 'Model toon ramp',
      });
    }

    const edgeSize = material.edgeSize ?? 0;
    if (edgeSize > 0) outlineMaterialCount += 1;
  });

  const byType: Record<string, number> = {};
  let unsupportedMorphs = 0;
  let vertexMorphs = 0;
  for (const morph of morphs) {
    const type = morph.type ?? 1;
    const label = MORPH_TYPE_NAMES[type] ?? `Type ${type}`;
    byType[label] = (byType[label] ?? 0) + 1;
    if (type === 1) vertexMorphs += 1;
    else unsupportedMorphs += 1;
  }

  const ikCount = (data.bones ?? []).reduce<number>((count, bone) => {
    const candidate = bone as { ik?: unknown };
    return candidate && typeof candidate === 'object' && candidate.ik ? count + 1 : count;
  }, 0);

  const info: PmxInfo = {
    version: header.version,
    encoding: header.encoding,
    globalsCount: header.globalsCount,
    vertexCount: data.metadata?.vertexCount ?? data.vertices?.length ?? 0,
    faceCount: data.metadata?.faceCount ?? Math.floor((data.faces?.length ?? 0) / 3),
    materialCount: data.metadata?.materialCount ?? materials.length,
    boneCount: data.metadata?.boneCount ?? data.bones?.length ?? 0,
    morph: {
      total: morphs.length,
      byType,
      vertexMorphs,
      unsupportedMorphs,
    },
    additionalUvCount: data.metadata?.additionalUVCount ?? header.additionalUvCount,
    texturePaths: Array.from(new Set(textures.filter(Boolean))),
    slots,
    materialNames,
    sphereMaterialCount,
    toonMaterialCount,
    outlineMaterialCount,
    ikCount,
    rigidBodyCount: Number(data.metadata?.rigidBodyCount ?? data.rigidBodies?.length ?? 0),
    constraintCount: Number(data.metadata?.constraintCount ?? data.constraints?.length ?? 0),
    tgaTextureCount: textures.filter((path) => /\.tga$/i.test(path)).length,
  };

  return { info, data };
}

/** Texture paths that the PMX references and that need a file. */
export function requiredTexturePaths(info: PmxInfo): string[] {
  const paths = new Set<string>();
  for (const slot of info.slots) {
    if (!slot.builtIn && slot.path) paths.add(slot.path);
  }
  return Array.from(paths);
}

export function materialsForTexture(info: PmxInfo, path: string): MaterialSlot[] {
  return info.slots.filter((slot) => slot.path === path && !slot.builtIn);
}

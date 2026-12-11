/* VRM extension preservation.
 *
 * glTF-Transform does not implement the VRM (0.x) or VRMC_vrm (1.0)
 * extensions, so they are dropped when a document is written. We store the
 * raw extension blocks before optimization and write them back afterwards,
 * remapping node / material / texture indices to the optimized document. */

type Json = Record<string, unknown>;

export interface VrmData {
  extName: 'VRM' | 'VRMC_vrm' | null;
  ext: Json | null;
  mtoon: Array<{ materialIndex: number; data: Json }>;
  extensionsUsed: string[];
  extensionsRequired: string[];
  textureIndices: number[];
  nodeIndices: number[];
  expressionCount: number;
  vrmVersion: string | null;
}

export interface VrmRemap {
  /** old index -> new index, or null when the property no longer exists */
  nodes: Array<number | null>;
  materials: Array<number | null>;
  textures: Array<number | null>;
}

export interface RemappedVrm {
  extName: 'VRM' | 'VRMC_vrm';
  ext: Json;
  mtoon: Array<{ materialIndex: number; data: Json }>;
  extensionsUsed: string[];
  extensionsRequired: string[];
}

function isJsonObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function extractVrmData(json: Json): VrmData {
  const extensions = isJsonObject(json.extensions) ? json.extensions : {};
  const extName = extensions.VRMC_vrm ? 'VRMC_vrm' : extensions.VRM ? 'VRM' : null;
  const ext = extName ? (clone(extensions[extName]) as Json) : null;

  const mtoon: Array<{ materialIndex: number; data: Json }> = [];
  const materials = Array.isArray(json.materials) ? json.materials : [];
  materials.forEach((material, index) => {
    if (!isJsonObject(material) || !isJsonObject(material.extensions)) return;
    const data = material.extensions.VRMC_materials_mtoon;
    if (isJsonObject(data)) mtoon.push({ materialIndex: index, data: clone(data) });
  });

  const textureSet = new Set<number>();
  const nodeSet = new Set<number>();

  if (extName === 'VRM' && ext) {
    const materialProperties = Array.isArray(ext.materialProperties) ? ext.materialProperties : [];
    for (const property of materialProperties) {
      if (!isJsonObject(property) || !isJsonObject(property.textureProperties)) continue;
      for (const value of Object.values(property.textureProperties)) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0) textureSet.add(value);
      }
    }
  }

  for (const entry of mtoon) {
    for (const [key, value] of Object.entries(entry.data)) {
      if (!/Texture$/.test(key) || !isJsonObject(value)) continue;
      if (typeof value.index === 'number' && Number.isInteger(value.index) && value.index >= 0) {
        textureSet.add(value.index);
      }
    }
  }

  const walkForNodeRefs = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walkForNodeRefs);
      return;
    }
    if (!isJsonObject(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'node' || key === 'mesh') && typeof child === 'number' && Number.isInteger(child) && child >= 0) {
        nodeSet.add(child);
      }
      walkForNodeRefs(child);
    }
  };
  if (ext) walkForNodeRefs(ext);

  let expressionCount = 0;
  if (ext) {
    if (extName === 'VRM') {
      const master = ext.blendShapeMaster;
      if (isJsonObject(master) && Array.isArray(master.blendShapeGroups)) {
        expressionCount = master.blendShapeGroups.length;
      }
    } else {
      const expressions = ext.expressions;
      if (isJsonObject(expressions)) {
        const preset = isJsonObject(expressions.preset) ? Object.keys(expressions.preset).length : 0;
        const custom = isJsonObject(expressions.custom) ? Object.keys(expressions.custom).length : 0;
        expressionCount = preset + custom;
      }
    }
  }

  const used = Array.isArray(json.extensionsUsed)
    ? (json.extensionsUsed.filter((name): name is string => typeof name === 'string') as string[])
    : [];
  const required = Array.isArray(json.extensionsRequired)
    ? (json.extensionsRequired.filter((name): name is string => typeof name === 'string') as string[])
    : [];

  const meta = ext && isJsonObject(ext.meta) ? ext.meta : null;
  let vrmVersion: string | null = null;
  if (extName === 'VRMC_vrm') {
    vrmVersion = 'VRM 1.0';
  } else if (extName === 'VRM') {
    vrmVersion = 'VRM 0.x';
    void meta;
  }

  return {
    extName,
    ext,
    mtoon,
    extensionsUsed: used,
    extensionsRequired: required,
    textureIndices: Array.from(textureSet).sort((a, b) => a - b),
    nodeIndices: Array.from(nodeSet).sort((a, b) => a - b),
    expressionCount,
    vrmVersion,
  };
}

/** Rewrites node / material / texture references inside VRM extension data. */
export function remapVrmData(vrm: VrmData, remap: VrmRemap): RemappedVrm | null {
  if (!vrm.extName || !vrm.ext) return null;
  const warnings: string[] = [];
  const ext = clone(vrm.ext);

  const remapNodesDeep = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(remapNodesDeep);
      return;
    }
    if (!isJsonObject(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'node' || key === 'mesh') && typeof child === 'number' && Number.isInteger(child)) {
        const next = remap.nodes[child];
        if (next === null || next === undefined) {
          warnings.push(`VRM rig reference to node ${child} could not be resolved in the optimized model.`);
        } else {
          value[key] = next;
        }
      }
      remapNodesDeep(child);
    }
  };
  remapNodesDeep(ext);

  if (warnings.length > 0) {
    throw new Error(
      `VRM compatibility check failed: ${warnings[0]} The output would not be a valid VRM. ` +
        'Turn off Prune / Dedup and run again.',
    );
  }

  const mapTexture = (index: unknown): unknown => {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return index;
    const next = remap.textures[index];
    return next === null || next === undefined ? -1 : next;
  };

  if (vrm.extName === 'VRM') {
    const originalProperties = Array.isArray(ext.materialProperties) ? ext.materialProperties : [];
    const ordered: Array<Json | null> = new Array(remap.materials.length).fill(null);
    originalProperties.forEach((property, oldIndex) => {
      if (!isJsonObject(property)) return;
      const nextMaterial = remap.materials[oldIndex];
      if (nextMaterial === null || nextMaterial === undefined) return;
      const entry = clone(property);
      if (isJsonObject(entry.textureProperties)) {
        for (const [key, value] of Object.entries(entry.textureProperties)) {
          entry.textureProperties[key] = mapTexture(value);
        }
      }
      ordered[nextMaterial] = entry;
    });
    ext.materialProperties = ordered.filter((entry): entry is Json => entry !== null);
  }

  const mtoon: Array<{ materialIndex: number; data: Json }> = [];
  for (const entry of vrm.mtoon) {
    const nextMaterial = remap.materials[entry.materialIndex];
    if (nextMaterial === null || nextMaterial === undefined) continue;
    const data = clone(entry.data);
    for (const [key, value] of Object.entries(data)) {
      if (!/Texture$/.test(key) || !isJsonObject(value)) continue;
      value.index = mapTexture(value.index);
    }
    mtoon.push({ materialIndex: nextMaterial, data });
  }

  const used = new Set(vrm.extensionsUsed);
  used.add(vrm.extName);
  if (mtoon.length > 0) used.add('VRMC_materials_mtoon');
  const required = new Set(vrm.extensionsRequired.filter((name) => used.has(name)));

  return {
    extName: vrm.extName,
    ext,
    mtoon,
    extensionsUsed: Array.from(used),
    extensionsRequired: Array.from(required),
  };
}

export function injectVrmData(json: Json, vrm: RemappedVrm): Json {
  const next = clone(json);
  const extensions = isJsonObject(next.extensions) ? next.extensions : {};
  extensions[vrm.extName] = vrm.ext;
  next.extensions = extensions;

  const used = new Set<string>(
    Array.isArray(next.extensionsUsed)
      ? next.extensionsUsed.filter((name): name is string => typeof name === 'string')
      : [],
  );
  for (const name of vrm.extensionsUsed) used.add(name);
  if (vrm.mtoon.length > 0) used.add('VRMC_materials_mtoon');
  // Only one VRM root extension can be present; drop a stale name from the other spec.
  for (const name of ['VRM', 'VRMC_vrm']) {
    if (name !== vrm.extName) used.delete(name);
  }
  next.extensionsUsed = Array.from(used);

  const required = new Set<string>(
    Array.isArray(next.extensionsRequired)
      ? next.extensionsRequired.filter((name): name is string => typeof name === 'string')
      : [],
  );
  for (const name of vrm.extensionsRequired) if (used.has(name)) required.add(name);
  for (const name of Array.from(required)) if (!used.has(name)) required.delete(name);
  if (required.size > 0) next.extensionsRequired = Array.from(required);
  else delete next.extensionsRequired;

  if (vrm.mtoon.length > 0) {
    const materials = Array.isArray(next.materials) ? next.materials : [];
    for (const entry of vrm.mtoon) {
      const material = materials[entry.materialIndex];
      if (!isJsonObject(material)) continue;
      const materialExtensions = isJsonObject(material.extensions) ? material.extensions : {};
      materialExtensions.VRMC_materials_mtoon = entry.data;
      material.extensions = materialExtensions;
    }
  }

  return next;
}

export function hasVrmExtension(json: Json): boolean {
  if (!isJsonObject(json.extensions)) return false;
  return Boolean(json.extensions.VRMC_vrm || json.extensions.VRM);
}

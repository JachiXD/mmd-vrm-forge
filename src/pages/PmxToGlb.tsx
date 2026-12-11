import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Dropzone, type DroppedFile } from '../components/Dropzone';
import { ThreePreview } from '../components/ThreePreview';
import { StepList, type StepState } from '../components/StepList';
import { SupportGrid } from '../components/SupportGrid';
import { Icon } from '../components/Icon';
import {
  materialsForTexture,
  parsePmxBuffer,
  requiredTexturePaths,
  type MaterialSlot,
  type PmxInfo,
  type SlotKind,
} from '../lib/pmx';
import {
  isImageFile,
  makeUploadedFile,
  matchTexturePath,
  TIER_LABEL,
  type MatchTier,
  type UploadedFile,
} from '../lib/mapping';
import { buildPmxModel, exportPmxGlb, type PmxExportReport } from '../lib/pmxConvert';
import { downloadBlob, errorMessage, formatBytes, formatCount, stripExtension, uid } from '../lib/utils';
import { imageDimensions, mimeFromFilename } from '../lib/textures';

const SLOT_LABEL: Record<SlotKind, string> = {
  diffuse: 'Diffuse',
  sphere: 'Sphere map',
  toon: 'Toon ramp',
};

const INITIAL_STEPS: StepState[] = [
  { id: 'parse', label: 'Parse PMX', status: 'idle', detail: 'Waiting for a .pmx file' },
  { id: 'textures', label: 'Load textures', status: 'idle', detail: 'Waiting for texture files' },
  { id: 'preview', label: 'Build preview', status: 'idle', detail: 'The scene graph is built after parsing' },
  { id: 'export', label: 'Export GLB', status: 'idle', detail: 'Runs when you press Convert' },
];

type SlotStatus = 'auto' | 'manual' | 'none' | 'missing' | 'built-in';

interface EffectiveSlot {
  slot: MaterialSlot;
  file: UploadedFile | null;
  status: SlotStatus;
  tier?: MatchTier;
}

interface BuiltPreview {
  root: THREE.Object3D;
  materials: THREE.Material[];
  textureCount: number;
}

interface SceneStats {
  meshes: number;
  triangles: number;
  vertices: number;
  bones: number;
  morphTargets: number;
}

function sceneStats(root: THREE.Object3D): SceneStats {
  const bones = new Set<THREE.Bone>();
  let meshes = 0;
  let triangles = 0;
  let vertices = 0;
  let morphTargets = 0;
  root.traverse((child) => {
    if ((child as THREE.Bone).isBone) bones.add(child as THREE.Bone);
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    meshes += 1;
    const position = mesh.geometry.getAttribute('position');
    vertices += position?.count ?? 0;
    const index = mesh.geometry.getIndex();
    triangles += Math.floor((index ? index.count : position?.count ?? 0) / 3);
    morphTargets += mesh.geometry.morphAttributes.position?.length ?? 0;
  });
  return { meshes, triangles, vertices, bones: bones.size, morphTargets };
}

function spreadWarnings(report: PmxExportReport, stats: SceneStats | null, info: PmxInfo): string[] {
  const warnings: string[] = [];
  if (report.skinCount === 0) warnings.push('The exported GLB has no skin. Bone weights may have been lost.');
  else warnings.push(`Skin exported with ${report.skinCount} skin definition(s) and ${report.nodeCount} nodes.`);
  if (info.morph.vertexMorphs > 0 && report.morphTargetCount === 0) {
    warnings.push('The PMX has vertex morphs, but the GLB has no morph targets.');
  }
  if (report.imageCount === 0) warnings.push('The GLB has no embedded images. Textures were not included.');
  if (stats && stats.triangles !== report.triangleCount) {
    warnings.push(
      `Triangle count changed from ${formatCount(stats.triangles)} in the preview to ${formatCount(
        report.triangleCount,
      )} in the GLB.`,
    );
  }
  return warnings;
}

export function PmxToGlb() {
  const [pmxFile, setPmxFile] = useState<File | null>(null);
  const [pmxBuffer, setPmxBuffer] = useState<ArrayBuffer | null>(null);
  const [info, setInfo] = useState<PmxInfo | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [textureFiles, setTextureFiles] = useState<UploadedFile[]>([]);
  const [textureError, setTextureError] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [acknowledged, setAcknowledged] = useState(false);
  const [steps, setSteps] = useState<StepState[]>(INITIAL_STEPS);
  const [model, setModel] = useState<BuiltPreview | null>(null);
  const [building, setBuilding] = useState(false);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotes, setExportNotes] = useState<string | null>(null);
  const [result, setResult] = useState<{ buffer: ArrayBuffer; report: PmxExportReport; name: string } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const modelRef = useRef<{ dispose: () => void } | null>(null);
  const buildToken = useRef(0);

  const setStep = useCallback((id: string, patch: Partial<StepState>) => {
    setSteps((previous) => previous.map((step) => (step.id === id ? { ...step, ...patch } : step)));
  }, []);

  useEffect(
    () => () => {
      buildToken.current += 1;
      modelRef.current?.dispose();
      modelRef.current = null;
    },
    [],
  );

  const autoByPath = useMemo(() => {
    const map = new Map<string, { file: UploadedFile; tier: MatchTier }>();
    if (!info) return map;
    for (const path of requiredTexturePaths(info)) {
      const match = matchTexturePath(path, textureFiles);
      if (match) map.set(path, match);
    }
    return map;
  }, [info, textureFiles]);

  const effective: EffectiveSlot[] = useMemo(() => {
    if (!info) return [];
    return info.slots.map((slot) => {
      if (slot.builtIn) return { slot, file: null, status: 'built-in' as SlotStatus };
      if (!slot.path) return { slot, file: null, status: 'missing' as SlotStatus };
      const override = overrides[slot.id];
      if (override === 'none') return { slot, file: null, status: 'none' as SlotStatus };
      if (override) {
        const file = textureFiles.find((candidate) => candidate.id === override);
        if (file) return { slot, file, status: 'manual' as SlotStatus };
      }
      const auto = autoByPath.get(slot.path);
      if (auto) return { slot, file: auto.file, status: 'auto' as SlotStatus, tier: auto.tier };
      return { slot, file: null, status: 'missing' as SlotStatus };
    });
  }, [info, overrides, textureFiles, autoByPath]);

  const missingPaths = useMemo(() => {
    if (!info) return [];
    const paths = new Set<string>();
    for (const entry of effective) {
      if ((entry.status === 'missing' || entry.status === 'none') && entry.slot.path) paths.add(entry.slot.path);
    }
    return Array.from(paths);
  }, [effective, info]);

  const unmappedSlots = effective.filter((entry) => entry.status === 'missing' || entry.status === 'none');

  const pathConflicts = useMemo(() => {
    const groups = new Map<string, Set<string>>();
    for (const entry of effective) {
      if (!entry.slot.path || !entry.file) continue;
      const group = groups.get(entry.slot.path) ?? new Set<string>();
      group.add(entry.file.id);
      groups.set(entry.slot.path, group);
    }
    return Array.from(groups.entries()).filter(([, files]) => files.size > 1).map(([path]) => path);
  }, [effective]);

  const pathToFile = useMemo(() => {
    const map = new Map<string, File>();
    for (const entry of effective) {
      if (!entry.slot.path || !entry.file) continue;
      if (!map.has(entry.slot.path)) map.set(entry.slot.path, entry.file.file);
    }
    return map;
  }, [effective]);
  const pathToFileRef = useRef(pathToFile);
  pathToFileRef.current = pathToFile;
  const previewSignature = effective.map((entry) => `${entry.slot.id}:${entry.file?.id ?? entry.status}`).join('|');

  const diffuseMapped = useMemo(() => {
    const map = new Map<number, boolean>();
    const files = new Map<number, string | null>();
    for (const entry of effective) {
      if (entry.slot.kind !== 'diffuse') continue;
      map.set(entry.slot.materialIndex, Boolean(entry.file));
      files.set(entry.slot.materialIndex, entry.file?.file.name ?? entry.slot.path);
    }
    return { mapped: map, files };
  }, [effective]);

  useEffect(() => {
    if (unmappedSlots.length === 0 && acknowledged) setAcknowledged(false);
  }, [unmappedSlots.length, acknowledged]);

  const handlePmxFiles = async (dropped: DroppedFile[]) => {
    const pmx = dropped.find((entry) => /\.pmx$/i.test(entry.file.name));
    const extras = dropped.filter((entry) => entry !== pmx);
    setParseError(null);
    setExportError(null);
    setExportNotes(null);
    setResult(null);

    if (!pmx) {
      const name = dropped[0]?.file.name ?? 'That file';
      setParseError(`"${name}" is not a .pmx file. This converter accepts PMX models only.`);
      setStep('parse', { status: 'error', detail: 'Unsupported file type' });
      return;
    }

    let buffer: ArrayBuffer;
    try {
      buffer = await pmx.file.arrayBuffer();
    } catch (error) {
      setParseError(`Could not read "${pmx.file.name}": ${errorMessage(error)}`);
      setStep('parse', { status: 'error', detail: 'The file could not be read' });
      return;
    }

    try {
      const { info: parsed } = parsePmxBuffer(buffer, pmx.file.name);
      buildToken.current += 1;
      modelRef.current?.dispose();
      modelRef.current = null;
      setModel(null);
      setPmxFile(pmx.file);
      setPmxBuffer(buffer);
      setInfo(parsed);
      setTextureFiles([]);
      setOverrides({});
      setTextureError(null);
      setBuildError(null);
      setAcknowledged(false);
      setSteps([
        {
          id: 'parse',
          label: 'Parse PMX',
          status: 'done',
          detail: `PMX ${parsed.version.toFixed(1)} · ${parsed.encoding} · ${formatCount(parsed.vertexCount)} vertices · ${formatCount(parsed.materialCount)} materials`,
        },
        { id: 'textures', label: 'Load textures', status: 'running', detail: 'Waiting for uploaded textures' },
        { id: 'preview', label: 'Build preview', status: 'running', detail: 'Starting scene build' },
        { id: 'export', label: 'Export GLB', status: 'idle', detail: 'Ready when the preview is built' },
      ]);
      if (extras.length > 0) {
        setTextureError(`Ignored ${extras.length} extra file(s). Upload textures in the texture panel.`);
      }
    } catch (error) {
      setParseError(errorMessage(error));
      setStep('parse', { status: 'error', detail: errorMessage(error) });
      setPmxBuffer(null);
      setPmxFile(null);
      setInfo(null);
    }
  };

  const handleTextureFiles = async (dropped: DroppedFile[]) => {
    const problems: string[] = [];
    const accepted: UploadedFile[] = [];
    for (const entry of dropped) {
      if (!isImageFile(entry.file)) {
        problems.push(`"${entry.file.name}" is not an image file.`);
        continue;
      }
      if (/\.tga$/i.test(entry.file.name)) {
        problems.push(
          `"${entry.file.name}" is a TGA file. TGA decoding is not implemented in this build; convert it to PNG and upload it again.`,
        );
      } else {
        try {
          const bytes = new Uint8Array(await entry.file.arrayBuffer());
          await imageDimensions(bytes, mimeFromFilename(entry.file.name));
        } catch (error) {
          problems.push(`"${entry.file.name}": ${errorMessage(error)}`);
          continue;
        }
      }
      accepted.push(makeUploadedFile(entry.file, uid('tex'), entry.path));
    }

    setTextureFiles((previous) => {
      const merged = [...previous];
      for (const file of accepted) {
        const duplicate = merged.some(
          (existing) =>
            existing.normalizedPath === file.normalizedPath &&
            existing.file.size === file.file.size &&
            existing.file.lastModified === file.file.lastModified,
        );
        if (!duplicate) merged.push(file);
      }
      return merged;
    });
    setTextureError(problems.length > 0 ? problems.join(' ') : null);
  };

  useEffect(() => {
    if (!pmxBuffer || !info) return;
    // Any texture or mapping change makes a previous export stale.
    setResult(null);
    setExportNotes(null);
    setExportError(null);
    let cancelled = false;
    const token = buildToken.current + 1;
    buildToken.current = token;
    const timer = window.setTimeout(async () => {
      setBuilding(true);
      setBuildError(null);
      setStep('preview', { status: 'running', detail: 'Parsing PMX and building materials' });
      setStep('textures', { status: 'running', detail: 'Decoding textures' });
      try {
        const built = await buildPmxModel({
          buffer: pmxBuffer,
          filename: pmxFile?.name ?? 'model.pmx',
          info,
          pathToFile: pathToFileRef.current,
          onProgress: (progress) => {
            if (cancelled) return;
            setStep('textures', { status: 'running', detail: progress.detail });
          },
        });
        if (cancelled || token !== buildToken.current) {
          built.dispose();
          return;
        }
        modelRef.current?.dispose();
        modelRef.current = built;
        setModel({ root: built.root, materials: built.materials, textureCount: built.textureCount });
        const stats = sceneStats(built.root);
        setStep('textures', { status: 'done', detail: `${built.textureCount} texture(s) decoded` });
        setStep('preview', {
          status: 'done',
          detail: `${stats.meshes} mesh · ${formatCount(stats.triangles)} tris · ${stats.bones} bones · ${stats.morphTargets} morph targets`,
        });
      } catch (error) {
        if (cancelled) return;
        setBuildError(errorMessage(error));
        setStep('preview', { status: 'error', detail: errorMessage(error) });
        setStep('textures', { status: 'error', detail: 'Texture loading stopped' });
      } finally {
        if (!cancelled) setBuilding(false);
      }
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pmxBuffer, info, previewSignature]);

  const handleConvert = async () => {
    if (!model || !info) return;
    setExporting(true);
    setExportError(null);
    setExportNotes(null);
    setResult(null);
    setStep('export', { status: 'running', detail: 'Converting materials and writing binary GLB' });
    try {
      const { buffer, report } = await exportPmxGlb({
        root: model.root,
        materials: model.materials,
        diffuseMapped: diffuseMapped.mapped,
        diffuseFiles: diffuseMapped.files,
      });
      const stats = sceneStats(model.root);
      const name = `${stripExtension(pmxFile?.name ?? 'model')}.glb`;
      setResult({ buffer, report, name });
      setStep('export', {
        status: 'done',
        detail: `${formatBytes(report.bytes)} · ${report.meshCount} mesh(es) · ${report.imageCount} image(s) · ${report.skinCount} skin(s) · ${report.morphTargetCount} morph target(s)`,
      });
      const notes = spreadWarnings(report, stats, info);
      setExportNotes(notes.length > 0 ? notes.join(' ') : null);
    } catch (error) {
      const message = errorMessage(error);
      setExportError(message);
      setStep('export', { status: 'error', detail: message });
    } finally {
      setExporting(false);
    }
  };

  const handleDownload = () => {
    if (!result) return;
    downloadBlob(new Blob([result.buffer], { type: 'model/gltf-binary' }), result.name);
  };

  const stats = model ? sceneStats(model.root) : null;
  const missingMaterialNames =
    info && missingPaths.length > 0
      ? new Set(missingPaths.flatMap((path) => materialsForTexture(info, path).map((slot) => slot.materialName)))
      : null;

  const lost: string[] = [];
  if (info) {
    lost.push('VMD animation — PMX files do not carry animation, and VMD input is not supported in this build.');
    lost.push('UTF-8 text PMX files — the bundled mmd-parser reads UTF-16LE text only, so UTF-8 files are rejected.');
    lost.push('MMD toon shading is approximated with standard glTF PBR materials. Toon ramps are not exported as textures.');
    if (info.sphereMaterialCount > 0) {
      lost.push(
        `${info.sphereMaterialCount} sphere map(s) — matcap / sphere maps have no core glTF equivalent and are dropped from the GLB.`,
      );
    }
    if (info.outlineMaterialCount > 0) {
      lost.push(
        `${info.outlineMaterialCount} material outline(s) — MMD edge/outline rendering is not part of glTF and is not exported.`,
      );
    }
    if (info.morph.unsupportedMorphs > 0) {
      const detail = Object.entries(info.morph.byType)
        .filter(([type]) => type !== 'Vertex')
        .map(([type, count]) => `${count} ${type}`)
        .join(', ');
      lost.push(`Non-vertex morphs are not converted: ${detail}. Only vertex morphs become glTF morph targets.`);
    }
    if (info.additionalUvCount > 0) {
      lost.push(`${info.additionalUvCount} additional UV set(s) — only the first UV set is exported.`);
    }
    if (info.ikCount > 0) lost.push(`${info.ikCount} IK chain(s) — IK is MMD-only and is not part of the exported glTF.`);
    if (info.rigidBodyCount > 0 || info.constraintCount > 0) {
      lost.push(
        `${info.rigidBodyCount} rigid body / ${info.constraintCount} joint constraint(s) — MMD physics is not exported.`,
      );
    }
    if (info.tgaTextureCount > 0) {
      lost.push(`${info.tgaTextureCount} TGA texture(s) — browsers can show them, but they cannot be embedded in GLB.`);
    }
    if (missingPaths.length > 0) {
      lost.push(`${missingPaths.length} texture file(s) are unmapped; those materials will export without the texture.`);
    }
  }
  if (result && info && info.morph.vertexMorphs > 0 && result.report.morphTargetCount < info.morph.vertexMorphs) {
    lost.push(
      `Blend shapes: ${result.report.morphTargetCount} exported of ${info.morph.vertexMorphs} vertex morphs. Some were empty and skipped.`,
    );
  }

  return (
    <>
      <div className="tool-head">
        <h1>PMX to GLB Converter</h1>
        <span className="badge cyan">Client-side</span>
        <span className="badge">three.js MMDLoader → GLTFExporter</span>
      </div>
      <p className="lead">
        Load a PMX model and its textures. The converter detects every texture path in the file, maps
        your uploaded files to each material slot, previews the real model, then writes a binary GLB.
      </p>

      <div className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">
              <span className="num">1</span> Model file
            </div>
            <p className="panel-sub">Drop the .pmx model. Textures can follow in the next step.</p>
          </div>
          {pmxFile && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                buildToken.current += 1;
                modelRef.current?.dispose();
                modelRef.current = null;
                setModel(null);
                setPmxFile(null);
                setPmxBuffer(null);
                setInfo(null);
                setTextureFiles([]);
                setOverrides({});
                setResult(null);
                setExportNotes(null);
                setExportError(null);
                setParseError(null);
                setBuildError(null);
                setSteps(INITIAL_STEPS);
              }}
            >
              Clear
            </button>
          )}
        </div>

        {pmxFile ? (
          <div className="file-pill">
            <Icon name="cube" size={18} style={{ color: 'var(--cyan)' }} />
            <div className="grow">
              <div className="name">{pmxFile.name}</div>
              <div className="meta">{formatBytes(pmxFile.size)} · loaded locally</div>
            </div>
            <span className="badge ok">Parsed</span>
          </div>
        ) : (
          <Dropzone
            title="Drop a PMX model here"
            hint="Accepts .pmx only."
            accept=".pmx"
            onFiles={handlePmxFiles}
          />
        )}

        {parseError && (
          <div className="alert error mt-12">
            <span className="alert-icon">✕</span>
            <div>{parseError}</div>
          </div>
        )}

        {info && (
          <>
            <div className="stat-grid mt-16">
              <div className="stat">
                <div className="k">PMX version</div>
                <div className="v">{info.version.toFixed(1)}</div>
              </div>
              <div className="stat">
                <div className="k">Text encoding</div>
                <div className="v" style={{ fontSize: 13 }}>
                  {info.encoding}
                </div>
              </div>
              <div className="stat">
                <div className="k">Vertices</div>
                <div className="v">{formatCount(info.vertexCount)}</div>
              </div>
              <div className="stat">
                <div className="k">Triangles</div>
                <div className="v">{formatCount(info.faceCount)}</div>
              </div>
              <div className="stat">
                <div className="k">Materials</div>
                <div className="v">{formatCount(info.materialCount)}</div>
              </div>
              <div className="stat">
                <div className="k">Bones</div>
                <div className="v">{formatCount(info.boneCount)}</div>
              </div>
              <div className="stat">
                <div className="k">Morphs</div>
                <div className="v">
                  {formatCount(info.morph.total)}
                  {info.morph.unsupportedMorphs > 0 && <small>{info.morph.unsupportedMorphs} non-vertex</small>}
                </div>
              </div>
              <div className="stat">
                <div className="k">Textures needed</div>
                <div className="v">{formatCount(requiredTexturePaths(info).length)}</div>
              </div>
            </div>
          </>
        )}
      </div>

      {info && (
        <>
        <div className="panel mt-16">
              <div className="panel-head">
                <div>
                  <div className="panel-title">
                    <span className="num">2</span> Textures
                  </div>
                  <p className="panel-sub">
                    Drop the model folder or every texture file. File names are matched automatically.
                  </p>
                </div>
                <span className={`badge ${missingPaths.length === 0 ? 'ok' : 'warn'}`}>
                  {textureFiles.length} file(s) loaded
                </span>
              </div>

              <Dropzone
                title="Drop textures or a texture folder"
                hint="PNG, JPG, BMP, WebP and GIF. TGA files are rejected with a clear message."
                accept="image/*,.tga"
                multiple
                folder
                compact
                onFiles={handleTextureFiles}
              />

              {textureError && (
                <div className="alert warn mt-12">
                  <span className="alert-icon">⚠</span>
                  <div>{textureError}</div>
                </div>
              )}

              {missingPaths.length > 0 && (
                <div className="alert error mt-12">
                  <span className="alert-icon">⚠</span>
                  <div>
                    <strong>
                      {missingPaths.length} texture file{missingPaths.length > 1 ? 's are' : ' is'} missing.
                    </strong>{' '}
                    Upload {missingPaths.length > 1 ? 'them' : 'it'} to keep the materials complete.
                    <ul>
                      {missingPaths.map((path) => (
                        <li key={path}>
                          <span className="mono">{path}</span>
                          {' — '}
                          {materialsForTexture(info, path)
                            .map((slot) => slot.materialName)
                            .join(', ')}
                        </li>
                      ))}
                    </ul>
                    {missingMaterialNames && (
                      <div className="small faint mt-8">
                        Affected materials: {Array.from(missingMaterialNames).join(', ') || '—'}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="divider" />

              {textureFiles.length > 0 && (
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                  <span className="small faint">
                    {Array.from(autoByPath.keys()).length} of {requiredTexturePaths(info).length} texture path(s)
                    matched automatically
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      setTextureFiles([]);
                      setOverrides({});
                    }}
                  >
                    Remove all textures
                  </button>
                </div>
              )}

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Material</th>
                      <th>Slot</th>
                      <th>PMX texture</th>
                      <th>Mapped file</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {effective.length === 0 && (
                      <tr>
                        <td colSpan={5} className="faint">
                          This PMX has no texture slots. The model will export with solid materials.
                        </td>
                      </tr>
                    )}
                    {effective.map((entry) => (
                      <tr key={entry.slot.id}>
                        <td>{entry.slot.materialName}</td>
                        <td>
                          <span className="badge">{SLOT_LABEL[entry.slot.kind]}</span>
                        </td>
                        <td className="path-cell mono" title={entry.slot.path ?? entry.slot.note ?? ''}>
                          {entry.slot.path ?? entry.slot.note ?? '—'}
                        </td>
                        <td>
                          {entry.slot.builtIn ? (
                            <span className="faint small">Built-in ramp</span>
                          ) : (
                            <select
                              className="mini"
                              aria-label={`Texture for ${entry.slot.materialName} ${SLOT_LABEL[entry.slot.kind]}`}
                              value={overrides[entry.slot.id] ?? 'auto'}
                              onChange={(event) => {
                                const value = event.target.value;
                                setOverrides((previous) => {
                                  const next = { ...previous };
                                  if (value === 'auto') delete next[entry.slot.id];
                                  else next[entry.slot.id] = value;
                                  return next;
                                });
                              }}
                            >
                              <option value="auto">
                                Auto
                                {autoByPath.get(entry.slot.path ?? '')
                                  ? ` — ${autoByPath.get(entry.slot.path ?? '')?.file.file.name}`
                                  : ' — no match'}
                              </option>
                              {textureFiles.map((file) => (
                                <option key={file.id} value={file.id}>
                                  {file.path}
                                </option>
                              ))}
                              <option value="none">None — no texture</option>
                            </select>
                          )}
                        </td>
                        <td>
                          {entry.status === 'built-in' && <span className="badge">Built-in</span>}
                          {entry.status === 'auto' && entry.tier && (
                            <span className="badge ok">Auto · {TIER_LABEL[entry.tier]}</span>
                          )}
                          {entry.status === 'manual' && <span className="badge cyan">Manual</span>}
                          {entry.status === 'none' && <span className="badge warn">No texture</span>}
                          {entry.status === 'missing' && <span className="badge err">Missing</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {pathConflicts.length > 0 && (
                <div className="alert warn mt-12">
                  <span className="alert-icon">⚠</span>
                  <div>
                    <strong>Conflicting manual mappings.</strong> These PMX texture paths are shared by several
                    slots but you picked different files:
                    <ul>
                      {pathConflicts.map((path) => (
                        <li key={path} className="mono">
                          {path}
                        </li>
                      ))}
                    </ul>
                    The first mapping in the table is used for the whole path. Map every slot of a path to the
                    same file.
                  </div>
                </div>
              )}

              {unmappedSlots.length > 0 && (
                <div className="alert warn mt-12">
                  <span className="alert-icon">⚠</span>
                  <div>
                    <strong>
                      {unmappedSlots.length} slot{unmappedSlots.length > 1 ? 's' : ''} will have no texture.
                    </strong>{' '}
                    The affected materials are exported with their base color and no image.
                    <label className="check mt-8">
                      <input
                        type="checkbox"
                        checked={acknowledged}
                        onChange={(event) => setAcknowledged(event.target.checked)}
                      />
                      <span>
                        I understand. Convert anyway and leave {unmappedSlots.length} texture slot
                        {unmappedSlots.length > 1 ? 's' : ''} empty.
                      </span>
                    </label>
                  </div>
                </div>
              )}
        </div>

        <div className="split mt-16">
          <div className="stack">
            <div className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">
                    <span className="num">3</span> 3D preview
                  </div>
                  <p className="panel-sub">Real three.js scene, orbit and zoom with the mouse.</p>
                </div>
                {building && <span className="spinner small" />}
              </div>

              <ThreePreview
                object={model?.root ?? null}
                onError={setPreviewError}
                hud={
                  info
                    ? [
                        `${formatCount(info.vertexCount)} verts`,
                        `${formatCount(info.faceCount)} tris`,
                        `${info.materialCount} materials`,
                        `${info.boneCount} bones`,
                      ]
                    : ['Drag to orbit', 'Scroll to zoom', 'Right-drag to pan']
                }
                emptyTitle={building ? 'Building the scene…' : 'Preview appears here'}
                emptyHint={
                  building
                    ? 'MMDLoader is parsing the model and decoding textures.'
                    : 'Upload a PMX model to build the scene.'
                }
              />

              {previewError && (
                <div className="alert error mt-12">
                  <span className="alert-icon">✕</span>
                  <div>{previewError}</div>
                </div>
              )}

              {missingPaths.length > 0 && (
                <p className="note mt-8">
                  Missing textures are replaced with a transparent 1×1 placeholder in the preview so the
                  model still builds. They are not embedded in the GLB.
                </p>
              )}

              {buildError && (
                <div className="alert error mt-12">
                  <span className="alert-icon">✕</span>
                  <div>{buildError}</div>
                </div>
              )}

              {stats && (
                <div className="stat-grid mt-12">
                  <div className="stat">
                    <div className="k">Scene meshes</div>
                    <div className="v">{stats.meshes}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Scene triangles</div>
                    <div className="v">{formatCount(stats.triangles)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Bones in scene</div>
                    <div className="v">{formatCount(stats.bones)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Morph targets</div>
                    <div className="v">{formatCount(stats.morphTargets)}</div>
                  </div>
                                </div>
              )}
            </div>
          </div>

          <div className="stack">
            <div className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">
                    <span className="num">4</span> Convert and download
                  </div>
                  <p className="panel-sub">The exporter writes a binary GLB with embedded textures.</p>
                </div>
              </div>

              <StepList steps={steps} />

              <button
                type="button"
                className="btn btn-primary mt-16"
                style={{ width: '100%' }}
                disabled={
                  !model ||
                  !info ||
                  building ||
                  exporting ||
                  (unmappedSlots.length > 0 && !acknowledged)
                }
                onClick={handleConvert}
              >
                {exporting ? <span className="spinner small" /> : <Icon name="download" size={16} />}
                {exporting ? 'Converting…' : 'Convert to GLB'}
              </button>

              {unmappedSlots.length > 0 && !acknowledged && (
                <p className="note mt-8">
                  Confirm the empty texture slots above to enable conversion, or map the files.
                </p>
              )}

              {exportError && (
                <div className="alert error mt-12">
                  <span className="alert-icon">✕</span>
                  <div>{exportError}</div>
                </div>
              )}

              {exportNotes && (
                <div className="alert info mt-12">
                  <span className="alert-icon">ℹ</span>
                  <div>{exportNotes}</div>
                </div>
              )}

              {result && (
                <div className="dl-result mt-16">
                  <div>
                    <div style={{ fontWeight: 600 }}>{result.name}</div>
                    <div className="small muted">
                      {formatBytes(result.report.bytes)} · {result.report.imageCount} image(s) ·{' '}
                      {result.report.nodeCount} nodes · {result.report.morphTargetCount} morph target(s)
                    </div>
                    <div className="small faint">
                      Ready as a Blob in memory. Nothing was uploaded.
                    </div>
                  </div>
                  <button type="button" className="btn btn-primary" onClick={handleDownload}>
                    <Icon name="download" size={16} /> Download .glb
                  </button>
                </div>
              )}

              {result && (
                <p className="note mt-8">
                  Need a smaller file? <a href="#/glb-optimizer">Resize its embedded textures in the GLB Texture Optimizer</a>.
                </p>
              )}
            </div>
          </div>
        </div>
        </>
      )}

      {info && (
        <div className="panel mt-16">
          <div className="panel-head">
            <div>
              <div className="panel-title">
                <Icon name="info" size={16} style={{ color: 'var(--cyan)' }} /> Export coverage
              </div>
              <p className="panel-sub">
                What this pipeline carries into the GLB, and what glTF cannot represent.
              </p>
            </div>
          </div>
          <SupportGrid
            supported={[
              'PMX 2.0 / 2.1 with UTF-16LE text (UTF-8 text is rejected with a clear message)',
              'Geometry, triangle structure and per-material mesh groups',
              'Materials with diffuse color, transparency and the diffuse texture as a PBR base color map',
              'UV0 coordinates and texture images (PNG, JPEG, WebP, BMP) embedded in the GLB',
              'Full bone hierarchy, skeleton and four-weight skin data',
              `Vertex morph targets (${info.morph.vertexMorphs} in this model) as glTF blend shapes`,
              info.additionalUvCount > 0
                ? 'Only UV0 — this model has additional UV sets that will be dropped'
                : 'All UV data present in this PMX',
            ]}
            lost={lost}
          />
        </div>
      )}
    </>
  );
}

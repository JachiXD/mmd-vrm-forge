import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Dropzone, type DroppedFile } from '../components/Dropzone';
import { ThreePreview } from '../components/ThreePreview';
import { StepList, type StepState, type StepStatus } from '../components/StepList';
import { SupportGrid } from '../components/SupportGrid';
import { Icon } from '../components/Icon';
import {
  analyzeGlb,
  estimateOutputSize,
  optimizeVrm,
  PRESETS,
  type OptimizeSettings,
  type PresetName,
  type VrmAnalysis,
} from '../lib/vrmOptimizer';
import { loadVrmPreview, type VrmPreviewObject } from '../lib/vrmPreview';
import { isGlb } from '../lib/glb';
import { downloadBlob, errorMessage, formatBytes, formatCount, stripExtension } from '../lib/utils';

const STEPS: StepState[] = [
  { id: 'read', label: 'Read GLB and VRM data', status: 'idle', detail: 'Waiting for a .vrm file' },
  { id: 'analyze', label: 'Analyze model', status: 'idle', detail: 'Counts, textures and blend shapes' },
  { id: 'textures', label: 'Process textures', status: 'idle', detail: 'Resize and format conversion' },
  { id: 'simplify', label: 'Simplify meshes', status: 'idle', detail: 'meshoptimizer decimation' },
  { id: 'cleanup', label: 'Weld, dedup, prune, quantize', status: 'idle', detail: 'Geometry cleanup' },
  { id: 'write', label: 'Write GLB', status: 'idle', detail: 'Binary glTF output' },
  { id: 'vrm', label: 'Restore VRM extension', status: 'idle', detail: 'VRM metadata and MToon data' },
];

const ORDER = STEPS.map((step) => step.id);

const SIZE_OPTIONS = [4096, 2048, 1024, 512] as const;
const PRESET_NAMES: PresetName[] = ['light', 'balanced', 'aggressive', 'custom'];
const PRESET_LABELS: Record<PresetName, string> = {
  light: 'Light',
  balanced: 'Balanced',
  aggressive: 'Aggressive',
  custom: 'Custom',
};

function Toggle({
  label,
  help,
  checked,
  onChange,
  disabled,
  tag,
}: {
  label: string;
  help: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  tag?: ReactNode;
}) {
  return (
    <div className={`field${disabled ? ' disabled' : ''}`}>
      <div className="field-main">
        <div className="field-label">
          {label} {tag}
        </div>
        <div className="field-help">{help}</div>
      </div>
      <label className="switch">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          aria-label={label}
        />
        <span />
      </label>
    </div>
  );
}

function Slider({
  label,
  help,
  value,
  min,
  max,
  step,
  onChange,
  disabled,
  display,
  tag,
}: {
  label: string;
  help: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  display: string;
  tag?: ReactNode;
}) {
  return (
    <div className={`field${disabled ? ' disabled' : ''}`}>
      <div className="field-main">
        <div className="field-label">
          {label} {tag}
        </div>
        <div className="field-help">{help}</div>
        <div className="range-row mt-8">
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(Number(event.target.value))}
            aria-label={label}
          />
          <span className="value-pill">{display}</span>
        </div>
      </div>
    </div>
  );
}

export function VrmOptimizer() {
  const [file, setFile] = useState<File | null>(null);
  const [fileBytes, setFileBytes] = useState<Uint8Array | null>(null);
  const [analysis, setAnalysis] = useState<VrmAnalysis | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [settings, setSettings] = useState<OptimizeSettings>(PRESETS.balanced);
  const [preset, setPreset] = useState<PresetName>('balanced');
  const [steps, setSteps] = useState<StepState[]>(STEPS);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    bytes: Uint8Array;
    before: VrmAnalysis;
    after: VrmAnalysis;
    warnings: string[];
    name: string;
  } | null>(null);
  const [beforeModel, setBeforeModel] = useState<VrmPreviewObject | null>(null);
  const [afterModel, setAfterModel] = useState<VrmPreviewObject | null>(null);
  const [viewMode, setViewMode] = useState<'before' | 'after'>('before');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const beforeRef = useRef<VrmPreviewObject | null>(null);
  const afterRef = useRef<VrmPreviewObject | null>(null);
  const runningStep = useRef<string>('read');

  const disposeAfter = useCallback(() => {
    afterRef.current?.dispose();
    afterRef.current = null;
    setAfterModel(null);
  }, []);

  const resetResult = useCallback(() => {
    disposeAfter();
    setResult(null);
    setRunError(null);
    setViewMode('before');
    setSteps((previous) =>
      previous.map((step) =>
        ['textures', 'simplify', 'cleanup', 'write', 'vrm'].includes(step.id) && step.status === 'done'
          ? { ...step, status: 'idle', detail: 'Not run yet' }
          : step,
      ),
    );
  }, [disposeAfter]);

  useEffect(
    () => () => {
      beforeRef.current?.dispose();
      afterRef.current?.dispose();
      beforeRef.current = null;
      afterRef.current = null;
    },
    [],
  );

  const advance = useCallback((id: string, detail: string, status: StepStatus = 'running') => {
    runningStep.current = id;
    const current = ORDER.indexOf(id);
    setSteps((previous) =>
      previous.map((step) => {
        const index = ORDER.indexOf(step.id);
        if (index < current) {
          return step.status === 'done' ? step : { ...step, status: 'done' };
        }
        if (index === current) return { ...step, status, detail };
        return step;
      }),
    );
  }, []);

  const handleFiles = async (dropped: DroppedFile[]) => {
    const entry = dropped[0];
    if (!entry) return;
    const name = entry.file.name;
    const stem = stripExtension(name);
    setLoadError(null);
    setPreviewError(null);
    if (!/\.(vrm|glb)$/i.test(name)) {
      setLoadError(`"${name}" is not a .vrm or .glb file. This optimizer accepts VRM avatars and binary glTF models.`);
      return;
    }
    if (entry.file.size > 200 * 1024 * 1024) {
      setLoadError(
        `"${name}" is ${formatBytes(entry.file.size)}. This full re-export pipeline reads the whole model into memory, so a file this large can crash the tab. Use the GLB Texture Optimizer for large files: it streams the GLB and resizes the textures without loading the whole model.`,
      );
      return;
    }

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await entry.file.arrayBuffer());
    } catch (error) {
      setLoadError(`Could not read "${name}": ${errorMessage(error)}`);
      return;
    }
    if (!isGlb(bytes)) {
      setLoadError(`"${name}" is not a binary glTF (.glb) file. Export it as .glb or .vrm first.`);
      return;
    }

    beforeRef.current?.dispose();
    beforeRef.current = null;
    setBeforeModel(null);
    disposeAfter();
    setResult(null);
    setAnalysis(null);
    setRunError(null);
    setViewMode('before');
    setFile(entry.file);
    setFileBytes(bytes);
    setSteps(STEPS);
    setAnalyzing(true);
    advance('read', 'Reading GLB container');

    try {
      const report = await analyzeGlb(bytes);
      setAnalysis(report);
      setSteps([
        {
          id: 'read',
          label: 'Read GLB and VRM data',
          status: 'done',
          detail: report.isVrm
            ? `${report.vrmVersion ?? 'VRM'} extension found`
            : 'Plain glTF — no VRM extension',
        },
        {
          id: 'analyze',
          label: 'Analyze model',
          status: 'done',
          detail: `${formatCount(report.vertexCount)} vertices · ${formatCount(report.triangleCount)} triangles · ${formatCount(
            report.textureCount,
          )} textures`,
        },
        { id: 'textures', label: 'Process textures', status: 'idle', detail: 'Not run yet' },
        { id: 'simplify', label: 'Simplify meshes', status: 'idle', detail: 'Not run yet' },
        { id: 'cleanup', label: 'Weld, dedup, prune, quantize', status: 'idle', detail: 'Not run yet' },
        { id: 'write', label: 'Write GLB', status: 'idle', detail: 'Not run yet' },
        { id: 'vrm', label: 'Restore VRM extension', status: 'idle', detail: 'Not run yet' },
      ]);
      void stem;
    } catch (error) {
      setLoadError(`Analysis of "${name}" failed: ${errorMessage(error)}`);
      setSteps((previous) =>
        previous.map((step) => (step.id === 'analyze' ? { ...step, status: 'error', detail: errorMessage(error) } : step)),
      );
    } finally {
      setAnalyzing(false);
    }
  };

  useEffect(() => {
    if (!fileBytes) return;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    loadVrmPreview(fileBytes)
      .then((model) => {
        if (cancelled) {
          model.dispose();
          return;
        }
        beforeRef.current?.dispose();
        beforeRef.current = model;
        setBeforeModel(model);
      })
      .catch((error) => {
        if (!cancelled) setPreviewError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileBytes]);

  useEffect(() => {
    if (!result) return;
    let cancelled = false;
    setPreviewError(null);
    loadVrmPreview(result.bytes)
      .then((model) => {
        if (cancelled) {
          model.dispose();
          return;
        }
        afterRef.current?.dispose();
        afterRef.current = model;
        setAfterModel(model);
      })
      .catch((error) => {
        if (!cancelled) setPreviewError(`Optimized preview could not be opened: ${errorMessage(error)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [result]);

  const updateSetting = <K extends keyof OptimizeSettings>(key: K, value: OptimizeSettings[K]) => {
    setSettings((previous) => ({ ...previous, [key]: value }));
    setPreset('custom');
    resetResult();
  };

  const applyPreset = (name: PresetName) => {
    setPreset(name);
    if (name !== 'custom') setSettings(PRESETS[name]);
    resetResult();
  };

  const estimate = useMemo(
    () => (analysis ? estimateOutputSize(analysis, settings) : null),
    [analysis, settings],
  );

  const handleRun = async () => {
    if (!fileBytes || !file || !analysis) return;
    resetResult();
    setRunning(true);
    setRunError(null);
    setSteps(
      STEPS.map((step, index) => ({
        ...step,
        status: index === 0 ? 'running' : 'idle',
        detail: index === 0 ? 'Reading input' : step.detail,
      })),
    );
    try {
      const output = await optimizeVrm(fileBytes, settings, (event) => {
        const progress =
          event.value !== undefined && event.total !== undefined && event.total > 0
            ? ` (${event.value}/${event.total})`
            : '';
        advance(event.step, `${event.detail}${progress}`);
      });
      const isVrm = analysis.isVrm;
      const name = `${stripExtension(file.name)}${isVrm ? '.vrm' : '.glb'}`;
      setResult({
        bytes: output.bytes,
        before: output.before,
        after: output.after,
        warnings: output.warnings,
        name,
      });
      const cleanup = [
        settings.weld ? 'weld' : null,
        settings.dedup ? 'dedup' : null,
        settings.prune ? 'prune' : null,
        settings.quantize ? 'quantize' : null,
      ]
        .filter(Boolean)
        .join(', ');
      setSteps(
        STEPS.map((step) => ({
          ...step,
          status: 'done',
          detail:
            step.id === 'read'
              ? analysis.isVrm
                ? `${analysis.vrmVersion ?? 'VRM'} extension found`
                : 'Plain glTF — no VRM extension'
              : step.id === 'analyze'
                ? `${formatCount(output.before.vertexCount)} vertices · ${formatCount(output.before.triangleCount)} triangles`
                : step.id === 'textures'
                  ? output.textureSummary
                  : step.id === 'simplify'
                    ? settings.simplify
                      ? `Simplified to ${Math.round(settings.simplifyRatio * 100)}% of vertices`
                      : 'Skipped'
                    : step.id === 'cleanup'
                      ? cleanup || 'No cleanup selected'
                      : step.id === 'write'
                        ? `${formatBytes(output.after.fileSize)} written`
                        : step.id === 'vrm'
                          ? analysis.isVrm
                            ? 'VRM extension and MToon data restored'
                            : 'Plain glTF — nothing to restore'
                          : step.detail,
        })),
      );
      setViewMode('after');
    } catch (error) {
      const message = errorMessage(error);
      setRunError(message);
      setSteps((previous) =>
        previous.map((step) =>
          step.id === runningStep.current ? { ...step, status: 'error', detail: message } : step,
        ),
      );
    } finally {
      setRunning(false);
    }
  };

  const activeModel = viewMode === 'after' ? afterModel : beforeModel;
  const inputIsVrm = analysis?.isVrm ?? false;
  const savedBytes = result ? result.before.fileSize - result.after.fileSize : 0;
  const savedPercent = result && result.before.fileSize > 0 ? (savedBytes / result.before.fileSize) * 100 : 0;

  return (
    <>
      <div className="tool-head">
        <h1>VRM Optimizer</h1>
        <span className="badge cyan">Client-side</span>
        <span className="badge">glTF-Transform + meshoptimizer</span>
        {analysis && (
          <span className={`badge ${inputIsVrm ? 'ok' : 'warn'}`}>
            {inputIsVrm ? analysis.vrmVersion ?? 'VRM' : 'Plain glTF'}
          </span>
        )}
      </div>
      <p className="lead">
        Upload a VRM avatar, pick a preset, and write a smaller file. The rig, skin weights, blend
        shapes, materials, MToon settings and VRM metadata are kept.
      </p>

      <div className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">
              <span className="num">1</span> Avatar file
            </div>
            <p className="panel-sub">Drop a .vrm avatar. Plain .glb files are accepted too.</p>
          </div>
          {file && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                beforeRef.current?.dispose();
                beforeRef.current = null;
                setBeforeModel(null);
                disposeAfter();
                setFile(null);
                setFileBytes(null);
                setAnalysis(null);
                setResult(null);
                setLoadError(null);
                setPreviewError(null);
                setSteps(STEPS);
              }}
            >
              Clear
            </button>
          )}
        </div>

        {file ? (
          <div className="file-pill">
            <Icon name="cube" size={18} style={{ color: 'var(--cyan)' }} />
            <div className="grow">
              <div className="name">{file.name}</div>
              <div className="meta">
                {formatBytes(file.size)} · {analyzing ? 'analyzing…' : analysis ? 'analyzed locally' : 'local file'}
              </div>
            </div>
            {analyzing ? <span className="spinner small" /> : <span className="badge ok">Loaded</span>}
          </div>
        ) : (
          <>
            <Dropzone
              title="Drop a VRM or GLB avatar here"
              hint="Accepts .vrm and .glb. VRM features need a VRM file."
              accept=".vrm,.glb"
              onFiles={handleFiles}
            />
            <p className="note mt-8">
              Files above 200 MB: use the <a href="#/glb-optimizer">GLB Texture Optimizer</a>. It streams large GLB
              files instead of loading them into one buffer.
            </p>
          </>
        )}

        {loadError && (
          <div className="alert error mt-12">
            <span className="alert-icon">✕</span>
            <div>{loadError}</div>
          </div>
        )}

        {analysis && !analysis.isVrm && (
          <div className="alert warn mt-12">
            <span className="alert-icon">⚠</span>
            <div>
              <strong>This is a plain glTF file.</strong> It has no VRM humanoid, expression, spring bone or
              license data, so those VRM-only features cannot be preserved. The optimizer still works on the
              mesh and textures.
            </div>
          </div>
        )}

        {analysis && (
          <div className="stat-grid mt-16">
            <div className="stat">
              <div className="k">File size</div>
              <div className="v">{formatBytes(analysis.fileSize)}</div>
            </div>
            <div className="stat">
              <div className="k">Vertices</div>
              <div className="v">{formatCount(analysis.vertexCount)}</div>
            </div>
            <div className="stat">
              <div className="k">Triangles</div>
              <div className="v">{formatCount(analysis.triangleCount)}</div>
            </div>
            <div className="stat">
              <div className="k">Meshes</div>
              <div className="v">
                {analysis.meshCount}
                <small>
                  {analysis.primitiveCount} primitive{analysis.primitiveCount === 1 ? '' : 's'}
                </small>
              </div>
            </div>
            <div className="stat">
              <div className="k">Materials</div>
              <div className="v">{formatCount(analysis.materialCount)}</div>
            </div>
            <div className="stat">
              <div className="k">Textures</div>
              <div className="v">{formatCount(analysis.textureCount)}</div>
            </div>
            <div className="stat">
              <div className="k">Bones</div>
              <div className="v">{formatCount(analysis.boneCount)}</div>
            </div>
            <div className="stat">
              <div className="k">Morph targets</div>
              <div className="v">
                {formatCount(analysis.morphTargetCount)}
                {analysis.expressionCount > 0 && (
                  <small>
                    {analysis.expressionCount} expression{analysis.expressionCount === 1 ? '' : 's'}
                  </small>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {analysis && (
        <div className="split mt-16">
          <div className="stack">
            <div className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">
                    <span className="num">2</span> Settings
                  </div>
                  <p className="panel-sub">Every control changes the real pipeline.</p>
                </div>
              </div>

              <div style={{ marginBottom: 12 }}>
                <input
                  type="range"
                  min={0}
                  max={3}
                  step={1}
                  value={Math.max(0, PRESET_NAMES.indexOf(preset))}
                  onChange={(event) => applyPreset(PRESET_NAMES[Number(event.target.value)])}
                  aria-label="Quality preset"
                />
                <div className="preset-labels">
                  {PRESET_NAMES.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={preset === name ? 'active' : ''}
                      onClick={() => applyPreset(name)}
                    >
                      {PRESET_LABELS[name]}
                    </button>
                  ))}
                </div>
              </div>
              <p className="note" style={{ marginBottom: 12 }}>
                {preset === 'light' && 'Texture resize to 4096px only. No geometry changes.'}
                {preset === 'balanced' && 'Resize above 2048px, WebP, light simplification and cleanup.'}
                {preset === 'aggressive' && 'Resize to 1024px, stronger simplification, smaller textures.'}
                {preset === 'custom' && 'Your own combination of the controls below.'}
              </p>

              <Toggle
                label="Compress textures"
                help="Resize and re-encode images in the browser. Off copies every texture unchanged."
                checked={settings.compressTextures}
                onChange={(value) => updateSetting('compressTextures', value)}
                tag={<span className="badge warn">Quality change</span>}
              />

              <div className={`field${!settings.compressTextures ? ' disabled' : ''}`}>
                <div className="field-main">
                  <div className="field-label">
                    Resize limit <span className="badge warn">Downsamples</span>
                  </div>
                  <div className="field-help">Largest side of every texture after resizing.</div>
                </div>
                <select
                  className="mini"
                  style={{ maxWidth: 130 }}
                  value={settings.resizeMax}
                  disabled={!settings.compressTextures}
                  onChange={(event) => updateSetting('resizeMax', Number(event.target.value) as 4096)}
                  aria-label="Texture resize limit"
                >
                  {SIZE_OPTIONS.map((size) => (
                    <option key={size} value={size}>
                      {size}px
                    </option>
                  ))}
                </select>
              </div>

              <div className={`field${!settings.compressTextures ? ' disabled' : ''}`}>
                <div className="field-main">
                  <div className="field-label">Texture format</div>
                  <div className="field-help">
                    WebP is a real browser encode and needs a WebP-capable viewer. KTX2 is not implemented.
                  </div>
                </div>
                <select
                  className="mini"
                  style={{ maxWidth: 165 }}
                  value={settings.format}
                  disabled={!settings.compressTextures}
                  onChange={(event) => updateSetting('format', event.target.value as 'keep' | 'webp')}
                  aria-label="Texture format"
                >
                  <option value="keep">Keep original</option>
                  <option value="webp">WebP</option>
                  <option value="ktx2" disabled>
                    KTX2 — not supported
                  </option>
                </select>
              </div>

              <Slider
                label="WebP quality"
                help="Only used when the output format is WebP."
                value={settings.quality}
                min={0.4}
                max={1}
                step={0.02}
                onChange={(value) => updateSetting('quality', value)}
                disabled={!settings.compressTextures || settings.format !== 'webp'}
                display={`${Math.round(settings.quality * 100)}%`}
                tag={<span className="badge warn">Lossy</span>}
              />

              <div className="divider" />

              <Toggle
                label="Simplify meshes"
                help="meshoptimizer decimation. The run is blocked if blend shape targets would be removed."
                checked={settings.simplify}
                onChange={(value) => updateSetting('simplify', value)}
                tag={<span className="badge warn">Changes topology</span>}
              />

              <Slider
                label="Detail to keep"
                help="Ratio of vertices kept after simplification."
                value={settings.simplifyRatio}
                min={0.15}
                max={0.95}
                step={0.05}
                onChange={(value) => updateSetting('simplifyRatio', value)}
                disabled={!settings.simplify}
                display={`${Math.round(settings.simplifyRatio * 100)}%`}
              />

              <Toggle
                label="Weld vertices"
                help="Merges identical vertices inside primitives. Keeps UV seams intact."
                checked={settings.weld}
                onChange={(value) => updateSetting('weld', value)}
                tag={<span className="badge ok">Lossless</span>}
              />
              <Toggle
                label="Dedup accessors"
                help="Removes duplicate vertex buffers. No visual change."
                checked={settings.dedup}
                onChange={(value) => updateSetting('dedup', value)}
                tag={<span className="badge ok">Lossless</span>}
              />
              <Toggle
                label="Prune unused materials and textures"
                help="Removes resources no primitive uses. Textures referenced by the VRM block are kept."
                checked={settings.prune}
                onChange={(value) => updateSetting('prune', value)}
                tag={<span className="badge ok">No quality change</span>}
              />
              <Toggle
                label="Quantize mesh attributes"
                help="Stores positions, normals and UVs with fewer bits. Adds KHR_mesh_quantization."
                checked={settings.quantize}
                onChange={(value) => updateSetting('quantize', value)}
                tag={<span className="badge warn">Small precision loss</span>}
              />
            </div>

            {analysis.textures.length > 0 && (
              <div className="panel">
                <div className="panel-head">
                  <div>
                    <div className="panel-title">Textures</div>
                    <p className="panel-sub">Real resolution and embedded byte size.</p>
                  </div>
                  <span className="badge">{analysis.textureCount}</span>
                </div>
                <div className="table-wrap" style={{ maxHeight: 320 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Resolution</th>
                        <th>Size</th>
                        <th>Format</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analysis.textures.map((texture) => (
                        <tr key={texture.index}>
                          <td className="path-cell" title={texture.name}>
                            {texture.name}
                          </td>
                          <td className="tabular">
                            {texture.width && texture.height
                              ? `${texture.width} × ${texture.height}`
                              : 'not decoded'}
                          </td>
                          <td className="tabular">{formatBytes(texture.bytes)}</td>
                          <td className="faint">{texture.mimeType.replace('image/', '')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          <div className="stack">
            <div className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">
                    <span className="num">3</span> Before / after preview
                  </div>
                  <p className="panel-sub">Rendered with the model's real VRM materials.</p>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${viewMode === 'before' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setViewMode('before')}
                    disabled={!beforeModel}
                  >
                    Before
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${viewMode === 'after' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setViewMode('after')}
                    disabled={!afterModel}
                  >
                    After
                  </button>
                </div>
              </div>

              <ThreePreview
                object={activeModel?.root ?? null}
                onFrame={(delta) => activeModel?.vrm?.update(delta)}
                onError={setPreviewError}
                emptyTitle={previewLoading ? 'Loading avatar…' : 'Preview appears here'}
                emptyHint={
                  previewLoading
                    ? 'three-vrm is reading the GLB and its materials.'
                    : 'Upload a VRM avatar to build the preview.'
                }
                hud={
                  activeModel
                    ? [
                        viewMode === 'after' ? 'Optimized' : 'Original',
                        `${formatCount(activeModel.triangleCount)} tris`,
                        `${activeModel.boneCount} bones`,
                        `${activeModel.materialCount} materials`,
                      ]
                    : ['Drag to orbit', 'Scroll to zoom', 'Right-drag to pan']
                }
              />

              {previewError && (
                <div className="alert warn mt-12">
                  <span className="alert-icon">⚠</span>
                  <div>{previewError}</div>
                </div>
              )}

              <p className="note mt-8">
                The preview uses @pixiv/three-vrm with the model's MToon materials. It is a visual check, not
                a game-engine validation.
              </p>
            </div>

            <div className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">
                    <span className="num">4</span> Estimate and run
                  </div>
                  <p className="panel-sub">The estimate uses the operations above. It is not a promise.</p>
                </div>
              </div>

              {estimate && (
                <div className="est">
                  <div>
                    <div className="k faint small">Estimated output</div>
                    <div className="big">{formatBytes(estimate.totalBytes)}</div>
                    <div className="small faint">
                      from {formatBytes(analysis.fileSize)}
                      {estimate.totalBytes < analysis.fileSize
                        ? ` · about ${Math.round((1 - estimate.totalBytes / analysis.fileSize) * 100)}% smaller`
                        : ' · may grow'}
                    </div>
                  </div>
                  <div className="note">
                    Textures ≈ {formatBytes(estimate.textureBytes)} · geometry ≈{' '}
                    {formatBytes(estimate.geometryBytes)}. {estimate.textureNotes.join(' ')} Estimate only.
                  </div>
                </div>
              )}

              <button
                type="button"
                className="btn btn-primary mt-16"
                style={{ width: '100%' }}
                disabled={running || analyzing || !analysis}
                onClick={handleRun}
              >
                {running ? <span className="spinner small" /> : <Icon name="sliders" size={16} />}
                {running ? 'Optimizing…' : 'Optimize VRM'}
              </button>

              <div className="divider" />
              <StepList steps={steps} />

              {runError && (
                <div className="alert error mt-12">
                  <span className="alert-icon">✕</span>
                  <div>{runError}</div>
                </div>
              )}

              {result && (
                <>
                  <div className="dl-result mt-16">
                    <div>
                      <div style={{ fontWeight: 600 }}>{result.name}</div>
                      <div className="small muted">
                        {formatBytes(result.after.fileSize)} · saved {formatBytes(Math.max(0, savedBytes))}
                        {savedPercent > 0 ? ` (${savedPercent.toFixed(1)}%)` : ''}
                      </div>
                      <div className="small faint">
                        {formatCount(result.after.vertexCount)} vertices ·{' '}
                        {formatCount(result.after.triangleCount)} triangles ·{' '}
                        {formatCount(result.after.textureCount)} texture
                        {result.after.textureCount === 1 ? '' : 's'} ·{' '}
                        {formatCount(result.after.morphTargetCount)} morph target
                        {result.after.morphTargetCount === 1 ? '' : 's'}
                      </div>
                      {savedBytes < 0 && (
                        <div className="small" style={{ color: 'var(--warn)' }}>
                          The output is larger than the input.
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() =>
                        downloadBlob(
                          new Blob([result.bytes.slice().buffer as ArrayBuffer], { type: 'model/gltf-binary' }),
                          result.name,
                        )
                      }
                    >
                      <Icon name="download" size={16} /> Download {analysis.isVrm ? '.vrm' : '.glb'}
                    </button>
                  </div>

                  {result.warnings.length > 0 && (
                    <div className="alert info mt-12">
                      <span className="alert-icon">ℹ</span>
                      <div>
                        <ul style={{ margin: 0, paddingLeft: 16 }}>
                          {result.warnings.map((warning) => (
                            <li key={warning}>{warning}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}

                  <div className="stat-grid mt-12">
                    <div className="stat">
                      <div className="k">Before</div>
                      <div className="v">{formatBytes(result.before.fileSize)}</div>
                    </div>
                    <div className="stat">
                      <div className="k">After</div>
                      <div className="v">{formatBytes(result.after.fileSize)}</div>
                    </div>
                    <div className="stat">
                      <div className="k">VRM block</div>
                      <div className="v" style={{ fontSize: 13 }}>
                        {result.after.isVrm ? 'Kept' : 'Not present'}
                      </div>
                    </div>
                    <div className="stat">
                      <div className="k">Expressions</div>
                      <div className="v">{result.after.expressionCount}</div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {analysis && (
        <div className="panel mt-16">
          <div className="panel-head">
            <div>
              <div className="panel-title">
                <Icon name="shield" size={16} style={{ color: 'var(--cyan)' }} /> Compatibility report
              </div>
              <p className="panel-sub">What the optimizer keeps, and what can change.</p>
            </div>
          </div>
          <SupportGrid
            supported={[
              'Textures: real resize and WebP encoding, with MToon texture references kept',
              'Rig and bone hierarchy, skin weights, and humanoid node references',
              'Blend shapes and expressions; the run is blocked if simplification would remove targets',
              'Materials, alpha modes, double-sided flags and MToon settings',
              'VRM metadata, license fields and the VRM extension block',
              'Node names, scene structure and texture coordinate sets',
            ]}
            lost={[
              'KTX2 / Basis compression is not implemented in this build and is marked not supported.',
              'WebP output needs a viewer with WebP support (three.js and most engines have it).',
              'Mesh simplification changes topology and can soften small details.',
              'Quantization adds KHR_mesh_quantization and slightly reduces position / UV precision.',
              'Prune removes unused materials and textures. Textures used only by MToon are protected.',
              'Spring bone physics, MToon outlines and expressions are preserved as data, but this tool does not visually validate every engine-specific behavior.',
            ]}
          />
        </div>
      )}
    </>
  );
}

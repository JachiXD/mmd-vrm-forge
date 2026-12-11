import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icon';
import { StepList, type StepState } from './StepList';
import { downloadBlob, errorMessage, formatBytes, formatCount, stripExtension } from '../lib/utils';
import {
  GEOMETRY_PRESETS,
  SIMPLIFY_OPTIONS,
  STRENGTH_LABELS,
  estimateGeometry,
  recommendSettings,
  simplifyRatio,
  type GeometryAnalysis,
  type GeometrySettings,
  type StrengthName,
} from '../lib/glbGeometry';
import {
  GeometryCancelledError,
  GeometryOptimizerClient,
  type GeometryProgress,
  type GeometryResult,
} from '../lib/geometryOptimizerClient';

const STEPS: StepState[] = [
  { id: 'read', label: 'Read and analyze', status: 'idle', detail: 'Texture and geometry breakdown' },
  { id: 'cleanup', label: 'Clean up data', status: 'idle', detail: 'Unused data, duplicates, weld' },
  { id: 'simplify', label: 'Simplify meshes', status: 'idle', detail: 'Morph-target meshes are kept' },
  { id: 'compress', label: 'Quantize and compress', status: 'idle', detail: 'Draco or meshopt' },
  { id: 'write', label: 'Write GLB', status: 'idle', detail: 'Rigging and expressions checked' },
];

const STRENGTH_ORDER: Array<Exclude<StrengthName, 'custom'>> = ['light', 'balanced', 'maximum'];
const POSITION_BITS = [16, 14, 12] as const;
const NORMAL_BITS = [12, 10, 8] as const;
const UV_BITS = [12, 10, 8] as const;

interface Props {
  file: File | null;
  onUseForTextures?: (file: File) => void;
}

function percent(value: number): string {
  if (!Number.isFinite(value)) return '0%';
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

function compressionLabel(settings: GeometrySettings): string {
  if (settings.compression === 'draco') return 'Draco';
  if (settings.compression === 'meshopt') return 'Meshopt';
  return 'None';
}

function simplifyLabel(settings: GeometrySettings): string {
  const ratio = simplifyRatio(settings);
  return ratio > 0 ? `−${Math.round(ratio * 100)}% triangles` : 'No simplification';
}

export function GeometryPanel({ file, onUseForTextures }: Props) {
  const [analysis, setAnalysis] = useState<GeometryAnalysis | null>(null);
  const [settings, setSettings] = useState<GeometrySettings>(GEOMETRY_PRESETS.balanced);
  const [phase, setPhase] = useState<'idle' | 'analyzing' | 'ready' | 'running' | 'done'>('idle');
  const [progress, setProgress] = useState<GeometryProgress | null>(null);
  const [steps, setSteps] = useState<StepState[]>(STEPS);
  const [result, setResult] = useState<GeometryResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clientRef = useRef<GeometryOptimizerClient | null>(null);
  const aliveRef = useRef(true);

  const client = useCallback(() => {
    if (!clientRef.current) clientRef.current = new GeometryOptimizerClient();
    return clientRef.current;
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clientRef.current?.dispose();
      clientRef.current = null;
    };
  }, []);

  const patchStep = useCallback((id: string, patch: Partial<StepState>) => {
    setSteps((previous) => previous.map((step) => (step.id === id ? { ...step, ...patch } : step)));
  }, []);

  useEffect(() => {
    if (!file) {
      setAnalysis(null);
      setPhase('idle');
      setResult(null);
      setProgress(null);
      setError(null);
      setSteps(STEPS);
      return;
    }
    let active = true;
    const current = client();
    setAnalysis(null);
    setResult(null);
    setError(null);
    setProgress(null);
    setPhase('analyzing');
    setSteps([
      { id: 'read', label: 'Read and analyze', status: 'running', detail: 'Reading the glTF JSON' },
      ...STEPS.slice(1),
    ]);
    current
      .analyze(file, (event) => {
        if (!active) return;
        setProgress(event);
        patchStep('read', { status: 'running', detail: event.detail });
      })
      .then((report) => {
        if (!active) return;
        setAnalysis(report);
        setProgress(null);
        setPhase('ready');
        setSteps(STEPS.map((step) => (step.id === 'read'
          ? { ...step, status: 'done', detail: `${formatBytes(report.fileSize)} · ${formatCount(report.vertexCount)} vertices` }
          : step)));
      })
      .catch((caught) => {
        if (!active) return;
        setPhase('idle');
        setError(errorMessage(caught));
      });
    return () => {
      active = false;
      current.cancel();
    };
  }, [file, client, patchStep]);

  const recommendation = useMemo(() => (analysis ? recommendSettings(analysis) : null), [analysis]);
  const estimate = useMemo(
    () => (analysis ? estimateGeometry(analysis, settings) : null),
    [analysis, settings],
  );

  const update = (patch: Partial<GeometrySettings>) => {
    setResult(null);
    setError(null);
    setSettings((previous) => ({ ...previous, ...patch, strength: patch.strength ?? 'custom' }));
  };

  const applyStrength = (name: Exclude<StrengthName, 'custom'>) => {
    setResult(null);
    setError(null);
    setSettings({ ...GEOMETRY_PRESETS[name] });
  };

  const applyRecommendation = () => {
    if (!recommendation) return;
    setResult(null);
    setError(null);
    setSettings({ ...recommendation.settings });
  };

  const reset = () => {
    setResult(null);
    setError(null);
    setProgress(null);
    setSettings(GEOMETRY_PRESETS.balanced);
    setPhase(analysis ? 'ready' : 'idle');
    setSteps(STEPS.map((step) => (step.id === 'read' && analysis
      ? { ...step, status: 'done', detail: `${formatBytes(analysis.fileSize)} · ${formatCount(analysis.vertexCount)} vertices` }
      : step)));
  };

  const cancel = () => {
    client().cancel();
    setProgress(null);
    setPhase(result ? 'done' : 'ready');
    patchStep('simplify', { status: 'idle', detail: 'Cancelled by the user' });
    patchStep('compress', { status: 'idle', detail: 'Cancelled by the user' });
  };

  const run = async () => {
    if (!file || !analysis) return;
    setResult(null);
    setError(null);
    setPhase('running');
    setSteps([
      { id: 'read', label: 'Read and analyze', status: 'done', detail: formatBytes(analysis.fileSize) },
      { id: 'cleanup', label: 'Clean up data', status: 'running', detail: 'Starting' },
      { id: 'simplify', label: 'Simplify meshes', status: 'idle', detail: 'Waiting' },
      { id: 'compress', label: 'Quantize and compress', status: 'idle', detail: 'Waiting' },
      { id: 'write', label: 'Write GLB', status: 'idle', detail: 'Waiting' },
    ]);
    try {
      const output = await client().process(file, settings, (event) => {
        if (!aliveRef.current) return;
        setProgress(event);
        patchStep(event.step, { status: 'running', detail: event.detail });
      });
      if (!aliveRef.current) return;
      setResult(output);
      setProgress(null);
      setPhase('done');
      setSteps([
        { id: 'read', label: 'Read and analyze', status: 'done', detail: `${formatBytes(output.originalSize)} input` },
        { id: 'cleanup', label: 'Clean up data', status: 'done', detail: 'Unused data and duplicates removed' },
        { id: 'simplify', label: 'Simplify meshes', status: 'done', detail: simplifyLabel(settings) },
        { id: 'compress', label: 'Quantize and compress', status: 'done', detail: `${compressionLabel(settings)} · ${settings.positionBits}-bit positions` },
        { id: 'write', label: 'Write GLB', status: 'done', detail: `${formatBytes(output.outputSize)} written` },
      ]);
    } catch (caught) {
      if (!aliveRef.current) return;
      if (caught instanceof GeometryCancelledError) {
        setPhase('ready');
        setProgress(null);
        patchStep('compress', { status: 'idle', detail: 'Cancelled by the user' });
        return;
      }
      setError(
        caught instanceof Error && caught.name === 'MemoryError'
          ? `${caught.message} Close other tabs, free memory and try again. The model was not changed.`
          : errorMessage(caught),
      );
      setPhase('ready');
      setProgress(null);
      patchStep('write', { status: 'error', detail: errorMessage(caught) });
    }
  };

  const download = () => {
    if (!result || !file) return;
    downloadBlob(result.blob, `${stripExtension(file.name)}-geometry-optimized.glb`);
  };

  const busy = phase === 'running' || phase === 'analyzing';
  const savedBytes = result ? Math.max(0, result.originalSize - result.outputSize) : 0;
  const savedPercent = result && result.originalSize > 0 ? (savedBytes / result.originalSize) * 100 : 0;
  const geometrySaved = result ? Math.max(0, result.geometryBefore - result.geometryAfter) : 0;
  const geometryPercent = result && result.geometryBefore > 0
    ? (geometrySaved / result.geometryBefore) * 100
    : 0;
  const vertexPercent = result && result.vertexBefore > 0
    ? ((result.vertexBefore - result.vertexAfter) / result.vertexBefore) * 100
    : 0;
  const trianglePercent = result && result.triangleBefore > 0
    ? ((result.triangleBefore - result.triangleAfter) / result.triangleBefore) * 100
    : 0;

  if (!file) {
    return (
      <div className="panel mt-16">
        <div className="panel-head">
          <div>
            <div className="panel-title">
              <span className="num">2</span> Geometry optimization
            </div>
            <p className="panel-sub">
              Mesh simplification, Draco or meshopt compression, vertex precision and buffer cleanup with
              glTF-Transform. Load a GLB above to start.
            </p>
          </div>
          <span className="badge">glTF-Transform</span>
        </div>
        <div className="alert info">
          <span className="alert-icon">ℹ</span>
          <div>
            Geometry optimization runs on the file you loaded. Texture optimization stays in its own section
            below.
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="panel mt-16">
        <div className="panel-head">
          <div>
            <div className="panel-title">
              <span className="num">2</span> Geometry optimization
            </div>
            <p className="panel-sub">
              Reduce vertex data, indices and animation buffers. Rigging, morph targets, materials and UVs are
              checked before the download is offered.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="badge cyan">glTF-Transform</span>
            {result && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={reset}>
                Reset to original
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="alert error">
            <span className="alert-icon">✕</span>
            <div>{error}</div>
          </div>
        )}

        {phase === 'analyzing' && !analysis && (
          <div className="alert info">
            <span className="alert-icon">ℹ</span>
            <div>{progress?.detail ?? 'Analyzing the GLB structure…'}</div>
          </div>
        )}

        {analysis && (
          <>
            <div className="panel-title mt-16" style={{ fontSize: 13 }}>
              What fills this file
            </div>
            <p className="panel-sub">
              Measured from the JSON and buffer views. Non-texture data is split by purpose, not assumed to be
              geometry.
            </p>
            <div className="table-wrap mt-8">
              <table>
                <thead>
                  <tr>
                    <th>Data</th>
                    <th>Size</th>
                    <th>Share of file</th>
                    <th style={{ width: '38%' }} />
                  </tr>
                </thead>
                <tbody>
                  {analysis.categories.map((category) => (
                    <tr key={category.key}>
                      <td>{category.label}</td>
                      <td className="tabular">{formatBytes(category.bytes)}</td>
                      <td className="tabular">{percent(category.percent)}</td>
                      <td>
                        <div className="progress-track" style={{ margin: 0 }}>
                          <div
                            className="progress-fill"
                            style={{
                              width: `${Math.max(category.bytes > 0 ? 1 : 0, Math.min(100, category.percent))}%`,
                              background:
                                category.key === 'textures'
                                  ? 'var(--warn)'
                                  : category.key === 'other'
                                    ? 'var(--err)'
                                    : undefined,
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {analysis.warnings.length > 0 && (
              <div className="alert info mt-12">
                <span className="alert-icon">ℹ</span>
                <div>
                  {analysis.warnings.map((warning) => (
                    <div key={warning}>{warning}</div>
                  ))}
                </div>
              </div>
            )}

            {recommendation && (
              <div className="alert info mt-12">
                <span className="alert-icon">★</span>
                <div>
                  <strong>Recommended for this file:</strong> {recommendation.reason}
                  <div className="small faint mt-8">
                    {compressionLabel(recommendation.settings)} · {simplifyLabel(recommendation.settings)} ·{' '}
                    {recommendation.settings.positionBits}-bit positions · {recommendation.settings.normalBits}-bit normals
                  </div>
                  <button type="button" className="btn btn-sm mt-8" onClick={applyRecommendation}>
                    Apply recommendation
                  </button>
                </div>
              </div>
            )}

            <div className="panel-title mt-16" style={{ fontSize: 13 }}>
              Optimization strength
            </div>
            <div className="segmented mt-8" role="tablist" aria-label="Optimization strength">
              {STRENGTH_ORDER.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={settings.strength === name}
                  className={settings.strength === name ? 'active' : ''}
                  onClick={() => applyStrength(name)}
                >
                  {STRENGTH_LABELS[name]}
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={settings.strength === 'custom'}
                className={settings.strength === 'custom' ? 'active' : ''}
                onClick={() => update({ strength: 'custom' })}
              >
                Custom
              </button>
            </div>

            <details className="opt-group mt-12" open>
              <summary>Mesh simplification</summary>
              <div className="field">
                <div className="field-main">
                  <div className="field-label">Reduce triangle count</div>
                  <div className="field-help">
                    Meshes with morph targets are never simplified, so facial expressions keep their exact
                    topology.
                  </div>
                </div>
                <select
                  className="mini"
                  aria-label="Mesh simplification"
                  value={settings.simplify}
                  onChange={(event) => update({ simplify: event.target.value as GeometrySettings['simplify'] })}
                >
                  {SIMPLIFY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              {settings.simplify === 'custom' && (
                <div className="field">
                  <div className="field-main">
                    <div className="field-label">Custom reduction</div>
                    <div className="field-help">Percentage of triangles to remove, 0 to 95.</div>
                    <div className="range-row mt-8">
                      <input
                        type="range"
                        min={0}
                        max={95}
                        step={1}
                        value={settings.customReduction}
                        onChange={(event) => update({ customReduction: Number(event.target.value) })}
                        aria-label="Custom triangle reduction percentage"
                      />
                      <span className="value-pill">{settings.customReduction}%</span>
                    </div>
                  </div>
                </div>
              )}
            </details>

            <details className="opt-group mt-8" open>
              <summary>Geometry compression</summary>
              <div className="field">
                <div className="field-main">
                  <div className="field-label">Compression format</div>
                  <div className="field-help">
                    Draco and Meshopt are never applied to the same geometry. Both are standard glTF 2.0
                    extensions and load in common viewers.
                  </div>
                </div>
                <select
                  className="mini"
                  aria-label="Geometry compression"
                  value={settings.compression}
                  onChange={(event) => update({ compression: event.target.value as GeometrySettings['compression'] })}
                >
                  <option value="none">None</option>
                  <option value="draco">Draco</option>
                  <option value="meshopt">Meshopt</option>
                </select>
              </div>
              {analysis.hasMeshopt && (
                <div className="alert warn mt-8">
                  <span className="alert-icon">⚠</span>
                  <div>This file already uses meshopt. It is decoded first, then compressed again with the settings above.</div>
                </div>
              )}
              {settings.compression === 'meshopt' && (
                <p className="note">
                  Meshopt keeps morph targets, skin weights and animation keyframes, and works with quantized
                  attributes. It is the safest choice for character models.
                </p>
              )}
              {settings.compression === 'draco' && (
                <p className="note">
                  Draco usually gives the smallest geometry. It keeps morph targets and skinning, but viewers
                  must load the Draco decoder.
                </p>
              )}
            </details>

            <details className="opt-group mt-8">
              <summary>Vertex precision</summary>
              <div className="field">
                <div className="field-main">
                  <div className="field-label">Vertex position precision</div>
                  <div className="field-help">Lower values are smaller. 16-bit is usually enough for a character.</div>
                </div>
                <select
                  className="mini"
                  aria-label="Vertex position precision"
                  value={settings.positionBits}
                  onChange={(event) => update({ positionBits: Number(event.target.value) })}
                >
                  {POSITION_BITS.map((bits) => (
                    <option key={bits} value={bits}>
                      {bits}-bit
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <div className="field-main">
                  <div className="field-label">Normal precision</div>
                  <div className="field-help">8-bit can show banding on smooth shading.</div>
                </div>
                <select
                  className="mini"
                  aria-label="Normal precision"
                  value={settings.normalBits}
                  onChange={(event) => update({ normalBits: Number(event.target.value) })}
                >
                  {NORMAL_BITS.map((bits) => (
                    <option key={bits} value={bits}>
                      {bits}-bit
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <div className="field-main">
                  <div className="field-label">UV precision</div>
                  <div className="field-help">Higher precision keeps small texture details aligned.</div>
                </div>
                <select
                  className="mini"
                  aria-label="UV precision"
                  value={settings.uvBits}
                  onChange={(event) => update({ uvBits: Number(event.target.value) })}
                >
                  {UV_BITS.map((bits) => (
                    <option key={bits} value={bits}>
                      {bits}-bit
                    </option>
                  ))}
                </select>
              </div>
            </details>

            <details className="opt-group mt-8">
              <summary>Additional optimizations</summary>
              {[
                ['removeUnusedAttributes', 'Remove unused vertex attributes', 'Drops attributes that no material or shader reads.'],
                ['removeRedundant', 'Remove redundant data', 'Deduplicates identical accessors and buffer views.'],
                ['mergeVertices', 'Merge duplicate vertices where safe', 'Welds bitwise identical vertices. Indices and weights are rewritten together.'],
                ['optimizeIndices', 'Optimize index buffers', 'Reorders triangles for a compact vertex stream and a better GPU cache.'],
                ['removeUnusedData', 'Remove unused mesh data', 'Deletes accessors, meshes and skins that no scene, node or animation uses.'],
                ['optimizeAlignment', 'Optimize buffer alignment', 'Pads every buffer view to 4 bytes so viewers can read it directly.'],
              ].map(([key, label, help]) => (
                <div className="field" key={key}>
                  <div className="field-main">
                    <div className="field-label">{label}</div>
                    <div className="field-help">{help}</div>
                  </div>
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={Boolean(settings[key as keyof GeometrySettings])}
                      onChange={(event) => update({ [key]: event.target.checked } as Partial<GeometrySettings>)}
                      aria-label={label}
                    />
                    <span />
                  </label>
                </div>
              ))}
            </details>

            <div className="est mt-16">
              <div>
                <div className="small faint">Estimated size with these settings</div>
                <div className="big">{estimate ? formatBytes(estimate.totalBytes) : '—'}</div>
                <div className="small muted">
                  {estimate
                    ? `${analysis.hasDraco ? 'Compressed input' : 'Geometry'} ${formatBytes(analysis.geometryBytes)} → ${formatBytes(estimate.geometryBytes)} · ${formatCount(estimate.triangleCount)} triangles`
                    : 'Waiting for analysis'}
                </div>
              </div>
              <div className="note">
                {estimate
                  ? `Estimated visual impact: ${estimate.quality}. ${estimate.qualityNote}. The real result is measured after the run.`
                  : 'The estimate uses the measured structure of this file.'}
              </div>
            </div>

            {progress && (
              <div className="mt-12">
                <div className="small muted">{progress.detail}</div>
                {progress.value !== undefined && progress.total ? (
                  <div className="progress-track">
                    <div
                      className="progress-fill"
                      style={{ width: `${Math.min(100, (progress.value / progress.total) * 100)}%` }}
                    />
                  </div>
                ) : null}
              </div>
            )}

            <p className="note mt-12">
              Geometry optimization reads the whole file into browser memory. For models above about 600 MB,
              use the Texture optimization section first, because it streams from disk. Files above 1536 MB
              stop with a clear memory message.
            </p>

            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1 }}
                disabled={busy}
                onClick={run}
              >
                {phase === 'running' ? <span className="spinner small" /> : <Icon name="cube" size={16} />}
                {phase === 'running' ? 'Optimizing geometry…' : 'Optimize geometry'}
              </button>
              {phase === 'running' && (
                <button type="button" className="btn btn-danger" onClick={cancel}>
                  Cancel safely
                </button>
              )}
            </div>

            <div className="divider" />
            <StepList steps={steps} />
          </>
        )}
      </div>

      {result && file && analysis && (
        <div className="panel mt-16">
          <div className="panel-head">
            <div>
              <div className="panel-title">
                <span className="num">3</span> Geometry result
              </div>
              <p className="panel-sub">Measured from the optimized file, not estimated.</p>
            </div>
            <span className={`badge ${result.outputSize < result.originalSize ? 'ok' : 'warn'}`}>
              {result.outputSize < result.originalSize ? `${percent(savedPercent)} smaller` : 'Larger than original'}
            </span>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Measure</th>
                  <th>Original</th>
                  <th>Optimized</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>GLB size</td>
                  <td className="tabular">{formatBytes(result.originalSize)}</td>
                  <td className="tabular">{formatBytes(result.outputSize)}</td>
                  <td className="tabular">{formatBytes(savedBytes)} saved ({percent(savedPercent)})</td>
                </tr>
                <tr>
                  <td>Geometry data</td>
                  <td className="tabular">{formatBytes(result.geometryBefore)}</td>
                  <td className="tabular">{formatBytes(result.geometryAfter)}</td>
                  <td className="tabular">{percent(geometryPercent)}</td>
                </tr>
                <tr>
                  <td>Vertices</td>
                  <td className="tabular">{formatCount(result.vertexBefore)}</td>
                  <td className="tabular">{formatCount(result.vertexAfter)}</td>
                  <td className="tabular">{percent(vertexPercent)}</td>
                </tr>
                <tr>
                  <td>Triangles</td>
                  <td className="tabular">{formatCount(result.triangleBefore)}</td>
                  <td className="tabular">{formatCount(result.triangleAfter)}</td>
                  <td className="tabular">{percent(trianglePercent)}</td>
                </tr>
                <tr>
                  <td>Compression</td>
                  <td className="tabular">—</td>
                  <td className="tabular">{compressionLabel(result.settings)}</td>
                  <td className="tabular">{percent(savedPercent)} total</td>
                </tr>
                <tr>
                  <td>Estimated visual impact</td>
                  <td className="tabular">—</td>
                  <td className="tabular" colSpan={2}>
                    {result.quality} impact — {result.qualityNote}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="stat-grid mt-16">
            <div className="stat">
              <div className="k">Skins kept</div>
              <div className="v">{formatCount(result.preserved.skins)}</div>
            </div>
            <div className="stat">
              <div className="k">Bones kept</div>
              <div className="v">{formatCount(result.preserved.bones)}</div>
            </div>
            <div className="stat">
              <div className="k">Morph targets kept</div>
              <div className="v">{formatCount(result.preserved.morphTargets)}</div>
            </div>
            <div className="stat">
              <div className="k">Materials</div>
              <div className="v">{formatCount(result.preserved.materials)}</div>
            </div>
            <div className="stat">
              <div className="k">Animations</div>
              <div className="v">{formatCount(result.preserved.animations)}</div>
            </div>
            <div className="stat">
              <div className="k">Texture data</div>
              <div className="v">{formatBytes(result.after.breakdown.textures)}</div>
            </div>
          </div>

          {result.warnings.length > 0 && (
            <div className="alert warn mt-12">
              <span className="alert-icon">⚠</span>
              <div>
                {result.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            </div>
          )}

          <div className="dl-result mt-16">
            <div>
              <div style={{ fontWeight: 600 }}>{stripExtension(file.name)}-geometry-optimized.glb</div>
              <div className="small muted">
                {formatBytes(result.originalSize)} → {formatBytes(result.outputSize)} · glTF 2.0
              </div>
              <div className="small faint">
                Original file: {formatBytes(analysis.fileSize)}. The result is held in memory until you start over.
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" onClick={download}>
                <Icon name="download" size={16} /> Download .glb
              </button>
              {onUseForTextures && (
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    onUseForTextures(
                      new File([result.blob], `${stripExtension(file.name)}-geometry-optimized.glb`, {
                        type: 'model/gltf-binary',
                      }),
                    )
                  }
                >
                  Optimize textures on this result
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {result && analysis && (
        <div className="panel mt-16">
          <div className="panel-head">
            <div>
              <div className="panel-title">
                <Icon name="info" size={16} style={{ color: 'var(--cyan)' }} /> What geometry optimization keeps
              </div>
              <p className="panel-sub">Checked before the download button appears.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Part</th>
                  <th>Original</th>
                  <th>Optimized</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Armatures and skins</td>
                  <td className="tabular">{formatCount(analysis.skinCount)}</td>
                  <td className="tabular">{formatCount(result.preserved.skins)}</td>
                </tr>
                <tr>
                  <td>Bones and joint weights</td>
                  <td className="tabular">{formatCount(analysis.boneCount)}</td>
                  <td className="tabular">{formatCount(result.preserved.bones)}</td>
                </tr>
                <tr>
                  <td>Morph targets and expressions</td>
                  <td className="tabular">{formatCount(analysis.morphTargetCount)}</td>
                  <td className="tabular">{formatCount(result.preserved.morphTargets)}</td>
                </tr>
                <tr>
                  <td>Materials and texture assignments</td>
                  <td className="tabular">{formatCount(analysis.materialCount)}</td>
                  <td className="tabular">{formatCount(result.preserved.materials)}</td>
                </tr>
                <tr>
                  <td>Animations</td>
                  <td className="tabular">{formatCount(analysis.animationCount)}</td>
                  <td className="tabular">{formatCount(result.preserved.animations)}</td>
                </tr>
                <tr>
                  <td>UV sets</td>
                  <td className="tabular">{formatCount(analysis.attributeCount)} attributes</td>
                  <td className="tabular">Kept, may be quantized</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="note mt-12">
            Texture data is not touched here. Use the Texture optimization section below to reduce images, or
            press "Optimize textures on this result" to run that pipeline on this file.
          </p>
        </div>
      )}
    </>
  );
}


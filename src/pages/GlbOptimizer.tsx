import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dropzone, type DroppedFile } from '../components/Dropzone';
import { GeometryPanel } from '../components/GeometryPanel';
import { StepList, type StepState } from '../components/StepList';
import { SupportGrid } from '../components/SupportGrid';
import { Icon } from '../components/Icon';
import {
  mimeLabel,
  PRESET_LABELS,
  TEXTURE_PRESETS,
  type EstimateResult,
  type PresetName,
  type TextureSettings,
  type WorkerAnalysis,
  type WorkerProgress,
} from '../lib/glbTextures';
import { CancelledError, GlbOptimizerClient } from '../lib/glbOptimizerClient';
import { downloadBlob, errorMessage, formatBytes, formatCount, stripExtension } from '../lib/utils';

const SIZE_CHOICES = [4096, 2048, 1024, 512] as const;
const PRESET_ORDER: Array<Exclude<PresetName, 'custom'>> = ['original', 'high', 'balanced', 'maximum'];

const STEPS: StepState[] = [
  { id: 'read', label: 'Read GLB (streamed)', status: 'idle', detail: 'Waiting for a .glb file' },
  { id: 'analyze', label: 'Analyze textures', status: 'idle', detail: 'Embedded image headers' },
  { id: 'textures', label: 'Resize and compress', status: 'idle', detail: 'Runs in a Web Worker' },
  { id: 'rebuild', label: 'Rebuild GLB', status: 'idle', detail: 'Geometry copied in chunks' },
  { id: 'done', label: 'Ready to download', status: 'idle', detail: 'Nothing is uploaded' },
];

function sizeLabel(value: number | null | undefined, custom: number): string {
  if (value === null || value === undefined) return 'Unknown';
  if (value === 0) return 'Original';
  if (value === -1) return `Custom ${custom}px`;
  return `${value}px`;
}

function fovLabel(settings: TextureSettings): string {
  if (settings.preserveOriginal) return 'Original textures (no change)';
  const size = sizeLabel(settings.maxSize, settings.customSize);
  const format = settings.format === 'webp' ? `WebP q${Math.round(settings.quality * 100)}` : 'Keep format';
  return `${size} max · ${format}`;
}

function estimateText(estimate: EstimateResult | null): string {
  if (!estimate) return '—';
  return formatBytes(estimate.outputSize);
}

function outputSizeOf(event: WorkerProgress): number {
  const match = /([\d.]+) MB/.exec(event.detail);
  return match ? Math.round(Number(match[1]) * 1024 * 1024) : 0;
}

export function GlbOptimizer() {
  const [file, setFile] = useState<File | null>(null);
  const [analysis, setAnalysis] = useState<WorkerAnalysis | null>(null);
  const [phase, setPhase] = useState<'idle' | 'analyzing' | 'ready' | 'running' | 'done'>('idle');
  const [settings, setSettings] = useState<TextureSettings>(TEXTURE_PRESETS.balanced);
  const [preset, setPreset] = useState<PresetName>('balanced');
  const [steps, setSteps] = useState<StepState[]>(STEPS);
  const [progress, setProgress] = useState<WorkerProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<EstimateResult | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [result, setResult] = useState<{
    blob: Blob;
    originalSize: number;
    outputSize: number;
    imageBytes: number;
    outputImageBytes: number;
    name: string;
    warnings: string[];
    images: EstimateResult['images'];
  } | null>(null);

  const clientRef = useRef<GlbOptimizerClient | null>(null);
  const aliveRef = useRef(true);
  const needsReanalysis = useRef(false);
  const estimateToken = useRef(0);

  const client = useCallback(() => {
    if (!clientRef.current) {
      clientRef.current = new GlbOptimizerClient(() => {
        if (aliveRef.current) needsReanalysis.current = true;
      });
    }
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

  const imageResults = useMemo(() => {
    const map = new Map<number, EstimateResult['images'][number]>();
    for (const image of estimate?.images ?? []) map.set(image.index, image);
    return map;
  }, [estimate]);

  const reduction = estimate && estimate.originalSize > 0
    ? Math.max(0, Math.round(((estimate.originalSize - estimate.outputSize) / estimate.originalSize) * 1000) / 10)
    : 0;

  const busy = phase === 'analyzing' || phase === 'running' || estimating;

  const resetOutput = () => {
    setResult(null);
    setError(null);
  };

  const handleFiles = async (dropped: DroppedFile[]) => {
    const entry = dropped[0];
    if (!entry) return;
    const name = entry.file.name;
    resetOutput();
    setEstimate(null);
    setEstimateError(null);
    setAnalysis(null);
    setFile(null);
    setPhase('idle');
    setSteps(STEPS);
    setProgress(null);
    client().cancel();
    client().reset();
    clientRef.current = null;

    if (!/\.glb$/i.test(name)) {
      setError(
        `"${name}" is not a .glb file. This tool accepts binary glTF models. For VRM avatars, use the VRM Optimizer.`,
      );
      return;
    }

    setFile(entry.file);
    setAnalysis(null);
    setPhase('analyzing');
    setSteps(
      STEPS.map((step, index) => ({
        ...step,
        status: index === 0 ? 'running' : 'idle',
        detail: index === 0 ? 'Reading the GLB header' : step.detail,
      })),
    );

    try {
      const report = await client().analyze(entry.file, (event) => {
        if (!aliveRef.current) return;
        setProgress(event);
        if (event.phase === 'read') patchStep('read', { status: 'running', detail: event.detail });
        if (event.phase === 'analyze') {
          patchStep('read', { status: 'done', detail: 'GLB header and JSON chunk read' });
          patchStep('analyze', { status: 'running', detail: event.detail });
        }
      });
      if (!aliveRef.current) return;
      needsReanalysis.current = false;
      setAnalysis(report);
      setPhase('ready');
      setProgress(null);
      setSteps([
        {
          id: 'read',
          label: 'Read GLB (streamed)',
          status: 'done',
          detail: `${formatBytes(report.fileSize)} · JSON ${formatBytes(report.jsonBytes)} · binary ${formatBytes(report.binBytes)}`,
        },
        {
          id: 'analyze',
          label: 'Analyze textures',
          status: 'done',
          detail: `${report.images.length} embedded image(s) · ${formatBytes(report.imageBytes)} of texture data`,
        },
        { id: 'textures', label: 'Resize and compress', status: 'idle', detail: 'Not run yet' },
        { id: 'rebuild', label: 'Rebuild GLB', status: 'idle', detail: 'Not run yet' },
        { id: 'done', label: 'Ready to download', status: 'idle', detail: 'Not run yet' },
      ]);
    } catch (caught) {
      if (!aliveRef.current) return;
      if (caught instanceof CancelledError) {
        setPhase('idle');
        setFile(null);
        return;
      }
      setError(
        caught instanceof Error && caught.name === 'MemoryError'
          ? `${caught.message} Close other tabs, free memory, and try again.`
          : errorMessage(caught),
      );
      setPhase('idle');
      setFile(null);
      patchStep('read', { status: 'error', detail: errorMessage(caught) });
    }
  };

  // Every settings change produces a measured estimate. The worker encodes each
  // texture that will change, so the number is exact and the encode is reused
  // when the user presses Optimize.
  useEffect(() => {
    if (!analysis || !file) return;
    const token = ++estimateToken.current;
    let active = true;
    setEstimate(null);
    setEstimateError(null);
    setEstimating(true);
    const timer = window.setTimeout(async () => {
      try {
        const measured = await client().estimate(settings, (event) => {
          if (!active || token !== estimateToken.current) return;
          setProgress(event);
          patchStep('textures', { status: 'running', detail: event.detail });
        });
        if (!active || token !== estimateToken.current) return;
        setEstimate(measured);
        setProgress(null);
        patchStep('textures', {
          status: 'done',
          detail: `${measured.images.filter((image) => image.changed).length} of ${measured.images.length} texture(s) will change`,
        });
      } catch (caught) {
        if (!active || token !== estimateToken.current || caught instanceof CancelledError) return;
        setEstimate(null);
        setEstimateError(
          caught instanceof Error && caught.name === 'MemoryError'
            ? `${caught.message} Lower the texture size or choose fewer textures.`
            : errorMessage(caught),
        );
      } finally {
        if (token === estimateToken.current) setEstimating(false);
      }
    }, 450);

    return () => {
      active = false;
      window.clearTimeout(timer);
      client().cancel();
    };
  }, [analysis, file, settings, client, patchStep]);

  const applyPreset = (name: Exclude<PresetName, 'custom'>) => {
    resetOutput();
    setPreset(name);
    setSettings(TEXTURE_PRESETS[name]);
  };

  const changeSettings = (patch: Partial<TextureSettings>) => {
    resetOutput();
    setPreset('custom');
    setSettings((previous) => ({ ...previous, ...patch }));
  };

  const setPerTexture = (imageIndex: number, value: number | null) => {
    resetOutput();
    setPreset('custom');
    setSettings((previous) => {
      const perTexture = { ...previous.perTexture };
      if (value === null) delete perTexture[imageIndex];
      else perTexture[imageIndex] = value;
      return { ...previous, perTexture };
    });
  };

  const resizeAll = (value: number) => {
    resetOutput();
    setPreset('custom');
    setSettings((previous) => ({
      ...previous,
      preserveOriginal: false,
      maxSize: value,
      perTexture: {},
    }));
  };

  const handleCancel = () => {
    estimateToken.current += 1;
    client().cancelWithFallback();
    setEstimating(false);
    if (phase !== 'running') setEstimate(null);
    setPhase((current) => (current === 'running' ? (result ? 'done' : 'ready') : current === 'analyzing' ? 'idle' : current));
    setProgress(null);
    if (phase === 'analyzing') {
      setFile(null);
      setAnalysis(null);
      setSteps(STEPS);
    } else {
      patchStep('textures', { status: 'idle', detail: 'Cancelled by the user' });
      patchStep('rebuild', { status: 'idle', detail: 'Cancelled by the user' });
    }
  };

  const handleOptimize = async () => {
    if (!analysis || !file) return;
    resetOutput();
    if (needsReanalysis.current) {
      try {
        const report = await client().analyze(file);
        needsReanalysis.current = false;
        setAnalysis(report);
      } catch (caught) {
        setError(`The model must be analyzed again after the cancelled run: ${errorMessage(caught)}`);
        return;
      }
    }
    setPhase('running');
    setSteps((previous) =>
      previous.map((step) => ({
        ...step,
        status: step.id === 'read' || step.id === 'analyze' ? 'done' : 'idle',
        detail: step.status === 'done' ? step.detail : 'Starting',
      })),
    );
    try {
      const output = await client().optimize(settings, (event) => {
        if (!aliveRef.current) return;
        setProgress(event);
        if (event.phase === 'textures') patchStep('textures', { status: 'running', detail: event.detail });
        if (event.phase === 'rebuild') {
          patchStep('textures', { status: 'done', detail: 'All textures encoded' });
          patchStep('rebuild', { status: 'running', detail: event.detail });
        }
        if (event.phase === 'done') {
          patchStep('rebuild', {
            status: 'done',
            detail: outputSizeOf(event) > 0 ? `${formatBytes(outputSizeOf(event))} rebuilt` : event.detail,
          });
        }
      });
      if (!aliveRef.current) return;
      const name = `${stripExtension(file.name)}-optimized.glb`;
      setResult({
        blob: output.blob,
        originalSize: output.originalSize,
        outputSize: output.outputSize,
        imageBytes: output.imageBytes,
        outputImageBytes: output.outputImageBytes,
        name,
        warnings: output.warnings,
        images: output.images,
      });
      setEstimate(output);
      setPhase('done');
      setProgress(null);
      setSteps([
        {
          id: 'read',
          label: 'Read GLB (streamed)',
          status: 'done',
          detail: `${formatBytes(output.originalSize)} input`,
        },
        {
          id: 'analyze',
          label: 'Analyze textures',
          status: 'done',
          detail: `${formatCount(analysis.images.length)} embedded image(s)`,
        },
        {
          id: 'textures',
          label: 'Resize and compress',
          status: 'done',
          detail: `${formatBytes(output.imageBytes)} → ${formatBytes(output.outputImageBytes)} texture data`,
        },
        {
          id: 'rebuild',
          label: 'Rebuild GLB',
          status: 'done',
          detail: `${formatBytes(output.outputSize)} written`,
        },
        {
          id: 'done',
          label: 'Ready to download',
          status: 'done',
          detail: name,
        },
      ]);
      if (output.warnings.length > 0) setEstimateError(null);
    } catch (caught) {
      if (!aliveRef.current) return;
      if (caught instanceof CancelledError) {
        setPhase(estimate ? 'ready' : 'ready');
        patchStep('textures', { status: 'idle', detail: 'Cancelled by the user' });
        patchStep('rebuild', { status: 'idle', detail: 'Cancelled by the user' });
        return;
      }
      setError(
        caught instanceof Error && caught.name === 'MemoryError'
          ? `${caught.message} Your device does not have enough free memory for this operation. Close other tabs, choose a smaller texture size, and try again.`
          : errorMessage(caught),
      );
      setPhase('ready');
      patchStep('rebuild', { status: 'error', detail: errorMessage(caught) });
    }
  };

  const handleDownload = () => {
    if (!result) return;
    downloadBlob(result.blob, result.name);
  };

  // Geometry output becomes the input of the streaming texture pipeline.
  const handleUseForTextures = (next: File) => {
    void handleFiles([{ file: next, path: next.name }]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleReset = () => {
    needsReanalysis.current = false;
    client().reset();
    clientRef.current = null;
    setFile(null);
    setAnalysis(null);
    setEstimate(null);
    setEstimateError(null);
    setResult(null);
    setError(null);
    setProgress(null);
    setPhase('idle');
    setSteps(STEPS);
    setSettings(TEXTURE_PRESETS.balanced);
    setPreset('balanced');
  };

  const saved = result ? result.originalSize - result.outputSize : 0;
  const savedPercent = result && result.originalSize > 0 ? (saved / result.originalSize) * 100 : 0;

  return (
    <>
      <div className="tool-head">
        <h1>GLB Optimizer</h1>
        <span className="badge cyan">Streaming</span>
        <span className="badge">Web Worker</span>
        <span className="badge">No upload</span>
      </div>
      <p className="lead">
        Load a large GLB, then reduce its textures and its geometry. The texture pipeline streams from disk,
        so the full model is never loaded into one browser buffer. Geometry optimization uses glTF-Transform
        in a Web Worker and checks the rigging before it offers a download.
      </p>

      <div className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">
              <span className="num">1</span> GLB file
            </div>
            <p className="panel-sub">
              Built for files above 500 MB. Tested with a 235 MB model. Analysis reads only the header and the
              texture headers.
            </p>
          </div>
          {file && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={handleReset}>
              Start over
            </button>
          )}
        </div>

        {file ? (
          <div className="file-pill">
            <Icon name="cube" size={18} style={{ color: 'var(--cyan)' }} />
            <div className="grow">
              <div className="name">{file.name}</div>
              <div className="meta">
                {formatBytes(file.size)} · read from disk in chunks · never uploaded
              </div>
            </div>
            <span className={`badge ${analysis ? 'ok' : 'warn'}`}>
              {analysis ? 'Analyzed' : phase === 'analyzing' ? 'Analyzing…' : 'Loaded'}
            </span>
          </div>
        ) : (
          <Dropzone
            title="Drop a GLB model here"
            hint="One .glb file. Large files are streamed from disk. Choose a .vrm in the VRM Optimizer."
            accept=".glb,model/gltf-binary"
            onFiles={handleFiles}
          />
        )}

        {error && (
          <div className="alert error mt-12">
            <span className="alert-icon">✕</span>
            <div>{error}</div>
          </div>
        )}

        {analysis && (
          <>
            <div className="stat-grid mt-16">
              <div className="stat">
                <div className="k">File size</div>
                <div className="v">{formatBytes(analysis.fileSize)}</div>
              </div>
              <div className="stat">
                <div className="k">Textures</div>
                <div className="v">{formatCount(analysis.images.length)}</div>
              </div>
              <div className="stat">
                <div className="k">Texture data</div>
                <div className="v">{formatBytes(analysis.imageBytes)}</div>
              </div>
              <div className="stat">
                <div className="k">Other data</div>
                <div className="v">{formatBytes(analysis.geometryBytes)}</div>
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
                <div className="v">{formatCount(analysis.meshCount)}</div>
              </div>
              <div className="stat">
                <div className="k">Animations</div>
                <div className="v">{formatCount(analysis.animationCount)}</div>
              </div>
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
            <p className="note mt-12">
              Streaming mode: {formatBytes(analysis.binBytes)} of binary data stays in the browser file store.
              Only one texture is decoded at a time. The output is written as a Blob, not a base64 string.
            </p>
          </>
        )}
      </div>

      <GeometryPanel file={file} onUseForTextures={handleUseForTextures} />

      {analysis && (
        <>
          <div className="panel mt-16">
            <div className="panel-head">
              <div>
                <div className="panel-title">
                  <span className="num">3</span> Texture optimization
                </div>
                <p className="panel-sub">
                  Resize all textures together or adjust one texture. UVs, material assignments and alpha stay intact.
                </p>
              </div>
              <span className={`badge ${estimating ? 'warn' : 'cyan'}`}>
                {estimating ? 'Calculating exact sizes…' : fovLabel(settings)}
              </span>
            </div>

            <div className="segmented" role="tablist" aria-label="Optimization presets">
              {PRESET_ORDER.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={preset === name}
                  className={preset === name ? 'active' : ''}
                  onClick={() => applyPreset(name)}
                >
                  {PRESET_LABELS[name]}
                </button>
              ))}
            </div>
            <div className="small faint mt-8">
              {preset === 'custom'
                ? 'Custom settings are active. Presets set the options below; you can still change any value.'
                : `${PRESET_LABELS[preset]}: ${fovLabel(TEXTURE_PRESETS[preset as Exclude<PresetName, 'custom'>] ?? settings)}.`}
            </div>

            {analysis.images.length === 0 ? (
              <div className="alert info mt-12">
                <span className="alert-icon">ℹ</span>
                <div>This GLB has no embedded images. There is nothing to resize.</div>
              </div>
            ) : (
              <div className="table-wrap mt-12">
                <table>
                  <thead>
                    <tr>
                      <th>Texture</th>
                      <th>Original</th>
                      <th>Format</th>
                      <th>Size</th>
                      <th>Output</th>
                      <th>New size</th>
                      <th>Adjust</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.images.map((image) => {
                      const override = settings.perTexture[image.index];
                      const value =
                        settings.preserveOriginal
                          ? 'original'
                          : override === undefined
                            ? 'auto'
                            : override === 0
                              ? 'original'
                              : override === -1
                                ? 'custom'
                                : String(override);
                      const output = imageResults.get(image.index);
                      return (
                        <tr key={image.index}>
                          <td>
                            <div style={{ fontWeight: 550 }}>{image.name}</div>
                            <div className="small faint">
                              Image {image.index + 1}
                              {image.textureIndices.length > 0 ? ` · texture ${image.textureIndices.join(', ')}` : ' · unused'}
                            </div>
                            {image.note && <div className="small faint">⚠ {image.note}</div>}
                          </td>
                          <td className="tabular">
                            {image.width && image.height ? `${image.width} × ${image.height}` : 'Unknown'}
                          </td>
                          <td>
                            <span className="badge">{mimeLabel(image.mimeType)}</span>
                          </td>
                          <td className="tabular">{formatBytes(image.bytes)}</td>
                          <td className="tabular">
                            {output
                              ? output.changed
                                ? `${output.outputWidth} × ${output.outputHeight}`
                                : 'Unchanged'
                              : '—'}
                          </td>
                          <td className="tabular">
                            {output ? (
                              <>
                                {formatBytes(output.outputBytes)}
                                {output.changed && image.bytes > 0 && output.outputBytes < image.bytes && (
                                  <div className="small faint">
                                    −{Math.round((1 - output.outputBytes / image.bytes) * 100)}%
                                  </div>
                                )}
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td>
                            <select
                              className="mini"
                              aria-label={`Output size for ${image.name}`}
                              value={value}
                              disabled={settings.preserveOriginal}
                              onChange={(event) => {
                                const next = event.target.value;
                                if (next === 'auto') setPerTexture(image.index, null);
                                else if (next === 'original') setPerTexture(image.index, 0);
                                else if (next === 'custom') setPerTexture(image.index, -1);
                                else setPerTexture(image.index, Number(next));
                              }}
                            >
                              <option value="auto">Auto — {sizeLabel(settings.maxSize, settings.customSize)}</option>
                              <option value="original">Original {image.width && image.height ? `(${image.width} × ${image.height})` : ''}</option>
                              {SIZE_CHOICES.map((size) => (
                                <option key={size} value={size}>
                                  {size} × {size} max
                                </option>
                              ))}
                              <option value="custom">Custom ({settings.customSize}px)</option>
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="split mt-16">
            <div className="stack">
              <div className="panel">
                <div className="panel-head">
                  <div>
                    <div className="panel-title">
                      <span className="num">4</span> Texture settings
                    </div>
                    <p className="panel-sub">These apply to every texture that has no individual override.</p>
                  </div>
                </div>

                <div className="field">
                  <div className="field-main">
                    <div className="field-label">Preserve original textures</div>
                    <div className="field-help">
                      Copy every image byte-for-byte. The output file is the original file.
                    </div>
                  </div>
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={settings.preserveOriginal}
                      onChange={(event) => changeSettings({ preserveOriginal: event.target.checked })}
                      aria-label="Preserve original textures"
                    />
                    <span />
                  </label>
                </div>

                <div className={`field${settings.preserveOriginal ? ' disabled' : ''}`}>
                  <div className="field-main">
                    <div className="field-label">Resize all textures</div>
                    <div className="field-help">
                      The longest side is scaled down. Aspect ratio and UV mapping do not change.
                    </div>
                  </div>
                  <select
                    className="mini"
                    aria-label="Resize all textures"
                    disabled={settings.preserveOriginal}
                    value={settings.maxSize === 0 ? '0' : settings.maxSize === -1 ? 'custom' : String(settings.maxSize)}
                    onChange={(event) => {
                      const value = event.target.value;
                      resizeAll(value === '0' ? 0 : value === 'custom' ? -1 : Number(value));
                    }}
                  >
                    <option value="0">Original resolution</option>
                    {SIZE_CHOICES.map((size) => (
                      <option key={size} value={size}>
                        {size} × {size} max
                      </option>
                    ))}
                    <option value="custom">Custom resolution</option>
                  </select>
                </div>

                {settings.maxSize === -1 && (
                  <div className={`field${settings.preserveOriginal ? ' disabled' : ''}`}>
                    <div className="field-main">
                      <div className="field-label">Custom resolution</div>
                      <div className="field-help">Longest side in pixels, from 32 to 8192.</div>
                    </div>
                    <input
                      type="number"
                      min={32}
                      max={8192}
                      step={32}
                      value={settings.customSize}
                      disabled={settings.preserveOriginal}
                      onChange={(event) => {
                        const value = Math.max(32, Math.min(8192, Math.round(Number(event.target.value) || 2048)));
                        changeSettings({ customSize: value });
                      }}
                      style={{ width: 100, padding: '7px 9px', borderRadius: 7, border: '1px solid var(--line-strong)', background: '#12161c' }}
                      aria-label="Custom texture resolution"
                    />
                  </div>
                )}

                <div className={`field${settings.preserveOriginal ? ' disabled' : ''}`}>
                  <div className="field-main">
                    <div className="field-label">Texture compression</div>
                    <div className="field-help">
                      WebP keeps transparency and is usually much smaller than PNG. PNG output keeps alpha too.
                    </div>
                  </div>
                  <select
                    className="mini"
                    aria-label="Texture compression"
                    disabled={settings.preserveOriginal}
                    value={settings.format}
                    onChange={(event) => changeSettings({ format: event.target.value as TextureSettings['format'] })}
                  >
                    <option value="keep">Keep original format</option>
                    <option value="webp">WebP (smaller, alpha kept)</option>
                  </select>
                </div>

                {!settings.preserveOriginal && settings.format === 'webp' && (
                  <div className="field">
                    <div className="field-main">
                      <div className="field-label">WebP quality</div>
                      <div className="field-help">Higher quality keeps more detail and makes a larger file.</div>
                      <div className="range-row mt-8">
                        <input
                          type="range"
                          min={0.4}
                          max={1}
                          step={0.01}
                          value={settings.quality}
                          onChange={(event) => changeSettings({ quality: Number(event.target.value) })}
                          aria-label="WebP quality"
                        />
                        <span className="value-pill">{Math.round(settings.quality * 100)}%</span>
                      </div>
                    </div>
                  </div>
                )}

                <p className="note mt-12">
                  KTX2 textures need a GPU transcoder, so this tool keeps them unchanged. Draco and meshopt geometry
                  is copied without being decoded. If a texture cannot be decoded, it is kept and listed in the report.
                </p>
              </div>
            </div>

            <div className="stack">
              <div className="panel">
                <div className="panel-head">
                  <div>
                    <div className="panel-title">
                      <span className="num">5</span> Optimization preview
                    </div>
                    <p className="panel-sub">
                      Measured from the real asset data. Each changed texture is encoded once and the result is reused.
                    </p>
                  </div>
                  {estimating && <span className="spinner small" />}
                </div>

                {estimateError && (
                  <div className="alert error">
                    <span className="alert-icon">✕</span>
                    <div>{estimateError}</div>
                  </div>
                )}

                <div className="stat-grid">
                  <div className="stat">
                    <div className="k">Original GLB</div>
                    <div className="v">{formatBytes(analysis.fileSize)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Total texture size</div>
                    <div className="v">{formatBytes(analysis.imageBytes)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Embedded textures</div>
                    <div className="v">{formatCount(analysis.images.length)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Selected output</div>
                    <div className="v" style={{ fontSize: 13, fontWeight: 500 }}>
                      {fovLabel(settings)}
                    </div>
                  </div>
                </div>

                <div className="est mt-12">
                  <div>
                    <div className="small faint">Estimated optimized size</div>
                    <div className="big">{estimateText(estimate)}</div>
                    <div className="small muted">
                      {estimate
                        ? `Textures ${formatBytes(estimate.imageBytes)} → ${formatBytes(estimate.outputImageBytes)}`
                        : estimating
                          ? 'Encoding a copy of each texture to measure the real size…'
                          : 'Waiting for settings'}
                    </div>
                  </div>
                  <div className="note">
                    {estimate ? (
                      <>
                        {reduction >= 0 ? `${reduction}% smaller` : 'The output is larger'} than the original.
                        {settings.preserveOriginal ? ' Nothing is changed.' : ' Exact size, not an approximation.'}
                      </>
                    ) : (
                      'The estimate is exact because the textures are encoded before you run the optimizer.'
                    )}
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

                <button
                  type="button"
                  className="btn btn-primary mt-16"
                  style={{ width: '100%' }}
                  disabled={busy || analysis.images.length === 0}
                  onClick={handleOptimize}
                >
                  {phase === 'running' ? <span className="spinner small" /> : <Icon name="download" size={16} />}
                  {phase === 'running' ? 'Optimizing…' : 'Optimize GLB'}
                </button>

                {(estimating || phase === 'running' || phase === 'analyzing') && (
                  <button type="button" className="btn btn-danger mt-8" style={{ width: '100%' }} onClick={handleCancel}>
                    Cancel safely
                  </button>
                )}

                <div className="divider" />
                <StepList steps={steps} />

                {result && (
                  <div className="dl-result mt-16">
                    <div>
                      <div style={{ fontWeight: 600 }}>{result.name}</div>
                      <div className="small muted">
                        {formatBytes(result.originalSize)} → {formatBytes(result.outputSize)} · saved{' '}
                        {formatBytes(Math.max(0, saved))} ({savedPercent.toFixed(1)}%)
                      </div>
                      <div className="small faint">
                        {result.images.filter((image) => image.changed).length} texture(s) rewritten ·{' '}
                        {result.images.filter((image) => !image.changed).length} kept
                      </div>
                    </div>
                    <button type="button" className="btn btn-primary" onClick={handleDownload}>
                      <Icon name="download" size={16} /> Download .glb
                    </button>
                  </div>
                )}

                {result?.warnings.length ? (
                  <div className="alert warn mt-12">
                    <span className="alert-icon">⚠</span>
                    <div>
                      <strong>Kept unchanged:</strong>
                      <ul>
                        {result.warnings.slice(0, 12).map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div className="panel mt-16">
            <div className="panel-head">
              <div>
                <div className="panel-title">
                  <Icon name="info" size={16} style={{ color: 'var(--cyan)' }} /> What is preserved
                </div>
                <p className="panel-sub">Only image bytes and their buffer view offsets change.</p>
              </div>
            </div>
            <SupportGrid
              supported={[
                'All geometry, indices, normals, tangents and vertex colors',
                'UV0 and additional UV sets, plus every material and texture assignment',
                'Skins, bones, morph targets and animations',
                'PNG, JPEG and WebP textures with alpha channels kept',
                'VRM 0.x / VRM 1.0 extensions and MToon data, because the JSON is not rebuilt from scratch',
                'Draco and meshopt compressed geometry, copied byte-for-byte',
                `Large files (500 MB+) — binary data streams from the browser file store, one texture at a time (this file: ${formatBytes(analysis.fileSize)})`,
              ]}
              lost={[
                'KTX2 / Basis textures stay in their original format because a GPU transcoder is not included.',
                'Textures that share one buffer view or point at an external file stay unchanged.',
                'WebP is lossy at the selected quality. Pixel values can change slightly; transparency is kept.',
                'If the browser cannot decode or encode an image, that image is kept unchanged and reported.',
                'The texture section does not change geometry. Use Geometry optimization above for mesh reduction and compression.',
              ]}
            />
          </div>
        </>
      )}
    </>
  );
}

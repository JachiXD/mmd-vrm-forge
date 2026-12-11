import { Icon } from '../components/Icon';

interface HomeProps {
  onNavigate: (route: 'home' | 'pmx' | 'vrm' | 'glb') => void;
}

export function Home({ onNavigate }: HomeProps) {
  return (
    <>
      <section className="hero">
        <span className="eyebrow">
          <Icon name="spark" size={13} /> Built for MMD and VRM creators
        </span>
        <h1>
          Make your models <span className="gradient-text">usable everywhere.</span>
        </h1>
        <p>
          Turn PMX models into GLB with working materials and textures. Shrink VRM avatars without
          losing the rig, blend shapes or VRM data. Everything runs in your browser.
        </p>
        <div className="trust-row">
          <span>
            <span className="tick">✓</span> Files never leave your device
          </span>
          <span>
            <span className="tick">✓</span> Real three.js and glTF-Transform pipelines
          </span>
          <span>
            <span className="tick">✓</span> Downloads are real, usable files
          </span>
        </div>
      </section>

      <div className="tool-grid">
        <a
          className="tool-card"
          href="#/pmx-to-glb"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('pmx');
          }}
        >
          <div className="tool-icon">
            <Icon name="cube" size={23} />
          </div>
          <h2>PMX to GLB Converter</h2>
          <p>Convert MMD models into GLB with automatic texture detection and mapping.</p>
          <div className="card-tags">
            <span className="chip">Texture matching</span>
            <span className="chip">Bones + morphs</span>
            <span className="chip">Live 3D preview</span>
          </div>
          <span className="card-cta">
            Open converter <Icon name="arrow" size={15} />
          </span>
        </a>

        <a
          className="tool-card"
          href="#/vrm-optimizer"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('vrm');
          }}
        >
          <div className="tool-icon">
            <Icon name="sliders" size={23} />
          </div>
          <h2>VRM Optimizer</h2>
          <p>Reduce VRM file sizes while preserving model quality and compatibility.</p>
          <div className="card-tags">
            <span className="chip">WebP + resize</span>
            <span className="chip">Mesh simplification</span>
            <span className="chip">VRM data kept</span>
          </div>
          <span className="card-cta">
            Open optimizer <Icon name="arrow" size={15} />
          </span>
        </a>

        <a
          className="tool-card"
          href="#/glb-optimizer"
          onClick={(event) => {
            event.preventDefault();
            onNavigate('glb');
          }}
        >
          <div className="tool-icon">
            <Icon name="image" size={23} />
          </div>
          <h2>GLB Texture Optimizer</h2>
          <p>Resize and compress embedded textures in large GLB files without losing geometry, rigs or animations.</p>
          <div className="card-tags">
            <span className="chip">500 MB+ streaming</span>
            <span className="chip">Exact size estimate</span>
            <span className="chip">WebP + alpha</span>
          </div>
          <span className="card-cta">
            Open optimizer <Icon name="arrow" size={15} />
          </span>
        </a>
      </div>

      <section className="panel mt-24">
        <div className="panel-head">
          <div>
            <div className="panel-title">
              <Icon name="shield" size={16} style={{ color: 'var(--cyan)' }} /> How the conversion works
            </div>
            <p className="panel-sub">
              The tools use the same libraries that game and avatar pipelines use, directly in the page.
            </p>
          </div>
        </div>
        <div className="stat-grid">
          <div className="stat">
            <div className="k">PMX parsing</div>
            <div className="v" style={{ fontSize: 13, fontWeight: 500 }}>
              three.js MMDLoader + mmd-parser
            </div>
          </div>
          <div className="stat">
            <div className="k">GLB writing</div>
            <div className="v" style={{ fontSize: 13, fontWeight: 500 }}>
              three.js GLTFExporter, binary
            </div>
          </div>
          <div className="stat">
            <div className="k">VRM reading</div>
            <div className="v" style={{ fontSize: 13, fontWeight: 500 }}>
              @pixiv/three-vrm
            </div>
          </div>
          <div className="stat">
            <div className="k">Optimization</div>
            <div className="v" style={{ fontSize: 13, fontWeight: 500 }}>
              glTF-Transform + meshoptimizer
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

import { useEffect, useState } from 'react';
import { Home } from './pages/Home';
import { PmxToGlb } from './pages/PmxToGlb';
import { VrmOptimizer } from './pages/VrmOptimizer';
import { GlbOptimizer } from './pages/GlbOptimizer';
import { Icon } from './components/Icon';

type Route = 'home' | 'pmx' | 'vrm' | 'glb';

function readRoute(): Route {
  const hash = window.location.hash.replace(/^#\/?/, '');
  if (hash === 'pmx-to-glb') return 'pmx';
  if (hash === 'vrm-optimizer') return 'vrm';
  if (hash === 'glb-optimizer') return 'glb';
  return 'home';
}

export default function App() {
  const [route, setRoute] = useState<Route>(readRoute);

  useEffect(() => {
    const onChange = () => {
      setRoute(readRoute());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  const navigate = (next: Route) => {
    const hash =
      next === 'pmx'
        ? '#/pmx-to-glb'
        : next === 'vrm'
          ? '#/vrm-optimizer'
          : next === 'glb'
            ? '#/glb-optimizer'
            : '#/';
    if (window.location.hash === hash) {
      setRoute(next);
      window.scrollTo({ top: 0 });
    } else {
      window.location.hash = hash;
    }
  };

  return (
    <div className="app-shell">
      <header className="site-header">
        <div className="container header-inner">
          <a
            className="brand"
            href="#/"
            onClick={(event) => {
              event.preventDefault();
              navigate('home');
            }}
          >
            <span className="brand-mark" aria-hidden="true" />
            <span>
              MMD / VRM Forge
              <small>Browser conversion tools</small>
            </span>
          </a>
          <nav className="nav" aria-label="Main">
            <a
              className={`nav-link ${route === 'home' ? 'active' : ''}`}
              href="#/"
              onClick={(event) => {
                event.preventDefault();
                navigate('home');
              }}
            >
              Home
            </a>
            <a
              className={`nav-link ${route === 'pmx' ? 'active' : ''}`}
              href="#/pmx-to-glb"
              onClick={(event) => {
                event.preventDefault();
                navigate('pmx');
              }}
            >
              PMX to GLB
            </a>
            <a
              className={`nav-link ${route === 'vrm' ? 'active' : ''}`}
              href="#/vrm-optimizer"
              onClick={(event) => {
                event.preventDefault();
                navigate('vrm');
              }}
            >
              VRM Optimizer
            </a>
            <a
              className={`nav-link ${route === 'glb' ? 'active' : ''}`}
              href="#/glb-optimizer"
              onClick={(event) => {
                event.preventDefault();
                navigate('glb');
              }}
            >
              GLB Optimizer
            </a>
          </nav>
          <div className="header-note">
            <span className="dot" />
            Local processing
          </div>
        </div>
      </header>

      <main>
        <div className="container">
          {route === 'home' && <Home onNavigate={navigate} />}
          {route === 'pmx' && <PmxToGlb />}
          {route === 'vrm' && <VrmOptimizer />}
          {route === 'glb' && <GlbOptimizer />}
        </div>
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <span>MMD / VRM Forge — conversion and optimization run in your browser.</span>
          <span className="row" style={{ gap: 6 }}>
            <Icon name="shield" size={14} /> No model is uploaded to a server.
          </span>
        </div>
      </footer>
    </div>
  );
}

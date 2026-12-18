import { useEffect, useState } from 'preact/hooks';
import { dashboardStore } from '../store/dashboard.store';
import { fetchBootstrap, normalizeDashboardData } from '../lib/api';
import { Header } from './Header';
import { KpiStrip } from './KpiStrip';
import { MapContainer } from './MapContainer';
import { Sidebar } from './Sidebar';
import { Modal } from './Modal';
import { Login } from './Login';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useUrlSync } from '../hooks/useUrlSync';

export function App() {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);

  useKeyboardShortcuts();
  useUrlSync();

  const loadData = () => {
    const store = dashboardStore.getState();
    store.setBootstrapLoading();
    fetchBootstrap()
      .then((raw) => {
        store.setBootstrapReady(normalizeDashboardData(raw));
        setIsAuthenticated(true);
      })
      .catch((err: unknown) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (errMsg.includes('Unauthorized') || errMsg.includes('401')) {
          setIsAuthenticated(false);
        } else {
          store.setBootstrapError(errMsg);
        }
      });
  };

  useEffect(() => {
    loadData();
  }, []);

  const handleLoginSuccess = () => {
    setIsAuthenticated(true);
    loadData();
  };

  const handleLogoutSuccess = () => {
    setIsAuthenticated(false);
  };

  if (isAuthenticated === false) {
    return <Login onLoginSuccess={handleLoginSuccess} />;
  }

  if (isAuthenticated === null) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        background: 'var(--b0)',
        color: 'var(--t2)',
        fontSize: '14px'
      }}>
        Memuat sistem Nemesis...
      </div>
    );
  }

  return (
    <div id="preact-wrapper">
      <Header onLogoutSuccess={handleLogoutSuccess} onDataRefresh={loadData} />
      <KpiStrip />
      <div class="ml">
        <MapContainer />
        <Sidebar />
      </div>
      <Modal />
    </div>
  );
}

import { dashboardStore } from '../store/dashboard.store';
import { SyncIndicator } from './SyncIndicator';

interface HeaderProps {
  onLogoutSuccess?: () => void;
  onDataRefresh?: () => void;
}

export function Header({ onLogoutSuccess, onDataRefresh }: HeaderProps) {
  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
      if (onLogoutSuccess) onLogoutSuccess();
    } catch (err) {
      console.error('Failed to log out:', err);
    }
  };

  const handleExportCSV = () => {
    const state = dashboardStore.getState();
    const modal = state.modal;
    if (modal.isOpen && modal.areaKey && modal.areaType !== 'owner') {
      window.open(`/api/export/region/${modal.areaKey}/csv`, '_blank');
    } else {
      window.open('/api/export/forensic/csv', '_blank');
    }
  };

  const handleShareLink = async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      const btn = document.querySelector('.share-btn');
      if (btn) {
        btn.textContent = '✓ Tersalin';
        setTimeout(() => { btn.textContent = '🔗 Share'; }, 2000);
      }
    } catch {
      prompt('Copy link ini:', url);
    }
  };

  return (
    <div class="hdr">
      <div class="hdr-l">
        <div class="logo">AUD</div>
        <div class="hdr-t">
          <h1>Audit Pengadaan per Kab/Kota</h1>
          <span>Artifact hasil analyze &middot; LKPP / SiRUP &middot; Tahun Anggaran 2026</span>
        </div>
      </div>
      <div class="hdr-r">
        <SyncIndicator onRefresh={onDataRefresh} />
        <button class="hdr-action-btn share-btn" onClick={handleShareLink} title="Salin link ke papan klip">
          🔗 Share
        </button>
        <button class="hdr-action-btn" onClick={handleExportCSV} title="Unduh laporan CSV">
          📥 CSV
        </button>
        <button class="logout-btn" onClick={handleLogout}>
          Keluar
        </button>
        <div class="ll">
          <span class="ldot"></span> LIVE
        </div>
        <div class="yr">TA 2026</div>
      </div>
    </div>
  );
}

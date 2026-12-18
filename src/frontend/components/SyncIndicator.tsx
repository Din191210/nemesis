import { useEffect, useState } from 'preact/hooks';

interface SyncStatus {
  lastSync: string | null;
  totalRecords: number;
  activeCrawls: Array<{ regionKey: string; progress: number; status: string }>;
}

interface SyncIndicatorProps {
  onRefresh?: () => void;
}

export function SyncIndicator({ onRefresh }: SyncIndicatorProps) {
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  const fetchStatus = async () => {
    try {
      const res = await fetch('/api/sync/status');
      if (res.ok) {
        const data = await res.json();
        setSyncStatus(data);
        setIsSyncing(data.activeCrawls.length > 0);
      }
    } catch {
      // silent
    }
  };

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 10000);
    return () => clearInterval(interval);
  }, []);

  const triggerSync = async (regionKey?: string) => {
    try {
      setIsSyncing(true);
      await fetch('/api/sync/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ regionKey: regionKey || null }),
      });
      setTimeout(fetchStatus, 2000);
      if (onRefresh) onRefresh();
    } catch {
      setIsSyncing(false);
    }
  };

  const formatLastSync = (iso: string | null) => {
    if (!iso) return 'Belum pernah';
    const d = new Date(iso);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'Baru saja';
    if (diffMin < 60) return `${diffMin} menit lalu`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} jam lalu`;
    return `${Math.floor(diffHr / 24)} hari lalu`;
  };

  return (
    <div class="sync-indicator">
      <div class="sync-info">
        <span class="sync-label">Data:</span>
        <span class="sync-time">{formatLastSync(syncStatus?.lastSync || null)}</span>
        <span class="sync-records">{(syncStatus?.totalRecords || 0).toLocaleString('id-ID')} records</span>
      </div>
      {isSyncing && syncStatus?.activeCrawls && syncStatus.activeCrawls.length > 0 && (
        <div class="sync-progress">
          <div class="sync-progress-bar">
            <div class="sync-progress-fill" style={`width: ${syncStatus.activeCrawls[0]?.progress || 0}%`} />
          </div>
          <span class="sync-progress-text">{syncStatus.activeCrawls[0]?.status || 'Syncing...'}</span>
        </div>
      )}
      <button
        class="sync-btn"
        onClick={() => triggerSync()}
        disabled={isSyncing}
        title="Sinkronisasi data SiRUP terbaru"
      >
        {isSyncing ? '⟳' : '↻'} Sync
      </button>
    </div>
  );
}

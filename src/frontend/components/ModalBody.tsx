import { useState, useEffect, useRef } from 'preact/hooks';
import { useDashboardStore } from '../hooks/useDashboardStore';
import { dashboardStore } from '../store/dashboard.store';
import {
  fetchRegionPackages,
  fetchProvincePackages,
  fetchOwnerPackages,
  fetchRegionExecutions,
  fetchForensicAlerts,
  type SpseExecutionRow,
  type ForensicAlertRow,
} from '../lib/api';
import { formatNumber, formatCurrencyLong } from '../lib/format';
import { PackageTable } from './PackageTable';
import { Pagination } from './Pagination';
import { ModalHeader } from './ModalHeader';
import type { PackagesResponse, PaginationMeta } from '../types/api';

interface FetchState {
  status: 'loading' | 'ready' | 'error';
  data: PackagesResponse | null;
  error: string | null;
}

const SEVERITY_OPTIONS = [
  { key: '', label: 'Semua Severity' },
  { key: 'low', label: 'Low' },
  { key: 'med', label: 'Medium' },
  { key: 'high', label: 'High' },
  { key: 'absurd', label: 'Absurd' },
];

export function ModalBody() {
  const modal = useDashboardStore((s) => s.modal);
  
  // Tab State
  const [activeTab, setActiveTab] = useState<'planning' | 'realization' | 'forensics'>('planning');

  // SiRUP Planning State
  const [fetchState, setFetchState] = useState<FetchState>({
    status: 'loading',
    data: null,
    error: null,
  });

  // SPSE Realization State
  const [execState, setExecState] = useState<{
    status: 'loading' | 'ready' | 'error';
    items: SpseExecutionRow[];
    pagination: PaginationMeta | null;
    error: string | null;
    crawlingInProgress?: boolean;
    crawlingProgress?: number;
    crawlingStatus?: string;
  }>({
    status: 'loading',
    items: [],
    pagination: null,
    error: null,
    crawlingInProgress: false,
    crawlingProgress: 0,
    crawlingStatus: '',
  });
  const [execPage, setExecPage] = useState(1);
  const [execTypeFilter, setExecTypeFilter] = useState('');

  // Forensic Alerts State
  const [alertState, setAlertState] = useState<{
    status: 'loading' | 'ready' | 'error';
    items: ForensicAlertRow[];
    pagination: PaginationMeta | null;
    error: string | null;
  }>({ status: 'loading', items: [], pagination: null, error: null });
  const [alertPage, setAlertPage] = useState(1);

  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSearchRef = useRef<string | null>(null);

  // Reset local states when modal opens or area changes
  useEffect(() => {
    if (!modal.isOpen) return;
    setActiveTab('planning');
    setExecPage(1);
    setAlertPage(1);
    setExecTypeFilter('');
  }, [modal.isOpen, modal.areaKey]);

  // Fetch SiRUP planning packages whenever RUP request state updates
  useEffect(() => {
    if (!modal.isOpen) return;
    if (modal.areaType === 'owner' && (!modal.ownerType || !modal.ownerName)) return;
    if (modal.areaType !== 'owner' && !modal.areaKey) return;

    let cancelled = false;
    setFetchState({ status: 'loading', data: null, error: null });

    const params = {
      page: modal.page,
      pageSize: modal.pageSize,
      search: modal.search || undefined,
      severity: modal.severity || undefined,
      priorityOnly: modal.priorityOnly || undefined,
    };

    let promise;
    if (modal.areaType === 'owner') {
      promise = fetchOwnerPackages(modal.ownerName, modal.ownerType, params);
    } else if (modal.areaType === 'province') {
      promise = fetchProvincePackages(modal.areaKey!, params);
    } else {
      promise = fetchRegionPackages(modal.areaKey!, { ...params, ownerType: modal.ownerType || undefined });
    }

    promise
      .then((data) => {
        if (!cancelled) setFetchState({ status: 'ready', data, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setFetchState({
            status: 'error',
            data: null,
            error: err instanceof Error ? err.message : String(err),
          });
      });

    return () => {
      cancelled = true;
    };
  }, [modal.requestId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch SPSE Realization Executions with auto-polling support
  useEffect(() => {
    if (!modal.isOpen || activeTab !== 'realization' || !modal.areaKey) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function load() {
      if (cancelled) return;

      setExecState((s) => ({
        ...s,
        status: s.items.length ? 'ready' : 'loading',
        error: null,
      }));

      fetchRegionExecutions(modal.areaKey!, {
        page: execPage,
        pageSize: 15,
        executionType: execTypeFilter || undefined,
      })
        .then((data) => {
          if (!cancelled) {
            setExecState({
              status: 'ready',
              items: data.items,
              pagination: data.pagination,
              error: null,
              crawlingInProgress: data.crawlingInProgress,
              crawlingProgress: data.crawlingProgress,
              crawlingStatus: data.crawlingStatus,
            });

            if (data.crawlingInProgress) {
              timer = setTimeout(load, 2000); // Poll faster (2s) for better progress bar responsiveness!
            }
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setExecState({
              status: 'error',
              items: [],
              pagination: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
    }

    load();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [modal.isOpen, activeTab, modal.areaKey, execPage, execTypeFilter]);

  // Fetch Forensic Alerts
  useEffect(() => {
    if (!modal.isOpen || activeTab !== 'forensics' || !modal.areaKey) return;

    let cancelled = false;
    setAlertState((s) => ({ ...s, status: 'loading', error: null }));

    fetchForensicAlerts({
      regionKey: modal.areaKey,
      page: alertPage,
      pageSize: 10,
    })
      .then((data) => {
        if (!cancelled) {
          setAlertState({
            status: 'ready',
            items: data.items,
            pagination: data.pagination,
            error: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setAlertState({
            status: 'error',
            items: [],
            pagination: null,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [modal.isOpen, activeTab, modal.areaKey, alertPage]);

  function handleSearchInput(value: string) {
    pendingSearchRef.current = value;
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    searchTimeoutRef.current = setTimeout(() => {
      dashboardStore.getState().setModalSearch(pendingSearchRef.current ?? '');
    }, 800);
  }

  if (!modal.isOpen) return null;

  if (fetchState.status === 'loading') {
    return (
      <>
        <ModalHeader />
        <div class="modal-body" id="modalBody">
          <div class="modal-state">
            {modal.areaType === 'owner' ? 'Mengambil paket dari pemilik terpilih...' : 'Mengambil paket dari backend audit...'}
          </div>
        </div>
      </>
    );
  }

  if (fetchState.status === 'error') {
    return (
      <>
        <ModalHeader />
        <div class="modal-body" id="modalBody">
          <div class="modal-state error">Gagal memuat paket: {fetchState.error}</div>
        </div>
      </>
    );
  }

  const payload = fetchState.data!;
  const showTabs = modal.areaType === 'region';

  let areaTypeLabel: string;
  if (modal.areaType === 'province') {
    areaTypeLabel = ' pemprov pada provinsi ini';
  } else {
    areaTypeLabel = modal.areaType === 'owner' ? ' pada pemilik ini' : ' pada area ini';
  }

  return (
    <>
      <ModalHeader
        region={payload.region}
        province={payload.province}
        owner={payload.owner}
      />
      <div class="modal-body" id="modalBody">
        {payload.region && (
          <div class="modal-summary-grid">
            <div class="mini-stat"><span>Kementerian/Lembaga</span><strong>{formatNumber(payload.region.ownerMix?.central ?? 0)}</strong></div>
            <div class="mini-stat"><span>Pemprov</span><strong>{formatNumber(payload.region.ownerMix?.provinsi ?? 0)}</strong></div>
            <div class="mini-stat"><span>Pemkot</span><strong>{formatNumber(payload.region.ownerMix?.kabkota ?? 0)}</strong></div>
            <div class="mini-stat"><span>Others</span><strong>{formatNumber(payload.region.ownerMix?.other ?? 0)}</strong></div>
            <div class="mini-stat"><span>Severity High</span><strong>{formatNumber(payload.region.severityCounts.high)}</strong></div>
            <div class="mini-stat"><span>Severity Absurd</span><strong>{formatNumber(payload.region.severityCounts.absurd)}</strong></div>
          </div>
        )}
        {payload.province && (
          <div class="modal-summary-grid">
            <div class="mini-stat"><span>Paket Flagged</span><strong>{formatNumber(payload.province.totalFlaggedPackages)}</strong></div>
            <div class="mini-stat"><span>Severity Medium</span><strong>{formatNumber(payload.province.severityCounts.med)}</strong></div>
            <div class="mini-stat"><span>Severity High</span><strong>{formatNumber(payload.province.severityCounts.high)}</strong></div>
            <div class="mini-stat"><span>Severity Absurd</span><strong>{formatNumber(payload.province.severityCounts.absurd)}</strong></div>
          </div>
        )}
        {payload.owner && (
          <div class="modal-summary-grid">
            <div class="mini-stat"><span>Paket Flagged</span><strong>{formatNumber(payload.owner.totalFlaggedPackages)}</strong></div>
            <div class="mini-stat"><span>Severity Medium</span><strong>{formatNumber(payload.owner.severityCounts.med)}</strong></div>
            <div class="mini-stat"><span>Severity High</span><strong>{formatNumber(payload.owner.severityCounts.high)}</strong></div>
            <div class="mini-stat"><span>Severity Absurd</span><strong>{formatNumber(payload.owner.severityCounts.absurd)}</strong></div>
          </div>
        )}

        {showTabs && (
          <div class="modal-tabs">
            <button
              type="button"
              class={`mtb${activeTab === 'planning' ? ' a' : ''}`}
              onClick={() => setActiveTab('planning')}
            >
              Perencanaan (SiRUP)
            </button>
            <button
              type="button"
              class={`mtb${activeTab === 'realization' ? ' a' : ''}`}
              onClick={() => setActiveTab('realization')}
            >
              Realisasi (SPSE)
            </button>
            <button
              type="button"
              class={`mtb${activeTab === 'forensics' ? ' a' : ''}`}
              onClick={() => setActiveTab('forensics')}
            >
              Temuan Forensik
            </button>
          </div>
        )}

        {/* ── Tab 1: Perencanaan (SiRUP) ────────────────────────────────────── */}
        {(!showTabs || activeTab === 'planning') && (
          <div class="fade-in-tab">
            <div class="modal-filters">
              <input
                id="modalSearch"
                type="text"
                placeholder={modal.areaType === 'owner' ? 'Cari paket atau satker...' : 'Cari paket, lembaga, atau satker...'}
                defaultValue={modal.search}
                onInput={(e) => handleSearchInput((e.target as HTMLInputElement).value)}
              />
              {modal.areaType === 'region' && (
                <select
                  value={modal.ownerType}
                  onChange={(e) => dashboardStore.getState().setModalOwnerType((e.target as HTMLSelectElement).value)}
                  aria-label="Filter jenis pemilik"
                >
                  <option value="">Semua Pemilik</option>
                  <option value="central">Kementerian/Lembaga</option>
                  <option value="provinsi">Pemprov</option>
                  <option value="kabkota">Pemkot</option>
                  <option value="other">Others</option>
                </select>
              )}
              <select
                value={modal.severity}
                onChange={(e) =>
                  dashboardStore.getState().setModalSeverity(
                    (e.target as HTMLSelectElement).value as '' | import('../types/api').SeverityLevel
                  )
                }
                aria-label="Filter severity"
              >
                {SEVERITY_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>{o.label}</option>
                ))}
              </select>
              <label class="chk">
                <input
                  type="checkbox"
                  checked={modal.priorityOnly}
                  onChange={(e) =>
                    dashboardStore.getState().setModalPriorityOnly((e.target as HTMLInputElement).checked)
                  }
                />{' '}
                Hanya prioritas
              </label>
            </div>

            <div class="modal-cnt">
              Menampilkan {formatNumber(payload.items.length)} dari{' '}
              {formatNumber(payload.pagination.totalItems)} paket
              {areaTypeLabel}
            </div>

            <PackageTable items={payload.items} />
            <Pagination pagination={payload.pagination} />
          </div>
        )}

        {/* ── Tab 2: Realisasi (SPSE) ────────────────────────────────────────── */}
        {showTabs && activeTab === 'realization' && (
          <div class="fade-in-tab">
            {execState.crawlingInProgress && (
              <div class="jit-crawling-alert" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <span class="jit-spinner"></span>
                  <span style={{ fontWeight: 600 }}>{execState.crawlingStatus || 'Sinkronisasi data lelang real-time...'}</span>
                  <span style={{ marginLeft: 'auto', fontFamily: 'JetBrains Mono', fontWeight: 700 }}>{execState.crawlingProgress || 0}%</span>
                </div>
                <div style={{ background: 'rgba(38, 139, 210, 0.2)', height: '4px', borderRadius: '2px', marginTop: '10px', overflow: 'hidden' }}>
                  <div style={{ background: '#268bd2', height: '100%', width: `${execState.crawlingProgress || 0}%`, transition: 'width 0.4s ease-out' }}></div>
                </div>
              </div>
            )}

            <div class="modal-filters">
              <select
                value={execTypeFilter}
                onChange={(e) => {
                  setExecTypeFilter((e.target as HTMLSelectElement).value);
                  setExecPage(1);
                }}
                aria-label="Filter tipe realisasi"
              >
                <option value="">Semua Metode SPSE</option>
                <option value="Pengadaan Langsung">Pengadaan Langsung</option>
                <option value="Tender">Tender</option>
                <option value="Tender Cepat">Tender Cepat</option>
                <option value="E-Purchasing">E-Purchasing</option>
                <option value="Penunjukan Langsung">Penunjukan Langsung</option>
              </select>
            </div>

            {execState.status === 'loading' && (
              <div class="modal-state">Mengambil data realisasi SPSE...</div>
            )}

            {execState.status === 'error' && (
              <div class="modal-state error">Gagal memuat realisasi: {execState.error}</div>
            )}

            {execState.status === 'ready' && (
              <>
                <div class="modal-cnt">
                  Menampilkan {formatNumber(execState.items.length)} dari{' '}
                  {formatNumber(execState.pagination?.totalItems ?? 0)} realisasi SPSE
                </div>

                <div class="table-container" style={{ overflowX: 'auto' }}>
                  <table class="pt-table">
                    <thead>
                      <tr>
                        <th>Paket Realisasi (SPSE)</th>
                        <th>Satker</th>
                        <th>Pemenang Kontrak</th>
                        <th style={{ textAlign: 'right' }}>Pagu</th>
                        <th style={{ textAlign: 'right' }}>Nilai Kontrak</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {execState.items.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ textAlign: 'center', padding: '24px 0', color: 'var(--t3)' }}>
                            Tidak ada data realisasi SPSE yang cocok
                          </td>
                        </tr>
                      ) : (
                        execState.items.map((item) => {
                          const pagu = item.nilai_pagu ?? 0;
                          const kontrak = item.nilai_kontrak ?? 0;
                          return (
                            <tr key={item.id}>
                              <td>
                                <div style={{ fontWeight: 700, fontSize: '11px', color: 'var(--t1)' }}>{item.package_name}</div>
                                <div style={{ fontSize: '9px', color: 'var(--t3)', marginTop: '2px' }}>
                                  ID: {item.id} &middot; Metode: {item.execution_type}
                                </div>
                              </td>
                              <td>
                                <div style={{ fontSize: '10.5px' }}>{item.satker_name || '-'}</div>
                              </td>
                              <td>
                                {item.pemenang_nama ? (
                                  <div>
                                    <div style={{ fontWeight: 600, fontSize: '10.5px' }}>{item.pemenang_nama}</div>
                                    <div style={{ fontSize: '9px', color: 'var(--t3)' }}>NPWP: {item.pemenang_npwp || '-'}</div>
                                    {item.blacklist_hit === 1 && (
                                      <div style={{ marginTop: '4px' }}>
                                        <span class="badge-blacklist">🚨 BLACKLIST HIT</span>
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span style={{ color: 'var(--t3)' }}>-</span>
                                )}
                              </td>
                              <td style={{ textAlign: 'right', fontFamily: 'JetBrains Mono', fontSize: '10.5px' }}>
                                {pagu > 0 ? formatCurrencyLong(pagu) : '-'}
                              </td>
                              <td style={{ textAlign: 'right', fontFamily: 'JetBrains Mono', fontSize: '10.5px', color: kontrak > pagu ? 'var(--brick)' : 'var(--sage)' }}>
                                {kontrak > 0 ? formatCurrencyLong(kontrak) : '-'}
                              </td>
                              <td>
                                <span class={`tbd ${item.status_eksekusi === 'Selesai' ? 'bc' : 'bp'}`} style={{ fontSize: '8px' }}>
                                  {item.status_eksekusi || 'Proses'}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {execState.pagination && execState.pagination.totalPages > 1 && (
                  <div class="pager" style={{ marginTop: '16px' }}>
                    <button
                      class="pager-btn"
                      disabled={execPage <= 1}
                      onClick={() => setExecPage(execPage - 1)}
                    >
                      Sebelumnya
                    </button>
                    <div class="pager-text">
                      Halaman {formatNumber(execPage)} / {formatNumber(execState.pagination.totalPages)}
                    </div>
                    <button
                      class="pager-btn"
                      disabled={execPage >= execState.pagination.totalPages}
                      onClick={() => setExecPage(execPage + 1)}
                    >
                      Berikutnya
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ── Tab 3: Temuan Forensik ────────────────────────────────────────── */}
        {showTabs && activeTab === 'forensics' && (
          <div class="fade-in-tab">
            {alertState.status === 'loading' && (
              <div class="modal-state">Mengambil temuan forensik...</div>
            )}

            {alertState.status === 'error' && (
              <div class="modal-state error">Gagal memuat temuan: {alertState.error}</div>
            )}

            {alertState.status === 'ready' && (
              <>
                <div class="modal-cnt">
                  Menampilkan {formatNumber(alertState.items.length)} dari{' '}
                  {formatNumber(alertState.pagination?.totalItems ?? 0)} indikasi kecurangan terdeteksi
                </div>

                <div class="alerts-container">
                  {alertState.items.length === 0 ? (
                    <div class="modal-state" style={{ color: 'var(--sage)', padding: '24px 0' }}>
                      🎉 Hebat! Tidak ada indikasi kecurangan terdeteksi di wilayah ini.
                    </div>
                  ) : (
                    alertState.items.map((alert) => {
                      const sevClass = alert.severity.toLowerCase();

                      let alertEmoji = '⚠️';
                      if (alert.alert_type === 'blacklist') alertEmoji = '🚨';
                      else if (alert.alert_type === 'split_purchasing') alertEmoji = '✂️';
                      else if (alert.alert_type === 'markup') alertEmoji = '💸';
                      else if (alert.alert_type === 'monopoly') alertEmoji = '👥';

                      return (
                        <div key={alert.id} class={`alert-card ${sevClass}`}>
                          <div class="alert-header">
                            <div class="alert-title">
                              {alertEmoji} {alert.title}
                            </div>
                            <span class={`alert-badge ${sevClass}`}>
                              {alert.severity}
                            </span>
                          </div>

                          <div class="alert-desc">{alert.description}</div>

                          {alert.nilai_potensi && alert.nilai_potensi > 0 && (
                            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginTop: '4px' }}>
                              <span style={{ fontSize: '9px', textTransform: 'uppercase', color: 'var(--brick)', fontWeight: 600 }}>
                                Potensi Pemborosan:
                              </span>
                              <span style={{ fontSize: '11.5px', fontWeight: 700, color: 'var(--brick)', fontFamily: 'JetBrains Mono' }}>
                                {formatCurrencyLong(alert.nilai_potensi)}
                              </span>
                            </div>
                          )}

                          {alert.evidence && (
                            <details style={{ marginTop: '4px' }}>
                              <summary style={{ fontSize: '10px', color: 'var(--t3)', cursor: 'pointer', outline: 'none' }}>
                                Lihat Detail Bukti Audit
                              </summary>
                              <pre class="alert-evidence">
                                {(() => {
                                  try {
                                    const parsed = JSON.parse(alert.evidence);
                                    return JSON.stringify(parsed, null, 2);
                                  } catch (e) {
                                    return alert.evidence;
                                  }
                                })()}
                              </pre>
                            </details>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {alertState.pagination && alertState.pagination.totalPages > 1 && (
                  <div class="pager" style={{ marginTop: '16px' }}>
                    <button
                      class="pager-btn"
                      disabled={alertPage <= 1}
                      onClick={() => setAlertPage(alertPage - 1)}
                    >
                      Sebelumnya
                    </button>
                    <div class="pager-text">
                      Halaman {formatNumber(alertPage)} / {formatNumber(alertState.pagination.totalPages)}
                    </div>
                    <button
                      class="pager-btn"
                      disabled={alertPage >= alertState.pagination.totalPages}
                      onClick={() => setAlertPage(alertPage + 1)}
                    >
                      Berikutnya
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}


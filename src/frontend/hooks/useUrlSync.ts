import { useEffect } from 'preact/hooks';
import { dashboardStore } from '../store/dashboard.store';
import type { MapFilter, TabKey, SortBy } from '../types/store';

function readUrlState(): Partial<{ mapFilter: MapFilter; tab: TabKey; sortBy: SortBy; search: string; area: string }> {
  const params = new URLSearchParams(window.location.search);
  const result: Record<string, string> = {};
  if (params.get('filter')) result.mapFilter = params.get('filter')!;
  if (params.get('tab')) result.tab = params.get('tab')!;
  if (params.get('sort')) result.sortBy = params.get('sort')!;
  if (params.get('q')) result.search = params.get('q')!;
  if (params.get('area')) result.area = params.get('area')!;
  return result;
}

function writeUrlState(state: ReturnType<typeof dashboardStore.getState>) {
  const params = new URLSearchParams();
  if (state.mapFilter !== 'central') params.set('filter', state.mapFilter);
  if (state.tab !== 'all') params.set('tab', state.tab);
  if (state.sortBy !== 'waste') params.set('sort', state.sortBy);
  if (state.search) params.set('q', state.search);
  if (state.selectedAreaKey) params.set('area', state.selectedAreaKey);

  const newSearch = params.toString();
  const newUrl = newSearch ? `?${newSearch}` : window.location.pathname;
  window.history.replaceState(null, '', newUrl);
}

export function useUrlSync() {
  useEffect(() => {
    const urlState = readUrlState();
    const store = dashboardStore.getState();

    if (urlState.mapFilter) store.setMapFilter(urlState.mapFilter);
    if (urlState.tab) store.setTab(urlState.tab);
    if (urlState.sortBy) store.setSortBy(urlState.sortBy);
    if (urlState.search) store.setSearch(urlState.search);
    if (urlState.area) store.setSelectedAreaKey(urlState.area);

    const unsub = dashboardStore.subscribe((state) => {
      writeUrlState(state);
    });

    return unsub;
  }, []);
}

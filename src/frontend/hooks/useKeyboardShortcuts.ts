import { useEffect } from 'preact/hooks';
import { dashboardStore } from '../store/dashboard.store';

export function useKeyboardShortcuts() {
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

      const store = dashboardStore.getState();
      const modal = store.modal;

      switch (e.key) {
        case 'Escape':
          if (modal.isOpen) {
            e.preventDefault();
            store.closeModal();
          }
          break;
        case 'ArrowLeft':
          if (!modal.isOpen) {
            e.preventDefault();
            const currentFilter = store.mapFilter;
            if (currentFilter === 'kabkota') store.setMapFilter('central');
            else if (currentFilter === 'provinsi') store.setMapFilter('kabkota');
          }
          break;
        case 'ArrowRight':
          if (!modal.isOpen) {
            e.preventDefault();
            const curFilter = store.mapFilter;
            if (curFilter === 'central') store.setMapFilter('kabkota');
            else if (curFilter === 'kabkota') store.setMapFilter('provinsi');
          }
          break;
        case 'r':
          if (!e.ctrlKey && !e.metaKey && !modal.isOpen) {
            e.preventDefault();
            window.location.reload();
          }
          break;
        case '1':
          if (!modal.isOpen) { e.preventDefault(); store.setTab('all'); }
          break;
        case '2':
          if (!modal.isOpen) { e.preventDefault(); store.setTab('kabupaten'); }
          break;
        case '3':
          if (!modal.isOpen) { e.preventDefault(); store.setTab('kota'); }
          break;
        case '/':
          if (!modal.isOpen) {
            e.preventDefault();
            const searchInput = document.querySelector('.sb input[type="text"]') as HTMLInputElement;
            if (searchInput) searchInput.focus();
          }
          break;
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}

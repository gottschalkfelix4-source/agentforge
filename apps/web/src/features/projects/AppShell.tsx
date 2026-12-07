import * as React from 'react';
import { Outlet } from 'react-router';
import { useControlSocketSync } from './live-sync';
import { Sidebar } from './Sidebar';
import { useUi } from '@/lib/store';

export function AppShell() {
  useControlSocketSync();

  // Global shortcut: Ctrl+` toggles the terminal panel.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && !e.metaKey && (e.key === '`' || e.code === 'Backquote')) {
        e.preventDefault();
        e.stopPropagation();
        useUi.getState().toggleTerminal();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const sidebarCollapsed = useUi((s) => s.sidebarCollapsed);
  const toggleSidebar = useUi((s) => s.toggleSidebar);

  return (
    <div className="safe-top safe-x safe-bottom relative flex h-full w-full overflow-hidden">
      {/* Auf schmalen Screens liegt die Seitenleiste als Overlay über dem Inhalt – Tippen daneben schließt sie. */}
      {!sidebarCollapsed && (
        <div className="absolute inset-0 z-30 hidden bg-black/40 max-md:block" onClick={toggleSidebar} aria-hidden />
      )}
      <Sidebar />
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        <Outlet />
      </main>
    </div>
  );
}

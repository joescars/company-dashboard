import { useEffect, useState } from 'react';

import {
  AppShell,
  type HeaderNotesAction,
  type HeaderRefreshAction,
} from './components/AppShell.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { useAuth } from './hooks/useAuth.js';
import { useConfig } from './hooks/useConfig.js';
import { usePath } from './lib/router.js';
import { applyAccent, applyThemeMode, readThemeMode, type ThemeMode } from './lib/theme.js';
import { AdminEnv } from './pages/AdminEnv.js';
import { Dashboard } from './pages/Dashboard.js';
import { Keywords } from './pages/Keywords.js';
import { SignIn } from './pages/SignIn.js';

export function App() {
  const configState = useConfig();
  const authState = useAuth();
  const path = usePath();
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readThemeMode());
  const [refreshAction, setRefreshAction] = useState<HeaderRefreshAction | null>(null);
  const [notesAction, setNotesAction] = useState<HeaderNotesAction | null>(null);

  // Apply the theme choice on first paint and whenever it changes.
  useEffect(() => {
    applyThemeMode(themeMode);
  }, [themeMode]);

  // The instance accent color is configuration, not a hardcoded brand color.
  useEffect(() => {
    if (configState.status === 'ready') {
      applyAccent(configState.config.theme.accent);
      document.title = configState.config.companyName;
    }
  }, [configState]);

  const toggleTheme = () => setThemeMode((mode) => (mode === 'dark' ? 'light' : 'dark'));

  const shellProps = {
    config: configState.status === 'ready' ? configState.config : undefined,
    auth: authState.state.status === 'ready' ? authState.state.auth : null,
    themeMode,
    onToggleTheme: toggleTheme,
    onSignOut: authState.state.status === 'ready' ? authState.logout : undefined,
    refreshAction: path === '/admin' ? null : refreshAction,
    notesAction: path === '/admin' || path === '/keywords' ? null : notesAction,
  };

  if (configState.status === 'loading' || authState.state.status === 'loading') {
    return (
      <AppShell {...shellProps}>
        <p style={{ padding: '2rem' }}>Loading…</p>
      </AppShell>
    );
  }

  if (configState.status === 'error') {
    return (
      <AppShell {...shellProps}>
        <div className="md-card" style={{ margin: '2rem' }}>
          <h2 style={{ marginTop: 0 }}>Configuration unavailable</h2>
          <p style={{ color: 'var(--md-on-surface-variant)' }}>{configState.error.message}</p>
        </div>
      </AppShell>
    );
  }

  if (authState.state.status === 'error') {
    return (
      <AppShell {...shellProps}>
        <div className="md-card" style={{ margin: '2rem' }}>
          <h2 style={{ marginTop: 0 }}>Could not check sign-in status</h2>
          <p style={{ color: 'var(--md-on-surface-variant)' }}>{authState.state.error.message}</p>
        </div>
      </AppShell>
    );
  }

  const { config } = configState;
  const { auth } = authState.state;

  if (!auth.user) {
    return (
      <AppShell {...shellProps}>
        <SignIn auth={auth} />
      </AppShell>
    );
  }

  if (path === '/admin') {
    return (
      <AppShell {...shellProps}>
        <ErrorBoundary label="Environment" resetKey={path}>
          <AdminEnv csrfToken={auth.csrfToken} config={config} />
        </ErrorBoundary>
      </AppShell>
    );
  }

  if (path === '/keywords') {
    return (
      <AppShell {...shellProps}>
        <ErrorBoundary label="Keywords" resetKey={path}>
          <Keywords config={config} onRefreshActionChange={setRefreshAction} />
        </ErrorBoundary>
      </AppShell>
    );
  }

  return (
    <AppShell {...shellProps}>
      <ErrorBoundary label="Dashboard" resetKey={path}>
        <Dashboard
          config={config}
          csrfToken={auth.csrfToken}
          onRefreshActionChange={setRefreshAction}
          onNotesActionChange={setNotesAction}
        />
      </ErrorBoundary>
    </AppShell>
  );
}

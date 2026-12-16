import type { ReactNode } from 'react';

import type { AuthStatus, PublicConfig } from '../lib/api.js';
import { navigate, usePath } from '../lib/router.js';
import type { ThemeMode } from '../lib/theme.js';

/**
 * Material 3 top app bar plus content area. The company name and logo come
 * entirely from configuration; navigation and account controls only appear
 * once the operator is signed in.
 */
export function AppShell({
  config,
  auth,
  themeMode,
  onToggleTheme,
  onSignOut,
  children,
}: {
  config?: PublicConfig;
  auth?: AuthStatus | null;
  themeMode?: ThemeMode;
  onToggleTheme?: () => void;
  onSignOut?: () => void;
  children: ReactNode;
}) {
  const path = usePath();
  const name = config?.companyName ?? '';
  const logo = config?.logoUrl;
  const signedIn = Boolean(auth?.user);

  const navLink = (label: string, to: string) => {
    const active = path === to;
    return (
      <button
        key={to}
        type="button"
        className="md-state-layer app-header__nav-link"
        data-active={active ? 'true' : undefined}
        onClick={() => navigate(to)}
        aria-current={active ? 'page' : undefined}
      >
        {label}
      </button>
    );
  };

  return (
    <div style={{ minHeight: '100%', display: 'flex', flexDirection: 'column' }}>
      <header className="app-header">
        <div className="app-header__brand">
          {logo ? <img src={logo} alt="" height={28} className="app-header__logo" /> : null}
          <span className="app-header__name">{name}</span>
        </div>

        {signedIn ? (
          <nav className="app-header__nav">
            {navLink('Overview', '/')}
            {navLink('Environment', '/admin')}
          </nav>
        ) : null}

        <div className="app-header__actions">
          {onToggleTheme ? (
            <button
              type="button"
              className="md-state-layer app-header__theme"
              onClick={onToggleTheme}
              aria-label={`Switch to ${themeMode === 'dark' ? 'light' : 'dark'} theme`}
              title={`Switch to ${themeMode === 'dark' ? 'light' : 'dark'} theme`}
            >
              {themeMode === 'dark' ? '☀' : '☾'}
            </button>
          ) : null}

          {signedIn && auth?.user ? (
            <>
              <span className="app-header__user" title={auth.user.email}>
                {auth.user.name || auth.user.email}
              </span>
              {onSignOut ? (
                <button
                  type="button"
                  className="md-button app-header__signout"
                  data-variant="tonal"
                  onClick={onSignOut}
                >
                  Sign out
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      </header>
      <main style={{ flex: 1 }}>{children}</main>
    </div>
  );
}

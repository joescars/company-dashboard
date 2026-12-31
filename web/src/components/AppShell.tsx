import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { AuthStatus, PublicConfig } from '../lib/api.js';
import { navigate, usePath } from '../lib/router.js';
import type { ThemeMode } from '../lib/theme.js';

export type HeaderRefreshAction = {
  onRefresh: () => void;
  refreshing: boolean;
  label?: string;
  lastUpdated?: string | null;
  lastUpdatedTitle?: string | null;
};

export type HeaderNotesAction = {
  onToggle: () => void;
  open: boolean;
  count: number;
};

/**
 * Material 3 top app bar plus content area. The company name and logo come
 * entirely from configuration; navigation and account controls only appear
 * once the operator is signed in. On narrow viewports, signed-in navigation
 * and actions collapse into a hamburger menu.
 */
export function AppShell({
  config,
  auth,
  themeMode,
  onToggleTheme,
  onSignOut,
  refreshAction,
  notesAction,
  children,
}: {
  config?: PublicConfig;
  auth?: AuthStatus | null;
  themeMode?: ThemeMode;
  onToggleTheme?: () => void;
  onSignOut?: () => void;
  refreshAction?: HeaderRefreshAction | null;
  notesAction?: HeaderNotesAction | null;
  children: ReactNode;
}) {
  const path = usePath();
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);

  const name = config?.companyName ?? '';
  const logo = config?.logoUrl;
  const signedIn = Boolean(auth?.user);

  // Close the mobile menu whenever the route or sign-in state changes.
  useEffect(() => {
    setMenuOpen(false);
  }, [path, signedIn]);

  // Close on outside click or Escape while the mobile menu is open.
  useEffect(() => {
    if (!menuOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };

    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const navLink = (label: string, to: string, mobile = false) => {
    const active = path === to;
    return (
      <button
        key={to}
        type="button"
        className={
          mobile
            ? 'md-state-layer app-header__mobile-link'
            : 'md-state-layer app-header__nav-link'
        }
        data-active={active ? 'true' : undefined}
        onClick={() => {
          navigate(to);
          setMenuOpen(false);
        }}
        aria-current={active ? 'page' : undefined}
      >
        {label}
      </button>
    );
  };

  const renderRefreshButton = (mobile = false) => {
    if (!refreshAction) return null;
    return (
      <button
        type="button"
        className={
          mobile
            ? 'md-button md-button--filled app-header__refresh app-header__refresh--mobile'
            : 'md-button md-button--filled app-header__refresh'
        }
        onClick={() => {
          refreshAction.onRefresh();
          if (mobile) setMenuOpen(false);
        }}
        disabled={refreshAction.refreshing}
      >
        <svg
          className="app-header__refresh-icon"
          data-spinning={refreshAction.refreshing ? 'true' : undefined}
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <polyline points="21 3 21 9 15 9" />
        </svg>
        <span>{refreshAction.refreshing ? 'Refreshing…' : (refreshAction.label ?? 'Refresh all')}</span>
      </button>
    );
  };

  const renderNotesButton = (mobile = false) => {
    if (!notesAction) return null;
    const label = notesAction.count > 0 ? `Notes (${notesAction.count})` : 'Notes';
    if (mobile) {
      return (
        <button
          type="button"
          className="md-state-layer app-header__mobile-link"
          data-active={notesAction.open ? 'true' : undefined}
          aria-expanded={notesAction.open}
          onClick={() => {
            notesAction.onToggle();
            setMenuOpen(false);
          }}
        >
          <svg
            width={16}
            height={16}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" />
            <line x1="16" y1="17" x2="8" y2="17" />
          </svg>
          <span>{label}</span>
        </button>
      );
    }
    return (
      <button
        type="button"
        className="md-button app-header__notes"
        data-variant="tonal"
        data-active={notesAction.open ? 'true' : undefined}
        aria-expanded={notesAction.open}
        onClick={notesAction.onToggle}
      >
        {label}
      </button>
    );
  };

  const themeLabel = `Switch to ${themeMode === 'dark' ? 'light' : 'dark'} theme`;

  return (
    <div style={{ minHeight: '100%', display: 'flex', flexDirection: 'column' }}>
      <header ref={headerRef} className="app-header">
        <div className="app-header__brand">
          {logo ? <img src={logo} alt="" height={28} className="app-header__logo" /> : null}
          <div className="app-header__brand-text">
            <span className="app-header__name">{name}</span>
            {refreshAction?.lastUpdated ? (
              <span
                className="app-header__updated"
                title={refreshAction.lastUpdatedTitle ?? undefined}
              >
                {refreshAction.lastUpdated}
              </span>
            ) : null}
          </div>
        </div>

        {signedIn ? (
          <nav className="app-header__nav" aria-label="Primary">
            {navLink('Overview', '/')}
            {config?.sources?.searchConsole?.enabled ? navLink('Keywords', '/keywords') : null}
            {navLink('Environment', '/admin')}
          </nav>
        ) : null}

        <div
          className={
            signedIn
              ? 'app-header__actions app-header__actions--collapsible'
              : 'app-header__actions'
          }
        >
          {renderNotesButton(false)}
          {renderRefreshButton(false)}

          {onToggleTheme ? (
            <button
              type="button"
              className="md-state-layer app-header__theme"
              onClick={onToggleTheme}
              aria-label={themeLabel}
              title={themeLabel}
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

        {signedIn ? (
          <button
            type="button"
            className="md-state-layer app-header__menu-toggle"
            aria-expanded={menuOpen}
            aria-controls="app-header-menu"
            aria-label={menuOpen ? 'Close navigation menu' : 'Open navigation menu'}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? (
              <svg
                width={22}
                height={22}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            ) : (
              <svg
                width={22}
                height={22}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="4" y1="6" x2="20" y2="6" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <line x1="4" y1="18" x2="20" y2="18" />
              </svg>
            )}
          </button>
        ) : null}

        {signedIn && menuOpen ? (
          <div id="app-header-menu" className="app-header__mobile-menu">
            <nav className="app-header__mobile-nav" aria-label="Mobile navigation">
              {navLink('Overview', '/', true)}
              {config?.sources?.searchConsole?.enabled ? navLink('Keywords', '/keywords', true) : null}
              {navLink('Environment', '/admin', true)}
            </nav>

            <div className="app-header__mobile-divider" />

            <div className="app-header__mobile-actions">
              {renderRefreshButton(true)}
              {renderNotesButton(true)}

              {onToggleTheme ? (
                <button
                  type="button"
                  className="md-state-layer app-header__mobile-link"
                  onClick={onToggleTheme}
                >
                  <span aria-hidden="true">{themeMode === 'dark' ? '☀' : '☾'}</span>
                  <span>{themeLabel}</span>
                </button>
              ) : null}
            </div>

            {auth?.user ? (
              <>
                <div className="app-header__mobile-divider" />
                <div className="app-header__mobile-account">
                  <span className="app-header__mobile-user" title={auth.user.email}>
                    {auth.user.name || auth.user.email}
                  </span>
                  {onSignOut ? (
                    <button
                      type="button"
                      className="md-button app-header__signout"
                      data-variant="tonal"
                      onClick={() => {
                        setMenuOpen(false);
                        onSignOut();
                      }}
                    >
                      Sign out
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </header>
      <main style={{ flex: 1 }}>{children}</main>
    </div>
  );
}

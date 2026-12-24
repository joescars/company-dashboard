import { useCallback, useEffect, useState } from 'react';

import {
  fetchAdminDiagnostics,
  fetchEnvManifest,
  saveEnvValues,
  sendTestAlert,
  testAdminSource,
  type AdminDiagnostics,
  type EnvManifest,
  type PublicConfig,
  type SourceKey,
  type TestSourceResult,
} from '../lib/api.js';
import { bytes, dateTime, relativeTime } from '../lib/format.js';

const SOURCE_LABELS: Record<SourceKey, string> = {
  ga4: 'Google Analytics 4',
  searchConsole: 'Search Console',
  adsense: 'AdSense',
  azure: 'Azure',
  openrouter: 'OpenRouter',
  simpleAnalytics: 'Simple Analytics',
  cloudflare: 'Cloudflare',
};

const SOURCE_KEYS = Object.keys(SOURCE_LABELS) as SourceKey[];

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; manifest: EnvManifest }
  | { status: 'error'; error: Error };

/**
 * Operator-only environment editor and system diagnostics view.
 *
 * The server reports only whether each variable is set — never its value. The
 * inputs therefore start empty and are write-only: leaving a field blank leaves
 * the variable untouched, and typing a value sets it. There is no way to read
 * an existing value back, by design.
 */
export function AdminEnv({ csrfToken, config }: { csrfToken: string; config?: PublicConfig }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [diagnostics, setDiagnostics] = useState<AdminDiagnostics | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, TestSourceResult>>({});
  const [testErrors, setTestErrors] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ applied: string[]; restartRequired: string[] } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [testingAlert, setTestingAlert] = useState(false);
  const [testAlertResult, setTestAlertResult] = useState<{ ok: boolean; message: string } | null>(
    null,
  );

  const loadDiagnostics = useCallback((signal?: AbortSignal) => {
    setDiagLoading(true);
    setDiagError(null);
    fetchAdminDiagnostics(signal)
      .then((data) => {
        if (!signal?.aborted) setDiagnostics(data);
      })
      .catch((err: Error) => {
        if (!signal?.aborted) setDiagError(err.message);
      })
      .finally(() => {
        if (!signal?.aborted) setDiagLoading(false);
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetchEnvManifest(controller.signal)
      .then((manifest) => setState({ status: 'ready', manifest }))
      .catch((err: Error) => {
        if (!controller.signal.aborted) setState({ status: 'error', error: err });
      });
    loadDiagnostics(controller.signal);
    return () => controller.abort();
  }, [loadDiagnostics]);

  const handleTestSource = async (sourceKey: SourceKey) => {
    setTesting((prev) => ({ ...prev, [sourceKey]: true }));
    setTestErrors((prev) => {
      const next = { ...prev };
      delete next[sourceKey];
      return next;
    });
    try {
      const outcome = await testAdminSource(csrfToken, sourceKey);
      setTestResults((prev) => ({ ...prev, [sourceKey]: outcome }));
    } catch (err) {
      setTestErrors((prev) => ({ ...prev, [sourceKey]: (err as Error).message }));
    } finally {
      setTesting((prev) => ({ ...prev, [sourceKey]: false }));
    }
  };

  const pendingCount = Object.values(draft).filter((value) => value.trim() !== '').length;

  const onSave = async () => {
    const values = Object.fromEntries(
      Object.entries(draft).filter(([, value]) => value.trim() !== ''),
    );
    if (Object.keys(values).length === 0) {
      setError('Enter at least one value to save.');
      return;
    }

    setSaving(true);
    setError(null);
    setResult(null);
    try {
      const response = await saveEnvValues(csrfToken, values);
      setResult(response);
      setDraft({});
      const refreshed = await fetchEnvManifest();
      setState({ status: 'ready', manifest: refreshed });
      loadDiagnostics();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const onSendTestAlert = async () => {
    setTestingAlert(true);
    setTestAlertResult(null);
    try {
      const response = await sendTestAlert(csrfToken);
      if (response.ok) {
        setTestAlertResult({ ok: true, message: 'Test alert sent.' });
      } else {
        setTestAlertResult({ ok: false, message: response.error ?? 'Failed to send test alert.' });
      }
    } catch (err) {
      setTestAlertResult({ ok: false, message: (err as Error).message });
    } finally {
      setTestingAlert(false);
    }
  };

  if (state.status === 'loading') {
    return <p style={{ padding: '2rem' }}>Loading environment manifest…</p>;
  }

  if (state.status === 'error') {
    return (
      <div className="md-card" style={{ margin: '2rem' }}>
        <h2 style={{ marginTop: 0 }}>Manifest unavailable</h2>
        <p style={{ margin: 0, color: 'var(--md-on-surface-variant)' }}>{state.error.message}</p>
      </div>
    );
  }

  const enabledSourceKeys = SOURCE_KEYS.filter((key) => config?.sources?.[key]?.enabled);
  const diagnosticSourceKeys = Array.from(
    new Set([
      ...enabledSourceKeys,
      ...Object.keys(diagnostics?.db.bySource ?? {}),
    ]),
  );

  return (
    <div className="env-page">
      <header className="env-page__header">
        <h1 className="env-page__title">Environment</h1>
        <p className="env-page__subtitle">
          Values are write-only — existing secrets are never displayed. Leave a field blank to keep
          its current value, or enter a new value to replace it. Every data source is optional and
          activates automatically once its credentials and IDs are set.
        </p>
      </header>

      <section className="md-card diag-card" aria-label="System diagnostics">
        <div className="diag-card__head">
          <div>
            <h2 className="env-group__title">System diagnostics</h2>
            <p className="env-group__description">
              Background poller state, SQLite snapshot storage, and live non-destructive source
              probes.
            </p>
          </div>
          <button
            type="button"
            className="md-button md-button--outlined"
            onClick={() => loadDiagnostics()}
            disabled={diagLoading}
          >
            {diagLoading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {diagError ? (
          <p role="alert" className="env-alert env-alert--error">
            {diagError}
          </p>
        ) : null}

        {diagnostics ? (
          <>
            <div className="stat-row diag-stats">
              <div className="stat">
                <span className="stat__label">Poller</span>
                <span className="stat__value">
                  {diagnostics.poller.enabled
                    ? diagnostics.poller.running
                      ? 'Running'
                      : `Every ${diagnostics.poller.intervalMinutes}m`
                    : 'Disabled'}
                </span>
                <span className="stat__hint">
                  {diagnostics.poller.lastRunAt
                    ? `Last run ${relativeTime(diagnostics.poller.lastRunAt)}`
                    : 'No runs recorded yet'}
                </span>
              </div>
              <div className="stat">
                <span className="stat__label">Next poll</span>
                <span className="stat__value">
                  {diagnostics.poller.nextRunAt
                    ? dateTime(diagnostics.poller.nextRunAt)
                    : '—'}
                </span>
                <span className="stat__hint">
                  {diagnostics.poller.lastResults.length > 0
                    ? `${diagnostics.poller.lastResults.filter((r) => r.ok).length} ok · ${diagnostics.poller.lastResults.filter((r) => r.skipped).length} skipped · ${diagnostics.poller.lastResults.filter((r) => !r.skipped && !r.ok).length} failed`
                    : 'Waiting for first run'}
                </span>
              </div>
              <div className="stat">
                <span className="stat__label">SQLite DB size</span>
                <span className="stat__value">{bytes(diagnostics.db.sizeBytes)}</span>
                <span className="stat__hint">
                  {diagnostics.db.totalSnapshots.toLocaleString()} total snapshots
                </span>
              </div>
            </div>

            {diagnosticSourceKeys.length > 0 ? (
              <div className="data-table__scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Source</th>
                      <th scope="col" style={{ textAlign: 'end' }}>
                        Snapshots
                      </th>
                      <th scope="col">Latest</th>
                      <th scope="col">Probe</th>
                      <th scope="col" style={{ textAlign: 'end' }}>
                        Action
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {diagnosticSourceKeys.map((key) => {
                      const stats = diagnostics.db.bySource[key];
                      const isEnabled = Boolean(config?.sources?.[key as SourceKey]?.enabled);
                      const probe = testResults[key];
                      const probeErr = testErrors[key];
                      const label = SOURCE_LABELS[key as SourceKey] ?? key;

                      return (
                        <tr key={key}>
                          <td>
                            <span className="diag-source-name">{label}</span>
                            {!isEnabled ? <span className="diag-source-tag">disabled</span> : null}
                          </td>
                          <td style={{ textAlign: 'end' }}>
                            {stats ? stats.count.toLocaleString() : '0'}
                          </td>
                          <td>
                            {stats?.newestAt ? (
                              <span title={stats.oldestAt ? `Oldest: ${stats.oldestAt}` : undefined}>
                                {relativeTime(stats.newestAt)}
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td>
                            {probeErr ? (
                              <span className="diag-result" data-ok="false" title={probeErr}>
                                Error: {probeErr}
                              </span>
                            ) : probe ? (
                              <span
                                className="diag-result"
                                data-ok={probe.ok ? 'true' : 'false'}
                                title={probe.error ?? undefined}
                              >
                                {probe.ok ? 'Pass' : 'Fail'} · {probe.latencyMs} ms
                                {probe.error ? ` (${probe.error})` : ''}
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td style={{ textAlign: 'end' }}>
                            {isEnabled ? (
                              <button
                                type="button"
                                className="md-button md-button--text diag-test-btn"
                                onClick={() => void handleTestSource(key as SourceKey)}
                                disabled={Boolean(testing[key])}
                              >
                                {testing[key] ? 'Testing…' : 'Test'}
                              </button>
                            ) : (
                              <span className="diag-muted">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="source-card__note">No enabled sources or stored snapshots yet.</p>
            )}
          </>
        ) : !diagError ? (
          <p className="source-card__note">Loading diagnostics…</p>
        ) : null}
      </section>

      <nav className="env-nav" aria-label="Environment sections">
        {state.manifest.groups.map((group) => {
          const setCount = group.variables.filter((variable) => variable.set).length;
          return (
            <a key={group.id} href={`#env-${group.id}`} className="env-nav__chip">
              <span>{group.label}</span>
              <span className="env-nav__count">
                {setCount}/{group.variables.length}
              </span>
            </a>
          );
        })}
      </nav>

      {error ? (
        <p role="alert" className="env-alert env-alert--error">
          {error}
        </p>
      ) : null}

      {result ? (
        <div role="status" className="env-alert env-alert--success">
          <strong style={{ display: 'block' }}>Saved {result.applied.length} variable(s).</strong>
          {result.restartRequired.length > 0 ? (
            <span>Restart the container to apply: {result.restartRequired.join(', ')}</span>
          ) : null}
        </div>
      ) : null}

      {state.manifest.groups.map((group) => {
        const setCount = group.variables.filter((variable) => variable.set).length;
        const webhookSet =
          group.id === 'alerts' &&
          group.variables.some((variable) => variable.name === 'ALERT_WEBHOOK_URL' && variable.set);
        return (
          <section key={group.id} id={`env-${group.id}`} className="md-card env-group">
            <div className="env-group__header">
              <div className="env-group__title-row">
                <h2 className="env-group__title">{group.label}</h2>
                <span className="env-group__count">
                  {setCount} of {group.variables.length} set
                </span>
              </div>
              {group.description ? (
                <p className="env-group__description">{group.description}</p>
              ) : null}
              {webhookSet ? (
                <div style={{ display: 'grid', gap: '0.5rem', marginTop: '0.25rem' }}>
                  <div>
                    <button
                      className="md-button"
                      type="button"
                      onClick={onSendTestAlert}
                      disabled={testingAlert}
                    >
                      {testingAlert ? 'Sending test alert…' : 'Send test alert'}
                    </button>
                  </div>
                  {testAlertResult ? (
                    <p
                      role={testAlertResult.ok ? 'status' : 'alert'}
                      className={`env-alert ${testAlertResult.ok ? 'env-alert--success' : 'env-alert--error'}`}
                    >
                      {testAlertResult.message}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="env-group__list">
              {group.variables.map((variable) => {
                const inputId = `env-input-${variable.name}`;
                return (
                  <div key={variable.name} className="env-var">
                    <div className="env-var__head">
                      <label htmlFor={inputId} className="env-var__name">
                        {variable.name}
                      </label>
                      <span className="env-var__pill" data-set={variable.set}>
                        {variable.set ? 'set' : 'not set'}
                      </span>
                      {variable.live ? <span className="env-var__live">live</span> : null}
                    </div>

                    <p className="env-var__description">{variable.description}</p>

                    {variable.howToGet ? (
                      <div className="env-var__guide">
                        <span className="env-var__guide-label">Where to find / generate</span>
                        <p className="env-var__guide-text">{variable.howToGet}</p>
                        {variable.example || variable.docsUrl ? (
                          <div className="env-var__meta">
                            {variable.example ? (
                              <span className="env-var__example">
                                Example: <code>{variable.example}</code>
                              </span>
                            ) : null}
                            {variable.docsUrl ? (
                              <a
                                href={variable.docsUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="env-var__link"
                              >
                                {variable.docsLabel ?? 'Open console'} ↗
                              </a>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <input
                      id={inputId}
                      className="env-var__input"
                      type="password"
                      autoComplete="off"
                      placeholder={variable.set ? 'Enter a new value to replace' : 'Not set'}
                      value={draft[variable.name] ?? ''}
                      onChange={(event) =>
                        setDraft((current) => ({ ...current, [variable.name]: event.target.value }))
                      }
                    />
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      <div className="env-save-bar">
        <span className="env-save-bar__hint">
          {pendingCount > 0
            ? `${pendingCount} pending change${pendingCount === 1 ? '' : 's'} ready to save`
            : 'Enter values above to update environment settings'}
        </span>
        <button className="md-button" type="button" onClick={onSave} disabled={saving}>
          {saving ? 'Saving…' : 'Save values'}
        </button>
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';

import { fetchEnvManifest, saveEnvValues, sendTestAlert, type EnvManifest } from '../lib/api.js';

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; manifest: EnvManifest }
  | { status: 'error'; error: Error };

/**
 * Operator-only environment editor.
 *
 * The server reports only whether each variable is set — never its value. The
 * inputs therefore start empty and are write-only: leaving a field blank leaves
 * the variable untouched, and typing a value sets it. There is no way to read
 * an existing value back, by design.
 */
export function AdminEnv({ csrfToken }: { csrfToken: string }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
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

  useEffect(() => {
    const controller = new AbortController();
    fetchEnvManifest(controller.signal)
      .then((manifest) => setState({ status: 'ready', manifest }))
      .catch((err: Error) => {
        if (!controller.signal.aborted) setState({ status: 'error', error: err });
      });
    return () => controller.abort();
  }, []);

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

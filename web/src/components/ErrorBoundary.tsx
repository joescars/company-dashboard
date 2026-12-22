import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  /** Short name of the section or page for the fallback message. */
  label?: string;
  /** Compact inline style for individual cards vs full-page fallback. */
  inline?: boolean;
  /** Changing this key resets any caught error (e.g. after a refresh or navigation). */
  resetKey?: string | number | null;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Isolates render-time exceptions so a single malformed or empty source payload
 * can never blank the entire dashboard.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error(`[ErrorBoundary:${this.props.label ?? 'app'}]`, error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const message = error.message || 'Unexpected rendering error';

    if (this.props.inline) {
      return (
        <div className="source-card__error" role="alert">
          Could not render {this.props.label ?? 'this panel'}: {message}
        </div>
      );
    }

    return (
      <div className="dashboard">
        <div className="md-card dashboard__empty" role="alert">
          <h2 style={{ marginTop: 0 }}>Something went wrong</h2>
          <p style={{ color: 'var(--md-on-surface-variant)' }}>
            {this.props.label ? `${this.props.label}: ` : ''}
            {message}
          </p>
          <button
            type="button"
            className="md-button md-button--filled"
            onClick={() => {
              this.setState({ error: null });
              window.location.reload();
            }}
          >
            Reload page
          </button>
        </div>
      </div>
    );
  }
}

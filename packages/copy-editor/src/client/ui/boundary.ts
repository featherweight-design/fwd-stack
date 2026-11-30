import { Component, type ReactNode } from 'react';

type Props = {
  /** What to show after the overlay failed to load or threw. */
  fallback: ReactNode;
  /** Called once with the error, so the owner can leave edit mode. */
  onError: (error: unknown) => void;
  children: ReactNode;
};

type State = { failed: boolean };

/**
 * Wraps the lazy overlay. A chunk that fails to load and an overlay that throws both land here, so
 * the page's own `children` (rendered outside this boundary) are never affected.
 */
export class OverlayBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError(error);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

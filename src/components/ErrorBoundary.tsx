import { Component, type ErrorInfo, type ReactNode } from "react";
import { useNotifications } from "./NotificationProvider";
import { logSafeError } from "../lib/errors";

type BoundaryProps = {
  children: ReactNode;
  onError: () => void;
};

type BoundaryState = {
  failed: boolean;
};

class Boundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    logSafeError("Unexpected rendering error:", error);
    this.props.onError();
  }

  render() {
    if (this.state.failed) {
      return (
        <main className="screen-center" role="alert">
          <h1>We couldn't open this page</h1>
          <p>Something went wrong. Please try again.</p>
          <button
            type="button"
            className="button button-primary"
            onClick={() => window.location.reload()}
          >
            Reload page
          </button>
        </main>
      );
    }
    return this.props.children;
  }
}

export default function ErrorBoundary({ children }: { children: ReactNode }) {
  const { notify } = useNotifications();
  return (
    <Boundary
      onError={() =>
        notify("Something went wrong. Please try again.", "error")
      }
    >
      {children}
    </Boundary>
  );
}

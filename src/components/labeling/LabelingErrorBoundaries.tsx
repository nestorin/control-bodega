import { Component, ErrorInfo, ReactNode, createElement } from "react";

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
}

function createLabelingErrorBoundary(name: string) {
  return class extends Component<
    { children: ReactNode; fallback?: ReactNode },
    ErrorBoundaryState
  > {
    state: ErrorBoundaryState = { hasError: false, error: null, errorInfo: null };

    static getDerivedStateFromError(error: Error): ErrorBoundaryState {
      return { hasError: true, error, errorInfo: null };
    }

    componentDidCatch(error: Error, errorInfo: ErrorInfo) {
      console.error("[" + name + "] Caught error:", error);
      console.error("[" + name + "] Component stack:", errorInfo?.componentStack);
      this.setState({ error, errorInfo });
    }

    render() {
      if (this.state.hasError) {
        if (this.props.fallback) {
          return this.props.fallback;
        }
        const err = this.state.error;
        const msg = err && err.message ? err.message : "Error inesperado";
        return createElement(
          "div",
          { className: "min-h-screen flex items-center justify-center bg-gray-50 p-4" },
          createElement(
            "div",
            { className: "text-center max-w-md" },
            createElement("h2", { className: "text-lg font-semibold text-gray-900 mb-2" }, "Error en " + name),
            createElement("p", { className: "text-gray-600 mb-4" }, msg),
            createElement(
              "button",
              {
                onClick: () => window.location.reload(),
                className: "px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg",
              },
              "Recargar página"
            ),
            createElement(
              "button",
              {
                onClick: () => this.setState({ hasError: false, error: null, errorInfo: null }),
                className: "px-4 py-2 text-sm font-medium text-blue-600 bg-blue-50 rounded-lg ml-2",
              },
              "Reintentar render"
            )
          )
        );
      }
      return this.props.children;
    }
  };
}

export const LabelingErrorBoundary = createLabelingErrorBoundary("Etiquetado");
export const LabelingBatchErrorBoundary = createLabelingErrorBoundary("BatchProvider");
export const LabelingCatalogErrorBoundary = createLabelingErrorBoundary("CatalogProvider");
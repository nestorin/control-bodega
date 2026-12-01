import type { ReactNode } from "react";

interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  return (
    <main className="min-h-screen bg-slate-950 px-4 py-6 text-slate-100 sm:px-8">
      <div className="mx-auto max-w-7xl">
        <header className="mb-8 flex flex-col gap-3 border-b border-slate-700 pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.2em] text-cyan-300">
              Second Brain
            </p>
            <h1 className="mt-2 text-3xl font-bold">Local project operating view</h1>
          </div>
          <p className="max-w-md text-sm text-slate-300">
            Markdown remains the source of truth. This dashboard only presents state reported by
            Brain Core.
          </p>
        </header>
        {children}
      </div>
    </main>
  );
}

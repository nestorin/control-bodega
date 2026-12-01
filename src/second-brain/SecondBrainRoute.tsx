import { useCallback, useEffect, useState } from "react";
import {
  BrainClient,
  BrainClientError,
  type BrainSnapshotResponse,
  type ProjectRecord,
} from "./api/client";
import { SecondBrainDashboard } from "./SecondBrainDashboard";

export interface SecondBrainClientPort {
  snapshot(): Promise<BrainSnapshotResponse>;
  saveProject(project: ProjectRecord, revision: string): Promise<ProjectRecord>;
}

interface SecondBrainRouteProps {
  client?: SecondBrainClientPort;
}

const defaultClient = new BrainClient(import.meta.env.VITE_BRAIN_CORE_URL || undefined);

function errorMessage(error: unknown) {
  if (error instanceof BrainClientError) return `${error.code}: ${error.message}`;
  return "LOCAL_BRAIN_UNAVAILABLE: Unable to reach the local Brain Core";
}

/**
 * Authenticated production route. Server snapshots are authoritative; ficha
 * forms remain local drafts until a validated save and source re-query finish.
 */
export function SecondBrainRoute({ client = defaultClient }: SecondBrainRouteProps) {
  const [source, setSource] = useState<BrainSnapshotResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await client.snapshot();
      setSource(next);
      setError(undefined);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const saveProject = async (project: ProjectRecord) => {
    if (!source) return;
    try {
      await client.saveProject(project, source.revision);
      const next = await client.snapshot();
      setSource(next);
      setError(undefined);
    } catch (cause) {
      // Do not replace the last known source snapshot on a failed mutation.
      setError(errorMessage(cause));
      throw cause;
    }
  };

  return (
    <main data-testid="second-brain-production-route">
      <div className="mx-auto max-w-7xl px-4 pt-4">
        <p role="status">{loading ? "Loading source snapshot…" : "Local Brain Core snapshot loaded"}</p>
        {source && <p>Revision: {source.revision}</p>}
        {error && <p role="alert">{error}</p>}
        {!source && !loading && (
          <button type="button" onClick={() => void load()}>
            Retry local load
          </button>
        )}
      </div>
      {source && <SecondBrainDashboard snapshot={source.snapshot} onSaveProject={saveProject} />}
    </main>
  );
}

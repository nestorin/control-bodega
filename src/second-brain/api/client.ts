export type ProjectStatus = "planned" | "active" | "paused" | "archived" | "completed";
export type ActivityStatus =
  | "planned"
  | "ready"
  | "in-progress"
  | "blocked"
  | "completed"
  | "cancelled";

export interface ProjectRecord {
  id: string;
  name: string;
  owner: string;
  status: ProjectStatus;
  priority: "low" | "medium" | "high";
  deadline?: string;
  nextReviewAt?: string;
  outcome: string;
}

export interface ActivityRecord {
  id: string;
  projectId: string;
  title: string;
  status: ActivityStatus;
  deadline?: string;
  evidence?: string;
}

export interface DependencyRecord {
  id: string;
  sourceId: string;
  targetId: string;
  kind: "blocking" | "related";
}

export interface CalendarItem {
  id: string;
  title: string;
  startsAt: string;
}

export interface AutomationRecord {
  id: string;
  name: string;
  enabled: boolean;
  schedule: string;
  retryPolicy: string;
  lastRun: string;
  nextRun: string;
}

export interface CapabilityRecord {
  id: string;
  provider: string;
  source: string;
  authState: "ready" | "not_required" | "missing" | "expired";
  readScopes: string[];
  writeScopes: string[];
  operations: string[];
  health: "ready" | "unavailable" | "degraded";
}

export interface BrainSnapshot {
  health: { index: "ready" | "stale"; sourceErrorCount?: number };
  projects: ProjectRecord[];
  activities: ActivityRecord[];
  dependencies: DependencyRecord[];
  metrics: DashboardMetrics;
  calendarItems: CalendarItem[];
  automations: AutomationRecord[];
  capabilities: CapabilityRecord[];
}

export interface DashboardMetrics {
  activeProjects: number;
  readyActivities: number;
  blockedActivities: number;
  overdueActivities: number;
  completedActivities: number;
  cancelledActivities: number;
}

export interface BrainSnapshotResponse {
  snapshot: BrainSnapshot;
  revision: string;
  correlationId: string;
}

interface BrainSuccess<T> {
  data: T;
  revision?: string;
  correlationId: string;
}

interface BrainFailure {
  code: string;
  message: string;
  fieldErrors?: Record<string, string>;
  correlationId: string;
}

export class BrainClientError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly correlationId: string,
  ) {
    super(message);
  }
}

/** Typed browser client for the existing local-only Brain Core command boundary. */
export class BrainClient {
  constructor(private readonly baseUrl = "http://127.0.0.1:8765") {}

  async health(): Promise<{ index: "ready" | "stale" }> {
    const payload = await this.request<BrainSuccess<{ index: "ready" | "stale" }>>("/health");
    return payload.data;
  }

  async snapshot(): Promise<BrainSnapshotResponse> {
    const payload = await this.request<BrainSuccess<BrainSnapshot>>("/snapshot");
    if (!payload.revision) {
      throw new BrainClientError("Snapshot response is missing its revision", "VALIDATION_FAILED", payload.correlationId);
    }
    return {
      snapshot: payload.data,
      revision: payload.revision,
      correlationId: payload.correlationId,
    };
  }

  async saveProject(project: ProjectRecord, revision = "initial"): Promise<ProjectRecord> {
    const session = await this.request<BrainSuccess<{ nonce: string }>>("/session", {
      method: "POST",
    });
    const payload = await this.request<BrainSuccess<ProjectRecord>>("/records", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Brain-Session": session.data.nonce,
        "If-Match": revision,
      },
      body: JSON.stringify({
        id: project.id,
        type: "project",
        name: project.name,
        outcome: project.outcome,
        owner: project.owner,
        status: project.status,
        priority: project.priority,
        ...(project.deadline ? { deadline: project.deadline } : {}),
        ...(project.nextReviewAt ? { next_review_at: project.nextReviewAt } : { next_review_at: new Date().toISOString() }),
        activities: [],
        dependencies: [],
        calendar_items: [],
        metrics: {},
        evidence: [],
        completion_confirmation: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
    });
    return payload.data;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, init);
    const payload = (await response.json()) as T | BrainFailure;
    if (!response.ok || isBrainFailure(payload)) {
      const failure = payload as BrainFailure;
      throw new BrainClientError(failure.message, failure.code, failure.correlationId);
    }
    return payload as T;
  }
}

function isBrainFailure(payload: unknown): payload is BrainFailure {
  return typeof payload === "object" && payload !== null && "code" in payload;
}

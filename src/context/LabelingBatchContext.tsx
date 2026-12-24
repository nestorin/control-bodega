import { createContext, useContext, useReducer, useCallback, useMemo, useRef, ReactNode } from "react";
import { useLabelingBatchCallables } from "@/hooks/useLabelingBatchCallables";
import {
  buildOutputPalletsPayload,
  validateOutputPalletsPayload,
  stableOperationKey,
  type MinimalLine,
  type MinimalReturn,
} from "@/lib/labelingOutput";
import type {
  LabelingBatch,
  LabelingLine,
  LabelingAssignment,
  LabelingReturn,
  LabelingOutputPallet,
  LabelingDiscrepancy,
  EvidenceRef,
  BatchStatus,
  ShortageReason,
} from "@/types/labeling";

interface LabelingLineInternal extends LabelingLine {
  // Internal type extends exported with any additional fields
  pendingBoxes: number; // already in LabelingLine but ensure presence
}

interface LabelingBatchInternal {
  batchId: string;
  warehouseId: string;
  labelingCompanyId: string;
  labelingCompanyName: string;
  receiverName: string;
  deliveredByName: string;
  status: string;
  estimatedTotals: { boxes: number; pallets: number };
  actualTotals: {
    assigned: number;
    returned: number;
    loss: number;
    pending: number;
    output: number;
  };
  openedAt: string | null;
  closedAt: string | null;
  version: number;
  evidenceRefs: any[];
}

interface LabelingAssignmentInternal {
  assignmentId: string;
  batchId: string;
  sourcePalletId: string;
  sourceQr: string;
  trackingKey: string;
  sourceBoxes: number;
  confirmedBoxes: number;
  status: "active" | "partial" | "returned";
  actor: string;
  createdAt: string;
  idempotencyKey: string;
}

interface LabelingReturnInternal {
  returnId: string;
  batchId: string;
  assignmentId: string;
  sourceQr: string;
  trackingKey: string;
  receivedBoxes: number;
  shortageBoxes: number;
  shortageReason: string | null;
  evidenceRefs: any[];
  actor: string;
  receivedAt: string;
  idempotencyKey: string;
  // Server-owned fields: only present on hydrated returns (the backend writes
  // workedBoxes lazily and discrepancies live in their own subcollection).
  workedBoxes?: number;
  discrepancyId?: string;
  id?: string;
}

interface LabelingOutputPalletInternal {
  outputPalletId: string;
  batchId: string;
  outputQr: string;
  trackingKey: string;
  boxes: number;
  sourceAllocation: any[];
  status: "created" | "published";
  createdAt: string;
}

interface LabelingDiscrepancyInternal {
  discrepancyId: string;
  batchId: string;
  trackingKey: string;
  type: string;
  boxes: number;
  reason: string;
  evidenceRefs: any[];
  reportedBy: string;
  reportedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  approvedBoxes: number;
  resolution: string | null;
  status: "pending" | "approved" | "rejected";
  updatedAt: string;
}

interface EvidenceRefInternal {
  evidenceId: string;
  type: "handoff" | "shortage" | "discrepancy";
  storagePath: string;
  downloadUrl: string;
  uploadedAt: string;
  uploadedBy: string;
}

interface LabelingBatchState {
  currentBatch: any | null;
  status: string;
  lines: Map<string, LabelingLineInternal>;
  assignments: Map<string, LabelingAssignmentInternal>;
  returns: Map<string, LabelingReturnInternal>;
  outputPallets: Map<string, LabelingOutputPalletInternal>;
  discrepancies: Map<string, LabelingDiscrepancyInternal>;
  evidenceRefs: any[];
  version: number;
  isLoading: boolean;
  error: string | null;
}

type LabelingBatchAction =
  | { type: "CREATE_BATCH"; payload: any }
  | { type: "PLAN_BATCH"; payload: { expectedVersion: number } }
  | { type: "CANCEL_BATCH"; payload: { reason: string; expectedVersion: number } }
  | { type: "ADD_LINE"; payload: any }
  | { type: "UPDATE_LINE"; payload: { lineId: string; updates: Partial<any> } }
  | { type: "REMOVE_LINE"; payload: { lineId: string } }
  | { type: "CONFIRM_HANDOFF"; payload: any }
  | { type: "REGISTER_RETURN"; payload: any }
  | { type: "CREATE_OUTPUT_PALLETS"; payload: any }
  | { type: "RECONCILE_BATCH"; payload: { expectedVersion: number } }
  | { type: "CLOSE_BATCH"; payload: { resolution: any; expectedVersion: number } }
  | { type: "CANCEL_BATCH_WITH_REVERSAL"; payload: { reason: string; expectedVersion: number } }
  | { type: "SET_EVIDENCE_REF"; payload: any }
  | { type: "SET_ERROR"; payload: string | null }
  | { type: "SET_LOADING"; payload: boolean }
  | { type: "RESET_ALL" }
  | { type: "HYDRATE_BATCH"; payload: any }
  | {
      type: "RESOLVE_DISCREPANCY";
      payload: {
        discrepancyId: string;
        action: "approve" | "reject";
        resolution?: string;
        approvedBoxes?: number;
        evidenceRefs?: any[];
        actor?: string;
        rejectionReason?: string;
      };
    };

const defaultInitialState = {
  currentBatch: null,
  status: "draft" as const,
  lines: new Map<string, LabelingLineInternal>(),
  assignments: new Map<string, LabelingAssignmentInternal>(),
  returns: new Map<string, LabelingReturnInternal>(),
  outputPallets: new Map<string, LabelingOutputPalletInternal>(),
  discrepancies: new Map<string, LabelingDiscrepancyInternal>(),
  evidenceRefs: [],
  version: 0,
  isLoading: false,
  error: null,
};

function labelingBatchReducer(
  state: LabelingBatchState,
  action: LabelingBatchAction,
): LabelingBatchState {
  switch (action.type) {
    case "CREATE_BATCH":
      return {
        ...state,
        currentBatch: action.payload,
        status: "draft",
        lines: new Map<string, LabelingLineInternal>(),
        assignments: new Map<string, LabelingAssignmentInternal>(),
        returns: new Map<string, LabelingReturnInternal>(),
        outputPallets: new Map<string, LabelingOutputPalletInternal>(),
        discrepancies: new Map<string, LabelingDiscrepancyInternal>(),
        evidenceRefs: [],
        version: 1,
        isLoading: false,
        error: null,
      };

    case "PLAN_BATCH": {
      const { expectedVersion } = action.payload;
      if (state.version !== expectedVersion) {
        return { ...state, error: "Version conflict: batch was modified by another user" };
      }
      if (!state.currentBatch || state.lines.size === 0) {
        return { ...state, error: "Batch must have at least one line to plan" };
      }
      for (const line of state.lines.values()) {
        if (!line.trackingKey || line.estimatedBoxes <= 0) {
          return { ...state, error: "All lines must have trackingKey and estimatedBoxes > 0" };
        }
      }
      let totalBoxes = 0;
      let totalPallets = 0;
      for (const line of state.lines.values()) {
        totalBoxes += line.estimatedBoxes;
        totalPallets += line.estimatedPallets;
      }
      return {
        ...state,
        status: "planned",
        currentBatch: {
          ...state.currentBatch!,
          estimatedTotals: { boxes: totalBoxes, pallets: totalPallets },
          status: "planned",
          openedAt: new Date().toISOString(),
        },
        version: state.version + 1,
        error: null,
      };
    }

    case "CANCEL_BATCH": {
      if (state.assignments.size > 0 || state.returns.size > 0) {
        return { ...state, error: "Cannot cancel batch with movements; use cancelWithReversal" };
      }
      return {
        ...state,
        status: "cancelled",
        currentBatch: state.currentBatch
          ? { ...state.currentBatch, status: "cancelled", closedAt: new Date().toISOString() }
          : null,
        version: state.version + 1,
      };
    }

    case "ADD_LINE": {
      const line = action.payload;
      if (state.status !== "draft") {
        return { ...state, error: "Cannot add lines after planning" };
      }
      if (state.lines.has(line.lineId)) {
        return { ...state, error: "Line already exists" };
      }
      const newLines = new Map(state.lines);
      newLines.set(line.lineId, line);
      return { ...state, lines: newLines };
    }

    case "UPDATE_LINE": {
      const { lineId, updates } = action.payload;
      if (!state.lines.has(lineId)) {
        return { ...state, error: "Line not found" };
      }
      if (state.status !== "draft") {
        return { ...state, error: "Cannot update lines after planning" };
      }
      const newLines = new Map(state.lines);
      const existingLine = newLines.get(lineId);
      if (existingLine) {
        newLines.set(lineId, { ...existingLine, ...updates });
      }
      return { ...state, lines: newLines };
    }

    case "REMOVE_LINE": {
      const { lineId } = action.payload;
      if (state.status !== "draft") {
        return { ...state, error: "Cannot remove lines after planning" };
      }
      const newLines = new Map(state.lines);
      newLines.delete(lineId);
      return { ...state, lines: newLines };
    }

    case "CONFIRM_HANDOFF": {
      const {
        assignmentId,
        sourceBoxes,
        confirmedBoxes,
        trackingKey,
        sourcePalletId,
        sourceQr,
        actor,
        createdAt,
        idempotencyKey,
      } = action.payload;
      const newAssignments = new Map(state.assignments);
      newAssignments.set(assignmentId, {
        assignmentId,
        sourceBoxes,
        confirmedBoxes,
        trackingKey,
        sourcePalletId,
        sourceQr: state.currentBatch?.sourceQr || "",
        status: "active",
        batchId: state.currentBatch?.batchId || "",
        actor,
        createdAt,
        idempotencyKey,
      });

      const newLines = new Map(state.lines);
      const line = newLines.get(trackingKey);
      if (line) {
        line.assignedBoxes += confirmedBoxes;
      }

      return {
        ...state,
        assignments: newAssignments,
        lines: newLines,
        status: "in_progress",
        currentBatch: state.currentBatch
          ? {
              ...state.currentBatch,
              actualTotals: {
                ...state.currentBatch.actualTotals,
                assigned: state.currentBatch.actualTotals.assigned + confirmedBoxes,
              },
            }
          : null,
        version: state.version + 1,
      };
    }

    case "REGISTER_RETURN": {
      const {
        returnId,
        assignmentId,
        receivedBoxes,
        shortageBoxes,
        shortageReason,
        evidenceRefs,
        trackingKey,
        actor,
        receivedAt,
        idempotencyKey,
      } = action.payload;
      const newReturns = new Map(state.returns);
      newReturns.set(returnId, {
        returnId,
        assignmentId,
        receivedBoxes,
        shortageBoxes,
        shortageReason,
        evidenceRefs: evidenceRefs || [],
        trackingKey,
        actor,
        receivedAt,
        idempotencyKey,
        batchId: state.currentBatch?.batchId || "",
        sourceQr: state.currentBatch?.sourceQr || "",
      });

      const newLines = new Map(state.lines);
      const line = newLines.get(trackingKey);
      if (line) {
        line.returnedBoxes += receivedBoxes;
        line.approvedLossBoxes += shortageBoxes;
      }

      const newAssignments = new Map(state.assignments);
      const assignment = newAssignments.get(action.payload.assignmentId);
      if (assignment) {
        assignment.status = (shortageBoxes || 0) > 0 ? "partial" : "returned";
      }

      const newDiscrepancies = new Map(state.discrepancies);
      if ((shortageBoxes || 0) > 0) {
        const discrepancyId = `disc-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        newDiscrepancies.set(discrepancyId, {
          discrepancyId,
          batchId: state.currentBatch?.batchId,
          trackingKey,
          type: "SHORTAGE",
          boxes: shortageBoxes,
          reason: action.payload.shortageReason,
          evidenceRefs: action.payload.evidenceRefs || [],
          reportedBy: actor,
          reportedAt: new Date().toISOString(),
          approvedBy: null,
          approvedAt: null,
          approvedBoxes: 0,
          resolution: null,
          status: "pending",
          updatedAt: new Date().toISOString(),
        });
      }

      return {
        ...state,
        returns: newReturns,
        assignments: newAssignments,
        lines: newLines,
        discrepancies: newDiscrepancies,
        currentBatch: state.currentBatch
          ? {
              ...state.currentBatch,
              actualTotals: {
                ...state.currentBatch.actualTotals,
                returned: state.currentBatch.actualTotals.returned + receivedBoxes,
                loss: state.currentBatch.actualTotals.loss + (action.payload.shortageBoxes || 0),
              },
            }
          : null,
        version: state.version + 1,
      };
    }

    case "CREATE_OUTPUT_PALLETS": {
      const { outputPallets, trackingKey } = action.payload;
      const newOutputPallets = new Map(state.outputPallets);

      const newLines = new Map(state.lines);
      const line = newLines.get(trackingKey);
      if (line) {
        const addedBoxes = action.payload.outputPallets.reduce(
          (sum: number, p: any) => sum + p.boxes,
          0,
        );
        line.outputBoxes += addedBoxes;
      }

      return {
        ...state,
        outputPallets: newOutputPallets,
        lines: newLines,
        currentBatch: state.currentBatch
          ? {
              ...state.currentBatch,
              actualTotals: {
                ...state.currentBatch.actualTotals,
                output:
                  state.currentBatch.actualTotals.output +
                  action.payload.outputPallets.reduce((sum: number, p: any) => sum + p.boxes, 0),
              },
            }
          : null,
        version: state.version + 1,
      };
    }

    case "RECONCILE_BATCH": {
      const { expectedVersion } = action.payload;
      if (state.version !== expectedVersion) {
        return { ...state, error: "Version conflict: batch was modified by another user" };
      }

      const linesWithPending: string[] = [];
      for (const line of state.lines.values()) {
        const pending = line.assignedBoxes - line.returnedBoxes - line.approvedLossBoxes;
        if (pending > 0) {
          linesWithPending.push(line.trackingKey);
        }
      }

      if (linesWithPending.length === 0) {
        return {
          ...state,
          status: "reconciling",
          currentBatch: state.currentBatch
            ? {
                ...state.currentBatch,
                status: "reconciling",
                reconciledAt: new Date().toISOString(),
              }
            : null,
          version: state.version + 1,
        };
      }

      return {
        ...state,
        status: "reconciling",
        currentBatch: state.currentBatch
          ? { ...state.currentBatch, status: "reconciling", needsDiscrepancy: linesWithPending }
          : null,
        version: state.version + 1,
      };
    }

    case "CLOSE_BATCH": {
      const { resolution, expectedVersion } = action.payload;
      if (state.version !== expectedVersion) {
        return { ...state, error: "Version conflict: batch was modified by another user" };
      }

      const isFullyReconciled = resolution.type === "reconciled";

      if (!isFullyReconciled) {
        for (const [, line] of state.lines) {
          const pending = line.assignedBoxes - line.returnedBoxes - line.approvedLossBoxes;
          if (pending > 0) {
            const hasApprovedDiscrepancy = Array.from(state.discrepancies.values()).some(
              (d: any) => d.trackingKey === line.trackingKey && d.status === "approved",
            );
            if (!hasApprovedDiscrepancy) {
              return {
                ...state,
                error: `Line ${line.trackingKey} has pending boxes without approved discrepancy`,
              };
            }
          }
        }
      }

      const workedLines = new Map();
      for (const [trackingKey, line] of state.lines) {
        if (isFullyReconciled) {
          workedLines.set(trackingKey, line.assignedBoxes);
        } else {
          const pending = line.assignedBoxes - line.returnedBoxes - line.approvedLossBoxes;
          workedLines.set(trackingKey, line.assignedBoxes - pending);
        }
      }

      const finalStatus = isFullyReconciled ? "closed_reconciled" : "closed_with_discrepancy";

      return {
        ...state,
        status: finalStatus,
        currentBatch: state.currentBatch
          ? {
              ...state.currentBatch,
              status: finalStatus,
              closedAt: new Date().toISOString(),
              workedLines,
            }
          : null,
        version: state.version + 1,
      };
    }

    case "CANCEL_BATCH_WITH_REVERSAL": {
      const { reason, expectedVersion } = action.payload;
      if (state.version !== expectedVersion) {
        return { ...state, error: "Version conflict: batch was modified by another user" };
      }
      return {
        ...state,
        status: "cancelled_with_reversal",
        currentBatch: state.currentBatch
          ? {
              ...state.currentBatch,
              status: "cancelled_with_reversal",
              closedAt: new Date().toISOString(),
            }
          : null,
        version: state.version + 1,
      };
    }

    case "RESOLVE_DISCREPANCY": {
      const { discrepancyId, action: resolveAction, resolution, approvedBoxes } = action.payload;
      const newDiscrepancies = new Map(state.discrepancies);
      const discrepancy = newDiscrepancies.get(discrepancyId);
      if (!discrepancy) {
        return { ...state, error: "Discrepancy not found" };
      }

      if (resolveAction === "approve") {
        newDiscrepancies.set(discrepancyId, {
          ...discrepancy,
          status: "approved",
          approvedBy: action.payload.actor || "unknown",
          approvedAt: new Date().toISOString(),
          approvedBoxes: approvedBoxes || 0,
          resolution: resolution || "",
          evidenceRefs: action.payload.evidenceRefs || [],
          updatedAt: new Date().toISOString(),
        });

        // Update line approvedLossBoxes
        const newLines = new Map(state.lines);
        const line = newLines.get(discrepancy.trackingKey);
        if (line) {
          line.approvedLossBoxes = (line.approvedLossBoxes || 0) + (approvedBoxes || 0);
        }

        return {
          ...state,
          discrepancies: newDiscrepancies,
          lines: newLines,
          version: state.version + 1,
        };
      } else {
        // reject
        newDiscrepancies.set(discrepancyId, {
          ...discrepancy,
          status: "rejected",
          approvedBy: action.payload.actor || "unknown",
          approvedAt: new Date().toISOString(),
          approvedBoxes: 0,
          resolution: "Rejected: " + (action.payload.rejectionReason || ""),
          evidenceRefs: [],
          updatedAt: new Date().toISOString(),
        });

        return {
          ...state,
          discrepancies: newDiscrepancies,
          version: state.version + 1,
        };
      }
    }

    case "SET_EVIDENCE_REF": {
      const newEvidenceRefs = [...state.evidenceRefs, action.payload];
      return { ...state, evidenceRefs: newEvidenceRefs };
    }

    case "SET_ERROR":
      return { ...state, error: action.payload };

    case "SET_LOADING":
      return { ...state, isLoading: action.payload };

    case "RESET_ALL":
      return {
        currentBatch: null,
        status: "draft" as const,
        lines: new Map(),
        assignments: new Map(),
        returns: new Map(),
        outputPallets: new Map(),
        discrepancies: new Map(),
        evidenceRefs: [],
        version: 0,
        isLoading: false,
        error: null,
      };

    case "HYDRATE_BATCH": {
      const data = action.payload;
      if (!data) return state;
      return {
        ...state,
        currentBatch: data.batch || state.currentBatch,
        status: data.batch?.status || state.status,
        lines: data.lines
          ? new Map(data.lines.map((l: any) => [l.trackingKey || l.lineId, l]))
          : state.lines,
        assignments: data.assignments
          ? new Map(data.assignments.map((a: any) => [a.assignmentId || a.id, a]))
          : state.assignments,
        returns: data.returns ? new Map(data.returns.map((r: any) => [r.id, r])) : state.returns,
        outputPallets: data.outputPallets
          ? new Map(data.outputPallets.map((o: any) => [o.id, o]))
          : state.outputPallets,
        discrepancies: data.discrepancies
          ? new Map(data.discrepancies.map((d: any) => [d.id, d]))
          : state.discrepancies,
        evidenceRefs: data.evidenceRefs || state.evidenceRefs,
        version: data.version !== undefined ? data.version : state.version,
        error: null,
      };
    }

    default:
      return state;
  }
}

interface LabelingBatchContextValue {
  currentBatch: any | null;
  status: string;
  lines: Map<string, any>;
  assignments: Map<string, any>;
  returns: Map<string, any>;
  outputPallets: Map<string, any>;
  discrepancies: Map<string, any>;
  evidenceRefs: any[];
  version: number;
  isLoading: boolean;
  error: string | null;
  createBatch: (data: any) => void;
  planBatch: (expectedVersion: number) => void;
  cancelBatch: (reason: string) => void;
  addLine: (line: any) => void;
  updateLine: (lineId: string, updates: Partial<any>) => void;
  removeLine: (lineId: string) => void;
  confirmHandoff: (data: any) => void;
  registerReturn: (data: any) => Promise<boolean>;
  createOutputPallets: (data?: any) => Promise<boolean>;
  reconcileBatch: (expectedVersion: number) => Promise<boolean>;
  closeBatch: (resolution: any, expectedVersion: number) => Promise<boolean>;
  cancelBatchWithReversal: (reason: string, expectedVersion: number) => void;
  setEvidenceRef: (evidenceRef: any) => void;
  setError: (error: string | null) => void;
  setLoading: (loading: boolean) => void;
  resetAll: () => void;
  loadBatchDetail: (batchId: string, pageSize?: number) => Promise<any>;
}

const LabelingBatchContext = createContext<any>(null);

interface LabelingBatchProviderProps {
  children: ReactNode;
  initialState?: Partial<any>;
}

export function LabelingBatchProvider({ children, initialState }: any) {
  const [state, dispatch] = useReducer(labelingBatchReducer, {
    ...defaultInitialState,
    ...initialState,
  });

  const createBatch = useCallback((data: any) => {
    dispatch({ type: "CREATE_BATCH", payload: data });
  }, []);

  const planBatch = useCallback((expectedVersion: number) => {
    dispatch({ type: "PLAN_BATCH", payload: { expectedVersion } });
  }, []);

  const cancelBatch = useCallback((reason: string) => {
    dispatch({
      type: "CANCEL_BATCH_WITH_REVERSAL",
      payload: { reason, expectedVersion: state.version },
    });
  }, []);

  const addLine = useCallback((line: any) => {
    dispatch({ type: "ADD_LINE", payload: line });
  }, []);

  const updateLine = useCallback((lineId: string, updates: Partial<any>) => {
    dispatch({ type: "UPDATE_LINE", payload: { lineId, updates } });
  }, []);

  const removeLine = useCallback((lineId: string) => {
    dispatch({ type: "REMOVE_LINE", payload: { lineId } });
  }, []);

  const confirmHandoff = useCallback((data: any) => {
    dispatch({ type: "CONFIRM_HANDOFF", payload: data });
  }, []);

  const cancelBatchWithReversal = useCallback((reason: string, expectedVersion: number) => {
    dispatch({ type: "CANCEL_BATCH_WITH_REVERSAL", payload: { reason, expectedVersion } });
  }, []);

  const resolveDiscrepancy = useCallback(
    (discrepancyId: string, action: "approve" | "reject", data: any) => {
      dispatch({ type: "RESOLVE_DISCREPANCY", payload: { discrepancyId, action, ...data } });
    },
    [],
  );

  const setEvidenceRef = useCallback((evidenceRef: any) => {
    dispatch({ type: "SET_EVIDENCE_REF", payload: evidenceRef });
  }, []);

  const setError = useCallback((error: string | null) => {
    dispatch({ type: "SET_ERROR", payload: error });
  }, []);

  const setLoading = useCallback((loading: boolean) => {
    dispatch({ type: "SET_LOADING", payload: loading });
  }, []);

  const resetAll = useCallback(() => {
    dispatch({ type: "RESET_ALL" });
  }, []);

  const {
    getLabelingBatchDetail,
    registerReturn: registerReturnCallable,
    reconcileLabelingBatch,
    closeLabelingBatch,
    createOutputPallets: createOutputPalletsCallable,
  } = useLabelingBatchCallables();

  const loadBatchDetail = useCallback(
    async (batchId: string, pageSize?: number) => {
      const data = await getLabelingBatchDetail({ batchId, pageSize: pageSize || 20 });
      dispatch({ type: "HYDRATE_BATCH", payload: data });
      return data;
    },
    [getLabelingBatchDetail],
  );

  // The three transitions below used to be local-only reducer dispatches:
  // returns never persisted, reconcile reverted on reload and close never
  // unlocked the batch. They now go through their callables and, on success,
  // re-hydrate from the server (authoritative). The local reducer actions are
  // NOT dispatched anymore — hydrate already resets version/totals/maps and a
  // local dispatch would double-bump the version.
  const registerReturn = useCallback(
    async (data: any): Promise<boolean> => {
      try {
        setError(null);
        const payload: {
          assignmentId?: string;
          sourceQr?: string;
          receivedBoxes: number;
          shortageReason?: string;
          expectedVersion: number;
        } = {
          receivedBoxes: data?.receivedBoxes,
          expectedVersion: state.version,
        };
        // Assignment identity: the backend only knows persisted assignments.
        // A synthetic id (`assign-<ts>`) is minted client-side when the scan
        // resolved a source pallet instead of an assignment, so identify by
        // the scanned sourceQr in that case.
        const assignmentId = data?.assignmentId;
        const sourceQr = data?.sourceQr;
        if (assignmentId && !String(assignmentId).startsWith("assign-")) {
          payload.assignmentId = assignmentId;
        } else if (sourceQr) {
          payload.sourceQr = sourceQr;
        } else {
          setError("No se pudo identificar la asignación a recibir");
          return false;
        }
        if (data?.shortageReason) {
          payload.shortageReason = data.shortageReason;
        }
        await registerReturnCallable(payload);
        await loadBatchDetail(state.currentBatch.batchId);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : "Error al registrar la recepción");
        return false;
      }
    },
    [registerReturnCallable, loadBatchDetail, state.version, state.currentBatch, setError],
  );

  const reconcileBatch = useCallback(
    async (expectedVersion: number): Promise<boolean> => {
      try {
        setError(null);
        await reconcileLabelingBatch({
          batchId: state.currentBatch.batchId,
          expectedVersion,
        });
        await loadBatchDetail(state.currentBatch.batchId);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : "Error al conciliar el lote");
        return false;
      }
    },
    [reconcileLabelingBatch, loadBatchDetail, state.currentBatch, setError],
  );

  const closeBatch = useCallback(
    async (resolution: any, expectedVersion: number): Promise<boolean> => {
      try {
        setError(null);
        await closeLabelingBatch({
          batchId: state.currentBatch.batchId,
          expectedVersion,
          resolution,
        });
        await loadBatchDetail(state.currentBatch.batchId);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : "Error al cerrar el lote");
        return false;
      }
    },
    [closeLabelingBatch, loadBatchDetail, state.currentBatch, setError],
  );

  // createOutputPallets: builds outputs from state (lines + returns) and calls the callable.
  // Does NOT dispatch local reducer action — hydrate from server is authoritative.
  //
  // Two protections against duplicated pallets:
  //  1. an in-flight guard: a second click while the callable is running is
  //     dropped locally instead of racing the first one;
  //  2. a STABLE idempotency key derived from batchId + version, so a retry
  //     after a network hiccup replays the original receipt
  //     (`idempotent: true`) instead of failing with VERSION_CONFLICT — or,
  //     worst case, doing nothing: the server rejects a stale version with
  //     zero writes.
  const outputPalletsInFlight = useRef(false);
  const createOutputPallets = useCallback(
    async (_data?: any): Promise<boolean> => {
      if (outputPalletsInFlight.current) {
        return false;
      }
      outputPalletsInFlight.current = true;
      setLoading(true);
      try {
        setError(null);
        const batch = state.currentBatch;
        if (!batch) {
          setError("No hay lote activo");
          return false;
        }
        // Build payload from current hydrated state
        // Cast to minimal types expected by the helper
        const { outputs, skippedLines, errors } = buildOutputPalletsPayload(
          state.lines as Map<string, MinimalLine>,
          state.returns as Map<string, MinimalReturn>,
        );
        if (errors.length > 0) {
          setError(errors.join("; "));
          return false;
        }
        const validationErrors = validateOutputPalletsPayload(outputs);
        if (validationErrors.length > 0) {
          setError(validationErrors.join("; "));
          return false;
        }
        if (outputs.length === 0) {
          setError("No hay diferencias por cubrir (todas las líneas tienen diff ≤ 0)");
          return false;
        }
        const idempotencyKey = await stableOperationKey(
          "createOutputPallets",
          batch.batchId,
          state.version,
        );
        await createOutputPalletsCallable({
          batchId: batch.batchId,
          expectedVersion: state.version,
          outputs,
          idempotencyKey,
        });
        await loadBatchDetail(batch.batchId);
        if (skippedLines.length > 0) {
          console.info(
            "[createOutputPallets] Líneas omitidas (diff ≤ 0):",
            skippedLines,
          );
        }
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : "Error al crear tarimas de salida");
        return false;
      } finally {
        outputPalletsInFlight.current = false;
        setLoading(false);
      }
    },
    [
      createOutputPalletsCallable,
      loadBatchDetail,
      setLoading,
      state.currentBatch,
      state.version,
      state.lines,
      state.returns,
      setError,
    ],
  );

  const value = useMemo(
    () => {
      // Defensive: ensure state is a valid object with expected keys
      if (!state || typeof state !== "object" || Array.isArray(state)) {
        console.error("[LabelingBatchProvider] Invalid state detected:", state);
        return {
          ...defaultInitialState,
          createBatch,
          planBatch,
          cancelBatch,
          addLine,
          updateLine,
          removeLine,
          confirmHandoff,
          registerReturn,
          createOutputPallets,
          reconcileBatch,
          closeBatch,
          cancelBatchWithReversal,
          resolveDiscrepancy,
          setEvidenceRef,
          setError,
          setLoading,
          resetAll,
          loadBatchDetail,
        };
      }

      try {
        const valueObj = {
          ...state,
          createBatch,
          planBatch,
          cancelBatch,
          addLine,
          updateLine,
          removeLine,
          confirmHandoff,
          registerReturn,
          createOutputPallets,
          reconcileBatch,
          closeBatch,
          cancelBatchWithReversal,
          resolveDiscrepancy,
          setEvidenceRef,
          setError,
          setLoading,
          resetAll,
          loadBatchDetail,
        };

        const keys = Object.keys(valueObj);
        if (keys.length === 0) {
          console.error("[LabelingBatchProvider] Computed value has no keys! state:", state);
        } else {
          console.log("[LabelingBatchProvider] Render, value keys:", keys);
        }

        return valueObj;
      } catch (e) {
        console.error("[LabelingBatchProvider] value computation error:", e);
        // Return minimal valid value to prevent cascade failure
        return {
          ...defaultInitialState,
          createBatch,
          planBatch,
          cancelBatch,
          addLine,
          updateLine,
          removeLine,
          confirmHandoff,
          registerReturn,
          createOutputPallets,
          reconcileBatch,
          closeBatch,
          cancelBatchWithReversal,
          resolveDiscrepancy,
          setEvidenceRef,
          setError,
          setLoading,
          resetAll,
          loadBatchDetail,
        };
      }
    },
    [
      state,
      createBatch,
      planBatch,
      cancelBatch,
      addLine,
      updateLine,
      removeLine,
      confirmHandoff,
      registerReturn,
      createOutputPallets,
      reconcileBatch,
      closeBatch,
      cancelBatchWithReversal,
      resolveDiscrepancy,
      setEvidenceRef,
      setError,
      setLoading,
      resetAll,
    ],
  );

  return <LabelingBatchContext.Provider value={value}>{children}</LabelingBatchContext.Provider>;
}

export function useLabelingBatchContext(): any {
  const context = useContext(LabelingBatchContext);
  if (!context) {
    throw new Error("useLabelingBatchContext must be used within a LabelingBatchProvider");
  }
  return context;
}

export default LabelingBatchContext;

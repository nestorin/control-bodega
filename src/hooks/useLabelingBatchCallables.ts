/**
 * useLabelingBatchCallables — Real backend integration for Labeling Module
 *
 * Provides typed wrappers around the Firebase Callable Functions for the Labeling Module.
 * All functions enforce idempotency, version consistency, and proper error handling.
 * UI must NOT be updated as "success" until the server response is received.
 */

import { useCallback, useMemo } from "react";
import { httpsCallable, getFunctions } from "firebase/functions";
import { app } from "@/lib/firebase";
import type {
  LabelingBatch,
  LabelingLine,
  LabelingAssignment,
  LabelingReturn,
  LabelingOutputPallet,
  LabelingDiscrepancy,
  EvidenceRef,
  LabelingAvailablePallet,
} from "@/types/labeling";

const functions = app ? getFunctions(app) : undefined;

// Helper to ensure functions is available
function getFunctionsLazy(): ReturnType<typeof getFunctions> {
  if (!functions) {
    throw new Error("Firebase Functions not initialized");
  }
  return functions;
}

// Wrapper to ensure functions is available for httpsCallable (type assertion)
function getFunctionsForCallable(): ReturnType<typeof getFunctions> {
  return getFunctionsLazy() as ReturnType<typeof getFunctions>;
}

// ============================================
// Types for Callable Payloads & Responses
// ============================================

// Common response shape from all labeling callables
interface CallableResult<T> {
  data: T;
}

// Idempotency key generator
function generateIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

// ============================================
// 1. createBatch
// ============================================
export interface DraftSourcePallet {
  palletId: string;
  qrIdentifier: string;
  boxes: number;
  productId: string;
  lot: string;
  expiryDate: string;
}

export interface CreateBatchPayload {
  idempotencyKey: string;
  warehouseId: string;
  labelingCompanyId: string;
  labelingCompanyName: string;
  scheduledDate?: string;
  estimatedDeliveryTime?: string;
  receiverName: string;
  deliveredByName: string;
  lines: Array<{
    trackingKey: string;
    productId: string;
    productSnapshot: { id: string; sku: string; name: string };
    lotKey: string;
    lotSnapshot: string;
    expiryKey: string;
    expiryDate: string;
    estimatedBoxes: number;
    estimatedPallets: number;
    /** Immutable source identities captured for scanner-created drafts. */
    sourcePallets?: DraftSourcePallet[];
  }>;
}

export interface CreateBatchResult {
  batchId: string;
  correlationId: string;
  version: number;
  idempotent: boolean;
}

export function useCreateBatch() {
  const callable = useMemo(
    () =>
      httpsCallable<CreateBatchPayload, CreateBatchResult>(
        getFunctionsForCallable(),
        "createBatch",
      ),
    [],
  );

  return useCallback(
    async (
      payload: Omit<CreateBatchPayload, "idempotencyKey"> & { idempotencyKey?: string },
    ): Promise<CreateBatchResult> => {
      const idempotencyKey = payload.idempotencyKey || generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 2. addBatchLine
// ============================================
interface AddBatchLinePayload {
  requestId: string;
  batchId: string;
  expectedVersion: number;
  line: {
    trackingKey: string;
    productId: string;
    productSnapshot: { id: string; sku: string; name: string };
    lotKey: string;
    lotSnapshot: string;
    expiryKey: string;
    expiryDate: string;
    estimatedBoxes: number;
    estimatedPallets: number;
  };
}

interface AddBatchLineResult {
  batchId: string;
  lineId: string;
  correlationId: string;
  version: number;
  idempotent: boolean;
}

export function useAddBatchLine() {
  const callable = useMemo(
    () => httpsCallable<any, AddBatchLineResult>(getFunctionsForCallable(), "addBatchLine"),
    [],
  );

  return useCallback(
    async (payload: Omit<AddBatchLinePayload, "requestId">): Promise<AddBatchLineResult> => {
      const requestId = `req-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      const result = await callable({ ...payload, requestId });
      return result.data;
    },
    [],
  );
}

// ============================================
// 3. planLabelingBatch
// ============================================
interface PlanBatchPayload {
  batchId: string;
  expectedVersion: number;
  idempotencyKey: string;
}

interface PlanBatchResult {
  batchId: string;
  correlationId: string;
  version: number;
  idempotent: boolean;
}

export function usePlanLabelingBatch() {
  const callable = useMemo(
    () =>
      httpsCallable<PlanBatchPayload, PlanBatchResult>(
        getFunctionsForCallable(),
        "planLabelingBatch",
      ),
    [],
  );

  return useCallback(
    async (payload: Omit<PlanBatchPayload, "idempotencyKey">): Promise<PlanBatchResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 4. scanSourcePallet
// ============================================
interface ScanSourcePalletPayload {
  batchId: string;
  qrCode: string;
  idempotencyKey?: string;
}

interface ScanSourcePalletResult {
  found: boolean;
  palletId: string;
  qrCode: string;
  productId: string;
  productName: string;
  lotKey: string;
  expiryKey: string;
  quantity: number;
  unit: string;
  cajasPorTarima: number;
  status: string;
  sourceBoxes: number;
  eligibleForHandoff: boolean;
  idempotent: boolean;
}

export function useScanSourcePallet() {
  const callable = useMemo(
    () => httpsCallable<any, ScanSourcePalletResult>(getFunctionsForCallable(), "scanSourcePallet"),
    [],
  );

  return useCallback(
    async (
      payload: Omit<ScanSourcePalletPayload, "idempotencyKey">,
    ): Promise<ScanSourcePalletResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 5. confirmHandoff
// ============================================
interface ConfirmHandoffPayload {
  batchId: string;
  qrCode: string;
  confirmedBoxes: number;
  expectedVersion: number;
  idempotencyKey?: string;
}

interface ConfirmHandoffResult {
  batchId: string;
  assignmentId: string;
  correlationId: string;
  version: number;
  idempotent: boolean;
}

export function useConfirmHandoff() {
  const callable = useMemo(
    () => httpsCallable<any, ConfirmHandoffResult>(getFunctionsForCallable(), "confirmHandoff"),
    [],
  );

  return useCallback(
    async (
      payload: Omit<ConfirmHandoffPayload, "idempotencyKey">,
    ): Promise<ConfirmHandoffResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 5b. submitLabelingBatchToLabeling
// ============================================
export interface SubmitLabelingBatchPayload {
  batchId: string;
  warehouseId: string;
  expectedVersion: number;
  operationId?: string;
  pallets: Array<{
    palletId: string;
    sourceQr: string;
    confirmedBoxes: number;
  }>;
}

export interface SubmitLabelingBatchResult {
  batchId: string;
  assignmentIds: string[];
  version: number;
  status: string;
  idempotent: boolean;
}

export function useSubmitLabelingBatchToLabeling() {
  const callable = useMemo(
    () =>
      httpsCallable<SubmitLabelingBatchPayload, SubmitLabelingBatchResult>(
        getFunctionsForCallable(),
        "submitLabelingBatchToLabeling",
      ),
    [],
  );

  return useCallback(
    async (payload: SubmitLabelingBatchPayload): Promise<SubmitLabelingBatchResult> => {
      const operationId = payload.operationId || generateIdempotencyKey();
      const result = await callable({ ...payload, operationId });
      return result.data;
    },
    [callable],
  );
}

// ============================================
// 6. registerReturn
// ============================================
interface RegisterReturnPayload {
  assignmentId?: string;
  sourceQr?: string;
  receivedBoxes: number;
  shortageReason?: string;
  expectedVersion: number;
  idempotencyKey?: string;
}

interface RegisterReturnResult {
  batchId: string;
  returnId: string;
  assignmentId: string;
  receivedBoxes: number;
  shortageBoxes: number;
  shortageReason: string;
  correlationId: string;
  version: number;
  idempotent: boolean;
}

export function useRegisterReturn() {
  const callable = useMemo(
    () => httpsCallable<any, RegisterReturnResult>(getFunctionsForCallable(), "registerReturn"),
    [],
  );

  return useCallback(
    async (
      payload: Omit<RegisterReturnPayload, "idempotencyKey">,
    ): Promise<RegisterReturnResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 7. createOutputPallets
// ============================================
interface CreateOutputPalletsPayload {
  batchId: string;
  expectedVersion: number;
  idempotencyKey?: string;
  outputs: Array<{
    trackingKey: string;
    boxes: number;
    sourceAllocation: Array<{
      type: "return";
      refId: string;
      boxes: number;
    }>;
  }>;
}

interface CreateOutputPalletsResult {
  batchId: string;
  correlationId: string;
  version: number;
  outputPallets: Array<{
    outputPalletId: string;
    outputQr: string;
    trackingKey: string;
    boxes: number;
    status: string;
    sourceAllocation: Array<{
      type: "return";
      refId: string;
      boxes: number;
      trackingKey: string;
    }>;
  }>;
  idempotent: boolean;
}

export function useCreateOutputPallets() {
  const callable = useMemo(
    () =>
      httpsCallable<any, CreateOutputPalletsResult>(
        getFunctionsForCallable(),
        "createOutputPallets",
      ),
    [],
  );

  return useCallback(
    async (
      payload: Omit<CreateOutputPalletsPayload, "idempotencyKey"> & {
        // Callers may pass a STABLE key so a retry of the same operation
        // replays the stored receipt instead of hitting VERSION_CONFLICT.
        idempotencyKey?: string;
      },
    ): Promise<CreateOutputPalletsResult> => {
      const idempotencyKey = payload.idempotencyKey ?? generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 8. reconcileLabelingBatch
// ============================================
interface ReconcileBatchPayload {
  batchId: string;
  expectedVersion: number;
  idempotencyKey?: string;
}

interface ReconcileBatchResult {
  batchId: string;
  correlationId: string;
  version: number;
  status: string;
  lines: Array<{
    trackingKey: string;
    assignedBoxes: number;
    returnedBoxes: number;
    approvedLossBoxes: number;
    pendingBoxes: number;
    discrepancyBoxes: number;
    outputBoxes: number;
    differenceBoxes: number;
  }>;
  openOperations: any[];
  idempotent: boolean;
}

export function useReconcileLabelingBatch() {
  const callable = useMemo(
    () =>
      httpsCallable<any, ReconcileBatchResult>(getFunctionsForCallable(), "reconcileLabelingBatch"),
    [],
  );

  return useCallback(
    async (
      payload: Omit<ReconcileBatchPayload, "idempotencyKey">,
    ): Promise<ReconcileBatchResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 9. closeLabelingBatch
// ============================================
interface CloseBatchPayload {
  batchId: string;
  expectedVersion: number;
  idempotencyKey?: string;
  resolution: {
    type: "reconciled" | "with_discrepancy";
    reason?: string;
    evidenceRefs?: string[];
    discrepancyIds?: string[];
  };
}

interface CloseBatchResult {
  batchId: string;
  correlationId: string;
  version: number;
  status: string;
  closedAt: string;
  publishedWorkedBoxes: number;
  approvedDiscrepancyIds: string[];
  projections: Array<{ trackingKey: string; projectionId: string; workedBoxes: number }>;
  idempotent: boolean;
}

export function useCloseLabelingBatch() {
  const callable = useMemo(
    () => httpsCallable<any, CloseBatchResult>(getFunctionsForCallable(), "closeLabelingBatch"),
    [],
  );

  return useCallback(
    async (payload: Omit<CloseBatchPayload, "idempotencyKey">): Promise<CloseBatchResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 10. cancelLabelingBatch
// ============================================
interface CancelBatchPayload {
  batchId: string;
  expectedVersion: number;
  idempotencyKey?: string;
  reason: string;
}

interface CancelBatchResult {
  batchId: string;
  correlationId: string;
  version: number;
  status: string;
  cancelledAt: string;
  idempotent: boolean;
  reversalEvents?: string[];
}

export function useCancelLabelingBatch() {
  const callable = useMemo(
    () => httpsCallable<any, CancelBatchResult>(getFunctionsForCallable(), "cancelLabelingBatch"),
    [],
  );

  return useCallback(
    async (payload: Omit<CancelBatchPayload, "idempotencyKey">): Promise<CancelBatchResult> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({ ...payload, idempotencyKey });
      return result.data;
    },
    [],
  );
}

// ============================================
// 13. provisionMembershipForUser
// ============================================
interface ProvisionMembershipResult {
  status: "created" | "existing";
}

export function useProvisionMembershipForUser() {
  const callable = useMemo(
    // snake_case is the deployed function name; camelCase resolves to a 404
    // that the callable SDK surfaces as "internal".
    () => httpsCallable<any, ProvisionMembershipResult>(getFunctionsForCallable(), "provision_membership_for_user"),
    [],
  );

  return useCallback(
    async (): Promise<ProvisionMembershipResult> => {
      const result = await callable({});
      return result.data;
    },
    [],
  );
}

// ============================================
// Main Hook Export
// ============================================
interface ScanSourcePalletResultExtended {
  found: boolean;
  palletId: string;
  qrCode: string;
  productId: string;
  productName: string;
  lotKey: string;
  expiryKey: string;
  quantity: number;
  unit: string;
  cajasPorTarima: number;
  status: string;
  sourceBoxes: number;
  eligibleForHandoff: boolean;
  idempotent: boolean;
}

export function useScanSourcePalletExtended() {
  const callable = useMemo(
    () =>
      httpsCallable<any, ScanSourcePalletResultExtended>(
        getFunctionsForCallable(),
        "scanSourcePallet",
      ),
    [],
  );

  return useCallback(
    async (payload: {
      batchId: string;
      qrCode: string;
    }): Promise<ScanSourcePalletResultExtended> => {
      const idempotencyKey = generateIdempotencyKey();
      const result = await callable({
        batchId: payload.batchId,
        qrCode: payload.qrCode,
        idempotencyKey,
      });
      return result.data;
    },
    [],
  );
}

// ============================================
// 11. getLabelingBatchDashboard
// ============================================
interface DashboardPayload {
  warehouseId: string;
  status?: string;
  cursor?: string;
  pageSize?: number;
  createdAtStart?: string;
  createdAtEnd?: string;
}

interface DashboardResult {
  batches: Array<{
    batchId: string;
    status: string;
    version: number;
    estimatedTotals: { boxes: number; pallets: number };
    actualTotals: {
      assigned: number;
      returned: number;
      loss: number;
      pending: number;
      output: number;
    };
    labelingCompanyId: string;
    labelingCompanyName: string;
    scheduledDate?: string;
    estimatedDeliveryTime?: string;
    receiverName: string;
    deliveredByName: string;
    createdAt: string | null;
    updatedAt: string | null;
  }>;
  nextCursor: string | null;
}

export function useGetLabelingBatchDashboard() {
  const callable = useMemo(
    () =>
      httpsCallable<DashboardPayload, DashboardResult>(
        getFunctionsForCallable(),
        "getLabelingBatchDashboard",
      ),
    [],
  );

  return useCallback(async (payload: DashboardPayload): Promise<DashboardResult> => {
    const result = await callable(payload);
    return result.data;
  }, []);
}

// ============================================
// 12. getLabelingBatchDetail
// ============================================
interface GetBatchDetailPayload {
  batchId: string;
  pageSize?: number;
  cursors?: {
    lines?: string | null;
    assignments?: string | null;
    returns?: string | null;
    outputPallets?: string | null;
    discrepancies?: string | null;
  };
}

interface GetBatchDetailResult {
  batch: {
    batchId: string;
    warehouseId: string;
    status: string;
    version: number;
    actualTotals: {
      assigned: number;
      returned: number;
      loss: number;
      pending: number;
      output: number;
    };
    scheduledDate?: string;
    estimatedDeliveryTime?: string;
    sourceQr: string;
  } | null;
  version: number;
  cursors: {
    lines: string | null;
    assignments: string | null;
    returns: string | null;
    outputPallets: string | null;
    discrepancies: string | null;
  };
  lines: Array<{
    id: string;
    lineId: string;
    trackingKey: string;
    assignedBoxes: number;
    returnedBoxes: number;
    approvedLossBoxes: number;
    estimatedBoxes: number;
    estimatedPallets: number;
  }>;
  assignments: Array<{
    id: string;
    assignmentId: string;
    batchId: string;
    trackingKey: string;
    confirmedBoxes: number;
    returnedBoxes: number;
    status: string;
    createdAt: string;
  }>;
  returns: Array<any>;
  outputPallets: Array<any>;
  discrepancies: Array<any>;
}

export function useGetLabelingBatchDetail() {
  const callable = useMemo(
    () =>
      httpsCallable<GetBatchDetailPayload, GetBatchDetailResult>(
        getFunctionsForCallable(),
        "getLabelingBatchDetail",
      ),
    [],
  );

  return useCallback(async (payload: GetBatchDetailPayload): Promise<GetBatchDetailResult> => {
    const result = await callable(payload);
    return result.data;
  }, []);
}

// ============================================
// Main Hook Export
// ============================================

export function useLabelingBatchCallables() {
  // Call all hooks at top level - Rules of Hooks compliance
  const createBatch = useCreateBatch();
  const submitLabelingBatchToLabeling = useSubmitLabelingBatchToLabeling();
  const addBatchLine = useAddBatchLine();
  const planLabelingBatch = usePlanLabelingBatch();
  const scanSourcePallet = useScanSourcePallet();
  const scanSourcePalletExtended = useScanSourcePalletExtended();
  const confirmHandoff = useConfirmHandoff();
  const registerReturn = useRegisterReturn();
  const createOutputPallets = useCreateOutputPallets();
  const reconcileLabelingBatch = useReconcileLabelingBatch();
  const closeLabelingBatch = useCloseLabelingBatch();
  const cancelLabelingBatch = useCancelLabelingBatch();
  const getLabelingBatchDashboard = useGetLabelingBatchDashboard();
  const getLabelingBatchDetail = useGetLabelingBatchDetail();
  const provisionMembershipForUser = useProvisionMembershipForUser();

  // Memoize the returned object (no hooks inside)
  return useMemo(
    () => ({
      createBatch,
      submitLabelingBatchToLabeling,
      addBatchLine,
      planLabelingBatch,
      scanSourcePallet,
      scanSourcePalletExtended,
      confirmHandoff,
      registerReturn,
      createOutputPallets,
      reconcileLabelingBatch,
      closeLabelingBatch,
      cancelLabelingBatch,
      getLabelingBatchDashboard,
      getLabelingBatchDetail,
      provisionMembershipForUser,
    }),
    [
      createBatch,
      submitLabelingBatchToLabeling,
      addBatchLine,
      planLabelingBatch,
      scanSourcePallet,
      scanSourcePalletExtended,
      confirmHandoff,
      registerReturn,
      createOutputPallets,
      reconcileLabelingBatch,
      closeLabelingBatch,
      cancelLabelingBatch,
      getLabelingBatchDashboard,
      getLabelingBatchDetail,
      provisionMembershipForUser,
    ],
  );
}

export type {
  AddBatchLinePayload,
  AddBatchLineResult,
  PlanBatchPayload,
  PlanBatchResult,
  ScanSourcePalletPayload,
  ScanSourcePalletResult,
  ScanSourcePalletResultExtended,
  ConfirmHandoffPayload,
  ConfirmHandoffResult,
  RegisterReturnPayload,
  RegisterReturnResult,
  CreateOutputPalletsPayload,
  CreateOutputPalletsResult,
  ReconcileBatchPayload,
  ReconcileBatchResult,
  CloseBatchPayload,
  CloseBatchResult,
  CancelBatchPayload,
  CancelBatchResult,
  DashboardPayload,
  DashboardResult,
};

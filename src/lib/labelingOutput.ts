/**
 * Helpers puros para construcción de payload de tarimas de salida.
 * Exportados para testabilidad sin render.
 * 
 * Tipos genéricos para trabajar con los tipos internos del contexto
 * (que tienen campos adicionales como workedBoxes, discrepancyId, id).
 */

export interface OutputPalletAllocation {
  type: "return";
  refId: string;        // return doc id
  boxes: number;
}

export interface OutputPalletPayload {
  trackingKey: string;
  boxes: number;
  sourceAllocation: OutputPalletAllocation[];
}

export interface BuildOutputPalletsResult {
  outputs: OutputPalletPayload[];
  skippedLines: string[];     // trackingKeys con diff <= 0
  errors: string[];           // returns insuficientes, etc.
}

// Tipos mínimos requeridos - los estados internos tienen más campos
export interface MinimalLine {
  trackingKey: string;
  assignedBoxes: number;
  approvedLossBoxes: number;
  outputBoxes: number;
}

export interface MinimalReturn {
  trackingKey: string;
  receivedBoxes: number;
  workedBoxes: number;
  discrepancyId: string;
  id: string;
}

/**
 * Calcula el diff real por línea: assigned - approvedLoss - output
 * (fórmula del backend en _read_labeling_state L2303-2304)
 */
export function computeLineDiff(line: MinimalLine): number {
  const assigned = line.assignedBoxes ?? 0;
  const approvedLoss = line.approvedLossBoxes ?? 0;
  const output = line.outputBoxes ?? 0;
  return assigned - approvedLoss - output;
}

/**
 * Construye el payload `outputs[]` para createOutputPallets a partir del estado hidratado.
 * - Una tarima de salida por línea con diff > 0
 * - sourceAllocation desde los returns de esa línea (join por trackingKey)
 * - Disponibilidad: receivedBoxes - workedBoxes por return
 * - Lanza error si los returns no cubren el diff
 */
export function buildOutputPalletsPayload(
  lines: Map<string, MinimalLine>,
  returns: Map<string, MinimalReturn>
): BuildOutputPalletsResult {
  const outputs: OutputPalletPayload[] = [];
  const skippedLines: string[] = [];
  const errors: string[] = [];

  // Indexar returns por trackingKey de su línea
  const returnsByLine = new Map<string, MinimalReturn[]>();
  for (const ret of returns.values()) {
    const tk = ret.trackingKey;
    if (!tk) continue;
    const arr = returnsByLine.get(tk) || [];
    arr.push(ret);
    returnsByLine.set(tk, arr);
  }

  for (const [trackingKey, line] of lines.entries()) {
    const diff = computeLineDiff(line);

    if (diff <= 0) {
      skippedLines.push(trackingKey);
      continue;
    }

    const lineReturns = returnsByLine.get(trackingKey) || [];

    // Calcular disponibilidad por return: receivedBoxes - workedBoxes
    const available: Array<{ refId: string; boxes: number }> = [];
    for (const ret of lineReturns) {
      const received = ret.receivedBoxes ?? 0;
      const worked = ret.workedBoxes ?? 0;
      const avail = received - worked;
      if (avail > 0) {
        available.push({ refId: ret.discrepancyId || ret.id, boxes: avail });
      }
    }

    // Greedy allocation: cubrir diff con returns disponibles en orden
    let remaining = diff;
    const sourceAllocation: OutputPalletAllocation[] = [];

    for (const av of available) {
      if (remaining <= 0) break;
      const take = Math.min(av.boxes, remaining);
      sourceAllocation.push({ type: "return", refId: av.refId, boxes: take });
      remaining -= take;
    }

    if (remaining > 0) {
      errors.push(
        `Línea ${trackingKey}: returns insuficientes para cubrir diff ${diff} (faltan ${remaining})`
      );
      continue;
    }

    outputs.push({
      trackingKey,
      boxes: diff,
      sourceAllocation,
    });
  }

  return { outputs, skippedLines, errors };
}

/**
 * Derive a STABLE, canonical v4 UUID for an operation identified by
 * (scope, batchId, version).
 *
 * The backend validates `idempotencyKey` with `uuid.UUID(...)` and requires the
 * canonical lowercase form, so a free-form string is rejected. Hashing keeps the
 * key deterministic: retrying the SAME operation at the SAME version replays the
 * stored receipt (`idempotent: true`) instead of failing with VERSION_CONFLICT,
 * while a different batch or version gets a different key.
 *
 * WebCrypto is used when available; otherwise a deterministic FNV-1a seeded
 * generator fills the 16 bytes. Never random: a random key would make every
 * retry look like a different operation.
 */
export async function stableOperationKey(
  scope: string,
  batchId: string,
  version: number,
): Promise<string> {
  const material = `${scope}|${batchId}|${version}`;
  const subtle = globalThis.crypto?.subtle;
  let bytes: Uint8Array;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(material));
    bytes = new Uint8Array(digest.slice(0, 16));
  } else {
    bytes = deterministicBytes(material, 16);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Deterministic byte stream for environments without WebCrypto. */
function deterministicBytes(material: string, length: number): Uint8Array {
  let hash = 0x811c9dc5;
  for (let i = 0; i < material.length; i += 1) {
    hash ^= material.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const out = new Uint8Array(length);
  let state = hash || 0x9e3779b9;
  for (let i = 0; i < length; i += 1) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[i] = state & 0xff;
  }
  return out;
}

/**
 * Valida que el payload cumpla las reglas del backend antes de llamar al callable:
 * - max 50 outputs
 * - max 50 sourceAllocation por output
 * - max 200 total sourceAllocations
 * - boxes > 0
 * - sourceAllocation suma = boxes
 */
export function validateOutputPalletsPayload(
  outputs: OutputPalletPayload[]
): string[] {
  const errors: string[] = [];

  if (outputs.length === 0) {
    errors.push("No hay tarimas de salida que crear (todas las líneas tienen diff ≤ 0)");
    return errors;
  }
  if (outputs.length > 50) {
    errors.push(`Demasiadas tarimas de salida: ${outputs.length} (máx 50)`);
  }

  let totalAllocations = 0;
  for (const out of outputs) {
    if (out.boxes <= 0) {
      errors.push(`Output ${out.trackingKey}: boxes debe ser > 0`);
    }
    if (out.sourceAllocation.length === 0) {
      errors.push(`Output ${out.trackingKey}: sourceAllocation vacío`);
    }
    if (out.sourceAllocation.length > 50) {
      errors.push(`Output ${out.trackingKey}: demasiadas sourceAllocation (máx 50)`);
    }
    totalAllocations += out.sourceAllocation.length;

    const sumAlloc = out.sourceAllocation.reduce((s, a) => s + a.boxes, 0);
    if (sumAlloc !== out.boxes) {
      errors.push(
        `Output ${out.trackingKey}: suma sourceAllocation (${sumAlloc}) ≠ boxes (${out.boxes})`
      );
    }
    for (const alloc of out.sourceAllocation) {
      if (alloc.type !== "return") {
        errors.push(
          `Output ${out.trackingKey}: sourceAllocation.type debe ser "return"`
        );
      }
      if (!alloc.refId || alloc.refId.length > 128) {
        errors.push(
          `Output ${out.trackingKey}: sourceAllocation.refId inválido`
        );
      }
      if (alloc.boxes <= 0 || alloc.boxes > 100000) {
        errors.push(
          `Output ${out.trackingKey}: sourceAllocation.boxes fuera de rango`
        );
      }
    }
  }

  if (totalAllocations > 200) {
    errors.push(`Total sourceAllocations ${totalAllocations} > 200`);
  }

  return errors;
}
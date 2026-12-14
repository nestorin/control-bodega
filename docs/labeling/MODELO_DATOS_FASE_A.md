# Modelo de Datos - Fase A: Contrato y Conversiones

**Estado:** Aprobado para implementación  
**Fecha:** 2026-12-13  
**Versión:** 1.0

---

## 1. COLLECTION `conversiones` (Root Level)

### 1.1 Schema del Documento

```typescript
// Collection: conversiones
// Document ID: {productId}_{warehouseId}  (ej: "prod_abc123_piloto-1")
// Document ID global: {productId}_global

interface ConversionDoc {
  // Identidad
  productId: string; // FK a products
  warehouseId: string; // "piloto-1" | "wh_tehuacan_1" | "global"

  // Conversión (métrica universal = cajas)
  boxesPerPalletIn: number; // Cajas por tarima ENTRADA (recepción)
  boxesPerPalletOut: number; // Cajas por tarima SALIDA (etiquetado)
  unit: "cajas"; // FIJO - métrica universal

  // Aprobación y vigencia
  approvedBy: string; // UID del aprobador (GERENTE_ALMACEN|ADMIN|SUPER_ADMIN)
  approvedAt: Timestamp; // Server timestamp
  effectiveFrom: Timestamp; // Vigencia desde (inclusive)
  effectiveTo: Timestamp | null; // Vigencia hasta (exclusive, null = indefinido)
  version: number; // Incremental (1, 2, 3...)

  // Auditoría
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
```

### 1.2 Índices Firestore

```json
{
  "collectionGroup": "conversiones",
  "queryScope": "COLLECTION",
  "fields": [
    { "fieldPath": "productId", "order": "ASCENDING" },
    { "fieldPath": "warehouseId", "order": "ASCENDING" },
    { "fieldPath": "effectiveFrom", "order": "ASCENDING" },
    { "fieldPath": "effectiveTo", "order": "ASCENDING" }
  ]
}
```

### 1.3 Reglas de Acceso (`firestore.rules`)

```javascript
match /conversiones/{conversionId} {
  // Lectura: roles con acceso a Etiquetado
  allow read: if request.auth != null
    && isLabelingRole(getUserRole(request.auth.uid));

  // Escritura: solo GERENTE_ALMACEN, ADMIN, SUPER_ADMIN
  allow create, update: if request.auth != null
    && isAdminOrGerente(getUserRole(request.auth.uid))
    && validateConversion(request.resource.data);

  // Delete: solo SUPER_ADMIN (auditoría histórica)
  allow delete: if request.auth != null
    && getUserRole(request.auth.uid) == 'SUPER_ADMIN';
}

function isLabelingRole(role) {
  return role in ['SUPERVISOR', 'GERENTE_ALMACEN', 'ADMIN', 'SUPER_ADMIN'];
}

function isAdminOrGerente(role) {
  return role in ['GERENTE_ALMACEN', 'ADMIN', 'SUPER_ADMIN'];
}

function validateConversion(data) {
  return data.keys().hasAll([
    'productId', 'warehouseId', 'boxesPerPalletIn', 'boxesPerPalletOut',
    'unit', 'approvedBy', 'approvedAt', 'effectiveFrom', 'version'
  ])
    && data.boxesPerPalletIn is int && data.boxesPerPalletIn > 0
    && data.boxesPerPalletOut is int && data.boxesPerPalletOut > 0
    && data.unit == 'cajas'
    && data.version is int && data.version >= 1
    && data.effectiveFrom is timestamp
    && (data.effectiveTo == null || data.effectiveTo is timestamp);
}
```

### 1.4 Flujo de Aprobación y Versionado

| Acción                 | Comportamiento                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| **Crear nueva**        | `version: 1`, `effectiveFrom: now`, `effectiveTo: null`                                               |
| **Actualizar**         | Crear **nuevo doc** con `version: anterior+1`, `effectiveFrom: now`; doc anterior: `effectiveTo: now` |
| **Consulta operativa** | `where effectiveFrom <= now && (effectiveTo == null                                                   |     | effectiveTo > now)` |
| **Fallback**           | Si no existe `{productId}_{warehouseId}`, buscar `{productId}_global`                                 |

---

## 2. CAMPOS DE LINAJE EN `PalletDoc`

### 2.1 Schema Actualizado (`src/services/firestore/types.ts`)

```typescript
export interface PalletDoc extends BaseDoc {
  // Campos existentes
  organizationId: string;
  warehouseId: string;
  receptionId: string;
  palletNumber?: number;
  qrIdentifier: string;
  shipmentId?: string;
  status:
    | "CREATED"
    | "RECEIVED"
    | "STORED"
    | "IN_LABELING"
    | "LABELED"
    | "DAMAGED"
    | "BLOCKED"
    | "RESIDUAL"
    | "OUTPUT";
  productId: string;
  quantity: number; // Cajas (métrica universal)
  unit: string; // "cajas"
  location?: string;
  lot?: string;
  expiryDate?: Timestamp;

  // === NUEVOS CAMPOS DE LINAJE ===
  palletKind: "STANDARD" | "RESIDUAL" | "OUTPUT"; // Tipo de tarima
  createdFrom: "RECEPTION" | "LABELING" | "RESIDUAL" | "SPLIT"; // Origen
  sourcePalletIds: string[]; // IDs de tarimas fuente (trazabilidad)
  originProcessId: string; // batchId (si createdFrom=LABELING) o receptionId
  parentPalletId?: string; // Si fue split de otra tarima

  // Para residuales
  residualReason?: "SOBRANTE" | "FRACCIONAMIENTO" | "RECONCILIACION";

  // Para output pallets
  outputBatchId?: string; // batchId que la generó
  outputSequence?: number; // Secuencia en el batch
}
```

### 2.2 Valores de `status` Ampliados

```typescript
type PalletStatus =
  | "CREATED" // Recepción planificada
  | "RECEIVED" // Escaneada en recepción
  | "STORED" // Almacenada
  | "IN_LABELING" // En proceso de etiquetado (fuente)
  | "LABELED" // Etiquetada, lista para embarque (output)
  | "DAMAGED" // Dañada
  | "BLOCKED" // Bloqueada
  | "RESIDUAL" // Tarima residual (sobrante)
  | "OUTPUT"; // Tarima de salida transformada
```

### 2.3 Reglas de Transición de Estado

```
CREATED → RECEIVED → STORED → IN_LABELING → OUTPUT
                                    ↓
                              RESIDUAL (si sobran cajas)
                                    ↓
                              LABELED (si se embarca)
```

---

## 3. REGLAS DE TARIMA RESIDUAL (MIXTO: NOTIFICACIÓN + VALIDACIÓN)

### 3.1 Cuándo Aplica

```typescript
// En reconcileLabelingBatch / closeLabelingBatch
const cajasSobrantes = returnedBoxes - workedBoxes - approvedLossBoxes;

if (cajasSobrantes > 0) {
  // NOTIFICAR al operador (no crear automáticamente)
  notifyOperator({
    type: "RESIDUAL_PENDING",
    batchId,
    trackingKey,
    cajasSobrantes,
    message: `Hay ${cajasSobrantes} cajas sin asignar para ${productName} (lote ${lot}). 
              ¿Desea crear tarima residual, reasignar o registrar merma?`,
    options: [
      { action: "CREATE_RESIDUAL", label: "Crear tarima residual" },
      { action: "REASSIGN", label: "Reasignar a otra salida" },
      { action: "REGISTER_LOSS", label: "Registrar merma" },
    ],
  });
}
```

### 3.2 Acciones del Operador

| Acción              | Comportamiento                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **CREATE_RESIDUAL** | Crear nueva tarima `palletKind: "RESIDUAL"`, `sourcePalletIds: [...]`, `residualReason: "SOBRANTE"`, `quantity: cajasSobrantes` |
| **REASSIGN**        | Permitir asignar cajas a otra salida pendiente del mismo trackingKey                                                            |
| **REGISTER_LOSS**   | Crear discrepancia `type: "SHORTAGE"`, `reason: "damaged_during_labeling"`, requiere evidencia                                  |

### 3.3 Restricciones de Mezcla (Obligatorias)

```typescript
// UNA tarima residual por combinación única de:
interface ResidualIdentity {
  productId: string;
  lot: string;
  expiryDate: Timestamp;
  // NO mezclar distintos productos, lotes o caducidades
}

// Si hay múltiples combinaciones → crear UNA residual por cada una
```

### 3.4 Campos de la Tarima Residual

```typescript
{
  palletKind: "RESIDUAL",
  createdFrom: "LABELING",
  sourcePalletIds: ["pallet-1", "pallet-2", ...],  // Todas las fuentes
  originProcessId: "batch-xyz",                    // batchId
  residualReason: "SOBRANTE" | "FRACCIONAMIENTO" | "RECONCILIACION",
  status: "RESIDUAL",
  quantity: number,      // Cajas en la residual
  productId: string,
  lot: string,
  expiryDate: Timestamp,
  warehouseId: string
}
```

---

## 4. CONSULTA DE DISPONIBILIDAD REAL (Catálogo Etiquetado)

### 4.1 Nueva Query (reemplaza flags de producto)

```typescript
// En LabelingCatalogContext.loadCatalogs()
async function loadAvailablePallets(warehouseId: string) {
  const services = createFirestoreServices(db, ORGANIZATION_ID);

  // Query: tarimas IN_LABELING en warehouse piloto
  const pallets = await services.pallets.getByWarehouse(warehouseId, "IN_LABELING");

  // Agrupar por trackingKey (productId|lote|expiry)
  const byTrackingKey = new Map<
    string,
    {
      productId: string;
      productName: string;
      sku: string;
      lot: string;
      expiryDate: Timestamp;
      availableBoxes: number;
      sourcePallets: Array<{
        palletId: string;
        qrIdentifier: string;
        boxes: number;
      }>;
    }
  >();

  for (const pallet of pallets) {
    const trackingKey = `${pallet.productId}|${pallet.lot}|${pallet.expiryDate?.toMillis()}`;
    const existing = byTrackingKey.get(trackingKey) || {
      productId: pallet.productId,
      productName: pallet.productName,
      sku: pallet.sku,
      lot: pallet.lot,
      expiryDate: pallet.expiryDate,
      availableBoxes: 0,
      sourcePallets: [],
    };
    existing.availableBoxes += pallet.quantity;
    existing.sourcePallets.push({
      palletId: pallet.id,
      qrIdentifier: pallet.qrIdentifier,
      boxes: pallet.quantity,
    });
    byTrackingKey.set(trackingKey, existing);
  }

  return Array.from(byTrackingKey.values());
}
```

### 4.2 Tipo de Retorno Actualizado

```typescript
// Reemplaza LabelingEligibleProduct
interface LabelingAvailablePallet {
  trackingKey: string; // productId|lote|expiry
  productId: string;
  productName: string;
  sku: string;
  lot: string;
  expiryDate: Timestamp;
  availableBoxes: number; // Cajas disponibles (métrica universal)
  sourcePallets: Array<{
    palletId: string;
    qrIdentifier: string;
    boxes: number;
  }>;
}
```

---

## 5. CÁLCULOS BASADOS EN CAJAS (MÉTRICA UNIVERSAL)

### 5.1 Conversión Entrada → Salida

```typescript
// En createOutputPallets
function calculateOutputPallets(totalOutputBoxes: number, conversion: ConversionDoc): number {
  // Tarimas de salida necesarias = ceil(cajas / boxesPerPalletOut)
  return Math.ceil(totalOutputBoxes / conversion.boxesPerPalletOut);
}

// En recepción (para planificación)
function calculateInputPallets(totalInputBoxes: number, conversion: ConversionDoc): number {
  return Math.ceil(totalInputBoxes / conversion.boxesPerPalletIn);
}
```

### 5.2 Validaciones de Conservación

```typescript
// En reconcileLabelingBatch
const conservationCheck =
  assignedBoxes - returnedBoxes - approvedLossBoxes - outputBoxes - residualBoxes === 0; // Debe ser cero
```

---

## 6. ARCHIVOS A MODIFICAR (Resumen Fase A)

| Archivo                                          | Cambio                                                |
| ------------------------------------------------ | ----------------------------------------------------- |
| `functions/labeling.py`                          | `_get_conversion()`, usar `conversiones` collection   |
| `src/services/firestore/types.ts`                | `PalletDoc` + campos linaje + `status` ampliado       |
| `src/context/LabelingCatalogContext.tsx`         | Query `IN_LABELING` → agrupar por trackingKey         |
| `src/types/labeling.ts`                          | `LabelingEligibleProduct` → `LabelingAvailablePallet` |
| `firestore.indexes.json`                         | Índice `conversiones` + `pallets status+warehouseId`  |
| `firestore.rules`                                | Reglas `conversiones` + campos linaje en `pallets`    |
| **NUEVO** `docs/labeling/CONVERSIONES_SCHEMA.md` | Documentación de la tabla de conversiones             |

---

## 7. PRÓXIMO PASO: FASE B

Implementar los cambios en el orden sugerido:

1. **Schema & Backend**: `conversiones` collection + `PalletDoc` campos linaje
2. **Frontend Types**: `LabelingAvailablePallet` + `LabelingCatalogContext` query
3. **Reglas & Índices**: `firestore.rules` + `firestore.indexes.json`
4. **Tests**: Validar consultas y cálculos de conversión

¿Confirmas proceder con la implementación de la **Fase B**?

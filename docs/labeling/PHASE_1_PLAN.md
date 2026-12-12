# Phase 1 Implementation Plan — Módulo Etiquetado

> **Estado:** Plan aprobado para ejecución | **Flag:** `VITE_ENABLE_LABELING_UI=false` (no activar) | **Bodega piloto:** `piloto-1`

---

## 1. Principios de ejecución

| Principio            | Detalle                                                  |
| -------------------- | -------------------------------------------------------- |
| **Cortes pequeños**  | Cada corte = 1 callable + tests + rules + docs; ≤ 2 días |
| **Contrato primero** | Tests + contrato antes que implementación (TDD estricto) |
| **Backend primero**  | Callable + rules + idempotencia antes que UI             |
| **Flag OFF**         | `VITE_ENABLE_LABELING_UI=false` hasta corte final UI     |
| **Sin datos reales** | Solo datos de prueba autorizados; bodega `piloto-1`      |
| **Sin deploy**       | Solo tests locales + emulador; no deploy a prod          |

---

## 2. Dependencias entre cortes

```
CORTE 0: Contrato + Tests base (estado actual)
    │
    ├── CORTE 1: createBatch + planLabelingBatch + rules labelingBatches/lines
    │       │
    │       ├── CORTE 2: addBatchLine + scanSourcePallet + confirmHandoff
    │       │       │
    │       │       ├── CORTE 3: registerReturn + createOutputPallets
    │       │       │       │
    │       │       │       ├── CORTE 4: reconcileLabelingBatch + closeLabelingBatch
    │       │       │       │       │
    │       │       │       │       ├── CORTE 5: cancelLabelingBatch + getLabelingBatchDashboard
    │       │       │       │       │       │
    │       │       │       │       │       ├── CORTE 6: Rules completas (8 colecciones) + Storage rules
    │       │       │       │       │       │       │
    │       │       │       │       │       │       ├── CORTE 7: UI (EtiquetadoDashboard, NuevaEtiquetado, EntregarEtiquetado, RecibirEtiquetado, ConciliarEtiquetado)
    │       │       │       │       │       │       │       │
    │       │       │       │       │       │       │       └── CORTE 8: Flag ON + E2E + Rollback test
```

---

## 3. Cortes detallados

### CORTE 0 — Contrato + Tests base (COMPLETADO)

- ✅ Estados canónicos 1:1 (10 estados persistentes + 2 sub-estados)
- ✅ Transiciones permitidas matriz 13x10
- ✅ Mapeo roles 1:1 (Guía ↔ Backend ↔ Rules)
- ✅ Callables: 11 total (10 guía + addBatchLine)
- ✅ Bodega piloto `piloto-1` confirmada
- ✅ Flag `VITE_ENABLE_LABELING_UI=false` verificado OFF
- ✅ Docs actualizados: `INTEGRACION_LABELING_MODULE.md`, `phase-0-contract.md`

---

### CORTE 1 — createBatch + planLabelingBatch + Rules labelingBatches/lines

**Objetivo:** Crear lote en `draft` → validar CSV → pasar a `planned`

| Entregable                              | Archivos previstos                 | Pruebas                                                     | Criterio de salida                                                 |
| --------------------------------------- | ---------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `createLabelingBatch` callable          | `functions/labeling.py` (nueva fn) | Unit: idempotencia, roles, validaciones, draft creado       | 2xx con Auth+AppCheck; draft en Firestore; idempotencia verificada |
| `planLabelingBatch` callable            | `functions/labeling.py` (nueva fn) | Unit: version conflict, totales recalculados, draft→planned | planned con totales correctos; version incrementada                |
| Rules `labelingBatches`                 | `firestore.rules` (extend)         | Integración: create/read/update/delete por rol              | create solo draft; read/update por warehouse/rol                   |
| Rules `labelingBatches/{batchId}/lines` | `firestore.rules` (extend)         | Integración: create/update/delete por rol                   | create solo operator+; update/delete supervisor+                   |

**Archivos a tocar:**

- `functions/labeling.py` (add `planLabelingBatch`, export en `main.py`)
- `firestore.rules` (extender sección LABELING BATCHES/LINES)
- `functions/test_labeling.py` (tests nuevos)

**Criterio de salida:** Tests pasan en emulador; `createBatch` + `planLabelingBatch` 2xx con Auth+AppCheck; rules permiten create draft y read/update por rol.

---

### CORTE 2 — addBatchLine + scanSourcePallet + confirmHandoff

**Objetivo:** Agregar líneas a draft/planned + escanear QR fuente + confirmar entrega física

| Entregable                  | Archivos previstos                 | Pruebas                                                                         | Criterio de salida                                         |
| --------------------------- | ---------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `addBatchLine` (ya existe)  | `functions/labeling.py`            | Unit: version conflict, trackingKey único, idempotencia, version++              | Linea agregada; version++; totales actualizados; auditoría |
| `scanSourcePallet` callable | `functions/labeling.py` (nueva fn) | Unit: QR válido/inválido/duplicado; snapshot solo lectura; saldo/eligibilidad   | Snapshot correcto; no mueve cantidad                       |
| `confirmHandoff` callable   | `functions/labeling.py` (nueva fn) | Unit: 0<confirmadas<=disponibles; crea asignación; eventos received→in_labeling | Asignación creada; eventos ledger; saldo actualizado       |

**Archivos a tocar:**

- `functions/labeling.py` (3 nuevas fns, export en `main.py`)
- `functions/test_labeling.py` (tests nuevos)
- `firestore.rules` (extender para `labelingAssignments`, `labelingLedger`)

**Criterio de salida:** 3 callables 2xx con Auth+AppCheck; idempotencia verificada; rules permiten create/read assignments/ledger.

---

### CORTE 3 — registerReturn + createOutputPallets

**Objetivo:** Recibir retorno (con faltantes) + crear tarimas de salida (dividir/fusionar)

**Estado (2026-12-09):** ⚠️ **CORTE 3 — EVIDENCIA COMPLETA, NO APROBADO (pendiente de
aprobación del responsable).**
Los dos callables del corte están **implementados y validados contra emulador real**:
`registerReturn` (8/8 casos de integración) y `createOutputPallets` (18/18 casos de
integración; `pnpm run test:integration:labeling` → 26/26) y 82/82 unitarios en
`functions/test_labeling.py` (47 de `registerReturn` + 35 de `createOutputPallets`).
La evidencia literal (comando, salida y código de salida) quedó registrada en
`docs/labeling/phase-0-contract.md` §0.1.
El corte **no se marca COMPLETADO** en esta unidad: el cierre exige la aprobación
explícita del responsable.

| Entregable                     | Archivos previstos                 | Pruebas                                                                       | Criterio de salida                                           |
| ------------------------------ | ---------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `registerReturn` callable      | `functions/labeling.py` (nueva fn) | Unit: 0≤recibidas≤confirmadas; faltante exige motivo; discrepancia si parcial | Retorno creado; discrepancia si faltante; ledger actualizado |
| `createOutputPallets` callable | `functions/labeling.py` (nueva fn) | Unit: conservación por trackingKey; QR único; fuentes con saldo retornado     | Tarimas salida creadas; conservación verificada; QR único    |

**Archivos a tocar:**

- `functions/labeling.py` (2 nuevas fns, export en `main.py`)
- `functions/test_labeling.py` (tests nuevos)
- `firestore.rules` (extender para `labelingReturns`, `labelingOutputPallets`, `labelingDiscrepancies`)

**Criterio de salida:** 2 callables 2xx; conservación verificada; rules completas para returns/output/discrepancies.

---

### CORTE 4 — reconcileLabelingBatch + closeLabelingBatch

**Objetivo:** Conciliar diferencias + cerrar lote (publicar worked/labeled)

| Entregable                        | Archivos previstos                 | Pruebas                                                                          | Criterio de salida                                             |
| --------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `reconcileLabelingBatch` callable | `functions/labeling.py` (nueva fn) | Unit: calcula diferencias por línea; avanza a reconciling si no hay ops abiertas | Diferencias calculadas; estado reconciling si sin ops abiertas |
| `closeLabelingBatch` callable     | `functions/labeling.py` (nueva fn) | Unit: cierra solo si diferencia=0 o aprobada; publica worked/labeled             | worked/labeled publicado; estado terminal; ledger cerrado      |

**Archivos a tocar:**

- `functions/labeling.py` (2 nuevas fns, export en `main.py`)
- `functions/test_labeling.py` (tests nuevos)
- `firestore.rules` (extender para `labelingProjections`, `labelingIdempotency`)

**Criterio de salida:** 2 callables 2xx; worked/labeled publicado solo en cierre válido; proyección actualizada.

---

### CORTE 5 — cancelLabelingBatch + getLabelingBatchDashboard

**Objetivo:** Cancelar (con/sin reverso) + dashboard paginado

| Entregable                           | Archivos previstos                 | Pruebas                                                                                    | Criterio de salida                                              |
| ------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `cancelLabelingBatch` callable       | `functions/labeling.py` (nueva fn) | Unit: sin movimientos→cancelled; con movimientos→cancelled_with_reversal + eventos reverso | Estado terminal correcto; reverso si aplica                     |
| `getLabelingBatchDashboard` callable | `functions/labeling.py` (nueva fn) | Unit: paginación; filtros almacén/estado/fecha; no expone otros almacenes                  | Paginación correcta; filtros funcionan; aislamiento por almacén |

**Archivos a tocar:**

- `functions/labeling.py` (2 nuevas fns, export en `main.py`)
- `functions/test_labeling.py` (tests nuevos)

**Criterio de salida:** 2 callables 2xx; dashboard paginado y filtrado; aislamiento por almacén verificado.

---

### CORTE 6 — Rules completas + Storage rules

**Objetivo:** Rules Firestore para 8 colecciones faltantes + Storage rules evidencia

| Entregable                    | Archivos          | Criterio de salida                                                                                                     |
| ----------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Rules 8 colecciones faltantes | `firestore.rules` | read/create/update/delete por rol/warehouse; deny escrituras directas a ledger/projections/idempotency                 |
| Storage rules evidencia       | `storage.rules`   | `match /labeling/{batchId}/evidence/{file}`; retención 2 años; operador sube, supervisor ve todo, auditor solo lectura |

**Criterio de salida:** Rules completas (10/10 colecciones + storage); deny escrituras directas a ledger/projections/idempotency verificado.

---

### CORTE 7 — UI (Feature flag OFF)

**Objetivo:** Pantallas funcionales detrás de `VITE_ENABLE_LABELING_UI=false`

| Pantalla              | Archivos                              | Criterio de salida                                                  |
| --------------------- | ------------------------------------- | ------------------------------------------------------------------- |
| `EtiquetadoDashboard` | `src/screens/EtiquetadoDashboard.tsx` | Lista paginada; filtros estado/almacén/fecha; acciones según rol    |
| `NuevaEtiquetado`     | `src/screens/NuevaEtiquetado.tsx`     | Crear lote draft → agregar líneas (autocomplete producto) → planear |
| `EntregarEtiquetado`  | `src/screens/EntregarEtiquetado.tsx`  | Escanear QR → confirmar cajas físicas → nota si diferencia          |
| `RecibirEtiquetado`   | `src/screens/RecibirEtiquetado.tsx`   | Escanear QR → recibir cajas → motivo faltante → crear salidas       |
| `ConciliarEtiquetado` | `src/screens/ConciliarEtiquetado.tsx` | Tabla diferencias por línea; aprobar/cerrar con evidencia           |

**Criterio de salida:** Todas las pantallas cargan y funcionan con flag OFF; no hay errores en consola; navegación correcta.

---

### CORTE 8 — Flag ON + E2E + Rollback test

**Objetivo:** Activar flag + prueba completa + rollback verificado

| Actividad                                    | Criterio de salida                                                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `VITE_ENABLE_LABELING_UI=true` (solo piloto) | Flag ON solo para `piloto-1`; otras bodegas no ven menú                                                                  |
| E2E completo                                 | Flujo: crear→planear→entregar→recibir→conciliar→cerrar; 11 callables 2xx; worked/labeled publicado; audit trail completo |
| Rollback test                                | Flag OFF → menú desaparece; rutas 403; no nuevas ops; datos previos intactos                                             |
| Auditoría                                    | Ledger completo reconstruible; proyecciones consistentes; evidencia accesible por rol                                    |

---

## 4. Estado actual del flag y verificaciones

| Verificación                                        | Resultado                                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `VITE_ENABLE_LABELING_UI`                           | `false` (verificado en `src/config/featureFlags.ts:7`)                                             |
| `isLabelingUiEnabledForWarehouse('piloto-1')`       | `false` (flag OFF)                                                                                 |
| `isLabelingUiEnabledForWarehouse('Alta-Servicios')` | `false`                                                                                            |
| Bodega piloto                                       | `piloto-1` confirmada                                                                              |
| `git status --short`                                | `M .atl/skill-registry.md` (sistema skills) `M INTEGRACION_LABELING_MODULE.md` `?? docs/labeling/` |
| `git diff --check`                                  | OK (sin errores)                                                                                   |

---

## 5. Primera unidad de trabajo propuesta: CORTE 1

**Objetivo:** `createLabelingBatch` + `planLabelingBatch` + Rules `labelingBatches`/`lines`

**Por qué primero:**

- Base para todos los cortes siguientes
- Valida contrato de estados (`draft` → `planned`)
- Valida autorización por `warehouseId` + rol
- Valida idempotencia y auditoría base
- Tests + Rules antes que código (TDD)

**Archivos a crear/modificar (orden):**

1. `functions/test_labeling.py` — tests para `createBatch` + `planLabelingBatch` (fallan primero)
2. `functions/labeling.py` — `planLabelingBatch` + export en `main.py`
3. `firestore.rules` — extend rules `labelingBatches` + `lines`
4. `functions/test_labeling.py` — tests de integración con emulador

**Criterio de done del corte:**

- [ ] Tests unitarios pasan (idempotencia, roles, validaciones, version conflict)
- [ ] Tests integración pasan en emulador (draft→planned, version++, totales)
- [ ] Rules permiten create draft / read/update por rol/warehouse
- [ ] No errores en consola; `git diff --check` OK

---

## 6. Próximo paso inmediato

**¿Iniciamos CORTE 1?** (Crear tests fallidos para `createBatch` + `planLabelingBatch`)

> **Nota:** No se activará `VITE_ENABLE_LABELING_UI`. No se hará deploy. Solo tests locales + emulador.

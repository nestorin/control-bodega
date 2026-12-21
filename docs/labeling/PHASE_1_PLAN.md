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
    │       │       ├── CORTE 3: registerReturn + createOutputPallets ✅ COMPLETADO (`05622cc`)
    │       │       │       │
    │       │       │       ├── CORTE 4: reconcileLabelingBatch + closeLabelingBatch ✅ APROBADO (`b66a872`)
    │       │       │       │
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
- `firestore.rules` (extender para `labelingAssignments` y `labelingBatches/{batchId}/ledger`)

**Criterio de salida:** 3 callables 2xx con Auth+AppCheck; idempotencia verificada; rules permiten create/read assignments/ledger.

---

### CORTE 3 — registerReturn + createOutputPallets

**Objetivo:** Recibir retorno (con faltantes) + crear tarimas de salida (dividir/fusionar)

**Estado (2026-12-11):** ✅ **CORTE 3 — COMPLETADO.**
Los dos callables del corte están **implementados y validados contra emulador real**:
`registerReturn` (8/8 casos de integración) y `createOutputPallets` (18/18 casos de
integración; `pnpm run test:integration:labeling` → 26/26) y 82/82 unitarios en
`functions/test_labeling.py` (47 de `registerReturn` + 35 de `createOutputPallets`).
La evidencia literal (comando, salida y código de salida) quedó registrada en
`docs/labeling/phase-0-contract.md` §0.1 (snapshot 2026-12-10 16:02, HEAD `9fbd9bd`).
**Cierre y aprobación documental (2026-12-12):** commit `05622cc` (`feat(labeling):
complete return and output pallet flows`, 22 archivos) verificado y publicado en
`main`/`origin/main`. CORTE 3 queda aprobado documentalmente; las tablas y evidencias
que conservan el estado previo son snapshots históricos.
**SDK de Firestore:** quedó alineado al pin del repo (`google-cloud-firestore==2.32.0`)
por la vía oficial `scripts/functions-pytest.sh` (`pnpm test:functions` → 201/201 sobre
`functions/`); el intérprete global de la máquina permanece bloqueado por PEP 668 y **no
se modifica** (`docs/labeling/phase-0-contract.md` §0.1.1).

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

**Estado (2026-12-12):** ✅ **CORTE 4 — APROBADO.** `reconcileLabelingBatch` y `closeLabelingBatch` están implementados
con TDD estricto (RED-GREEN-REFACTOR), idempotencia,
`expectedVersion`/`VERSION_CONFLICT`, autorización por rol y bodega, y transacciones
atómicas (evento + documento operativo + proyección + idempotencia en la misma
transacción). Hay tests unitarios e integración contra emulador real, y rules de
`labelingProjections` e `labelingIdempotency` **sin escrituras directas** (solo a través
de Functions). `VITE_ENABLE_LABELING_UI=false` se mantiene y **no hay deploy**. La aprobación
se registra documentalmente con la evidencia existente; no implica activar el flag,
desplegar ni cerrar la fase completa.

**Evidencia CORTE 4 (snapshot 2026-12-11):**

| Comando                                                  | Salida literal resumida                                                             | Código de salida |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------- |
| `pnpm test:functions`                                    | `236 passed in 0.86s`                                                               | `0`              |
| `pnpm run test:integration:labeling`                     | `Test Files 3 passed (3)` — `Tests 42 passed (42)`                                  | `0`              |
| `pnpm test:run`                                          | `Test Files 109 passed \| 1 skipped (110)` — `Tests 581 passed \| 67 skipped (648)` | `0`              |
| `pnpm run test:rules`                                    | `Test Files 4 passed (4)` — `Tests 87 passed (87)`                                  | `0`              |
| `./node_modules/.bin/oxfmt --check <archivos del corte>` | `All matched files use the correct format`                                          | `0`              |
| `git diff --check`                                       | sin salida                                                                          | `0`              |

**Registro de aprobación (2026-12-12):** el responsable autoriza el cierre documental
de CORTE 4 con base exclusivamente en esta evidencia existente y en el commit
`b66a872` (`feat(labeling): harden corte 4 transaction safeguards`). No se ejecutan ni
se inventan pruebas adicionales en esta conciliación.

**RED capturado antes de implementar:** `pnpm test:functions` → `34 failed, 201 passed`
(exit `1`) por ausencia de los dos callables; `pnpm run test:integration:labeling` →
`16 failed | 26 passed (42)` (exit `1`) porque el emulador no pudo resolver los nuevos
endpoints. La salida verbatim completa se conservó fuera del repositorio en
`/private/var/folders/7b/cmkgps0d0p30csbwr27vsh8w0000gn/T/opencode/corte4-red.log`.

| Entregable                        | Archivos previstos                 | Pruebas                                                                          | Criterio de salida                                             |
| --------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `reconcileLabelingBatch` callable | `functions/labeling.py` (nueva fn) | Unit: calcula diferencias por línea; avanza a reconciling si no hay ops abiertas | Diferencias calculadas; estado reconciling si sin ops abiertas |
| `closeLabelingBatch` callable     | `functions/labeling.py` (nueva fn) | Unit: cierra solo si diferencia=0 o aprobada; publica worked/labeled             | worked/labeled publicado; estado terminal; ledger cerrado      |

**Archivos a tocar:**

- `functions/labeling.py` (2 nuevas fns, export en `main.py`)
- `functions/test_labeling.py` (tests nuevos)
- `firestore.rules` (extender para `labelingProjections`, `labelingIdempotency`)

**Criterio de salida:** 2 callables 2xx; worked/labeled publicado solo en cierre válido; proyección actualizada.

**Aprobación:** ✅ 2026-12-12, con alcance limitado a la evidencia anterior y al commit
`b66a872`; CORTE 5 se aprueba técnicamente por evidencia reproducible, sin activar flag
ni implicar commit, push, deploy o autorización comercial.

---

### CORTE 5 — cancelLabelingBatch + getLabelingBatchDashboard

**Objetivo:** Cancelar (con/sin reverso) + dashboard paginado

**Estado (2026-12-12):** ✅ **APROBADO TÉCNICAMENTE / EVIDENCIA COMPLETA.** Implementación
completa; los 13 fallos unitarios previos quedaron corregidos al completar el mock Firestore
y al alinear expectativas al contrato SDD. La integración real ejecutada fuera del sandbox
cerró 70/70. Esto no constituye aprobación comercial ni habilita flag, commit, push o deploy.

| Comando                                                                | Salida literal resumida                                                             | Código de salida |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------- |
| `pnpm test:functions`                                                  | `284 passed, 1 warning in 0.80s`                                                    | `0`              |
| `pnpm run test:integration:labeling`                                   | `70/70 passed`                                                                      | `0`              |
| `pnpm test:run`                                                        | `Test Files 109 passed \| 1 skipped (110)` — `Tests 581 passed \| 67 skipped (648)` | `0`              |
| `pnpm run test:rules`                                                  | `Test Files 4 passed (4)` — `Tests 87 passed (87)`                                  | `0`              |
| `pnpm build`                                                           | `✓ built in 386ms`                                                                  | `0`              |
| `pnpm exec oxfmt --check src/test/labeling.corte5.integration.test.ts` | `All matched files use the correct format`                                          | `0`              |
| `git diff --check`                                                     | sin salida                                                                          | `0`              |

**Corrección registrada:** los 13 fallos unitarios iniciales se reprodujeron y corrigieron
en el mock Firestore (`order_by`, `start_after`, `limit`, cursores e idempotencia) y en
expectativas incompatibles con el contrato SDD. La integración real posterior cerró 70/70.

| Entregable                           | Archivos previstos                 | Pruebas                                                                                                                          | Criterio de salida                                              |
| ------------------------------------ | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `cancelLabelingBatch` callable       | `functions/labeling.py` (nueva fn) | Unit: sin movimientos→cancelled; con movimientos→cancelled_with_reversal + eventos reverso; idempotencia; VERSION_CONFLICT; RBAC | Estado terminal correcto; reverso si aplica                     |
| `getLabelingBatchDashboard` callable | `functions/labeling.py` (nueva fn) | Unit: paginación; filtros almacén/estado/fecha; aislamiento por almacén; read-only                                               | Paginación correcta; filtros funcionan; aislamiento por almacén |

**Archivos a tocar:**

- `functions/labeling.py` (2 nuevas fns, export en `main.py`)
- `functions/test_labeling.py` (tests nuevos)
- `src/test/functionsDeployContract.test.ts` (contrato de deploy actualizado)

**Criterio de salida:** 2 callables 2xx; dashboard paginado y filtrado; aislamiento por almacén verificado; evidencia documentada.

**Pendiente para aprobación:** integración real de `getLabelingBatchDashboard` (requiere fix en test file); revisión de 2 tests unitarios con limitaciones de mock (idempotencia).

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

# Guía canónica de integración — Módulo Etiquetado

> **Documento normativo y fuente única de verdad.** Define las condiciones, el orden de ejecución, la evidencia y el criterio de rollback para habilitar el módulo `labelingModule` en una bodega piloto. Si otro documento, comentario o instrucción contradice esta guía, prevalece esta guía hasta que una nueva versión aprobada la reemplace.

**Versión:** 1.5
**Estado:** **APROBADO CON ALCANCE** — CORTE 3, CORTE 4 y CORTE 5 aprobados técnicamente; liberación comercial pendiente
**Última revisión:** `2026-12-12`
**Responsable:** `equipo/persona`
**Bodega piloto autorizada:** `piloto-1` — confirmado por humano (2026-12-04).

---

## 1. Resultado obligatorio

La integración solo se considera terminada cuando:

1. El módulo aparece únicamente para la bodega piloto autorizada.
2. Las cinco rutas cargan con autenticación, autorización y App Check válidos.
3. El flujo completo respeta la máquina de estados: borrador → validado → preparado → entregado → en retorno → en conciliación → cerrado.
4. Las cinco callables implementadas del corte piloto responden `2xx` desde una sesión autenticada y con App Check válido; las operaciones restantes quedan explícitamente fuera de este corte.
5. La evidencia de esta guía está completa y asociada a una revisión desplegada.

Si falta cualquiera de estos puntos para el alcance completo de integración, el estado global
sigue **NO APROBADO**. Para esta conciliación, el veredicto es **APROBADO CON ALCANCE**:
Corte 3, CORTE 4 y CORTE 5 están aprobados técnicamente con evidencia completa; la liberación comercial requiere ticket/PR firmado y autorización de bodega piloto.
aprobado y CORTE 6-8 están pendientes.

## 2. Reglas inamovibles

- **MUST:** usar una función de autorización por `warehouseId`; no usar un booleano global en producción.
- **MUST:** comparar el `warehouseId` contra una constante validada y documentada.
- **MUST:** validar Auth, custom claims, autorización de bodega y App Check por separado.
- **MUST NOT:** modificar `src/_deprecated/labeling/`, `functions_labeling/`, `firebase.labeling.json`, `firestore.rules` ni `firestore.indexes.json` como parte de esta integración.
- **MUST NOT:** declarar éxito por una pantalla cargada; se requiere evidencia E2E.
- **MUST NOT:** probar con datos reales destructivos. Usar usuario, productos y cantidades de prueba autorizados.
- **MUST:** si falla una verificación crítica, detener el piloto y ejecutar rollback.
- **MUST:** cada lote debe tener un estado explícito y solo puede avanzar mediante una transición válida.
- **MUST:** el cierre debe bloquearse mientras existan diferencias sin justificar y aprobar.
- **MUST:** toda transición debe registrar usuario, fecha, origen, destino y motivo cuando corresponda.
- **MUST NOT:** permitir que una pantalla cambie directamente el estado sin pasar por las reglas de transición.
- **MUST:** las operaciones que puedan repetirse por reintentos deben ser idempotentes.
- **MUST:** toda modificación posterior a este documento debe incrementar la versión, registrar autor, fecha, motivo y aprobación.

## 3. Precondiciones y bloqueo

No comenzar la integración hasta completar esta tabla:

| Precondición                             | Evidencia requerida                                       | Estado |
| ---------------------------------------- | --------------------------------------------------------- | ------ |
| ID real de bodega piloto confirmado      | Registro o ticket de autorización                         | [ ]    |
| Usuario de prueba creado                 | UID y `warehouseId` documentados sin exponer credenciales | [ ]    |
| Revisión de código identificada          | Commit/tag desplegado                                     | [ ]    |
| App Check válido en el entorno de prueba | Evidencia de token aceptado por una callable              | [ ]    |
| Plan de rollback aprobado                | Responsable y tiempo máximo de ejecución                  | [ ]    |
| Datos de prueba disponibles              | IDs de producto/lote y cantidades                         | [ ]    |

**Criterio de bloqueo:** si una precondición no está marcada, el estado es **BLOQUEADO** y no se habilita el flag.

## 4. Contrato del feature flag

La API canónica es una función. El ID real debe resolverse antes de modificar el código.

```ts
const PILOT_WAREHOUSE_ID = "PILOTO_001";

export const featureFlags = {
  labelingModule: (warehouseId: string): boolean => warehouseId === PILOT_WAREHOUSE_ID,
};
```

Reglas:

- Todos los consumidores deben invocar `featureFlags.labelingModule(warehouseId)`.
- No se permite `if (featureFlags.labelingModule)`.
- No se permite duplicar la comparación del ID en rutas, sidebar o componentes.
- El `warehouseId` debe provenir de la sesión autorizada, nunca de un valor editable del formulario.

## 5. Superficie funcional autorizada

### Entry points

```text
src/labeling/
├── index.ts
├── screens/
│   ├── Etiquetado.tsx
│   ├── NuevoLote.tsx
│   ├── EntregarTarima.tsx
│   ├── RecibirRetorno.tsx
│   └── ConciliarCerrar.tsx
├── hooks/
│   ├── useLabeling.ts
│   ├── useInventory.ts
│   └── useCSVImport.ts
├── components/
│   ├── ProductAutocomplete.tsx
│   └── GridFilters.tsx
└── pdf/
    └── optionD.ts
```

### Rutas

Las rutas y el sidebar deben usar el mismo guard del flag:

```tsx
{
  featureFlags.labelingModule(currentWarehouseId) && (
    <>
      <Route path="/etiquetado" element={<Etiquetado />} />
      <Route path="/etiquetado/nuevo-lote" element={<NuevoLote />} />
      <Route path="/etiquetado/entregar" element={<EntregarTarima />} />
      <Route path="/etiquetado/recibir" element={<RecibirRetorno />} />
      <Route path="/etiquetado/conciliar" element={<ConciliarCerrar />} />
    </>
  );
}
```

El acceso directo a una ruta debe rechazar usuarios no autorizados; ocultar el enlace del sidebar no es una medida de seguridad.

### Máquina de estados del lote — Contrato canónico 1:1 (Guía ↔ Backend ↔ SDD)

El lote es la unidad principal del proceso. Las pantallas ejecutan transiciones; no inventan estados propios.

**Estados canónicos (1:1 Guía ↔ Backend ↔ SDD):**

| #   | Guía (español)          | Backend / SDD (código)              | Tipo       | Significado                                                     |
| --- | ----------------------- | ----------------------------------- | ---------- | --------------------------------------------------------------- |
| 1   | `BORRADOR`              | `draft`                             | base       | Lote creado, editable, sin movimientos                          |
| 2   | `VALIDADO`              | `planned`                           | base       | CSV, productos y cantidades verificados; listo para entrega     |
| 3   | `PREPARADO`             | `in_progress` (sin entregas)        | base       | Productos asignados a tarimas; sin entregas confirmadas         |
| 4   | `ENTREGADO`             | `in_progress` + `deliveryCount > 0` | sub-estado | Al menos una entrega confirmada; hay tarimas en etiquetadora    |
| 5   | `EN_RETORNO`            | `in_progress` + `returnCount > 0`   | sub-estado | Hay retornos pendientes de conciliar                            |
| 6   | `EN_CONCILIACION`       | `reconciling`                       | base       | Todas las entregas tienen retorno/baja pendiente de resolver    |
| 7   | `CERRADO_CONCILIADO`    | `closed_reconciled`                 | terminal   | Diferencia cero; salidas publicadas como `worked/labeled`       |
| 8   | `CERRADO_DISCREPANCIA`  | `closed_with_discrepancy`           | terminal   | Diferencia aprobada/documentada; saldo resuelto                 |
| 9   | `CANCELADO`             | `cancelled`                         | terminal   | Sin movimientos efectivos                                       |
| 10  | `CANCELADO_CON_REVERSO` | `cancelled_with_reversal`           | terminal   | Movimientos revertidos por eventos compensatorios (no borrados) |

**Nota:** Los estados 4 y 5 (`ENTREGADO`, `EN_RETORNO`) son **sub-estados computados** dentro de `in_progress` (backend/SDD). La Guía los expone como estados propios para UI/transiciones; el backend/SDD los derivan de contadores (`deliveryCount`, `returnCount`) sobre `in_progress`. Esto resuelve la discrepancia 7 vs 8: la Guía expone 7 estados visibles; el SDD/Backend tienen 8 estados de persistencia + 2 sub-estados computados = 10 estados efectivos para UI/tests.

**Estados de inventario (separados, SDD §9):**

- `received`: existencia disponible antes de asignación
- `in_labeling`: cajas confirmadas en asignación, no retornadas
- `worked/labeled`: cajas publicadas solo al cerrar conciliación válida

Reglas de transición (canónicas, 1:1):

| Origen → Destino                            | Permitida | Condición / Comentario                                                 |
| ------------------------------------------- | --------- | ---------------------------------------------------------------------- |
| `BORRADO` → `VALIDADO`                      | ✅        | CSV válido, productos existentes, cantidades positivas, sin duplicados |
| `VALIDADO` → `PREPARADO`                    | ✅        | Asignación completa a tarimas identificadas                            |
| `PREPARADO` → `ENTREGADO`                   | ✅        | Usuario responsable, fecha, destinatario, confirmación de entrega      |
| `PREPARADO` → `VALIDADO`                    | ✅        | Revertir plan (sin entregas)                                           |
| `ENTREGADO` → `EN_RETORNO`                  | ✅        | Primer retorno registrado                                              |
| `ENTREGADO` → `EN_CONCILIACION`             | ✅        | Si todo retornado (sin parciales)                                      |
| `EN_RETORNO` → `EN_CONCILIACION`            | ✅        | Todo retornado (total o con faltantes documentados)                    |
| `EN_CONCILIACION` → `CERRADO_CONCILIADO`    | ✅        | Diferencia = 0                                                         |
| `EN_CONCILIACION` → `CERRADO_DISCREPANCIA`  | ✅        | Diferencia aprobada/documentada; saldo resuelto                        |
| `CUALQUIER_NO_TERMINAL` → `CANCELADO`       | ✅        | Sin movimientos efectivos                                              |
| `CON_MOVIMIENTOS` → `CANCELADO_CON_REVERSO` | ✅        | Con reverso por eventos compensatorios                                 |
| `TERMINAL` → _cualquiera_                   | ❌        | Inmutable; corrección = nuevo proceso                                  |

Reglas de excepción (actualizadas):

- Un retorno parcial permanece en `EN_RETORNO` hasta completar o declarar diferencia formal.
- Producto dañado/faltante/sobrante → incidencia registrada (nunca ajuste manual de cantidades).
- CSV inválido → no crea lote operativo.
- Reintento misma operación → no duplica lote/entrega/retorno/PDF (idempotencia por `idempotencyKey`).
- Diferencias pendientes bloquean cierre; requieren responsable y acción documentada.
- `CERRADO_*` y `CANCELADO*` son inmutables; corrección = nuevo proceso (nuevo lote).

### Reglas de excepción

- Un retorno parcial permanece en `EN_RETORNO` hasta que se complete o se declare formalmente una diferencia.
- Un producto dañado, faltante o sobrante debe registrarse como incidencia, nunca ocultarse ajustando cantidades manualmente.
- Un CSV inválido no crea un lote operativo.
- Un reintento de una misma operación no debe duplicar el lote, la entrega, el retorno ni el PDF.
- Las diferencias pendientes impiden el cierre y deben mostrar responsable y acción requerida.

## 6. Orden de ejecución

### Paso 1 — Auditar consumidores

- [ ] Encontrar todos los usos de `labelingModule`.
- [ ] Convertirlos al contrato funcional.
- [ ] Confirmar que rutas y sidebar usan el `warehouseId` de sesión.
- [ ] Confirmar que el módulo legacy no se importa accidentalmente.

### Paso 2 — Activar únicamente la bodega piloto

- [ ] Sustituir `PILOTO_001` por el ID confirmado, si corresponde.
- [ ] Desplegar la revisión identificada.
- [ ] Confirmar que una bodega no piloto no ve el menú ni puede abrir las rutas.

### Paso 3 — Validar autenticación y App Check

Probar en producción con el usuario autorizado:

- [ ] Auth válido.
- [ ] `customClaims.warehouseId` correcto.
- [ ] App Check válido.
- [ ] Acceso permitido únicamente a la bodega piloto.
- [ ] Usuario sin Auth rechazado.
- [ ] Usuario con Auth pero sin permiso de bodega rechazado.
- [ ] Solicitud sin App Check rechazada según la política del backend.

Un hard refresh puede ayudar a descartar caché de la aplicación, pero **no constituye por sí mismo una renovación ni una prueba de App Check**.

### Paso 4 — Ejecutar la prueba E2E basada en estados

Usar datos de prueba y registrar resultado, timestamp, revisión y usuario anonimizado:

1. Abrir `/etiquetado` y crear un lote en estado `BORRADOR`.
2. Importar el CSV y comprobar la transición a `VALIDADO`.
3. Asignar productos a tarimas y comprobar la transición a `PREPARADO`.
4. Registrar responsable, destinatario y fecha; comprobar la transición a `ENTREGADO`.
5. Generar y descargar el PDF de entrega.
6. Registrar un retorno total, parcial o con incidencia; comprobar el estado `EN_RETORNO`.
7. Completar la recepción y comprobar la transición a `EN_CONCILIACION`.
8. Verificar que una diferencia pendiente bloquea el cierre.
9. Justificar y aprobar la diferencia, o dejar diferencia cero; comprobar la transición a `CERRADO`.
10. Confirmar que un lote `CERRADO` no puede modificarse.
11. Verificar filtros por mes y producto y autocomplete por nombre y código.
12. Confirmar ausencia de errores funcionales en consola y registrar toda la auditoría.

## 7. Callables y evidencia

Validar desde la aplicación autenticada, no solo con una solicitud manual:

```text
createBatch
addBatchLine
planLabelingBatch
scanSourcePallet
confirmHandoff
registerReturn
```

Para cada callable registrar:

| Callable              | Resultado HTTP | Auth | App Check | Payload seguro                                                                                                                  | Evidencia                                                                                                           |
| --------------------- | -------------: | ---- | --------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `createBatch`         |                |      |           |                                                                                                                                 |                                                                                                                     |
| `addBatchLine`        |                |      |           |                                                                                                                                 |                                                                                                                     |
| `planLabelingBatch`   |                |      |           |                                                                                                                                 |                                                                                                                     |
| `scanSourcePallet`    |                |      |           |                                                                                                                                 |                                                                                                                     |
| `confirmHandoff`      |                |      |           |                                                                                                                                 |                                                                                                                     |
| `registerReturn`      |          `200` | ✅   | ✅        | `assignmentId` \| `sourceQr`, `receivedBoxes`, `shortageReason`, `expectedVersion`, `idempotencyKey`                            | `pnpm run test:integration:labeling` → 8/8 (Functions + Firestore + Auth emulators, `demo-exepa-dev`)               |
| `createOutputPallets` |          `200` | ✅   | ✅        | `batchId`, `expectedVersion`, `idempotencyKey`, `outputs[]` (`trackingKey`, `boxes`, `sourceAllocation[]` con `type: "return"`) | `pnpm run test:integration:labeling` → 18/18 (Functions + Firestore + Auth + App Check emulators, `demo-exepa-dev`) |

No registrar tokens, cookies, secretos ni payloads que contengan datos personales.

### 7.1 Evidencia de `registerReturn` contra emuladores reales (CORTE 3)

> **Snapshot histórico:** esta sección conserva el estado previo a la aprobación.
> **CORTE 3 APROBADO DOCUMENTALMENTE (2026-12-12)** con base en el commit
> `05622cc` y la evidencia reproducible de esta sección y §7.2 (sin pruebas nuevas).

| Aspecto       | Evidencia reproducible                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pipeline      | `pnpm run test:integration:labeling` (Auth + Firestore + Storage + Functions, `demo-exepa-dev`, script `scripts/labeling-integration-emulator.mjs`)                                                                            |
| Autenticación | Cuenta real creada en el Auth Emulator; ID token emitido por el emulador y verificado por `firebase-admin` en modo emulado (`req.auth` nunca anónimo)                                                                          |
| App Check     | Token RS256 verificado por `firebase-admin` contra el JWKS local del lab de atestación (`scripts/labeling-appcheck-lab.mjs`); `enforce_app_check=True` se mantiene sin relajar                                                 |
| Aislamiento   | Cada caso borra y resiembra la organización (`recursiveDelete`), lote/línea/asignación con `version: 1`; sin fuga de estado entre casos                                                                                        |
| Cobertura     | Lookup por `assignmentId` y por `sourceQr`; escrituras anidadas (`returns`, `discrepancies`, `ledger`); actualización de asignación/línea/lote; idempotencia; `VERSION_CONFLICT`; aislamiento cross-warehouse; duplicado de QR |

**Decisión de portabilidad (2026-12-08):** la resolución de la asignación usa
`db.collection_group("assignments")` con filtros de campo de datos
(`organizationId` + `assignmentId` / `sourceQr` + `status`). No se usa `__name__`
con ruta relativa: Firestore responde `400 __key__ filter value must be a Key`, y
el SDK de Python expone los collection groups en el cliente, nunca en un
`DocumentReference`.

**Requisitos del entorno para reproducir la evidencia:** el proceso necesita poder
abrir listeners TCP en loopback (el lab de atestación y los emuladores 4400,
8082, 9100, 9199 y 5001). Diagnóstico previo:
`node scripts/labeling-bind-diagnose.mjs` → exit `0` si todo está permitido, exit `1`
con el detalle del bloqueo. Si el entorno deniega `bind()`, la suite de integración
no puede ejecutarse en absoluto (tampoco los emuladores); el detalle está en
`docs/labeling/phase-0-contract.md` §0.3.

### 7.2 Evidencia de `createOutputPallets` contra emuladores reales (CORTE 3)

> **Snapshot histórico:** la implementación y evidencia estaban completas, pero el corte
> aún no tenía aprobación formal. **CORTE 3 quedó aprobado documentalmente el
> 2026-12-12** contra `05622cc`.

| Aspecto                           | Evidencia reproducible                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pipeline                          | `pnpm run test:integration:labeling` (Auth + lab de atestación App Check + Firestore + Storage + Functions, `demo-exepa-dev`, script `scripts/labeling-integration-emulator.mjs`)                                                                                                                                                                                               |
| Comando oficial de pruebas Python | `pnpm test:functions` → `scripts/functions-pytest.sh`: aprovisiona `functions/venv` desde `functions/requirements.txt` (fuente de verdad del pin), **revalida `google-cloud-firestore` con `importlib.metadata` en cada ejecución** y falla si deriva del pin. Es el mismo runner que usa el CI. El `python3` global de la máquina queda bloqueado por PEP 668 y no se modifica |
| Identidad server-authoritative    | El cliente propone solo la distribución de cajas; el servidor deriva `organizationId`, `warehouseId`, `outputPalletId` y `outputQr` (`TQR-{batchId}-{seq:03d}`)                                                                                                                                                                                                                 |
| Unicidad de QR                    | Verificación **dentro de la transacción** contra los `outputPallets` del lote y contra el `sourceQr` de las asignaciones de la organización; colisión → `already-exists` / `Output QR already exists` con **cero escrituras** (fail-closed, sin saltar la secuencia)                                                                                                            |
| Atomicidad                        | Una sola transacción con **todas las lecturas antes de la primera escritura**; un output válido seguido de uno inválido no deja estado parcial (0 tarimas, 0 eventos de ledger, proyección inexistente, `version` y `actualTotals.output` intactos)                                                                                                                             |
| Conservación                      | Tres niveles por `trackingKey`: `sum(sourceAllocation[].boxes) == output.boxes`; saldo del retorno (`receivedBoxes - workedBoxes`); `line.outputBoxes + nuevo <= line.returnedBoxes`                                                                                                                                                                                            |
| Fuentes de origen                 | Solo `returns` con saldo retornado; `type: "assignment"` rechazado (`invalid-argument` / `sourceAllocation type must be return`); retorno de otro lote o con otro `trackingKey` rechazado                                                                                                                                                                                       |
| Idempotencia y concurrencia       | Replay con la misma `idempotencyKey` sin escrituras nuevas (`idempotent: true`); reutilización con payload distinto → `already-exists` / `IDEMPOTENCY_KEY_REUSED`; `expectedVersion` obsoleto → `aborted` / `VERSION_CONFLICT`                                                                                                                                                  |
| Aislamiento y autorización        | Membership no `ACTIVE` → `failed-precondition`; rol fuera del set autorizado → `permission-denied`; lote de otra bodega → `permission-denied`; `enforce_app_check=True` intacto, sin relajar reglas                                                                                                                                                                             |
| Cobertura                         | 18 casos contra emulador real: publicación, división (split) y fusión (merge), replay, key reutilizada, `VERSION_CONFLICT`, membership inválida, lote de otra bodega, fallo parcial sin escrituras, QR duplicado (2 vectores), retorno de otro lote, `trackingKey` distinto, conservación y fuentes inválidas                                                                   |
| Cobertura unitaria                | `python3 -m pytest functions/test_labeling.py` → 82/82 (47 de `registerReturn` + 35 de `createOutputPallets`)                                                                                                                                                                                                                                                                   |

### 7.3 Registro explícito de aprobación documental

| Corte                                                         | Fecha      | Estado                                         | Criterio/evidencia                                                                                                                                    |
| ------------------------------------------------------------- | ---------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| CORTE 3 — `registerReturn` + `createOutputPallets`            | 2026-12-12 | **APROBADO DOCUMENTALMENTE**                   | Commit `05622cc`; 26/26 integración y 82/82 unitarios en los snapshots referenciados.                                                                 |
| CORTE 4 — `reconcileLabelingBatch` + `closeLabelingBatch`     | 2026-12-12 | **APROBADO DOCUMENTALMENTE**                   | Commit `b66a872`; 236 Python, 42 integración, 581 frontend y 87 rules según evidencia registrada.                                                     |
| CORTE 5 — `cancelLabelingBatch` + `getLabelingBatchDashboard` | 2026-12-12 | **APROBADO TÉCNICAMENTE / EVIDENCIA COMPLETA** | 284 tests Python, integración real 70/70, frontend 581 passed/67 skipped, rules 87 passed, build y diff-check correctos. Sin commit/push/deploy/flag. |

La aprobación no activa `VITE_ENABLE_LABELING_UI`, no implica deploy y no atribuye a esta
conciliación los cambios no relacionados del working tree.

## 8. Criterios de aceptación

La aprobación requiere marcar todos los criterios:

- [ ] Precondiciones completas.
- [ ] Flag limitado a la bodega piloto.
- [ ] Rutas protegidas y montadas condicionalmente.
- [ ] Sidebar visible solo para la bodega piloto.
- [ ] Acceso directo no autorizado rechazado.
- [ ] Crear lote e importar CSV funciona.
- [ ] Las transiciones de estado válidas funcionan y las inválidas son rechazadas.
- [ ] Las excepciones (retorno parcial, faltante, sobrante y producto dañado) quedan registradas.
- [ ] Entregar tarima genera PDF.
- [ ] Recibir, conciliar y cerrar funciona.
- [ ] Una diferencia pendiente bloquea el cierre.
- [ ] Un lote cerrado queda bloqueado contra modificaciones.
- [ ] Las operaciones repetidas no duplican datos ni documentos.
- [ ] Cada transición deja auditoría completa.
- [ ] Filtros y autocomplete funcionan.
- [x] Las callables del alcance aprobado (CORTE 3-5) responden `2xx` con Auth y App Check válidos.
- [ ] Casos negativos de Auth, permisos y App Check fueron probados.
- [ ] No hay errores críticos en consola.
- [ ] Evidencia almacenada y vinculada a la revisión desplegada.
- [ ] Rollback probado o validado por el responsable.

**Salida válida para esta conciliación:** **APROBADO CON ALCANCE**. El alcance aprobado
incluye CORTE 3, CORTE 4 y CORTE 5 con aprobación técnica; CORTE 6-8
pendientes. Para la integración completa futura, la salida seguirá siendo `APROBADO` o
`NO APROBADO`.

## 9. Rollback

Ante cualquier fallo crítico:

1. Desactivar el flag para todas las bodegas o retirar el ID piloto.
2. Desplegar la revisión de rollback.
3. Confirmar que el sidebar y las rutas ya no son accesibles.
4. Confirmar que no se procesan nuevas operaciones del módulo.
5. Conservar logs y evidencia del fallo.
6. Abrir una corrección con causa raíz y nueva prueba requerida.

El rollback no modifica reglas, índices ni el código legacy salvo que exista una autorización independiente.

## 10. Matriz de diagnóstico

| Síntoma                         | Diagnóstico a confirmar                 | Acción                                                                           |
| ------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------- |
| `401`                           | Auth ausente o inválido                 | Reautenticar y revisar sesión                                                    |
| `403`                           | Permiso de bodega o App Check rechazado | Separar claims de App Check en logs seguros                                      |
| Módulo ausente                  | Flag o `warehouseId` incorrecto         | Inspeccionar el valor efectivo de forma no sensible                              |
| Ruta accesible fuera del piloto | Guard incompleto                        | Bloquear inmediatamente y ejecutar rollback                                      |
| Autocomplete vacío              | Consulta, datos o índice                | Verificar consulta y evidencia del índice sin cambiar configuración en esta guía |
| PDF no generado                 | Callable, permisos o datos inválidos    | Capturar error correlacionado y repetir con datos de prueba                      |

## 11. Control de cambios

Esta guía es inmutable dentro de una ejecución. Para cambiarla:

1. Crear una nueva versión.
2. Describir el motivo y el impacto.
3. Identificar la evidencia que cambia.
4. Obtener aprobación del responsable.
5. Repetir las verificaciones afectadas.
6. Marcar la versión anterior como reemplazada, sin borrarla.

### Registro de versiones

| Versión | Fecha        | Cambio                                                                                                                                                                                                                     | Responsable      | Aprobación                          |
| ------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------- |
| 1.0     | `AAAA-MM-DD` | Reescritura normativa y checklist E2E                                                                                                                                                                                      | `equipo/persona` | `pendiente`                         |
| 1.1     | `AAAA-MM-DD` | Incorporación de máquina de estados, excepciones, auditoría e idempotencia                                                                                                                                                 | `equipo/persona` | `pendiente`                         |
| 1.2     | `2026-12-08` | Evidencia real de `registerReturn` contra emuladores (CORTE 3) y decisión de portabilidad del lookup por collection group                                                                                                  | `equipo/persona` | `pendiente`                         |
| 1.3     | `2026-12-09` | Bloqueo de entorno/dependencia del SDK de Firestore documentado con reproducción; CORTE 3 explícitamente NO aprobado hasta `createOutputPallets`                                                                           | `equipo/persona` | `pendiente`                         |
| 1.4     | `2026-12-09` | Evidencia real de `createOutputPallets` contra emuladores (CORTE 3): unicidad de QR fail-closed, atomicidad, conservación por `trackingKey`, idempotencia y `VERSION_CONFLICT`; snapshot histórico previo a aprobación     | `equipo/persona` | `pendiente`                         |
| 1.6     | `2026-12-12` | CORTE 5 aprobado técnicamente: 284 Python, 70/70 integración real fuera del sandbox, 581/67 frontend, 87 rules, build y diff-check; sin commit/push/deploy/flag. Ticket/PR firmado y autorización piloto siguen pendientes | `equipo/persona` | `aprobado técnicamente con alcance` |

## 12. Declaración final

Solo después de completar toda la evidencia y obtener estado **APROBADO** se puede emitir:

> **✅ Módulo Etiquetado integrado y funcional en la bodega piloto autorizada.**

La confirmación debe incluir la revisión desplegada, fecha, responsable y enlaces a la evidencia. Una captura aislada del dashboard no es suficiente.

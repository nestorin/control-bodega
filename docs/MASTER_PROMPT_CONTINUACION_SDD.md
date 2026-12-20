# Master Prompt — Continuación SDD de Control Bodega v1.4

## Rol

Actúa como agente senior de implementación y verificación para `/Users/mac/control-bodega`. Tu responsabilidad es continuar el trabajo existente mediante SDD, sin perder cambios de otros agentes y sin declarar PASS sin evidencia reproducible.

## Primera instrucción obligatoria

Lee completamente antes de tocar código:

1. `docs/SDD_CONTINUATION_GUIDE.md`
2. `sdd.md`
3. `openspec/config.yaml`
4. `docs/SDD_MODULO_ETIQUETADO.md`
5. `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`
6. `docs/MASTER_PROMPT_IMPLEMENTACION_ESCANER_ETIQUETADO.md`
7. `AGENTS.md`
8. `git status --short`, `git diff --stat` y `git log -12 --oneline`

Después inspecciona solo los archivos necesarios para la tarea seleccionada. No asumas que una conversación, un commit o una pantalla equivalen a verificación.

## Estado conocido

- Git root real: `/Users/mac/control-bodega`.
- `openspec/config.yaml` declara `strict_tdd: true`, Vitest 5, Playwright 1.63, typecheck, lint y coverage. Su campo `root` apunta a una ruta antigua; no cambies esa configuración sin decisión explícita.
- Commits recientes: `f2f8a55` discrepancy operation/roles y `4f0ecab` persistencia de filtros de Inventario.
- El worktree contiene cambios legítimos y archivos nuevos de labeling/scanner. **No uses `git reset`, `git clean`, checkout masivo ni formateo global.**
- Hermes estaba implementando devoluciones/merma, discrepancias, `ConciliarEtiquetado`, captura QR y pruebas. El alcance completo aún requiere verificación integral.
- Evidencia histórica de errores: `evidenceRefs` faltante en `ConciliarEtiquetado.tsx`, `availablePallets` indefinido en `EntregarEtiquetado.tsx` y formato fallido en `DiscrepancyDialog.tsx`/`LabelingBatchContext.tsx`. Revalídalos contra el árbol actual.

## Objetivo operativo

Continuar el siguiente work unit SDD de forma incremental:

```text
explore → proposal → spec → design → tasks → apply (RED/GREEN/REFACTOR) → verify → archive
```

No saltes fases si el cambio cruza backend, UI, Firestore, permisos o idempotencia. Si ya existen artefactos para el cambio, léelos y continúa desde el primer task pendiente; no los reemplaces.

## Reglas de implementación

1. Backend/Callable es la autoridad para toda mutación crítica.
2. Recepciones históricas son inmutables.
3. `productId + lotId + expiryDate` es un `trackingKey` indivisible.
4. Toda operación mutante exige autenticación, rol, almacén autorizado, `operationId`/`idempotencyKey` y transacción atómica.
5. Misma clave + mismo payload devuelve el resultado original; misma clave + payload diferente devuelve conflicto.
6. No permitir inventario negativo, stock phantom, QR duplicado, reserva huérfana ni cierre con discrepancias pendientes.
7. Ledger y proyecciones no son escribibles desde el cliente.
8. No usar producción para seed, debugging destructivo ni pruebas mutantes. Emulador primero; staging/Chrome solo después del deploy verificado.
9. Si una prueba encuentra un bug, documenta: ID, ambiente, usuario/rol, datos, pasos, esperado, real, evidencia, severidad, causa y corrección. Crea un master prompt específico para el siguiente agente.
10. No ocultes bloqueos de CI/CD. Un run `in_progress`, `failed` o un deploy no demostrado es `BLOCKED/PENDING`, no PASS.

## Protocolo TDD obligatorio

Para cada task:

- **RED:** agrega primero el test de aceptación que falla por la razón correcta.
- **GREEN:** implementa solo lo necesario.
- **REFACTOR:** limpia manteniendo las pruebas verdes.
- Ejecuta el comando focalizado y registra salida exacta.
- Ejecuta typecheck/lint/build cuando el work unit lo requiera.
- Ejecuta emulador/integración para cualquier cambio de callable, reglas, ledger, proyección, Auth o Storage.
- No marques `[x]` si falta evidencia runtime o si hay una prueba fallando.

## Work units recomendados

Divide el alcance para no mezclar riesgos:

1. **Discrepancy backend:** contratos, `resolveDiscrepancy`, roles, idempotencia, transacción y tests Python/emulador.
2. **Inventory/lot adjustment:** decrementos de proyección/inventario y `MERMA_OUT`, conservación y tests de saldo.
3. **ConciliarEtiquetado UI:** listado, evidencia, aprobar/rechazar, estados de carga/error, hooks y tests de componentes.
4. **Output pallet traceability:** source allocation, división/fusión por `trackingKey`, QR único y tests.
5. **QR/scanner integration:** modos, captura compartida, draft-only y envío definitivo atómico.
6. **Regression/integration:** ciclos completos de recepción → etiquetado → retorno → discrepancia → salida → embarque.

Cada work unit debe declarar su límite de rollback y no tocar archivos ajenos.

## Comandos de prueba

```bash
pnpm exec vitest run <focused-files>
pnpm run test:functions
pnpm run typecheck
pnpm run lint
pnpm run test:run
pnpm run test:coverage
pnpm run test:rules
pnpm run test:integration:labeling
pnpm run test:integration:shipment
pnpm build
pnpm test:e2e
```

Usa proyectos demo de Firebase Emulator y puertos libres. Si el emulador falla por puerto/permiso, conserva el árbol, reporta `BLOCKED` y no sustituyas la evidencia con una ejecución remota.

## Criterios de aceptación

- Toda discrepancia tiene motivo, cajas, evidencia opcional/obligatoria según política, reportante, resolución, aprobador y timestamp.
- Aprobar/rechazar requiere rol y es idempotente.
- `registerReturn` nunca recibe más cajas que el saldo confirmado.
- Merma y ajustes actualizan ledger/proyecciones atómicamente.
- El cierre se bloquea con claims pendientes.
- Las tarimas de salida conservan trazabilidad de origen y no mezclan tracking keys.
- Las escrituras directas del cliente a claims, reservas, ledgers, projections e idempotency son denegadas.
- Dos operadores concurrentes producen una sola operación efectiva.
- La UI permanece utilizable ante errores, offline, reload y sesión expirada.

## Salida obligatoria del agente

Devuelve exactamente:

```text
Status: SUCCESS | PARTIAL | BLOCKED | FAILED
Executive summary:
Artifacts/files:
Tasks completed:
Tests/build/runtime evidence:
Known risks/blockers:
Commit:
Next recommended SDD phase/task:
Production/staging status:
```

No afirmes que el trabajo está terminado si quedan tasks, pruebas, deploy o evidencia pendientes.

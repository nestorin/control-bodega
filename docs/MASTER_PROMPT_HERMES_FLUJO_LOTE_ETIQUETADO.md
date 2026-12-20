# Master Prompt — Hermes: completar flujo unificado de lotes para Etiquetado

## Rol

Actúa como ingeniero principal del repositorio `control-bodega`. Debes completar el flujo de creación de lotes para Etiquetado de forma incremental, verificable y sin romper Recepciones, Inventario, Embarques ni el historial de tarimas.

## Lectura obligatoria antes de modificar

Lee completamente y usa como contrato:

1. `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`
2. `docs/SDD_MODULO_ETIQUETADO.md`
3. `docs/MASTER_PROMPT_IMPLEMENTACION_ESCANER_ETIQUETADO.md`
4. `src/screens/EscanearQR.tsx`
5. `src/screens/NuevaEtiquetado.tsx`
6. `src/components/labeling/BatchForm.tsx`
7. `src/components/labeling/PalletCapture.tsx`
8. `src/hooks/useLabelingBatch.ts`
9. `src/hooks/useLabelingBatchCallables.ts`
10. `src/context/LabelingCatalogContext.tsx`
11. `src/screens/EntregarEtiquetado.tsx`
12. `src/screens/ConciliarEtiquetado.tsx`
13. `functions/labeling.py`
14. `functions/pallet_lifecycle.py`
15. `firestore.rules` y los índices relacionados

Antes de escribir, ejecuta `git status --short` y conserva los cambios ajenos. No hagas reset, commit, push ni deploy.

## Estado real que debes corregir

- `EscanearQR` en modo `Crear lote para etiquetado` solo conserva datos en memoria y muestra “Borrador conservado localmente”. Debe persistir en Firebase.
- El escáner no tiene el botón definitivo **Enviar lote a Etiquetado**.
- `NuevaEtiquetado` sí usa `createBatch`, pero `BatchForm` rechaza una tarima capturada si no existe en `availablePallets`; debe resolver la tarima validada desde backend sin depender de un catálogo local vacío.
- La captura desde el escáner y la captura desde Nuevo lote deben usar el mismo modelo, componente y contrato.
- La transición a `IN_LABELING` debe ocurrir únicamente al envío definitivo y de forma atómica.

## Resultado funcional obligatorio

Implementa este flujo:

```text
Escanear QR o Nuevo lote
→ validar tarima en backend
→ acumular tarimas/cajas/producto/lote/caducidad
→ guardar labelingBatch en estado draft
→ editar datos administrativos
→ enviar definitivamente a Etiquetado
→ crear asignaciones y cambiar tarimas a IN_LABELING
```

## Reglas de negocio

1. La fuente de verdad es el estado persistido de la tarima; nunca SKU ni flags locales.
2. Escanear o capturar no cambia inventario ni estado.
3. El envío definitivo debe validar nuevamente QR/ID, almacén, estado, lote, caducidad y cajas.
4. La operación definitiva debe ser atómica, idempotente y auditable.
5. La tabla de conversión **no aplica** al traslado del almacén hacia Etiquetado.
6. La tabla de conversión sí aplica al retorno desde Etiquetado y a Embarques.
7. Si existen tarimas del mismo producto con caducidades distintas, mostrar una notificación no bloqueante indicando cuál caduca primero.
8. Nunca escribir estados o movimientos directamente desde el cliente.

## Implementación requerida

### A. Modelo compartido

- Consolidar `CapturedPallet`/líneas de lote en un tipo único.
- Conservar: `palletId`, `qrIdentifier`, `productId`, `productName`, `sku`, `lot`, `expiryDate`, `boxes`, `warehouseId`, `status`.
- Crear un adaptador único para convertir capturas a líneas de `labelingBatch`.
- Evitar que `BatchForm` dependa de `availablePallets` para confirmar una tarima que ya fue validada por backend.

### B. Captura compartida

- Reutilizar `PalletCapture` en `EscanearQR` y `NuevaEtiquetado`.
- Cámara e input manual deben llamar exactamente al mismo callback.
- Mostrar tabla tipo caja registradora con total de tarimas, total de cajas, producto, lote, caducidad, cajas por tarima y QR/ID.
- Permitir editar o quitar una captura antes de guardar.
- Mantener la opción `Transferir mercancía entre almacenes` visible, pero sin mutación.

### C. Persistencia

- Crear/usar un callable server-side para crear o actualizar el draft.
- El guardado debe devolver `batchId` y `version` autoritativos.
- Reintentos deben reutilizar un `operationId` estable.
- Recargar el detalle desde backend después de guardar.
- No mostrar “guardado” si solo se actualizó React state.

### D. Envío definitivo

- Agregar botón grande **Enviar lote a Etiquetado**.
- Antes de enviar, ejecutar una única operación backend que:
  - revalide todas las tarimas;
  - rechace duplicados;
  - valide estado `RECEIVED`/`STORED` según el contrato vigente;
  - cree assignments/ledger;
  - cambie tarimas a `IN_LABELING`;
  - registre auditoría;
  - sea idempotente.
- Si una tarima falla, no debe cambiar ninguna.

### E. Compatibilidad con módulo existente

- El lote creado desde Escanear QR debe aparecer en Dashboard de Etiquetado.
- Nuevo lote debe poder abrir, editar y enviar ese mismo draft.
- Entrega, devolución, conciliación y cierre deben seguir usando las mismas entidades existentes.
- No dupliques callables ni crees una segunda máquina de estados.

## Pruebas obligatorias

Antes de finalizar ejecuta:

```bash
pnpm test:run
pnpm typecheck
pnpm lint
pnpm build
pnpm test:functions
pnpm test:integration:labeling
```

Agrega pruebas para:

- captura manual y por cámara usando el mismo callback;
- acumulado de varias tarimas;
- notificación de caducidad más próxima;
- persistencia del draft y recarga;
- envío atómico con cambio a `IN_LABELING`;
- duplicados, tarima inexistente, estado inválido y reintento idempotente;
- catálogo vacío con tarima validada directamente por backend.

## Criterios de aceptación

No declares terminado si alguno de estos puntos falla:

- el escáner sigue diciendo “borrador local” sin persistencia;
- no existe el botón **Enviar lote a Etiquetado**;
- una tarima validada no puede agregarse por ausencia en `availablePallets`;
- el cambio de estado ocurre antes del envío definitivo;
- falta una prueba de rollback atómico;
- algún test, typecheck, lint o build falla.

## Reporte final obligatorio

Devuelve:

1. Archivos modificados.
2. Callables agregados o reutilizados.
3. Tests agregados y resultados exactos.
4. Casos manuales ejecutados en Chrome con `PASS`, `FAIL` o `BLOCKED`.
5. Bloqueadores restantes.
6. Confirmación explícita: **no commit, no push, no deploy**.

Trabaja por fases pequeñas. Después de cada fase reporta qué cambió y espera la siguiente instrucción; no avances a una fase posterior si la anterior no compila y no pasa sus pruebas.

## ⚠️ Hallazgos y Pendientes Críticos (Sesión Actual)

- **Persistencia real desde el modo batch del escáner**: `EscanearQR` en modo `Crear lote para etiquetado` solo conserva datos en memoria y muestra "Borrador conservado localmente". Debe persistir en Firebase usando `createBatch` y el modelo de `LabelingBatch`.

- **Botón Enviar lote a Etiquetado**: No existe. Debe implementarse en `EscanearQR.tsx` y `NuevaEtiquetado.tsx`, conectando con `createBatch` y el hook `useLabelingReconcile`.

- **Reutilización del mismo lote desde Nuevo Lote**: El catálogo de tarimas disponibles (`availablePallets`) aparece vacío en pruebas realesaunque Inventario tenía lotes. Debe resolverse validando la tarima directamente desde backend en lugar de depender de un catálogo local vacío.

- **Transición atómica a IN_LABELING**: La transición a `IN_LABELING` debe ocurrir únicamente al envío definitivo y de forma atómica. No deben existir transiciones parciales ni huérfanas.

- **Flujo posterior de entrega, devolución y conciliación**: El flujo completo no está cerrado. Faltan:
  - Flujo de entrega a empresa etiquetadora
  - Flujo de devoluciones y reclamaciones
  - Conciliación de inventario post-entrega

## 📋 Prohibiciones Obligatorias

1. **Prohibición de commit, push y deploy**: No se permite hacer commit, push o deploy sin autorización explícita del usuario con 'si'. Cualquier cambio en producción requiere aprobación directa.

2. **Prohibición de cambios destructivos**: No ejecutar `git reset`, `git clean`, checkouts masivos ni formateo global contra el árbol actual.

3. **Prohibición de asumir sin verificar**: Todo cambio debe verificarse contra el estado actual con `git status --short` y `git diff --stat` antes de aplicar.

## 📋 Fase de Trabajo y Reportes

El trabajo debe realizarse por fases incrementales:

```text
Fase 1: Lectura y diagnóstico (completed)
Fase 2: Corrección del guardado local en Escanear QR (en progreso)
Fase 3: Implementar botón Enviar lote a Etiquetado
Fase 4: Reutilización de lotes desde Nuevo Lote
Fase 5: Corrección catálogo de tarimas disponibles
Fase 6: Transición atómica a IN_LABELING
Fase 7: Flujo posterior entrega/devolución/conciliación
Fase 8: Tests automatizados y reporte final
```

## 📋 Instrucciones para el Próximo Agente

Al continuar este trabajo:

1. **Lectura obligatoria**: Siempre leer `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`, `docs/SDD_MODULO_ETIQUETADO.md`, `docs/MASTER_PROMPT_IMPLEMENTACION_ESCANER_ETIQUETADO.md` y los archivos de código listados en la sección "Lectura obligatoria antes de modificar".

2. **Verificar estado actual**: Ejecutar `git status --short` y `git diff --stat` antes de cualquier modificación.

3. **Trabajar por fases**: No tentar completar todo de una vez. Cada fase debe tener reporte antes de pasar a la siguiente.

4. **Reportes obligatorios**: Después de cada fase, reportar:
   - Qué archivos modificaste
   - Qué tests pasaron o fallaron
   - Si el deploy sigue operativo
   - Cualquier bloqueo encontrado

5. **Comunicación**: Si encuentras bloqueos que no puedes resolver, reportar con detalle en lugar de intentar bypasss. La prohibición de commit/push/deploy sin autorización explícita es absoluta.

6. **Preservar historial**: Nunca hacer `git reset`, `git clean` ni checkouts masivos que pierdan historial. Si es necesario deshacer un cambio, usar `git revert` o `git checkout` a commits anteriores con documentación.

7. **Trabajo incremental**: Cada fase funcional debe ser verificable por sí misma. No acumular cambios sin tests que los validen.

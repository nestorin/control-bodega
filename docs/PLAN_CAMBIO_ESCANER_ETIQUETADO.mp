# SDD — Integración del escáner principal con la creación de lotes de Etiquetado

**Estado:** Propuesta para implementación  
**Alcance:** Escáner QR principal, creación/edición de lotes de Etiquetado y transición de tarimas  
**Fuente de verdad:** estado de la tarima y datos persistidos por el backend  
**Regla de conversión:** no aplica al enviar mercancía del almacén a Etiquetado; sí aplica al retorno a almacén y a los embarques.

## 1. Resumen ejecutivo

La creación de lotes para Etiquetado se integrará con el escáner QR principal. La pantalla **Etiquetado → Nuevo lote** mostrará los datos administrativos del lote y reutilizará la misma mecánica de captura del escáner: cámara, captura manual de QR y acumulado tipo caja registradora.

El escaneo únicamente agrega tarimas al borrador. No cambia estados ni modifica inventario. El cambio de estado y la entrega formal ocurren al enviar definitivamente el lote a Etiquetado, mediante una operación de servidor atómica, idempotente y auditable.

## 2. Problema actual

- `NuevaEtiquetado` tiene un lector QR separado que solo busca en un catálogo local.
- El botón **Planificar** actualiza principalmente estado local y no garantiza persistencia en Firebase.
- El flujo operativo de identificación, entrega y creación de lote está fragmentado.
- La pantalla principal del escáner ya es el punto natural para identificar tarimas y consultar su historial.
- No existe una captura tipo caja registradora que acumule varias tarimas antes de crear el lote.

## 3. Objetivos

1. Centralizar la identificación de tarimas en el escáner principal.
2. Permitir crear un lote desde `Etiquetado → Nuevo lote` sin duplicar la lógica del escáner.
3. Capturar por cada tarima QR/ID, producto, lote, caducidad y cajas.
4. Acumular tarimas y cajas en un borrador editable.
5. Mostrar notificaciones de caducidad más próxima del mismo producto sin bloquear ninguna acción.
6. Aplicar cambios de estado y movimientos solo al envío definitivo.
7. Mantener compatibilidad con las entidades existentes: batches, lines, assignments, returns, output pallets y ledger.

## 4. No objetivos

- Implementar todavía transferencias entre almacenes.
- Aplicar la tabla de conversión al envío hacia Etiquetado.
- Eliminar el historial de recepción o modificar documentos históricos.
- Permitir que el cliente escriba directamente estados o movimientos en Firestore.

## 5. Modos del escáner principal

El selector es de modo único, no de selección múltiple simultánea:

1. **Consultar historial** — modo predeterminado. Solo lectura.
2. **Crear lote para etiquetado** — captura y acumulación de tarimas.
3. **Transferir mercancía entre almacenes** — visible como opción futura, sin funciones en esta entrega.

## 6. Flujo objetivo

### 6.1 Desde Etiquetado → Nuevo lote

1. Capturar empresa etiquetadora, responsable que entrega, responsable que recibe, fecha de recepción y fecha/hora estimada de entrega.
2. Activar cámara o escribir/pegar manualmente el QR.
3. Validar la tarima contra backend y mostrar producto, lote, caducidad, cajas y estado.
4. Agregar la tarima al acumulado.
5. Repetir el escaneo para todas las tarimas.
6. Revisar, editar o quitar registros del borrador.
7. Guardar el borrador.
8. Enviar definitivamente a Etiquetado.

### 6.2 Desde el escáner principal

1. Elegir **Crear lote para etiquetado**.
2. Escanear tarimas y llenar el mismo acumulado.
3. Guardar un borrador.
4. Abrir el lote en el módulo Etiquetado para completar datos administrativos y editar.
5. Enviar definitivamente.

Ambos caminos deben crear el mismo tipo de `labelingBatch` y usar el mismo componente, hook y contrato de backend.

## 7. Caja registradora de tarimas

El resumen debe mostrar:

- Número total de tarimas.
- Total de cajas.
- Desglose por producto.
- Lote y caducidad por línea.
- QR/ID de cada tarima.
- Cajas por tarima.
- Estado de validación de cada tarima.
- Fecha de recepción y entrega estimada del lote.

### Notificación FEFO

Al agregar una tarima, comparar su caducidad con las demás tarimas del mismo producto. Si existe una fecha más próxima, mostrar una notificación informativa con producto, lote, QR y fechas comparadas.

La notificación **nunca bloquea**:

- Escanear.
- Guardar borrador.
- Editar.
- Enviar definitivamente.

Una tarima caducada también debe notificarse, pero no se bloquea por esta regla salvo que se defina una política independiente.

## 8. Estados y mutaciones

### Durante la captura

- No cambiar el estado de la tarima.
- No descontar inventario.
- No crear una asignación definitiva.
- Persistir solo el borrador y sus líneas, si el usuario decide guardarlo.

### Al enviar definitivamente

El backend debe ejecutar una operación atómica que:

1. Revalide QR, almacén, producto, lote, caducidad, cantidad y estado.
2. Verifique que la tarima no esté asignada a otro lote activo.
3. Cree o actualice el `labelingBatch`.
4. Cree las líneas y asignaciones de entrega.
5. Registre eventos en `organizations/{orgId}/labelingBatches/{batchId}/ledger` (alias de diseño: `labelingLedger`).
6. Cambie las tarimas elegibles a `IN_LABELING` según la transición válida.
7. Guarde actor, hora de servidor, versión, correlación e idempotencia.

## 9. Cantidades y tarimas parciales

El envío a Etiquetado conserva la cantidad física real capturada; la tabla de conversión no se aplica en este punto.

Si se pretende transferir solo una parte de las cajas de una tarima, no se debe cambiar la tarima completa a `IN_LABELING`. Debe ocurrir una de estas alternativas:

- Transferir la tarima completa, o
- Crear una tarima residual con nuevo ID, cantidad restante y trazabilidad hacia la tarima original.

La misma tarima física no puede quedar simultáneamente disponible en almacén y en Etiquetado.

## 10. Contratos de backend

Las mutaciones deben usar Callable/API de servidor con UUID de idempotencia y control optimista de versión.

### Operaciones requeridas

- `createLabelingBatchDraft`
- `addLabelingBatchPallet`
- `updateLabelingBatchDraft`
- `submitLabelingBatchToLabeling`
- `scanSourcePallet`
- `getLabelingBatchDashboard`

`submitLabelingBatchToLabeling` debe ser la única operación que realice la entrega formal y las transiciones de estado.

### Reglas de reintento

- Mismo `operationId` y mismo payload: devolver el resultado original.
- Mismo `operationId` y payload distinto: devolver conflicto.
- Error de versión o saldo: recargar estado y pedir revisión al usuario.
- No repetir automáticamente una mutación ambigua.

## 11. Cambios de interfaz

### `NuevaEtiquetado`

- Mantener campos administrativos.
- Eliminar el lector QR exclusivo actual.
- Integrar el componente compartido de captura/acumulado.
- Mostrar borrador y desglose de tarimas.
- Separar botones **Guardar borrador** y **Enviar definitivamente**.

### `EscanearQR`

- Agregar selector de modo.
- Reutilizar el componente de acumulado en modo creación de lote.
- Mantener consulta de historial como modo predeterminado.
- Mostrar transferencia entre almacenes como opción sin implementación.

### `EntregarEtiquetado`

- Mantenerlo como compatibilidad operativa para lotes ya creados.
- No duplicar la captura de creación de lote.
- Validar la asignación contra el backend, no contra un catálogo local solamente.

## 12. Persistencia y modelo

El diseño reutiliza el modelo documentado en `docs/SDD_MODULO_ETIQUETADO.md`:

- `labelingBatches`
- `labelingBatches/{batchId}/lines`
- `labelingAssignments`
- `labelingReturns`
- `labelingOutputPallets`
- `labelingDiscrepancies`
- `labelingBatches/{batchId}/ledger` (alias de diseño: `labelingLedger`)
- `labelingIdempotency`

Los documentos de recepción no se sobrescriben.

## 13. Plan de implementación por fases

### Fase 1 — Contrato y componente compartido

- Definir tipos de captura, resumen y notificaciones.
- Extraer componente reutilizable de cámara, input manual y acumulado.
- Agregar pruebas unitarias de duplicados, totales y alerta FEFO.

### Fase 2 — Nuevo lote

- Integrar datos administrativos y capturador.
- Persistir borradores mediante callable real.
- Eliminar dependencia del reducer local como fuente de verdad.

### Fase 3 — Escáner principal

- Incorporar selector de modo.
- Conectar modo creación al componente compartido.
- Dejar transferencia entre almacenes visible pero deshabilitada/no operativa.

### Fase 4 — Envío definitivo

- Implementar revalidación, idempotencia y transacción.
- Crear asignaciones y ledger.
- Aplicar transición a `IN_LABELING`.
- Probar concurrencia y reintentos.

### Fase 5 — Integración de ciclo completo

- Entrega.
- Recepción de retorno.
- Faltantes y daños.
- Tarimas residuales/salida.
- Conciliación y cierre.

## 14. Pruebas de aceptación

1. Crear lote desde `Nuevo lote` con QR manual.
2. Crear lote desde el escáner principal.
3. Agregar varias tarimas del mismo producto.
4. Mostrar alerta FEFO sin bloquear.
5. Detectar QR duplicado sin duplicar cajas.
6. Guardar y recargar un borrador sin perder datos.
7. Editar el borrador y enviarlo definitivamente.
8. Verificar que las tarimas pasan a `IN_LABELING` solo al envío definitivo.
9. Confirmar que la recepción original no cambia.
10. Reintentar el envío con el mismo operationId y recibir la misma respuesta.
11. Probar dos operadores sobre la misma tarima y permitir solo una asignación.
12. Verificar que el retorno y los embarques continúan aplicando sus propias reglas de conversión.

## 15. Criterios de terminado

- No existe lector QR duplicado con lógica distinta.
- El flujo puede iniciarse desde Escáner o desde Etiquetado.
- Ambos caminos generan el mismo modelo de lote.
- La captura manual funciona sin cámara.
- Las notificaciones FEFO son informativas y no bloquean.
- Ninguna mutación crítica depende únicamente del estado local.
- Todas las transiciones y cantidades quedan auditadas.
- Las pruebas de integración y concurrencia pasan contra el emulador de Firestore.


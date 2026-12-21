# Master Prompt — Implementación del flujo de creación de lotes desde el escáner QR

## Rol

Actúa como ingeniero principal del repositorio `control-bodega`. Implementa este cambio con enfoque incremental, sin romper Recepciones, Inventario, Embarques ni el flujo posterior de Etiquetado.

## Contexto obligatorio

Antes de modificar código, lee completamente:

1. `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`
2. `docs/SDD_MODULO_ETIQUETADO.md`
3. `src/screens/EscanearQR.tsx`
4. `src/screens/NuevaEtiquetado.tsx`
5. `src/screens/EntregarEtiquetado.tsx`
6. `src/screens/RecibirEtiquetado.tsx`
7. `src/context/LabelingCatalogContext.tsx`
8. `src/context/LabelingBatchContext.tsx`
9. `src/hooks/useLabelingBatch.ts`
10. `src/hooks/useLabelingBatchCallables.ts`
11. `functions/labeling.py`
12. `functions/pallet_lifecycle.py`

Después, inspecciona las rutas, reglas Firestore, índices y pruebas existentes relacionadas con esos módulos. No asumas que el estado local equivale a persistencia en Firebase.

## Objetivo

Implementar un flujo unificado para crear lotes de mercancía destinada a Etiquetado:

```text
Escáner/Nuevo lote
→ capturar tarimas por QR o código manual
→ acumular cajas, productos, lotes y caducidades
→ guardar borrador
→ editar datos administrativos
→ enviar definitivamente a Etiquetado
→ registrar asignaciones y cambiar estados
```

La cámara y el campo manual deben usar la misma lógica compartida. No crees dos implementaciones distintas.

## Modos del escáner principal

Implementa un selector de modo único, con **Consultar historial** como valor predeterminado:

1. `Consultar historial`
   - Mantener el comportamiento actual de consulta e historial.
   - No mutar inventario.

2. `Crear lote para etiquetado`
   - Activar cámara o permitir escribir/pegar QR.
   - Validar la tarima contra backend.
   - Agregarla al acumulado del lote.
   - Permitir múltiples tarimas.

3. `Transferir mercancía entre almacenes`
   - Mostrar la opción.
   - Dejarla explícitamente sin funcionalidad en esta entrega.
   - No invocar ninguna mutación ni cambiar estados.

## Nuevo lote de Etiquetado

`/etiquetado/nuevo` debe mostrar:

### Datos administrativos

- Empresa etiquetadora.
- Responsable que entrega.
- Responsable que recibe.
- Fecha de recepción.
- Fecha y hora estimada de entrega.

### Captura de mercancía

Debajo de los datos administrativos, reutiliza el componente compartido de captura:

- Botón de cámara.
- Input manual de QR.
- Botón para validar/agregar.
- Tabla acumulada tipo caja registradora.

La tabla debe mostrar por tarima:

- QR/ID.
- ID interno.
- Producto.
- Lote.
- Caducidad.
- Cajas capturadas.
- Estado de validación.
- Acción para quitar del borrador.

El resumen debe mostrar número de tarimas y total de cajas.

## Notificación de caducidad

Al agregar una tarima, compara su caducidad con las tarimas del mismo producto ya capturadas.

Si existe una caducidad más próxima, muestra una notificación con:

- Producto.
- QR/ID de la tarima.
- Lote.
- Fecha de caducidad.
- Tarima(s) comparada(s).

Esta notificación es **solo informativa**. Nunca debe bloquear:

- Escaneo.
- Captura manual.
- Guardado de borrador.
- Edición.
- Envío definitivo.

No conviertas la alerta FEFO en validación restrictiva.

## Persistencia y estados

### Durante el escaneo y borrador

- No cambiar el estado de la tarima.
- No descontar inventario.
- No crear una entrega definitiva.
- Persistir el borrador mediante callable/API real si el usuario lo guarda.

### Envío definitivo

El envío definitivo debe ser una operación de servidor atómica que:

1. Revalide QR, almacén, producto, lote, caducidad, cantidad y estado.
2. Rechace tarimas inexistentes, duplicadas, ambiguas o ya asignadas.
3. Verifique que el lote siga en estado editable.
4. Cree/actualice `labelingBatches` y sus líneas.
5. Cree `labelingAssignments` con `sourcePalletId`, `sourceQr`, `sourceBoxes` y `confirmedBoxes`.
6. Registre el evento en `organizations/{orgId}/labelingBatches/{batchId}/ledger`.
7. Cambie las tarimas elegibles a `IN_LABELING` usando la transición existente.
8. Guarde actor, timestamp del servidor, versión, correlación e idempotencia.

El cliente no puede escribir directamente estados, ledger, proyecciones ni idempotencia.

### Ledger canónico

El ledger de etiquetado es la subcolección **`organizations/{orgId}/labelingBatches/{batchId}/ledger`**.

- Es la **única** fuente de eventos de asignación, retorno, baja, conciliación y cierre.
- Cada evento se escribe en la misma transacción que muta `labelingBatches`, por lo que nunca puede quedar desfasado respecto al lote.
- Está declarada en `firestore.rules` como `match /labelingBatches/{batchId} / ledger/{eventId}`: lectura por bodega, escritura denegada al cliente y reservada a los callables del servidor.

**Compatibilidad con el nombre `labelingLedger`.** La documentación de diseño anterior (SDD, plan de fases, plan de cambio) nombraba este mismo ledger como `labelingLedger`, una colección de primer nivel. Ese nombre es **histórico, no una segunda fuente de verdad**:

- No existe `labelingLedger` en el código ni en `firestore.rules`; no hay que migrar ni renombrar nada, porque nunca hubo dos colecciones.
- `labelingLedger` y `labelingBatches/{batchId}/ledger` designan el mismo concepto: el primero es el alias de diseño, el segundo es la ruta real.
- Toda restricción escrita para `labelingLedger` (escritura solo del servidor, inmutabilidad, denegación al cliente) aplica literalmente a la subcolección `ledger`.

## Reglas de negocio inmutables

1. La recepción original nunca se sobrescribe.
2. El QR identifica una tarima única.
3. No se puede asignar la misma tarima a dos lotes activos.
4. Producto, lote y caducidad forman un `trackingKey` indivisible.
5. El envío almacén → Etiquetado no usa la tabla de conversión.
6. La conversión sigue aplicando al retorno a almacén y a Embarques.
7. Si se transfiere una cantidad parcial de una tarima, no cambies la tarima completa a `IN_LABELING`. Implementa split/residual con nuevo ID o exige transferencia completa.
8. Las alertas FEFO nunca bloquean.
9. Las mutaciones deben ser idempotentes y controlar concurrencia.

## Integración con el módulo existente

- Eliminar la lógica QR duplicada de `NuevaEtiquetado`.
- Extraer la mecánica de cámara, input manual, validación y acumulado a un componente/hook reutilizable.
- Mantener `EntregarEtiquetado` y `RecibirEtiquetado` compatibles con lotes ya existentes.
- Sustituir cualquier mock de `useLabelingBatch.ts` que intercepte el flujo real.
- Conectar el flujo a `useLabelingBatchCallables.ts` y callables reales.
- Eliminar el `warehouseId` hardcodeado; usar el almacén activo validado por contexto/autorización.
- No modificar la semántica ni los guardas de Embarques.
- No modificar el flujo de Recepciones salvo los adaptadores estrictamente necesarios para leer tarimas.

## Idempotencia y concurrencia

- Generar UUID por intención de operación.
- Persistir la clave durante reintentos del mismo intento.
- Misma clave + mismo payload: devolver respuesta original.
- Misma clave + payload diferente: conflicto explícito.
- Revalidar saldos y estados en transacción.
- No reintentar automáticamente mutaciones ambiguas.
- Probar dos operadores intentando agregar/enviar la misma tarima.

## Orden de implementación

## Regla de ejecución modular y checkpoints

Implementa en módulos pequeños y detenibles. No intentes resolver todo el alcance en una sola modificación.

Después de cada módulo:

1. Ejecuta las pruebas específicas del módulo.
2. Revisa `git diff` y `git status`.
3. Reporta archivos modificados, comportamiento implementado, pruebas y riesgos.
4. Espera revisión/autorización antes de iniciar el siguiente módulo cuando exista una decisión de diseño o un cambio de contrato.

Orden obligatorio de módulos:

### Módulo A — Contratos y tipos

- Definir tipos de captura, resumen, borrador y notificación FEFO.
- No cambiar pantallas ni estados todavía.
- Agregar pruebas de tipos/lógica pura.

### Módulo B — Componente compartido de captura

- Extraer cámara, input manual, validación visual y tabla acumulada.
- Mantenerlo sin mutaciones de inventario.
- Probar una tarima, múltiples tarimas, duplicados y eliminación.

### Módulo C — Nuevo lote

- Integrar datos administrativos y el componente compartido.
- Persistir únicamente borrador.
- No cambiar estados de tarimas.
- Verificar la pantalla antes de tocar el escáner principal.

### Módulo D — Modo del escáner principal

- Agregar el selector de modo.
- Mantener intacto el modo historial.
- Mostrar transferencia entre almacenes sin funcionalidad.
- Reutilizar exactamente el componente del Módulo B.

**Estado del modo `transfer`: funcionalidad futura, fuera de alcance.**

- El modo existe en el selector y muestra un aviso `role="status"` con el texto "estará disponible próximamente. Esta opción no realiza cambios en esta entrega."
- **No está implementado**: no llama a ningún callable, no escribe en Firestore y no cambia estado de tarimas.
- **No es un bloqueador**: su ausencia no impide cerrar los Módulos A–F ni el ciclo recepción → captura → borrador → envío.
- **No debe tratarse como implementado** en ninguna verificación ni checklist: cualquier prueba que pretenda ejercitar transferencias reales está fuera de este contrato.
- Implementarlo (reglas de negocio, transiciones, split/residual) es trabajo futuro con su propio contrato; aquí solo queda documentado.

### Módulo E — Envío definitivo

- Implementar/reutilizar callable atómico.
- Revalidar, crear asignaciones, ledger y transiciones.
- Probar idempotencia y concurrencia antes de conectar la UI final.

### Módulo F — Integración y regresión

- Ejecutar el ciclo completo.
- Ejecutar suites de Recepciones, Etiquetado, Embarques, reglas y frontend.
- Corregir únicamente problemas causados por este alcance.

No avances al módulo siguiente si el módulo actual tiene pruebas fallando, cambios no explicados o desviación del contrato. Si encuentras una ambigüedad, detente, documenta la interpretación y solicita revisión; no inventes una regla de negocio.

### Fase 1 — Contratos y componente compartido

- Definir tipos para tarima capturada, resumen, notificación FEFO y borrador.
- Extraer cámara + input manual + acumulado.
- Agregar pruebas unitarias de totales, duplicados y alertas.

### Fase 2 — Nuevo lote

- Integrar datos administrativos.
- Integrar el capturador compartido.
- Persistir borrador con callable real.
- Permitir editar y quitar tarimas.

### Fase 3 — Escáner principal

- Agregar selector de modo.
- Reutilizar el capturador en modo creación de lote.
- Mantener historial como modo predeterminado.
- Dejar transferencia entre almacenes sin funcionalidad (ver "Estado del modo `transfer`" en el Módulo D).

### Fase 4 — Envío definitivo

- Implementar callable atómico.
- Revalidar y cambiar estados.
- Crear asignaciones y ledger.
- Cubrir idempotencia, conflictos y reservas.

### Fase 5 — Verificación de ciclo

- Recepción → captura → borrador → envío a Etiquetado.
- Retorno con cantidad completa.
- Retorno con faltante.
- Retorno con daño.
- Creación de tarima residual.
- Conciliación y cierre.

## Pruebas obligatorias

### Frontend

- Selector de modo.
- Cámara e input manual.
- Una y múltiples tarimas.
- Duplicado de QR.
- Edición y eliminación del borrador.
- Alerta FEFO no bloqueante.
- Recarga del borrador.
- Validación de campos administrativos.

### Backend

- QR inexistente, ambiguo o duplicado.
- Tarima en estado no elegible.
- Revalidación de producto/lote/caducidad.
- Idempotencia.
- Concurrencia sobre una misma tarima.
- Transacción completa de envío definitivo.
- Conservación de cantidades.

### Integración

- Crear desde Escáner.
- Crear desde Nuevo lote.
- Ambos caminos producen el mismo modelo.
- Estados antes y después del envío.
- Recepción original intacta.
- Continuidad con Entregar, Recibir, Conciliar y Cerrar.

## Lo que NO debes hacer

- No borres ni reescribas documentos históricos de recepción.
- No agregues una segunda lógica de QR específica para una pantalla.
- No uses el reducer local como fuente de verdad de una mutación crítica.
- No dejes valores hardcodeados de almacén.
- No apliques conversión al entregar mercancía a Etiquetado.
- No conviertas alertas FEFO en bloqueos.
- No permitas transferencia entre almacenes todavía.
- No cambies reglas de Embarques para resolver este alcance.
- No hagas `git reset`, `git clean` ni elimines cambios ajenos.
- No hagas commit, push ni deploy hasta entregar el reporte de cambios y recibir autorización explícita.

## Criterios de aceptación

El trabajo se considera terminado solo si:

1. El usuario puede iniciar desde Escáner o desde Nuevo lote.
2. Ambos caminos usan el mismo capturador y contrato.
3. Existe captura manual sin cámara.
4. Se acumulan tarimas, cajas, lotes y caducidades correctamente.
5. Las alertas FEFO informan y nunca bloquean.
6. El borrador sobrevive a una recarga.
7. El envío definitivo persiste, revalida y cambia estados de forma atómica.
8. No se duplica ni pierde inventario.
9. Recepciones, Inventario y Embarques conservan su comportamiento.
10. Las pruebas unitarias, de integración, reglas y concurrencia pasan.

## Entrega requerida del agente

Al terminar, reporta:

- Archivos modificados.
- Callables nuevos o modificados.
- Migraciones o índices requeridos.
- Pruebas ejecutadas y resultados exactos.
- Riesgos restantes.
- Qué queda pendiente.

No declares el cambio terminado si solo pasa el frontend o si solo se actualiza el estado local.

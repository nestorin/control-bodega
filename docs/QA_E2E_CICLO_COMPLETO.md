# QA E2E — Ciclo completo de recepción, etiquetado, inventario y embarque

## Objetivo

Validar el flujo operativo completo usando **los mismos datos y las mismas tarimas** de principio a fin:

```text
Orden de compra
→ Recepción de proveedor en almacén
→ Inventario disponible
→ Transferencia a Etiquetado
→ Trabajo normal / faltante / merma / devolución / nota de crédito
→ Tarimas resultantes
→ Embarque desde mercancía etiquetada
→ Inventario final y trazabilidad
```

La corrida debe ejecutarse con datos de prueba identificables por un prefijo único, por ejemplo `QA-E2E-<fecha-hora>`. No usar cantidades fijas de la tabla de conversión: la tabla configurada en el sistema es la única fuente de verdad para retornos y embarques.

## Reglas de la corrida

1. No borrar datos de producción. Usar una organización/almacén de QA o un prefijo único.
2. No cambiar estados directamente desde Firestore. Toda mutación debe pasar por la UI o callable correspondiente.
3. El traslado **almacén → Etiquetado** conserva las cajas físicas capturadas; no aplica la tabla de conversión.
4. La salida **Etiquetado → almacén** y la creación/confirmación de embarques sí aplican la tabla de conversión.
5. Una tarima fuente no puede quedar disponible simultáneamente en dos procesos.
6. Cada prueba debe guardar evidencia: ID de recepción, lote de Etiquetado, QR/ID de tarimas, embarque, movimientos de inventario y errores esperados.
7. Los casos negativos deben verificar también que no se creó ningún movimiento parcial.

## Datos base y trazabilidad

Crear una sola recepción de proveedor para el producto de prueba, con:

- organización y almacén QA;
- orden de compra y folio únicos;
- producto, lote y caducidad reales del catálogo;
- varias tarimas con cantidades físicas distintas, incluyendo una tarima parcial;
- responsable de recepción y proveedor.

Registrar antes de continuar:

| Dato              | Valor                             |
| ----------------- | --------------------------------- |
| `qaRunId`         | identificador único de la corrida |
| `purchaseOrderId` | orden de compra creada            |
| `receptionId`     | recepción confirmada              |
| `palletIds` / QR  | todas las tarimas recibidas       |
| cajas recibidas   | total por tarima y total general  |
| lote/caducidad    | por línea de producto             |

## Fase 0 — Preflight

| ID     | Acción                                                                        | Resultado esperado                                             |
| ------ | ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| QA-000 | Confirmar usuario, roles y almacén QA                                         | Acceso autorizado al flujo completo                            |
| QA-001 | Confirmar tabla de conversión vigente                                         | Se obtiene la regla real por producto; no se inventan factores |
| QA-002 | Confirmar que no existen QRs del `qaRunId`                                    | No hay colisiones con pruebas previas                          |
| QA-003 | Registrar versión de frontend, functions, Firebase CLI y emuladores si aplica | Evidencia reproducible                                         |
| QA-004 | Tomar snapshot inicial de inventario y movimientos                            | Punto de comparación                                           |

## Fase 1 — Recepción del proveedor

| ID     | Acción                                                                    | Resultado esperado                                                    |
| ------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| QA-100 | Crear/seleccionar orden de compra                                         | La OC queda identificada y editable según permisos                    |
| QA-101 | Recibir la cantidad completa de una línea                                 | Se crea recepción y tarimas con IDs únicos                            |
| QA-102 | Recibir varias tarimas del mismo producto con lotes/caducidades distintas | Cada tarima conserva su identidad y `trackingKey`                     |
| QA-103 | Recibir una tarima con menos cajas que la orden                           | Se registra la discrepancia; no se inventan cajas                     |
| QA-104 | Registrar mercancía dañada no retornable al proveedor                     | Queda daño/merma trazable y no se suma como disponible                |
| QA-105 | Confirmar recepción                                                       | Se generan movimientos `RECEIPT IN` por la cantidad física aceptada   |
| QA-106 | Revisar Inventario                                                        | El disponible coincide con cajas aceptadas, lote, caducidad y almacén |
| QA-107 | Intentar duplicar QR de tarima                                            | El sistema rechaza el duplicado sin crear otra tarima                 |

**Gate A:** no continuar si la recepción y el inventario no cuadran por tarima y por lote.

## Fase 2 — Crear lote para Etiquetado desde el escáner

Usar las tarimas reales de la Fase 1; no crear QRs sustitutos.

| ID     | Acción                                                        | Resultado esperado                                                                     |
| ------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| QA-200 | Elegir modo `Crear lote para etiquetado`                      | El escáner cambia de modo sin mutar inventario                                         |
| QA-201 | Escanear una tarima recibida                                  | Se valida QR, almacén, estado, producto, lote, caducidad y cajas                       |
| QA-202 | Capturar otra tarima manualmente con el mismo callback        | Resultado equivalente al escaneo por cámara                                            |
| QA-203 | Capturar varias tarimas                                       | La caja registradora muestra tarimas, cajas, producto, lote, caducidad y QR            |
| QA-204 | Capturar tarimas del mismo producto con caducidades distintas | Aparece notificación no bloqueante de la caducidad más próxima                         |
| QA-205 | Capturar QR inexistente, duplicado o de otro almacén          | Error claro; no se agrega al borrador                                                  |
| QA-206 | Guardar borrador                                              | Se persiste `batchId`, versión e identidad de cada tarima; recargar conserva los datos |
| QA-207 | Editar y volver a guardar el borrador                         | Se actualiza el mismo lote, no se crea uno duplicado                                   |
| QA-208 | Verificar estado antes de enviar                              | Las tarimas siguen `RECEIVED`/`STORED`; todavía no están `IN_LABELING`                 |

## Fase 3 — Enviar lote a Etiquetado

| ID     | Acción                                                  | Resultado esperado                                            |
| ------ | ------------------------------------------------------- | ------------------------------------------------------------- |
| QA-300 | Completar empresa y responsables                        | Validación administrativa correcta                            |
| QA-301 | Pulsar `Enviar lote a Etiquetado`                       | Una operación server-side atómica procesa todo el lote        |
| QA-302 | Revisar tarimas fuente                                  | Todas cambian a `IN_LABELING` una sola vez                    |
| QA-303 | Revisar asignaciones y ledger                           | Cada tarima tiene assignment, actor, operación y trazabilidad |
| QA-304 | Reintentar con el mismo `operationId`                   | Devuelve el resultado idempotente; no duplica movimientos     |
| QA-305 | Enviar una tarima que no estaba en el draft             | Rechazo completo; ninguna tarima cambia de estado             |
| QA-306 | Forzar una tarima inválida en un lote de varias tarimas | Rollback completo: cero cambios parciales                     |

**Gate B:** el dashboard debe mostrar el mismo lote persistido y las mismas tarimas enviadas.

## Fase 4 — Trabajo normal y retorno completo

Usar las tarimas entregadas en la Fase 3.

| ID     | Acción                                           | Resultado esperado                                                                                 |
| ------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| QA-400 | Registrar entrega física a etiquetadora          | Assignment y cajas entregadas coinciden con la captura                                             |
| QA-401 | Registrar retorno con todas las cajas trabajadas | Se crean tarimas resultantes con nuevos IDs y trazabilidad al lote                                 |
| QA-402 | Verificar cantidad de salida                     | La conversión oficial se aplica solo al retorno                                                    |
| QA-403 | Revisar inventario                               | Las tarimas fuente quedan consumidas/cerradas y las resultantes quedan disponibles según su estado |
| QA-404 | Revisar historial                                | Se observa origen, proceso, responsables, cajas y fechas                                           |

## Fase 5 — Trabajo con faltante, merma y nota de crédito

Crear un segundo lote usando tarimas reales restantes de la misma recepción o una recepción QA adicional. No reutilizar una tarima ya cerrada.

### 5.1 Faltante atribuible al proveedor

| ID     | Acción                                                          | Resultado esperado                                                        |
| ------ | --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| QA-500 | Entregar tarima con cajas conocidas                             | Se guarda cantidad entregada                                              |
| QA-501 | Registrar retorno con menos cajas y razón elegible de proveedor | Se crea discrepancy con evidencia y cajas faltantes                       |
| QA-502 | Aprobar discrepancy                                             | Queda `approved` con `approvedBoxes` y aprobador                          |
| QA-503 | Cerrar lote con discrepancia de proveedor                       | Se genera una sola credit note `pending`, vinculada a batch y discrepancy |
| QA-504 | Reintentar cierre                                               | No se duplica la credit note                                              |

### 5.2 Merma durante Etiquetado

| ID     | Acción                                                     | Resultado esperado                                                 |
| ------ | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| QA-510 | Registrar cajas dañadas durante el proceso                 | Se crea claim/merma de Etiquetado con evidencia                    |
| QA-511 | Intentar generar credit note por `damaged_during_labeling` | No se genera nota de crédito de proveedor                          |
| QA-512 | Conciliar merma aprobada                                   | El ledger refleja la merma y el inventario no la vuelve disponible |
| QA-513 | Cerrar lote con claims pendientes                          | El sistema bloquea el cierre o exige resolución, según contrato    |

### 5.3 Casos negativos de nota de crédito

| ID     | Acción                           | Resultado esperado           |
| ------ | -------------------------------- | ---------------------------- |
| QA-520 | Razón no elegible                | No se genera nota            |
| QA-521 | Discrepancy pendiente            | No se genera nota            |
| QA-522 | Discrepancy inexistente          | Error manejado sin escritura |
| QA-523 | Reintento con la misma operación | Resultado idempotente        |

## Fase 6 — Crear embarque usando mercancía etiquetada

El embarque debe consumir **las tarimas resultantes de la Fase 4**, no las tarimas fuente ni producto sin etiquetar.

| ID     | Acción                                           | Resultado esperado                                                                     |
| ------ | ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| QA-600 | Abrir Nuevo embarque para el mismo producto/lote | El inventario elegible muestra solo tarimas etiquetadas disponibles                    |
| QA-601 | Intentar seleccionar tarima fuente `IN_LABELING` | Rechazo: no es mercancía etiquetada disponible                                         |
| QA-602 | Programar embarque con tarimas resultantes       | Las asignaciones conservan QR, lote, caducidad y origen de Etiquetado                  |
| QA-603 | Solicitar cajas según tabla de conversión        | El cálculo usa exclusivamente la tabla configurada                                     |
| QA-604 | Solicitar más cajas que las disponibles          | Rechazo sin reservas ni movimientos `OUT`                                              |
| QA-605 | Aprobar plan                                     | Se crean reservas y locks; la operación es idempotente                                 |
| QA-606 | Confirmar embarque                               | Se generan movimientos `SHIPMENT OUT` por las cajas exactas                            |
| QA-607 | Confirmar dos veces o desde dos operadores       | Solo una confirmación efectiva; la otra recibe resultado idempotente/conflicto         |
| QA-608 | Cancelar embarque antes de confirmar             | Reservas liberadas y sin `SHIPMENT OUT`                                                |
| QA-609 | Revisar inventario final                         | Disponible = entrada aceptada − merma − cajas retornadas/consumidas − cajas embarcadas |

## Fase 7 — Embarque fraccionado y tarima residual

| ID     | Acción                                                  | Resultado esperado                                                    |
| ------ | ------------------------------------------------------- | --------------------------------------------------------------------- |
| QA-700 | Seleccionar una tarima etiquetada con cajas suficientes | El sistema solicita cajas a extraer                                   |
| QA-701 | Extraer una cantidad parcial válida                     | Se crea tarima residual con nuevo ID y referencia al proceso          |
| QA-702 | Revisar datos de la residual                            | Producto, lote, caducidad, origen, cantidad y proceso están completos |
| QA-703 | Intentar extraer cero, negativo o más de lo disponible  | Rechazo sin mutación                                                  |
| QA-704 | Confirmar embarque con residual                         | Se embarca solo la cantidad solicitada y la residual conserva saldo   |

## Fase 8 — Inventario y auditoría final

| ID     | Verificación                      | Resultado esperado                                                        |
| ------ | --------------------------------- | ------------------------------------------------------------------------- |
| QA-800 | Comparar recepción vs movimientos | Cada caja aceptada tiene un destino o saldo explícito                     |
| QA-801 | Buscar por QR fuente              | Historial completo hasta `IN_LABELING`, retorno, merma o consumo          |
| QA-802 | Buscar tarimas resultantes        | Cada una enlaza con su batch de Etiquetado y fuente                       |
| QA-803 | Revisar lotes/caducidades         | No se mezclan tracking keys sin trazabilidad                              |
| QA-804 | Revisar credit notes              | Solo razones elegibles y discrepancies aprobadas                          |
| QA-805 | Revisar claims/mermas             | No aparecen como inventario disponible                                    |
| QA-806 | Revisar reservas                  | No quedan reservas activas de embarques cancelados                        |
| QA-807 | Revisar permisos                  | El cliente no puede mutar estados, ledger, reservas ni notas directamente |

## Gates de aprobación

La corrida es **PASS** solo si:

- la recepción real alimenta el inventario usado por Etiquetado;
- Etiquetado usa esas mismas tarimas y conserva su identidad;
- el envío a Etiquetado es atómico e idempotente;
- el retorno genera nuevas tarimas trazables;
- la merma descuenta inventario y no genera crédito de proveedor indebidamente;
- la nota de crédito solo aparece para discrepancia de proveedor aprobada;
- el embarque consume únicamente mercancía etiquetada;
- la tabla de conversión se aplica en retorno/embarque y nunca se inventan constantes;
- no quedan reservas huérfanas ni movimientos duplicados;
- todos los casos negativos fallan sin efectos parciales;
- cada resultado tiene evidencia reproducible.

## Formato de ejecución

Para cada caso registrar:

```text
ID QA:
Fecha/hora:
qaRunId:
Usuario/rol:
Pantalla o callable:
Datos usados (recepción, batch, QR, embarque):
Resultado: PASS | FAIL | BLOCKED
Evidencia (IDs, movimientos, screenshots/logs):
Error observado:
Corrección aplicada:
Repetición posterior:
```

## Cierre y limpieza

No borrar datos automáticamente. Al terminar:

1. Exportar la evidencia de la corrida.
2. Marcar los documentos QA con `qaRunId`.
3. Confirmar que no quedan reservas o claims abiertos accidentalmente.
4. Reportar cualquier documento que requiera limpieza manual autorizada.

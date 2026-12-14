# Transformación de tarimas y trazabilidad del módulo de Etiquetado

## Propósito

Este documento convierte las reglas funcionales sobre recepción, lector QR, Etiquetado y Embarques en un contrato implementable.

La decisión central es:

> La disponibilidad operativa para Etiquetado depende de tarimas escaneadas y cambiadas al estado `IN_LABELING`; no depende únicamente de atributos del producto como `lotControlled` o `expiryControlled`.

---

## 1. Resumen ejecutivo

El lector QR ya identifica tarimas autorizadas y permite cambiar su ciclo de vida a `IN_LABELING`. Sin embargo, el catálogo actual de Etiquetado consulta productos por flags del documento de producto. Eso desconecta la pantalla de Etiquetado de la mercancía realmente entregada al proceso.

El modelo correcto trata el etiquetado como una **transformación de inventario con trazabilidad**:

1. La recepción registra tarimas, cajas, producto, lote y caducidad.
2. El lector QR selecciona tarimas autorizadas y las transfiere a `IN_LABELING`.
3. Un lote de Etiquetado recibe tarimas fuente concretas y registra las cajas entregadas.
4. El área de Etiquetado devuelve tarimas resultantes, que pueden tener una cantidad distinta de cajas.
5. Cada tarima resultante recibe un nuevo ID y conserva la relación con sus tarimas fuente.
6. Las diferencias se registran como sobrante residual, merma o discrepancia; nunca se corrigen silenciosamente.
7. Un embarque puede consumir una cantidad parcial de cajas de una tarima sin borrar su historial.

---

## 2. Situación actual verificada

### 2.1 Comportamiento que ya existe

El lector (`src/screens/EscanearQR.tsx`) actualmente:

- busca el QR dentro de los almacenes autorizados;
- rechaza coincidencias ambiguas;
- valida almacén, tarima dañada y asociación previa a embarques;
- permite pasar una tarima recibida/almacenada a `IN_LABELING`;
- utiliza `transition_pallet_lifecycle` para confirmar la transición;
- reconoce una tarima `IN_LABELING` y puede continuarla a `LABELED`.

La entidad de tarima ya contiene información como `productId`, `qrIdentifier`, `warehouseId`, cantidad, lote y caducidad.

### 2.2 Desalineación actual

`src/context/LabelingCatalogContext.tsx` consulta productos con:

```
lotControlled == true
expiryControlled == true
```

La consulta no verifica si existe una tarima autorizada en `IN_LABELING`. Por lo tanto, un producto puede existir, tener una tarima escaneada y aun así no aparecer en Etiquetado.

Además, `src/screens/Configuracion.tsx` crea productos nuevos con ambos flags en `false`. Esos flags pueden servir como metadatos o validaciones, pero no deben ser el criterio de disponibilidad operativa.

### 2.3 Funcionalidad que aún no está resuelta

No está modelado de forma completa:

- el lote de Etiquetado con sus tarimas fuente;
- las cajas entregadas por tarima fuente;
- la transformación de tarimas de entrada en tarimas de salida;
- los nuevos IDs de las tarimas resultantes;
- la relación entre tarimas fuente y resultantes;
- las cajas residuales;
- las discrepancias y mermas;
- el descuento parcial de cajas durante la programación de un embarque.

---

## 3. Regla de negocio de disponibilidad

Una mercancía está disponible para iniciar o continuar Etiquetado cuando existe una tarima que cumple simultáneamente:

| Condición    | Regla                                                                        |
| ------------ | ---------------------------------------------------------------------------- |
| Identidad    | Tiene `qrIdentifier` y `productId` válidos                                   |
| Autorización | Pertenece a un almacén autorizado                                            |
| Estado       | Está en `IN_LABELING` para entrar al proceso                                 |
| Cantidad     | Tiene cajas positivas o una discrepancia registrada                          |
| Trazabilidad | Está vinculada a su recepción y al lote de Etiquetado cuando ya fue asignada |

Los flags `lotControlled` y `expiryControlled` no determinan la disponibilidad. Pueden utilizarse para validar campos obligatorios, pero no para ocultar mercancía que ya fue entregada operativamente al proceso.

### Motivo

El estado `IN_LABELING` representa una decisión operativa explícita: alguien escaneó la tarima, el sistema verificó su autorización y se aceptó enviarla a Etiquetado. El catálogo debe reflejar esa decisión, no una clasificación estática del producto.

---

## 4. Transformación de cajas y tarimas

### 4.1 Unidades correctas

Los valores del ejemplo representan **cajas por tarima**, no cantidad de tarimas:

- recepción: 30 cajas por tarima;
- salida del proceso: 40 cajas por tarima.

Para embarcar 26 tarimas de salida:

```
26 tarimas × 40 cajas = 1.040 cajas
ceil(1.040 / 30) = 35 tarimas de entrada
35 tarimas × 30 cajas = 1.050 cajas
sobrante a reconciliar = 10 cajas
```

La diferencia no significa automáticamente pérdida. Puede representar cajas residuales, merma o una diferencia pendiente de investigación.

### 4.2 Qué ocurre con los IDs

Las 35 tarimas fuente no deben desaparecer sin historial. El sistema debe:

1. cerrar o consumir las tarimas fuente dentro del proceso;
2. crear 26 nuevas tarimas resultantes con nuevos IDs;
3. registrar el vínculo entre cada salida y sus tarimas fuente;
4. crear una tarima residual nueva para las 10 cajas si fueron separadas o reempacadas.

La diferencia de IDs representa una transformación física, no una eliminación de inventario.

---

## 5. Tarima residual

Una tarima residual es una salida válida del proceso de Etiquetado que contiene una cantidad remanente y tiene identidad propia.

### 5.1 Cuándo crearla

Se crea cuando las cajas restantes fueron:

- separadas de las tarimas originales;
- reempacadas;
- consolidadas en una nueva unidad física;
- o generadas como resultado de una reconciliación.

Si una tarima original permanece físicamente intacta y solo conserva cajas sin transformar, puede conservar su ID. Si la mercancía fue transformada, debe crearse un nuevo registro.

### 5.2 Identidad recomendada

El ID técnico debe ser único y opaco. La semántica residual debe estar en campos estructurados:

```
palletId: identificador técnico nuevo
palletKind: STANDARD | RESIDUAL | OUTPUT
originProcessId: lote/proceso de Etiquetado
sourcePalletIds: IDs de todas las tarimas fuente
sourceBatchId: lote de Etiquetado
reason: SOBRANTE | FRACCIONAMIENTO | RECONCILIACION
productId
lot
expiryDate
warehouseId
quantityBoxes
status
```

Puede existir un folio visible como `RES-...`, pero ese texto no debe ser la única fuente de verdad.

### 5.3 Restricción de mezcla

No se deben mezclar en una tarima residual cajas con diferentes productos, lotes, fechas de caducidad o condiciones de trazabilidad incompatibles. Si existen combinaciones distintas, se crean tarimas residuales separadas.

---

## 6. Lote de Etiquetado

El lote debe registrar tanto lo recibido como lo devuelto.

### Entrada al proceso

Cada tarima fuente debe registrar:

- `sourcePalletId`;
- `qrIdentifier`;
- producto;
- lote y caducidad;
- cajas entregadas;
- usuario y fecha de entrega;
- almacén;
- estado previo y posterior.

### Salida del proceso

Cada tarima resultante debe registrar:

- nuevo `palletId`;
- cajas resultantes;
- producto, lote y caducidad;
- tarimas fuente;
- lote de Etiquetado que la originó;
- usuario y fecha de devolución;
- estado posterior.

### Reconciliación

El sistema debe comparar:

```
cajas_entregadas
- cajas_devuelto_como_producto
- cajas_residuales
- cajas_merma_aprobada
= diferencia_no_reconciliada
```

El lote no debe cerrarse mientras la diferencia no sea cero o exista una justificación aprobada.

---

## 7. Embarques y tarimas fraccionadas

Al iniciar la programación de un embarque, el sistema debe permitir seleccionar una tarima y capturar cuántas cajas se extraerán. La opción debe repetirse para cada tarima del embarque.

### Validaciones mínimas

- La cantidad extraída debe ser mayor que cero.
- No puede superar las cajas disponibles.
- La tarima debe pertenecer al almacén autorizado.
- Producto y lote deben coincidir con la línea del embarque.
- La operación debe ser idempotente.
- La tarima debe conservar su saldo y su historial.

Si una tarima tiene 40 cajas y el embarque extrae 12:

- se registran 12 cajas consumidas;
- quedan 28 cajas disponibles;
- el ID de la tarima permanece;
- el embarque conserva la referencia;
- no se crea otra tarima salvo que físicamente se genere una nueva unidad.

---

## 8. Propuesta de modelo de datos

### `labelingBatches`

```
labelingBatchId
warehouseId
status
sourcePalletIds
deliveredBoxes
returnedBoxes
residualBoxes
approvedWasteBoxes
unreconciledBoxes
createdBy
createdAt
closedBy
closedAt
```

### `labelingBatchLines`

```
lineId
labelingBatchId
productId
lot
expiryDate
sourcePallets[]
outputPallets[]
deliveredBoxes
returnedBoxes
residualPalletIds[]
approvedWasteBoxes
```

### `pallets`

```
palletId
palletKind
status
productId
quantityBoxes
warehouseId
receptionId
labelingBatchId
sourcePalletIds[]
originProcessId
parentPalletId
createdFrom: RECEPTION | LABELING | RESIDUAL | SPLIT
```

Los nombres exactos pueden adaptarse al contrato existente, pero la semántica no debe perderse.

---

## 9. Invariantes que el sistema debe proteger

1. Una tarima no puede estar disponible en dos procesos simultáneamente.
2. Una tarima fuente cerrada por Etiquetado no puede volver a consumirse sin una reversa explícita.
3. La suma de cajas de salida, residuales y merma aprobada debe explicar las cajas entregadas.
4. Una tarima residual siempre debe tener origen trazable.
5. Una tarima de salida no debe reutilizar el ID de una tarima fuente transformada.
6. Un embarque no puede extraer más cajas que las disponibles.
7. Las cajas no deben desaparecer por una simple transición de estado.
8. Los lotes y caducidades no se pueden mezclar silenciosamente.
9. Toda operación debe registrar actor, fecha, almacén y operación idempotente.

---

## 10. Plan de aterrizaje técnico

### Fase A — Contrato

- Confirmar estados canónicos de tarima.
- Definir `palletKind`, `createdFrom` y campos de linaje.
- Definir estados del lote de Etiquetado.
- Definir cuándo una diferencia es residual, merma o error.

### Fase B — Entrada a Etiquetado

- Consultar tarimas `IN_LABELING` autorizadas.
- Mostrar cajas, producto, lote y caducidad.
- Permitir asignarlas a un lote sin duplicarlas.

### Fase C — Salida y reconciliación

- Registrar tarimas resultantes con nuevos IDs.
- Crear tarimas residuales cuando corresponda.
- Cerrar tarimas fuente de forma trazable.
- Bloquear el cierre con diferencias no justificadas.

### Fase D — Embarque fraccionado

- Permitir extraer cajas parciales por tarima.
- Registrar el saldo restante.
- Mantener la trazabilidad del embarque hacia la tarima.

### Fase E — Pruebas

- Recepción de tarimas con 30 cajas.
- Transformación a tarimas de 40 cajas.
- Caso 35 → 26 + residual de 10 cajas.
- Mezcla de lotes que debe bloquearse.
- Embarque parcial de una tarima.
- Reintento idempotente.
- Permisos por almacén.
- Reversión o cancelación del lote.

---

## 11. Criterios de aceptación

- [ ] Una tarima escaneada a `IN_LABELING` aparece en Etiquetado.
- [ ] El catálogo no depende exclusivamente de flags del producto.
- [ ] El lote registra tarimas fuente y cajas entregadas.
- [ ] Las tarimas de salida reciben IDs nuevos.
- [ ] Cada salida conserva su linaje hacia las tarimas fuente.
- [ ] Las cajas residuales generan una tarima residual nueva cuando fueron transformadas.
- [ ] La diferencia entre entrada y salida queda explicada.
- [ ] Un embarque puede extraer cajas parciales de varias tarimas.
- [ ] El saldo restante de cada tarima es verificable.
- [ ] No se elimina ni reutiliza silenciosamente un ID histórico.

---

## 12. Fuera de alcance de este documento

Este documento no decide todavía:

- el nombre definitivo de cada colección Firestore;
- el formato exacto de los IDs visibles;
- si la disponibilidad se implementará con consulta directa, callable o vista materializada;
- la política de aprobación de mermas;
- la interfaz final de cada pantalla.

Esas decisiones deben tomarse después de aprobar este contrato de negocio.

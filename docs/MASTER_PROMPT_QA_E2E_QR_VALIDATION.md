# Master Prompt — Resolver bloqueo QA E2E por validación de QR

## Rol

Actúa como ingeniero principal del repositorio `control-bodega`. Debes resolver el bloqueo que impide ejecutar la corrida E2E enlazada definida en `docs/QA_E2E_CICLO_COMPLETO.md`.

## Problema reproducible

En Chrome, con usuario autenticado y almacén visible, se intentó ejecutar el modo **Crear lote para etiquetado** usando QRs mostrados por Recepciones:

- `TQR-REC-2026-4594-001`
- `TQR-24891-003`

Ambos devolvieron **“No se pudo validar QR”**. Por ese motivo no se pudo completar:

```text
Recepción → Etiquetado → retorno/merma → nota de crédito → embarque → inventario
```

No asumas que es un problema de UI. Determina si el QR no existe, pertenece a otra organización/almacén, tiene estado incompatible, está en otra colección, está huérfano o si el callable/frontend está usando un contrato distinto.

## Lectura obligatoria

Lee antes de modificar:

1. `docs/QA_E2E_CICLO_COMPLETO.md`
2. `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`
3. `docs/SDD_MODULO_ETIQUETADO.md`
4. `src/screens/EscanearQR.tsx`
5. `src/hooks/useLabelingQRScanner.ts`
6. `src/hooks/useQrScanner.ts`
7. `src/services/palletService.ts`
8. `src/services/receptionQr.ts`
9. `src/context/LabelingCatalogContext.tsx`
10. `functions/labeling.py`
11. `functions/pallet_lifecycle.py`
12. `firestore.rules` y los índices relacionados

Antes de tocar archivos:

```bash
git status --short
git diff --stat
```

Conserva todos los cambios ajenos. No hagas reset, clean ni checkout masivo.

## Diagnóstico obligatorio

Para cada QR de reproducción, traza la cadena completa y reporta evidencia:

1. Recepción origen y documento padre.
2. Documento de tarima físico y colección exacta.
3. `organizationId`, `warehouseId`, `qrIdentifier`, `palletId` y estado persistido.
4. Producto, lote, caducidad y cajas.
5. Condición exacta que rechaza la validación.
6. Diferencia entre el QR renderizado por Recepciones y el QR buscado por EscanearQR.

No aceptes un “no encontrado” sin indicar la ruta/consulta que falló.

## Criterio de corrección

### Si el problema es de código

Corrige únicamente el contrato necesario para que una tarima real de Recepción, en el almacén activo y estado elegible, pueda validarse desde:

- cámara;
- captura manual;
- `NuevaEtiquetado`.

La validación debe conservar estas reglas:

- fuente de verdad: documento de tarima persistido;
- coincidencia de organización y almacén;
- estado elegible `RECEIVED` o `STORED`;
- coincidencia de producto, lote, caducidad y cajas;
- rechazo de QR inexistente, ambiguo, duplicado o de otro almacén;
- ningún cambio de inventario o estado durante la captura;
- transición a `IN_LABELING` únicamente al envío definitivo del lote;
- operación definitiva atómica e idempotente.

### Si el problema es de datos o entorno

No inventes una corrección de código. Documenta:

- documento faltante o inconsistente;
- colección y ruta reales;
- organización/almacén real;
- estado incompatible;
- versión de Firebase CLI, emuladores, SDK y Python;
- pasos reproducibles para sembrar una recepción QA válida.

Si hace falta seed QA, crea un fixture o script reproducible, nunca datos manuales ocultos.

## Pruebas obligatorias

Agrega o ajusta pruebas para:

1. QR real de recepción `RECEIVED`.
2. QR real de recepción `STORED`.
3. QR inexistente.
4. QR duplicado/ambiguo.
5. QR de otro almacén.
6. QR con estado inválido.
7. Captura manual y cámara usando el mismo callback.
8. Persistencia del draft con identidad de tarima.
9. Envío atómico a `IN_LABELING`.
10. Rollback completo si una tarima del lote falla.

Ejecuta:

```bash
pnpm vitest run src/screens/EscanearQR.workflow.test.tsx
pnpm typecheck
pnpm build
pnpm lint
functions/venv/bin/python -m pytest functions/test_labeling.py
pnpm test:integration:labeling
```

Después repite en Chrome la secuencia mínima con una recepción QA válida:

```text
crear/usar recepción QA
→ confirmar tarima RECEIVED/STORED
→ capturar QR manualmente
→ guardar draft
→ recargar y verificar persistencia
→ enviar lote a Etiquetado
→ comprobar IN_LABELING, assignment y ledger
```

## Restricciones de entrega

- No ejecutar `git add`.
- No hacer commit, push ni deploy.
- No borrar fixture de Credit Note ni modificar `docs/STRESS_TEST.md`.
- No cambiar la regla de transferencia parcial.
- No implementar transferencias entre almacenes.
- No renombrar el ledger; el nombre canónico actual es `labelingBatches/{batchId}/ledger`.

## Reporte obligatorio

Devuelve:

1. Causa raíz con evidencia.
2. Archivos modificados.
3. Si fue corrección de código, datos o entorno.
4. QRs y documentos usados en la reproducción.
5. Resultado de cada prueba.
6. Resultado de la corrida manual en Chrome.
7. Bloqueadores restantes.
8. Confirmación explícita de que no hubo staging, commit, push ni deploy.

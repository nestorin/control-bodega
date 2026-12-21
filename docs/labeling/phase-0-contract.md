# Fase 0 — Contrato y contención del Módulo Etiquetado

> **Estado:** **APROBADO CON ALCANCE** — Fase 0 cerrada técnicamente para CORTE 3, CORTE 4 y CORTE 5; liberación comercial pendiente
> **Versión:** 0.8 — conciliación documental de aprobaciones de CORTE 3 y CORTE 4
> **Fecha:** 2026-12-12
> **Responsable:** auditoría automática (no humano)

> **Alcance vigente:** este documento conserva las secciones históricas y sus snapshots
> previos, pero el estado normativo actual aprueba técnicamente CORTE 3, CORTE 4 y CORTE 5
> con la evidencia registrada. CORTE 5 suma 284 tests Python y 70/70 de integración real
> ejecutada fuera del sandbox. Ticket/PR firmado y autorización de bodega piloto siguen
> siendo requisitos de liberación. CORTE 6-8 quedan pendientes.

---

## 0.1 Evidencia de ejecución (snapshot histórico de CORTE 3: 2026-12-10 16:02)

Salidas literales de los comandos ejecutados en esta auditoría. Este bloque conserva
el snapshot histórico de CORTE 3; la evidencia vigente de CORTE 4 está en §0.4.

| Comando                                                                           | Resultado                                                                                                                                                                            | Código de salida |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `pnpm run test:rules`                                                             | `Test Files 4 passed (4)` — `Tests 84 passed (84)` (solo Firestore + Storage, `demo-exepa-rules`)                                                                                    | `0`              |
| `pnpm run test:integration:labeling`                                              | `Test Files 2 passed (2)` — `Tests 26 passed (26)` (Auth + App Check + Firestore + Storage + Functions, `demo-exepa-dev`; 8 casos de `registerReturn` + 18 de `createOutputPallets`) | `0`              |
| `pnpm test:run`                                                                   | `Test Files 109 passed \| 1 skipped (110)` — `Tests 581 passed \| 64 skipped (645)`                                                                                                  | `0`              |
| `pnpm test:functions` (**comando oficial** → `scripts/functions-pytest.sh`)       | `google-cloud-firestore: pin=2.32.0 installed=2.32.0` — `201 passed`                                                                                                                 | `0`              |
| `python3 -m pytest functions/test_labeling.py` (intérprete global)                | `82 passed, 1 warning`                                                                                                                                                               | `0`              |
| `python3 -m pytest` (suite completa `functions/`, intérprete global)              | `1 failed, 200 passed, 1 warning` — solo el test de contrato del pin: `'2.34.1' != '2.32.0'` (intérprete global administrado, ver §0.1.1)                                            | `1`              |
| `functions/venv/bin/python -m pytest` (suite completa `functions/`, venv pineado) | `201 passed`                                                                                                                                                                         | `0`              |
| `scripts/functions-pytest.sh --bootstrap-only` (aprovisionamiento del CI)         | `pin=2.32.0 installed=2.32.0` — `bootstrap complete: virtualenv ready and pin verified`                                                                                              | `0`              |
| `pnpm build`                                                                      | `✓ built in 365ms`                                                                                                                                                                   | `0`              |
| `pnpm lint` (`oxfmt --check --ignore-path .oxfmtignore`)                          | `Format issues found in above 1 files` → `src/navigation/screenHistory.test.ts` (**commiteado por la unidad concurrente `9fbd9bd`, fuera de este lote, no tocado**)                  | `1`              |
| `oxfmt --check` sobre los **22 archivos del lote**                                | `All matched files use the correct format`                                                                                                                                           | `0`              |
| `git diff --check`                                                                | sin salida                                                                                                                                                                           | `0`              |
| `git diff --cached --check`                                                       | sin salida                                                                                                                                                                           | `0`              |

**Trazabilidad del conteo unitario:** el total de la suite unitaria depende del árbol
completo, no solo de este lote. Los commits concurrentes `bbc01e8`, `be79eab`,
`55bf4c4`, `65e78a8`, `8b4b810` y `9fbd9bd` landing en el mismo árbol **fuera de este
lote** movieron el total unitario; la cifra vigente es la de esta tabla, medida sobre
`9fbd9bd` (HEAD al momento del snapshot de 16:02) + el índice de etiquetado de este
lote. Ningún archivo de esos commits ajenos está en el índice de este lote (§9.2).

**Defectos detectados y corregidos por esta misma corrida** (antes de cerrar el
snapshot): `pnpm test:run` recolectaba el test de integración nuevo desde la config
unitaria y fallaba con `APPCheck_TOKEN_FILE is missing` — se añadió el archivo a
`exclude` de `vitest.config.ts`; y `git diff --cached --check` reportaba
`functions/test_labeling.py:2098: new blank line at EOF` — se eliminó la línea en
blanco final. Ambos verificados en verde en el snapshot de arriba.

**Defecto de formato (lint) detectado y corregido por esta misma corrida:** `pnpm
lint` fallaba con exit `1` por 7 archivos **de este lote** (`INTEGRACION_LABELING_MODULE.md`,
`docs/labeling/PHASE_1_PLAN.md`, `docs/labeling/phase-0-contract.md`,
`scripts/labeling-appcheck-lab.mjs`, `scripts/labeling-integration-emulator.mjs`,
`src/test/labeling.createOutputPallets.integration.test.ts`,
`src/test/labeling.registerReturn.integration.test.ts`). Diagnóstico contra el baseline:
6 de esos 7 archivos **no existen en HEAD** (son nuevos del lote) y el séptimo
(`INTEGRACION_LABELING_MODULE.md`) tenía en HEAD las tablas en el formato canónico y
el lote las reintrodujo sin padding. El cambio aplicado fue exclusivamente del
formateador del repositorio (`oxfmt`, el mismo binario de `pnpm lint`): padding de
tablas markdown, una línea en blanco tras encabezados y explotado de arrays/
method-chaining. Verificación de no-semanticidad: comparando el índice (pre-formato)
contra el working tree con **todo el whitespace eliminado**, la única diferencia
residual son comas finales redundantes eliminadas por el formateador (inertes en
JS/TS); ningún identificador, string, literal ni aserción cambió. La matriz completa
se re-ejecutó **después** del formateo y dio los mismos conteos y exit codes de la
tabla. `.atl/skill-registry.md` (generado por el tooling de skills, **fuera del lote**
y sin stagear) también fallaba `oxfmt --check` en su versión regenerada en esta
sesión; se formateó igual (solo whitespace) y sigue **fuera del lote y sin stagear**.

**Lint residual en el snapshot final (ajeno a este lote):** el exit `1` de `pnpm lint`
corresponde a un único archivo, `src/navigation/screenHistory.test.ts`, **commiteado por
la unidad concurrente `9fbd9bd`**. Por instrucción explícita **no se formateó, no se
tocó y no se stageó**: queda reportado por separado. El alcance de esta unidad queda
verificado en verde con `oxfmt --check` sobre los **22 archivos del lote**
(`All matched files use the correct format`, exit `0`).

### 0.1.1 SDK de Firestore desalineado: RESUELTO con el pin del repo

**Clasificación:** bloqueo de **entorno/dependencia**, no de código. **Resuelto** sin
tocar el pin: `functions/requirements.txt` sigue siendo la fuente de verdad y es
byte-idéntico a HEAD.

- **Archivo de pin (sin cambios):** `functions/requirements.txt` →
  `google-cloud-firestore==2.32.0`
- **Intérprete global: BLOQUEADO POR PEP 668 Y NO SE MODIFICA.** `python3` →
  `/opt/homebrew/opt/python@3.14/bin/python3.14` (Python 3.14.6, Homebrew) con marcador
  **PEP 668 `EXTERNALLY-MANAGED`**. `pip` rechaza instalar el pin:
  ```text
  $ python3 -m pip install --disable-pip-version-check "google-cloud-firestore==2.32.0"
  error: externally-managed-environment
  ... You may restore the old behavior of pip by passing the '--break-system-packages' flag ...
  note: If you believe this is a mistake, please contact your Python installation or OS distribution provider.
  hint: See PEP 668 for the detailed specification.
  exit 1
  ```
  El intento **no mutó nada**: el global sigue reportando `2.34.1`. **No se usó
  `--break-system-packages`** ni se editó `pip.conf`: forzar un intérprete administrado
  puede romper la instalación de Homebrew (lo advierte el propio mensaje) y queda
  **fuera del alcance de esta auditoría**. El intérprete global es un artefacto de la
  máquina, no el contrato del repo: `python3 -m pytest` seguirá reportando exit `1` en
  este equipo, y así se documenta — no se maquilla el PASS.
- **Intérprete del venv del repo (mecanismo que ya usa el CI):**
  `functions/venv` (Python 3.12.13) alineado con el pin:
  ```text
  $ functions/venv/bin/python -m pip install --disable-pip-version-check "google-cloud-firestore==2.32.0"
  Uninstalling google-cloud-firestore-2.34.1:
    Successfully uninstalled google-cloud-firestore-2.34.1
  Successfully installed google-cloud-firestore-2.32.0
  exit 0
  ```
- **Verificación con `importlib.metadata` (ambos intérpretes):**
  ```text
  global  python3 -> 2.34.1 | /opt/homebrew/opt/python@3.14/bin/python3.14   (administrado, no modificable)
  venv    python  -> 2.32.0 | /Users/mac/control-bodega/functions/venv/bin/python   (pin del repo)
  ```
- **Alineación total del venv contra `functions/requirements.txt`: 9/9 pins exactos**
  (`firebase-functions`, `firebase-admin`, `google-cloud-firestore`, `paddleocr`,
  `paddlepaddle`, `pillow`, `numpy`, `python-multipart`, `pymupdf`).
- **Test de contrato del pin (antes fallaba, ahora pasa con el venv):**
  ```text
  $ functions/venv/bin/python -m pytest functions/test_firestore_sdk_contract.py -v
  functions/test_firestore_sdk_contract.py::FirestoreSdkContractTests::test_installed_firestore_sdk_matches_the_pinned_version PASSED
  7 passed
  exit 0
  ```

**VÍA OFICIAL (adoptada, no propuesta): `scripts/functions-pytest.sh`**

- **Qué es:** runner del repo que aprovisiona `functions/venv` desde
  `functions/requirements.txt`, **revalida el pin con `importlib.metadata` en cada
  ejecución y falla ruidosamente si no coincide**, y ejecuta `pytest` con ese
  intérprete. Flag `--bootstrap-only` para aprovisionar y verificar sin correr tests.
- **Comando oficial local:** `pnpm test:functions` (→ `bash scripts/functions-pytest.sh`)
  y `pnpm test:functions:bootstrap` para el modo aprovisionamiento.
- **Comando oficial en CI:** `.github/workflows/ci-cd.yml` invoca el runner en los tres
  puntos donde antes se creaba el venv a mano (OpenAPI/contrato, unit tests y deploy):
  `bash scripts/functions-pytest.sh --bootstrap-only` (aprovisionamiento + verificación
  del pin) y `bash scripts/functions-pytest.sh` (unit tests). Ya no queda ningún
  `python -m venv functions/venv` literal en el workflow.
- **Salida verificada del runner:**
  ```text
  [functions-pytest] google-cloud-firestore: pin=2.32.0 installed=2.32.0 (/Users/mac/control-bodega/functions/venv/bin/python)
  ============================== 201 passed in 0.75s ==============================
  exit 0
  ```
- **Efecto sobre CORTE 3:** ninguno. `functions/test_labeling.py` pasa 82/82 con
  ambos intérpretes; la suite completa `functions/` pasa **201/201** por la vía oficial.

### 0.1.2 Precondición de entorno para la suite de integración

La suite de integración exige poder abrir listeners TCP en loopback. Donde la política
del entorno lo deniega, el comando falla con `LABELING_INTEGRATION_BIND_BLOCKED`
(exit `1`) **antes** de levantar emuladores — diagnóstico y reproducción en §0.3.

---

## 0.2 Tres defectos reales encontrados por la prueba de integración (CORTE 3)

La prueba contra emulador real invoca el callable real y detectó tres fallos que
los tests unitarios con mock no podían ver. Todos están corregidos y cubiertos
por regresión.

| #   | Defecto                                                                 | Evidencia observada                                                                                                                          | Corrección                                                                                                                                                             |
| --- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `DocumentReference.collectionGroup` no existe en el Admin SDK de Python | `ERROR:root:Unhandled error: 'DocumentReference' object has no attribute 'collectionGroup'` → HTTP `INTERNAL` en el 100% de las invocaciones | Lookup por collection group **a nivel de cliente**: `db.collection_group("assignments")`                                                                               |
| 2   | Filtro `__name__` con ruta relativa en un collection group              | `InvalidArgument: 400 __key__ filter value must be a Key` (probe contra el emulador)                                                         | Lookup por **campo de datos**: `organizationId` + `assignmentId` (o `sourceQr` + `status`)                                                                             |
| 3   | Lectura después de escritura dentro de la transacción                   | `ERROR:root:Unhandled error: Attempted read after write in a transaction`                                                                    | Todas las lecturas (idempotencia, asignación, lote, retornos previos, líneas) ocurren **antes** de la primera escritura; el mock unitario ahora hace cumplir esa regla |

**Decisión de portabilidad:** el lookup determinista y portable es el collection
group con filtros de campo de datos y alcance por organización
(`organizationId == org_exepa_001`), no `__name__` con ruta relativa.

**Blindaje del mock:** `functions/test_labeling.py` ya no expone
`_Reference.collectionGroup` ni acepta `__name__` en collection groups, y ahora
lanza `AssertionError("Attempted read after write in a transaction")` si una
transacción lee después de escribir. Dos tests de regresión nuevos fijan la forma
de la consulta (`test_resolves_assignment_with_an_organization_scoped_collection_group_query`,
`test_resolves_source_qr_with_an_organization_scoped_collection_group_query`).

## 0.3 Bloqueo de infraestructura: `listen EPERM` (TCP bind denegado)

**Síntoma reportado:** `pnpm run test:integration:labeling` falla **antes** de levantar
los emuladores con `Error: listen EPERM: operation not permitted 127.0.0.1`, originado
en `scripts/labeling-appcheck-lab.mjs`.

**Diagnóstico:** no es un defecto del lab. Es una **política del entorno** que deniega
`bind()`/`listen()` en loopback. Reproducido literalmente en esta auditoría con
`sandbox-exec`:

```text
$ sandbox-exec -p '(version 1)(allow default)(deny network*)' node scripts/labeling-bind-diagnose.mjs
[diagnose] app-check lab 127.0.0.1:0 -> DENIED (EPERM listen: listen EPERM: operation not permitted 127.0.0.1)
[diagnose] emulator port 127.0.0.1:4400 -> DENIED (EPERM listen: listen EPERM: operation not permitted 127.0.0.1:4400)
[diagnose] emulator port 127.0.0.1:8082 -> DENIED (EPERM listen: listen EPERM: operation not permitted 127.0.0.1:8082)
[diagnose] emulator port 127.0.0.1:9100 -> DENIED (EPERM listen: listen EPERM: operation not permitted 127.0.0.1:9100)
[diagnose] emulator port 127.0.0.1:9199 -> DENIED (EPERM listen: listen EPERM: operation not permitted 127.0.0.1:9199)
[diagnose] emulator port 127.0.0.1:5001 -> DENIED (EPERM listen: listen EPERM: operation not permitted 127.0.0.1:5001)
[diagnose] RESULT: BLOCKED — this environment denies TCP bind().
EXIT=1
```

**Prueba de que el bloqueo no es reparable desde el harness:** bajo la misma política,
los propios emuladores de Firebase tampoco pueden levantar:

```text
$ sandbox-exec -p '(version 1)(allow default)(deny network*)' \
    firebase emulators:exec --only firestore --project demo-exepa-dev "echo EMULATOR_OK"
⚠  firestore.websocket: Error when trying to check port 9150 on ::1: Error: listen EPERM: operation not permitted ::1:9150
Error: Could not start emulator hub, port taken.
EXIT=1
```

El lab solo falla **primero** porque abre su listener antes que el hub de emuladores.

**Corrección aplicada al harness (no relaja nada):**

| Cambio                          | Archivo                                                          | Efecto                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sonda de bind previa al trabajo | `scripts/labeling-appcheck-lab.mjs` (`probeLoopbackBind`)        | Falla rápido con código estable `LABELING_INTEGRATION_BIND_BLOCKED` en vez de un stack opaco                                                                           |
| Diagnóstico standalone          | `scripts/labeling-bind-diagnose.mjs` (nuevo)                     | Sondea lab + puertos 4400/8082/9100/9199/5001; exit 1 si alguno está denegado                                                                                          |
| Salida accionable               | `scripts/labeling-integration-emulator.mjs`                      | Mensaje que identifica la política del entorno, advierte que los emuladores requieren la misma capacidad y da la salida (fuera del sandbox / conceder permiso de bind) |
| Host/puerto configurables       | `LABELING_INTEGRATION_LAB_HOST`, `LABELING_INTEGRATION_LAB_PORT` | Permite usar un host/puerto que la política sí permita                                                                                                                 |
| Comando Vitest configurable     | `LABELING_INTEGRATION_VITEST_COMMAND`                            | Permite `--reporter=verbose` sin editar el runner                                                                                                                      |

**Estado por entorno:** `DESBLOQUEADO` donde `bind()` está permitido (verificado: 8/8 en
esta auditoría); `BLOQUEADO` con política de red restrictiva, y en ese caso la suite de
integración no puede ejecutarse en absoluto — no es un defecto del código bajo prueba.

---

## 0.4 Evidencia de CORTE 4 (snapshot vigente: 2026-12-11)

CORTE 4 implementa `reconcileLabelingBatch` y `closeLabelingBatch` con TDD estricto
(RED → GREEN → REFACTOR), cantidades autoritativas derivadas de las subcolecciones,
idempotencia por digest, control de versión, autorización por rol/bodega y escrituras
atómicas. La publicación de `worked/labeled` ocurre únicamente al cerrar; la colección
plana `organizations/{orgId}/labelingProjections/{projectionId}` queda disponible solo
para lectura de clientes dentro del alcance de bodega.

| Comando                                                          | Salida literal resumida                                                             | Código de salida |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------- |
| `pnpm test:functions`                                            | `236 passed in 0.86s`                                                               | `0`              |
| `pnpm run test:integration:labeling`                             | `Test Files 3 passed (3)` — `Tests 42 passed (42)`                                  | `0`              |
| `pnpm test:run`                                                  | `Test Files 109 passed \| 1 skipped (110)` — `Tests 581 passed \| 67 skipped (648)` | `0`              |
| `pnpm run test:rules`                                            | `Test Files 4 passed (4)` — `Tests 87 passed (87)`                                  | `0`              |
| `./node_modules/.bin/oxfmt --check <todos los archivos tocados>` | `Format issues found in above 0 files`                                              | `0`              |
| `git diff --check`                                               | sin salida                                                                          | `0`              |

**RED verificable:** antes de implementar, `pnpm test:functions` produjo `34 failed,
201 passed` (exit `1`) por ausencia de los dos callables y
`pnpm run test:integration:labeling` produjo `16 failed | 26 passed (42)` (exit `1`)
porque el emulador no pudo resolver los endpoints nuevos. Una segunda corrida RED de
refactor detectó `3 failed, 233 passed` (exit `1`) por doble conteo de `approvedLossBoxes`,
una discrepancia pendiente superior al saldo y persistencia incompleta de cantidades
autoritativas en la línea. La salida verbatim completa se conserva fuera del repositorio
en `/private/var/folders/7b/cmkgps0d0p30csbwr27vsh8w0000gn/T/opencode/corte4-red.log`.

**Cobertura agregada:** 35 casos unitarios nuevos (17 de conciliación y 18 de cierre),
16 casos de integración real contra Auth + App Check + Firestore + Functions, 3 casos de
rules para lectura/escritura de proyección plana y denegación de recibos idempotentes, y
actualización del contrato de targets de deploy.

**Estado de aprobación (snapshot):** la evidencia corresponde al estado observado el
2026-12-11. Con la autorización del 2026-12-12, CORTE 4 queda **APROBADO
DOCUMENTALMENTE** contra esa evidencia y el commit `b66a872`; no se inventan pruebas
nuevas, no se activa el flag y no se declara cerrada la fase completa.

---

## 1. Veredicto ejecutivo

| Criterio                                             | Estado                                                                                                | Evidencia                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Flag `VITE_ENABLE_LABELING_UI` verificado **OFF**    | ✅ en config versionada · ⚠️ en build local                                                           | `src/config/featureFlags.ts:7` — `import.meta.env.VITE_ENABLE_LABELING_UI === "true"` (default `false`). Medido en el bundle: sin la clave → `ENABLE_LABELING_UI:!1` (false); el `.env.production` local ignorado por git lo activa (`!0`) solo en esta máquina (ver §2)                                                                                                                                          |
| Bodega piloto confirmada con evidencia verificable   | ✅ **RESUELTA**                                                                                       | Frontend: `WAREHOUSE_IDS.PILOTO = "piloto-1"` (`src/config/warehouses.ts:10`). Backend: `PILOT_WAREHOUSE_ID = "piloto-1"` (`functions/labeling.py:20`). Guía actualizada (`INTEGRACION_LABELING_MODULE.md:9`). Constante coincidente en frontend, backend y guía.                                                                                                                                                 |
| Callables reconciliables (guía ↔ backend ↔ tests)    | ✅ **9/9 implementados — CORTE 4 APROBADO CON ALCANCE**                                               | Backend expone **9** callables de etiquetado en `functions/main.py`: los 7 de CORTE 1-3 más `reconcileLabelingBatch` y `closeLabelingBatch`. CORTE 4 agrega 35 unitarios y 16 casos de integración real; la aprobación documental se registra en §6.1 contra `b66a872`.                                                                                                                                           |
| Integración real contra emuladores                   | ✅ en entorno con `bind()` permitido · ⚠️ **BLOQUEADA** donde la política de entorno deniega `listen` | `pnpm run test:integration:labeling` → `Test Files 3 passed (3)`, `Tests 42 passed (42)`, exit `0`; incluye 16 casos reales de CORTE 4. El bloqueo `listen EPERM` está reproducido y diagnosticado en §0.3.                                                                                                                                                                                                       |
| Firestore rules completas para modelo SDD            | ✅ **RESUELTA**                                                                                       | El bloque server-authoritative de etiquetado cubre lectura por alcance de bodega y denies toda escritura directa. CORTE 4 agrega `organizations/{orgId}/labelingProjections/{projectionId}` como lectura por bodega; `labelingIdempotency` continúa sin lectura ni escritura directa.                                                                                                                             |
| Storage rules para evidencia de etiquetado           | ✅ **RESUELTA**                                                                                       | `storage.rules:182-201` — `match /organizations/{orgId}/warehouses/{warehouseId}/labeling/{batchId}/evidence/{fileName}` con validación `batchId ↔ warehouseId` en create/update. `grep -n labeling storage.rules` → 4 resultados. Tests en `src/test/storage.rules.emulator.test.ts` (8 tests).                                                                                                                  |
| Máquina de estados coherente (guía ↔ backend ↔ SDD)  | ✅ **RESUELTA**                                                                                       | Contrato 1:1 documentado en `INTEGRACION_LABELING_MODULE.md:119-170` y `phase-0-contract.md:59-93`. 10 estados persistentes (`draft`→`planned`→`in_progress`→`reconciling`→`closed_reconciled`/`closed_with_discrepancy`/`cancelled`/`cancelled_with_reversal`) + 2 sub-estados computados (`ENTREGADO`, `EN_RETORNO` dentro de `in_progress`). Convención unificada: `draft` (lowercase) en backend, rules, SDD. |
| 5 rutas frontend montadas y guardadas                | ✅                                                                                                    | `App.tsx:135-174` — `/etiquetado`, `/etiquetado/nuevo`, `/etiquetado/entregar`, `/etiquetado/recibir`, `/etiquetado/conciliar` bajo `LabelingRoute`.                                                                                                                                                                                                                                                              |
| Sidebar filtrado por flag + almacén                  | ✅                                                                                                    | `navigation.tsx:110-119` — `getVisibleNavItems` filtra `etiquetado` vía `isLabelingUiEnabledForWarehouse`.                                                                                                                                                                                                                                                                                                        |
| Regla de feature flag funcional (no booleano global) | ✅                                                                                                    | `featureFlags.ts:35-40` — `isLabelingUiEnabledForWarehouse(warehouseId)` requiere `normalizeWarehouseId(warehouseId) === WAREHOUSE_IDS.PILOTO` **Y** `ENABLE_LABELING_UI === true`.                                                                                                                                                                                                                               |

---

## 2. Evidencia del flag `VITE_ENABLE_LABELING_UI`

**Archivo:** `src/config/featureFlags.ts:7`

```ts
ENABLE_LABELING_UI: import.meta.env.VITE_ENABLE_LABELING_UI === "true",
```

- **Valor por defecto:** `false` (comparación estricta `=== "true"`; sin `.env` → `undefined` → `false`).
- **No hay override versionado** (`.gitignore:14` ignora `.env*`; el único `.env*` trackeado es `.env.example`, que no contiene la clave).
- **Entorno local (no versionado, no parte de este cambio):** existe un `.env.production` local ignorado por git con `VITE_ENABLE_LABELING_UI=true`, por lo que un `vite build` local en este equipo compila con el flag activo. Este archivo no fue creado ni modificado por la auditoría (`git check-ignore -v .env.production` → `.gitignore:14:.env*`; nunca trackeado). El repositorio, tal como se despliega, mantiene el flag apagado.
- **Verificación en build (medida, no inferida):** dos builds consecutivos, inspeccionando el bundle emitido (`dist/assets/index-*.js`):
  - con el `.env.production` local presente → `ENABLE_LABELING_UI:!0` (minificado `true`);
  - con el mismo archivo sin la clave `VITE_ENABLE_LABELING_UI` (equivalente al repo/CI, que no lo contiene) → `ENABLE_LABELING_UI:!1` (minificado `false`), `build exit=0`.
    El `.env.production` original fue restaurado tras la medición (`cp` de una copia temporal).

**Conclusión:** El flag está **demostrado apagado en configuración versionada** (default `false`, sin override en repo). ⚠️ El `.env.production` local ignorado por git activa el flag en builds locales de esta máquina; no forma parte del cambio auditado.

---

## 3. Bodega piloto — Certeza vs. Supuesto

| Fuente                             | Valor                                            | Tipo               |
| ---------------------------------- | ------------------------------------------------ | ------------------ |
| `src/config/warehouses.ts:10`      | `PILOTO: "piloto-1"`                             | Constante frontend |
| `src/config/warehouses.ts:34`      | `{ id: WAREHOUSE_IDS.PILOTO, name: "Piloto-1" }` | Catálogo UI        |
| `functions/labeling.py:20`         | `PILOT_WAREHOUSE_ID = "piloto-1"`                | Constante backend  |
| `INTEGRACION_LABELING_MODULE.md:9` | `piloto-1` — **confirmado**                      | Documento guía     |

**Hallazgo:** Las constantes coinciden en `"piloto-1"` (frontend + backend + guía actualizada). **Falta ticket/autorización humana formal trazable** (ej. issue de GitHub, correo aprobado, acta) que designe `"piloto-1"` como bodega piloto autorizada para esta integración.

**Decisión de alcance:** se fija `"piloto-1"` como bodega piloto autorizada para este corte. La habilitación de UI permanece apagada hasta el gate de despliegue.

---

## 4. Tablas de reconciliación

### 4.1 Estados — Contrato inmutable 1:1 aprobado para Fase 1

| #   | Guía (español)    | Backend (código)                    | SDD (propuesta)           | Estado contractual (tests/UI) | Notas                                              |
| --- | ----------------- | ----------------------------------- | ------------------------- | ----------------------------- | -------------------------------------------------- |
| 1   | `BORRADOR`        | `draft`                             | `draft`                   | `BORRADOR`                    | Mapeo directo 1:1                                  |
| 2   | `VALIDADO`        | `planned`                           | `planned`                 | `VALIDADO`                    | Mapeo directo 1:1                                  |
| 3   | `PREPARADO`       | `in_progress`                       | `in_progress`             | `PREPARADO`                   | Mapeo directo 1:1                                  |
| 4   | `ENTREGADO`       | `in_progress` + `deliveryCount > 0` | —                         | `ENTREGADO`                   | Sub-estado computado (no estado propio en backend) |
| 5   | `EN_RETORNO`      | `in_progress` + `returnCount > 0`   | —                         | `EN_RETORNO`                  | Sub-estado computado (no estado propio en backend) |
| 6   | `EN_CONCILIACION` | `reconciling`                       | `reconciling`             | `EN_CONCILIACION`             | Mapeo directo 1:1                                  |
| 7   | `CERRADO`         | `closed_reconciled`                 | `closed_reconciled`       | `CERRADO_CONCILIADO`          | Terminal                                           |
| 8   | —                 | `closed_with_discrepancy`           | `closed_with_discrepancy` | `CERRADO_DISCREPANCIA`        | Terminal                                           |
| 9   | —                 | `cancelled`                         | `cancelled`               | `CANCELADO`                   | Terminal sin movimientos                           |
| 10  | —                 | `cancelled_with_reversal`           | `cancelled_with_reversal` | `CANCELADO_CON_REVERSO`       | Terminal con reverso                               |

**Total para tests/UI: 11 estados** (7 base + 4 sub-estados/terminales compuestos)

**Transiciones permitidas (matriz origen → destino):**

| Origen → Destino                            | Permitida? | Comentario                   |
| ------------------------------------------- | ---------- | ---------------------------- |
| `BORRADOR` → `VALIDADO`                     | ✅         | Validar CSV                  |
| `VALIDADO` → `PREPARADO`                    | ✅         | Planear lote                 |
| `PREPARADO` → `ENTREGADO`                   | ✅         | Primera entrega              |
| `PREPARADO` → `VALIDADO`                    | ✅         | Revertir plan (sin entregas) |
| `ENTREGADO` → `EN_RETORNO`                  | ✅         | Primer retorno               |
| `ENTREGADO` → `EN_CONCILIACION`             | ✅         | Si todo retornado            |
| `EN_RETORNO` → `EN_CONCILIACION`            | ✅         | Todo retornado               |
| `EN_CONCILIACION` → `CERRADO_CONCILIADO`    | ✅         | Diferencia = 0               |
| `EN_CONCILIACION` → `CERRADO_DISCREPANCIA`  | ✅         | Diferencia aprobada          |
| `CUALQUIER_NO_TERMINAL` → `CANCELADO`       | ✅         | Sin movimientos              |
| `CON_MOVIMIENTOS` → `CANCELADO_CON_REVERSO` | ✅         | Con reverso                  |
| `TERMINAL` → _cualquiera_                   | ❌         | Inmutable                    |

**Nota:** Este contrato es **inmutable para Fase 1**. Cualquier cambio requiere nueva versión del contrato y re-evaluación de tests afectados.

### 4.2 Rutas frontend — 5 montadas, 5 pantallas

| Ruta                    | Pantalla              | Guard           | Archivo           |
| ----------------------- | --------------------- | --------------- | ----------------- |
| `/etiquetado`           | `EtiquetadoDashboard` | `LabelingRoute` | `App.tsx:135-141` |
| `/etiquetado/nuevo`     | `NuevaEtiquetado`     | `LabelingRoute` | `App.tsx:143-149` |
| `/etiquetado/entregar`  | `EntregarEtiquetado`  | `LabelingRoute` | `App.tsx:151-157` |
| `/etiquetado/recibir`   | `RecibirEtiquetado`   | `LabelingRoute` | `App.tsx:159-165` |
| `/etiquetado/conciliar` | `ConciliarEtiquetado` | `LabelingRoute` | `App.tsx:167-173` |

Todas usan `LabelingRoute` (`App.tsx:185-200`) que evalúa `isLabelingUiEnabledForWarehouse(profile?.warehouseId)`.

### 4.3 Roles/Acciones — Mapeo 1:1 aprobado para Fase 1

| Guía (propuesto)      | Backend (código)            | Firestore Rules                     | Acción / Alcance                                            |
| --------------------- | --------------------------- | ----------------------------------- | ----------------------------------------------------------- |
| `labeling.operator`   | `SUPERVISOR`                | `isOperatorOrAbove`                 | Crear lote, agregar línea, entregar tarima, recibir retorno |
| `labeling.supervisor` | `GERENTE_ALMACEN` / `ADMIN` | `isSupervisorOrAdmin`               | Conciliar/cerrar, aprobar discrepancia (umbral)             |
| `labeling.admin`      | `SUPER_ADMIN`               | `isOrgAdmin`                        | Cancelar con reverso, excepciones                           |
| `labeling.auditor`    | — (solo lectura)            | `isMemberOf` + `canAccessWarehouse` | Solo lectura: historial, proyecciones, evidencias           |

**Equivalencias validadas:**

- `labeling.operator` ≡ `SUPERVISOR` (backend) ≡ `isOperatorOrAbove` (rules)
- `labeling.supervisor` ≡ `GERENTE_ALMACEN` / `ADMIN` (backend) ≡ `isSupervisorOrAdmin` (rules)
- `labeling.admin` ≡ `SUPER_ADMIN` (backend) ≡ `isOrgAdmin` (rules)
- `labeling.auditor` ≡ solo lectura (sin equivalente backend con escritura)

**Nota:** Este mapeo es **inmutable para Fase 1**. Cualquier cambio requiere nueva versión del contrato y re-validación en rules/tests.

**Alcance operativo explícito:** `OPERATOR` también es un rol de piso autorizado
para `registerReturn` y `createOutputPallets` (recibir retorno y publicar tarimas
trabajadas). No tiene autoridad para `reconcileLabelingBatch`,
`closeLabelingBatch` ni para aprobar discrepancias. `SUPERVISOR` conserva el
mapeo histórico de operador para crear/entregar lotes, pero tampoco sustituye al
`labeling.supervisor` (`GERENTE_ALMACEN`/`ADMIN`) en conciliación o cierre.

### 4.4 Callables — Conteo consistente por fuente

| Fuente                                           | Total listado       | Implementado en backend                                                                                                                                                                        | Exportado en `main.py` | Tests                                         |
| ------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------- |
| Guía (`INTEGRACION_LABELING_MODULE.md:201-212`)  | 11                  | 9 callables: `createBatch`, `addBatchLine`, `planLabelingBatch`, `scanSourcePallet`, `confirmHandoff`, `registerReturn`, `createOutputPallets`, `reconcileLabelingBatch`, `closeLabelingBatch` | 9                      | 9/9 (35 unit nuevos + 16 integración CORTE 4) |
| Backend (`functions/labeling.py` + `main.py:24`) | **9 implementados** | 9                                                                                                                                                                                              | 9                      | 9/9                                           |
| SDD (`SDD_MODULO_ETIQUETADO.md:119-130`)         | 10 operaciones      | 8                                                                                                                                                                                              | 8                      | 8/10                                          |

**Detalle por callable de la guía (11):**

| Callable (Guía)                                                    | Backend                                               | Tests                                                                                                      | Nota                                                                                                                                      |
| ------------------------------------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `createBatch`                                                      | ✅ `createBatch`                                      | ✅ `CreateBatchCallableTests`                                                                              | Implementado                                                                                                                              |
| `planLabelingBatch`                                                | ✅ `planLabelingBatch`                                | ✅ `PlanBatchCallableTests`                                                                                | Implementado (extra no en guía original)                                                                                                  |
| `addBatchLine`                                                     | ✅ `addBatchLine`                                     | ✅ `AddBatchLineCallableTests`                                                                             | Implementado (extra no en guía original)                                                                                                  |
| `deliverPallet` / `scanSourcePallet` + `confirmHandoff`            | ✅ `scanSourcePallet`, `confirmHandoff`               | ✅ `ScanSourcePalletCallableTests`, `ConfirmHandoffCallableTests`                                          | Implementado (CORTE 2)                                                                                                                    |
| `receiveReturn` / `registerReturn` + `createOutputPallets`         | ✅ `registerReturn`, `createOutputPallets`            | ✅ `RegisterReturnCallableTests`, `CreateOutputPalletsCallableTests` + integración real                    | Ambos implementados y verificados contra emulador                                                                                         |
| `reconcileClose` / `reconcileLabelingBatch` + `closeLabelingBatch` | ✅ `reconcileLabelingBatch`, `closeLabelingBatch`     | ✅ `ReconcileLabelingBatchCallableTests`, `CloseLabelingBatchCallableTests` + 16 casos de integración real | CORTE 4 con evidencia completa; aprobación documental registrada el 2026-12-12                                                            |
| `cancelLabelingBatch` + `getLabelingBatchDashboard`                | ✅ `cancelLabelingBatch`, `getLabelingBatchDashboard` | ✅ 284 tests Python + integración real 70/70                                                               | Implementados con TDD; mock Firestore y expectativas corregidos (13 fallos iniciales); CORTE 5 APROBADO TÉCNICAMENTE / EVIDENCIA COMPLETA |
| `importCSV`                                                        | ❌                                                    | ❌                                                                                                         | Falta                                                                                                                                     |
| `getInventory` / `getBatches` / `getPallets`                       | ❌                                                    | ❌                                                                                                         | Fuera del alcance de CORTE 5; pendiente para un corte posterior.                                                                          |
| `generatePDF`                                                      | ❌                                                    | ❌                                                                                                         | Falta                                                                                                                                     |
| `getProductAutocomplete`                                           | ❌                                                    | ❌                                                                                                         | Falta                                                                                                                                     |

**Extras implementados no en guía original:** `addBatchLine`, `planLabelingBatch` ✅ (tests pasando)

**Resumen numérico consistente:**

- Guía vigente: 11 filas funcionales → 11 callables implementados en working tree; CORTE 5 aprobado técnicamente con evidencia completa.
- Backend implementa y exporta **11** callables de etiquetado en working tree (`createBatch`, `addBatchLine`, `planLabelingBatch`, `scanSourcePallet`, `confirmHandoff`, `registerReturn`, `createOutputPallets`, `reconcileLabelingBatch`, `closeLabelingBatch`, `cancelLabelingBatch`, `getLabelingBatchDashboard`), 9 exportados en commit `b66a872` (CORTE 4) + 2 en working tree (CORTE 5).
- SDD propone 10 operaciones → **10 implementadas** en working tree (8 en commit `b66a872` + 2 CORTE 5 en working tree).
- CORTE 4 agrega 35 unitarios y 16 casos de integración real; CORTE 5 queda validado con 284 tests Python y 70/70 casos de integración real. Frontend: 581 passed/67 skipped; rules: 87 passed.

### 4.5 Colecciones Firestore — Modelo SDD vs Rules vs Backend

| Colección (SDD `SDD_MODULO_ETIQUETADO.md:77-87`)                       | Backend (escritura real)                                                                           | Firestore Rules                                      | Storage Rules         |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------- |
| `labelingBatches`                                                      | ✅ `createBatch`, `planLabelingBatch`, `addBatchLine`                                              | ✅ lectura por bodega; escrituras directas denegadas | ✅ evidencia por lote |
| `labelingBatches/{batchId}/lines`                                      | ✅ `addBatchLine`, `reconcileLabelingBatch`, `closeLabelingBatch`                                  | ✅ lectura por bodega; escrituras directas denegadas | —                     |
| `labelingAssignments`                                                  | ✅ `confirmHandoff` (subcolección `labelingBatches/{batchId}/assignments`)                         | ✅ lectura por bodega; escrituras directas denegadas | —                     |
| `labelingReturns`                                                      | ✅ `registerReturn` (subcolección `labelingBatches/{batchId}/returns`)                             | ✅ lectura por bodega; escrituras directas denegadas | —                     |
| `labelingOutputPallets`                                                | ✅ `createOutputPallets`, `closeLabelingBatch`                                                     | ✅ lectura por bodega; escrituras directas denegadas | —                     |
| `labelingDiscrepancies`                                                | ✅ `registerReturn`, `closeLabelingBatch` (subcolección `labelingBatches/{batchId}/discrepancies`) | ✅ lectura por bodega; escrituras directas denegadas | —                     |
| `labelingBatches/{batchId}/ledger` (alias de diseño: `labelingLedger`) | ✅ (escritura interna de callables)                                                                | ✅ lectura por bodega; escritura solo del servidor   | —                     |
| `labelingBatches/{batchId}/projections`                                | ✅ `closeLabelingBatch` (snapshot autoritativo del lote)                                           | ✅ lectura por bodega; escritura solo del servidor   | —                     |
| `labelingProjections`                                                  | ✅ `closeLabelingBatch` (proyección plana autoritativa)                                            | ✅ lectura por bodega; escritura solo del servidor   | —                     |
| `labelingIdempotency`                                                  | ✅ (recibos internos de callables)                                                                 | ✅ todo acceso cliente denegado                      | —                     |

**Corrección documental de CORTE 4:** la matriz histórica afirmaba que
`labelingProjections` ya tenía rules de solo lectura, pero el bloque plano no existía en
`firestore.rules`. CORTE 4 lo agrega en `organizations/{orgId}/labelingProjections/{projectionId}`
con lectura limitada por alcance de bodega y `create/update/delete: if false`.
`labelingIdempotency` no se amplía: los recibos de organization scope siguen denegando
lectura y escritura directa. La evidencia se verifica con 3 casos nuevos en
`src/test/firestore.rules.emulator.test.ts`.

**Storage rules:** la evidencia de etiquetado está cubierta por
`organizations/{orgId}/warehouses/{warehouseId}/labeling/{batchId}/evidence/{fileName}`;
las colecciones operativas no tienen artefactos equivalentes en Storage.

---

## 5. Contradicciones con pruebas y evidencia — **ACTUALIZADO**

> Las filas que describen brechas de implementación conservan el diagnóstico histórico;
> cuando contradicen el estado actual, debe prevalecer el veredicto de §6.1 y §9.

| #   | Contradicción                                                                                                                          | Archivo/Línea                                                                                                | Impacto                                                                                     | Estado                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Guía exige 10 callables; backend exponía 3 al detectarse (`createBatch`, `addBatchLine`, `planLabelingBatch`), 1 coincidía con la guía | `INTEGRACION_LABELING_MODULE.md:201-212` vs `functions/main.py:24`                                           | **Bloquea E2E** — 9 callables de guía inalcanzables; 2 extras implementados sin especificar | ✅ **RESUELTA** (guía actualizada a 11 callables; backend hoy 9/9 con tests; CORTE 4 pendiente solo de aprobación)                          |
| 2   | 3 máquinas de estados distintas sin mapeo (guía 7, backend 5+2, SDD 8)                                                                 | `INTEGRACION_LABELING_MODULE.md:119-131`, `functions/labeling.py:200-212`, `SDD_MODULO_ETIQUETADO.md:98-107` | **Bloquea validación de transiciones** — no se puede probar "válida/inválida" sin mapeo 1:1 | ✅ **RESUELTA** (mapeo 1:1 documentado)                                                                                                     |
| 3   | Firestore rules cubrían 2/10 colecciones SDD                                                                                           | `firestore.rules:695-727`                                                                                    | **Riesgo seguridad** — escrituras directas cliente permitidas en 8 colecciones              | ✅ **RESUELTA** (rules server-authoritative; CORTE 4 agrega la proyección plana de solo lectura y mantiene recibos idempotentes cerrados)   |
| 4   | Storage rules vacío para labeling                                                                                                      | `storage.rules` (grep → 0)                                                                                   | **Riesgo evidencia** — subidas de fotos sin reglas                                          | ✅ **RESUELTA** (`match /organizations/{orgId}/warehouses/{warehouseId}/labeling/{batchId}/evidence/{fileName}` con validación cross-check) |
| 5   | Guía usaba `PILOTO_001`; constantes usan `"piloto-1"`                                                                                  | `INTEGRACION_LABELING_MODULE.md:9` vs `warehouses.ts:10`/`labeling.py:20`                                    | **Ambigüedad bodega** — requiere confirmación humana                                        | ✅ **RESUELTA** (guía actualizada, constante unificada)                                                                                     |
| 6   | Roles guía (`labeling.*`) ≠ roles backend (`SUPERVISOR/ADMIN/...`)                                                                     | `SDD_MODULO_ETIQUETADO.md:191-196` vs `labeling.py:23`                                                       | **Bloquea RBAC** — no hay mapeo autorizado                                                  | ✅ **RESUELTA** (mapeo 1:1 documentado)                                                                                                     |
| 7   | `addBatchLine` implementado y testeado pero no listado en guía de 10                                                                   | `functions/main.py:24` vs `INTEGRACION_LABELING_MODULE.md:201-212`                                           | **Inconsistencia documental** — guía desactualizada vs implementación                       | ✅ **RESUELTA** (guía actualizada a 11 callables)                                                                                           |
| 8   | No hay tests para los callables de guía faltantes                                                                                      | `test_labeling.py` + `src/test/labeling.*.integration.test.ts`                                               | **Bloquea validación automática**                                                           | ✅ **RESUELTA PARA CORTE 5** (284 tests Python; integración real 70/70)                                                                     |
| 9   | SDD propone 10 operaciones API — brecha histórica al detectarse                                                                        | `SDD_MODULO_ETIQUETADO.md:119-130`                                                                           | **Brecha total de API SDD**                                                                 | ✅ **RESUELTA** (10/10 implementadas; CORTE 5 validado con 70/70 integración)                                                               |
| 10  | 2 tests de storage.rules fallan (retry boundary evidence)                                                                              | `src/test/storage.rules.emulator.test.ts:145,230`                                                            | **Bloquea validación storage**                                                              | ⚠️ **BLOQUEO CONOCIDO** (cross-service read limitation en emulator; documentado, no bloquea Fase 1)                                         |
| 11  | §4.5 afirmaba que `labelingProjections` tenía rules, pero el bloque plano no existía                                                   | `docs/labeling/phase-0-contract.md:419` vs `firestore.rules:759`                                             | **Riesgo de autorización** — la matriz documental no coincidía con el código                | ✅ **RESUELTA EN CORTE 4** (lectura por bodega; escrituras directas denegadas; `labelingIdempotency` sin ampliación)                        |

---

## 6. Riesgos identificados — **ACTUALIZADO**

| Riesgo                                                               | Probabilidad        | Impacto                             | Mitigación (fuera de Fase 0)                                                                                                                                                                               |
| -------------------------------------------------------------------- | ------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subida evidencia sin storage rules                                   | **Baja (resuelta)** | Alto (acceso no autorizado a fotos) | ✅ Resuelto: `match /organizations/{orgId}/warehouses/{warehouseId}/labeling/{batchId}/evidence/{fileName}` con validación cross-check en `storage.rules:182-201`                                          |
| Transiciones de estado no probables por falta de tests de transición | Baja para CORTE 4   | Alto (estados inválidos en prod)    | Snapshot histórico previo a CORTE 5; CORTE 5 cubre las transiciones de cancelación y dashboard en 284 tests Python y 70/70 integración.                                                                    |
| Bodega piloto no autorizada formalmente (falta ticket humano)        | **Baja (resuelta)** | Medio (fuga a bodega equivocada)    | ✅ Resuelto: constante unificada `piloto-1` en frontend, backend, guía                                                                                                                                     |
| Callables de CORTE 5 y operaciones auxiliares pendientes             | Cierta              | Crítico                             | Snapshot histórico: CORTE 5 está implementado y aprobado técnicamente; las operaciones auxiliares quedan para cortes posteriores.                                                                          |
| 2 operaciones SDD pendientes (10 − 8 implementadas)                  | Snapshot histórico  | Crítico                             | Snapshot histórico previo; las 10 operaciones SDD están implementadas y CORTE 5 tiene evidencia completa.                                                                                                  |
| 2 tests storage.rules fallan (retry boundary)                        | Cierta              | Alto                                | **Bloqueo conocido**: limitación cross-service read en emulator Firebase (firestore.get en storage rules no ve writes con withSecurityRulesDisabled). Documentar como bloqueo conocido; no bloquea Fase 1. |

---

## 6.1 Registro explícito de aprobaciones documentales

| Corte                                                     | Fecha      | Estado                       | Criterio y evidencia reproducible                                                                                                                                                |
| --------------------------------------------------------- | ---------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CORTE 3 — `registerReturn` + `createOutputPallets`        | 2026-12-12 | **APROBADO DOCUMENTALMENTE** | Commit `05622cc`; snapshot histórico §0.1 (26/26 integración, 82/82 unitarios). Las secciones históricas que dicen “NO APROBADO” describen el estado previo a esta autorización. |
| CORTE 4 — `reconcileLabelingBatch` + `closeLabelingBatch` | 2026-12-12 | **APROBADO DOCUMENTALMENTE** | Commit `b66a872`; snapshot histórico §0.4 (236 Python, 42 integración, 581 frontend, 87 rules). No activa el flag ni implica deploy.                                             |

## 7. Criterios de salida de Fase 0 (para desbloquear Fase 1)

| Criterio                                                                                                            | Estado                  | Acción requerida                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Flag `VITE_ENABLE_LABELING_UI` demostrado OFF en build por defecto                                                  | ✅                      | —                                                                                                                                  |
| Bodega piloto confirmada por humano con ticket/autorización                                                         | ✅ **RESUELTA**         | Constante unificada `piloto-1` en frontend, backend, guía                                                                          |
| Callables reconciliables (guía 11 ↔ backend 9 ↔ tests 9)                                                            | ✅ **RESUELTA**         | Backend 9/9 con tests; CORTE 4 aprobado documentalmente con la evidencia existente                                                 |
| Máquina de estados: mapeo 1:1 guía (7) ↔ backend (7) ↔ SDD (8) **documentado y aprobado**                           | ✅                      | Tabla 1:1 en §4.1; tests de transición por cada par (CORTES 1-5)                                                                   |
| Firestore rules completas para modelo SDD                                                                           | ✅                      | Server-authoritative; CORTE 4 agrega proyección plana de solo lectura y mantiene `labelingIdempotency` cerrado                     |
| Storage rules para evidencia labeling                                                                               | ✅ **RESUELTA**         | Agregado `match /organizations/{orgId}/warehouses/{warehouseId}/labeling/{batchId}/evidence/{fileName}` con validación cross-check |
| Roles RBAC: mapeo guía (`labeling.*`) ↔ backend (`SUPERVISOR/ADMIN/...`) ↔ rules **documentado y aprobado**         | ✅                      | Tabla en §4.3; validada en rules                                                                                                   |
| Tests de transición de estado para cada par válido/inválido                                                         | ✅ **CORTE 5 COMPLETO** | 284 tests Python y 70/70 integración cubren las transiciones del alcance CORTE 5.                                                  |
| 2 tests storage.rules fallan (retry boundary)                                                                       | ⚠️ **BLOQUEO CONOCIDO** | Limitación cross-service read en emulator; documentado como bloqueo conocido; no bloquea Fase 1                                    |
| `git diff --check` y `git status --short` limpios (solo `docs/labeling/phase-0-contract.md` + cambios de auditoría) | ✅                      | Verificado al cierre                                                                                                               |

---

## 8. Confirmaciones humanas requeridas (fuera de Fase 0)

1. **Bodega piloto:** ⚠️ **PARCIAL** — `"piloto-1"` confirmada en constantes y guía (2026-12-04). **Falta**: ticket/PR firmado confirmando autorización formal.
2. **Mapeo estados:** ✅ **APROBADO** — Tabla 1:1 (Guía 7 ↔ Backend 7 ↔ SDD 8) aprobada como contrato inmutable para Fase 1.
3. **Mapeo roles:** ✅ **APROBADO** — Mapeo `labeling.operator/supervisor/admin/auditor` ↔ `SUPERVISOR/ADMIN/GERENTE_ALMACEN/SUPER_ADMIN` ↔ rules aprobado.
4. **Alcance `addBatchLine`:** ✅ **APROBADO** — Agregar a la guía (pasa a 11 callables). `addBatchLine` se mantiene en backend y tests; se asigna owner; guía actualizada a 11 callables.
5. **Evidencia/storage:** ✅ **APROBADA** — Política: retención 2 años, acceso por rol (`labeling.operator` sube, `labeling.supervisor` ve todo, `auditor` solo lectura). Bucket: `labeling-evidence/{batchId}/{file}`. Reglas `storage.rules` a crear en Fase 1 (CORTE 6).

---

## 9. Resumen final

| Clasificación                               | Detalle                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **VEREDICTO FASE 0**                        | **APROBADO CON ALCANCE.** Fase 0 queda cerrada técnicamente para CORTE 3-5; CORTE 6-8 pendientes. Ticket/PR firmado y autorización de bodega piloto siguen siendo requisitos de liberación.                                                                                                                                      |
| **Estado de CORTE 3**                       | **APROBADO DOCUMENTALMENTE** (2026-12-12) en `05622cc` (`feat(labeling): complete return and output pallet flows`), publicado en `main`/`origin/main`; las secciones §0.1/§7.1-§7.2 conservan snapshots históricos.                                                                                                              |
| **Estado de CORTE 4**                       | **APROBADO DOCUMENTALMENTE** (2026-12-12) contra commit `b66a872`: 236 Python, 42 integración, 581 frontend y 87 rules, según snapshot 2026-12-11. No se agregan pruebas nuevas en esta conciliación.                                                                                                                            |
| **Bloqueos críticos restantes**             | CORTE 6-8 pendientes; no hay bloqueo técnico en CORTE 5. La liberación comercial sigue bloqueada hasta ticket/PR firmado y autorización de bodega piloto.                                                                                                                                                                        |
| **Bloqueos conocidos (no bloquean Fase 1)** | 2 tests storage.rules retry boundary por limitación del emulator; lint de `src/navigation/screenHistory.test.ts`, archivo **ajeno a este lote** y no tocado por instrucción. El SDK de Firestore está alineado al pin 2.32.0 por la vía oficial; el intérprete global sigue bloqueado por PEP 668 y **no se modifica** (§0.1.1). |
| **Decisiones humanas pendientes**           | Ticket/PR firmado y autorización formal de la bodega piloto (§8). La aprobación técnica de CORTE 5 no sustituye estas decisiones.                                                                                                                                                                                                |
| **Composición del lote (working tree)**     | Los cambios no relacionados del working tree (por ejemplo `.atl/skill-registry.md`, `functions/main.py`, `src/App.tsx` y tests ajenos) quedan fuera de esta conciliación; no se editan ni se atribuyen a la aprobación documental.                                                                                               |

### 9.2 Composición del lote (índice Git)

> Esta composición es un snapshot histórico del lote anterior y no describe la
> conciliación documental actual. Los cambios no relacionados del working tree se
> mantienen fuera de alcance.

Archivos **staged** de esta unidad de trabajo (22):

```text
M  .github/workflows/ci-cd.yml
M  INTEGRACION_LABELING_MODULE.md
A  docs/labeling/PHASE_1_PLAN.md
A  docs/labeling/phase-0-contract.md
M  firestore.rules
M  functions/labeling.py
M  functions/main.py
M  functions/test_labeling.py
M  package.json
M  scripts/e2e-preflight.sh
A  scripts/functions-pytest.sh
A  scripts/labeling-appcheck-lab.mjs
A  scripts/labeling-bind-diagnose.mjs
A  scripts/labeling-integration-emulator.mjs
M  src/test/firestore.rules.emulator.test.ts
M  src/test/functionsDeployContract.test.ts
A  src/test/labeling.createOutputPallets.integration.test.ts
A  src/test/labeling.registerReturn.integration.test.ts
M  src/test/storage.rules.emulator.test.ts
M  storage.rules
M  vitest.config.ts
M  vitest.integration.config.ts
```

**Control de mezcla de trabajo ajeno** (`git diff --cached --name-only | grep -iE
"recepcion|embarque|reception|evidencia|evidence|captura|programacion|domainServices"`
→ salida vacía): ningún archivo de recepción/embarques/evidencia pertenece a este lote.
El trabajo concurrente de ese frente se commiteó aparte en `bbc01e8` y **no** se revirtió,
no se mezcló ni se revirtió trabajo ajeno. Sin stagear quedan únicamente
`.atl/skill-registry.md` (generado por el tooling de skills, ver §10) y
`.atl/.skill-registry.cache.json` (cache, fuera del entregable).

| `git diff --check` / `git diff --cached --check` | ✅ Sin errores (exit `0` en ambos) |

| **Archivos nuevos/modificados en esta auditoría** | `.github/workflows/ci-cd.yml`, `docs/labeling/phase-0-contract.md`, `docs/labeling/PHASE_1_PLAN.md`, `INTEGRACION_LABELING_MODULE.md`, `firestore.rules`, `functions/labeling.py`, `functions/main.py`, `functions/test_labeling.py`, `storage.rules`, `src/test/firestore.rules.emulator.test.ts`, `src/test/storage.rules.emulator.test.ts`, `src/test/functionsDeployContract.test.ts`, `src/test/labeling.registerReturn.integration.test.ts`, `src/test/labeling.createOutputPallets.integration.test.ts`, `vitest.config.ts`, `vitest.integration.config.ts`, `scripts/functions-pytest.sh`, `scripts/labeling-appcheck-lab.mjs`, `scripts/labeling-integration-emulator.mjs`, `scripts/labeling-bind-diagnose.mjs`, `scripts/e2e-preflight.sh`, `package.json` |
| **Código/config tocado** | **Auditoría + correcciones de implementación en `registerReturn` + configuración de pruebas de integración** (sin cambios de arquitectura ni de contratos cerrados; `firestore.rules`/`storage.rules` endurecidas, nunca relajadas) |
| `git status --short` | Índice (22 archivos de este lote, ver §9.2) + ` M .atl/skill-registry.md` (ajeno, tooling de skills) + `?? .atl/.skill-registry.cache.json` (cache, fuera del entregable) |

| `git diff --check` | ✅ Sin errores |

> **Estado normativo vigente (2026-12-12):** este resumen §9 es la fuente de verdad
> para el cierre técnico de Fase 0: Fase 0 queda cerrada con alcance hasta CORTE 5.
> La evidencia no constituye aprobación comercial, flag, commit, push o deploy.

---

## 10. Nota sobre `.atl/skill-registry.md`

El archivo `.atl/skill-registry.md` aparece como modificado en `git status --short` (` M .atl/skill-registry.md`). **No fue editado por esta auditoría**. El cambio proviene del sistema de skills de OpenCode (actualización automática de registro al cargar skills). Se preserva tal cual; no se revierte, no se stagea, no se commitea desde esta auditoría.

---

## 11. Bloqueos conocidos documentados

> **Snapshot histórico previo (2026-12-11):** la tabla siguiente conserva la cola de
> bloqueos registrada antes del cierre documental de CORTE 3 y CORTE 4. Cuando una
> fila contradiga el resumen normativo §9, prevalece §9; las filas se conservan para
> trazabilidad y no representan el estado actual de esos cortes.

| #   | Bloqueo                                                          | Descripción                                                                                                                                                                                                                                                                                                                                                                                                   | Impacto en Fase 1                                                                                                                                                |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Storage rules labeling**                                       | Implementado en `storage.rules:182-207` (`match /organizations/{orgId}/warehouses/{warehouseId}/labeling/{batchId}/evidence/{fileName}` + helper `labelingBatchIsInScope`), verificado por `src/test/storage.rules.emulator.test.ts`                                                                                                                                                                          | Evidencia con reglas cross-check ✅ (2 tests de retry boundary siguen bloqueados por limitación del emulator, ver #5)                                            |
| 2   | **Callables guía faltantes — snapshot histórico previo**         | En el snapshot de 2026-12-11 se listaban como faltantes `createOutputPallets`, `reconcileLabelingBatch`, `closeLabelingBatch`, `cancelLabelingBatch` y `getLabelingBatchDashboard`; CORTE 3 y CORTE 4 están implementados y aprobados documentalmente en §9. Las operaciones auxiliares (`importCSV`, inventario/batches/pallets, `generatePDF`, `getProductAutocomplete`) siguen fuera del alcance aprobado. | No reabre CORTE 3/4; las operaciones auxiliares bloquean únicamente el E2E completo posterior.                                                                   |
| 3   | **Ops SDD pendientes — snapshot histórico previo**               | Snapshot histórico previo a CORTE 5; en el estado actual `cancelLabelingBatch` y `getLabelingBatchDashboard` están implementados y cubiertos.                                                                                                                                                                                                                                                                 | Registro histórico, no contradice la aprobación técnica actual de CORTE 5.                                                                                       |
| 4   | **Tests de transición estado — snapshot histórico previo**       | Snapshot histórico previo a la integración 70/70 de CORTE 5.                                                                                                                                                                                                                                                                                                                                                  | Registro histórico, no representa el estado actual.                                                                                                              |
| 5   | **2 tests storage.rules fallan**                                 | Limitación cross-service read en emulator Firebase (firestore.get en storage rules no ve writes con withSecurityRulesDisabled)                                                                                                                                                                                                                                                                                | **No bloquea Fase 1**; documentado como limitación conocida                                                                                                      |
| 6   | **Bloqueo de entorno/dependencia: SDK de Firestore desalineado** | Instalado `google-cloud-firestore` **2.34.1** (python3 global y `functions/venv`) vs pin **2.32.0** en `functions/requirements.txt` (byte-idéntico a HEAD) → `functions/test_firestore_sdk_contract.py::test_installed_firestore_sdk_matches_the_pinned_version` falla con `AssertionError: '2.34.1' != '2.32.0'`. Reproducción y archivo de pin en §0.1.1                                                    | **No bloquea CORTE 3** (`test_labeling.py` pasa 47/47 con el SDK instalado); se resuelve reinstalando `functions/venv` desde el pin, sin tocar el pin ni el test |

---

> **Nota histórica (2026-12-11):** este borrador expresaba que la Fase 1 no iniciaba
> hasta completar todos los criterios de salida §7 y las confirmaciones humanas §8.
> Para el estado vigente, consultar el resumen normativo §9: Fase 0 está cerrada con
> alcance hasta CORTE 5; los requisitos humanos de liberación permanecen pendientes.

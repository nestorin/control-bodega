# Estrategia de Optimización de Sistema Firebase

## Estado Actual

### Problema identificado

1. **Botón "Ver" en EtiquetadoDashboard no funciona** - La función `handleViewBatch` solo hace `console.log` y la navegación está comentada
2. **Falta ruta para detalle de lote** - No existe una ruta `/etiquetado/[batchId]` para ver detalles
3. **Almacén no visible en resumen** - El formulario crea lotes pero no muestra el almacén seleccionado claramente

## Cambios Implementados

### 1. BatchForm.tsx - Agregar campo de Almacén

**Archivo:** `src/components/labeling/BatchForm.tsx`

**Cambios:**

- Importado `getWarehouseName` desde `@/config/warehouses`
- Agregado campo "Almacén" en la sección "Datos del Lote"
- El campo muestra el nombre legible del almacén (ej: "Tehuacan-1" en lugar de "piloto-1")
- El campo es solo lectura ya que el almacén se selecciona en el nivel superior

**Código agregado:**

```tsx
{
  /* Almacén */
}
<div>
  <label className="block text-sm font-medium text-gray-700 mb-1">
    Almacén <span className="text-red-500">*</span>
  </label>
  <input
    type="text"
    value={getWarehouseName(activeWarehouseId) || activeWarehouseId || "—"}
    readOnly
    className="w-full px-3 py-2 border border-gray-300 rounded-lg bg-gray-100 text-gray-700"
    aria-label="Almacén"
  />
  <p className="text-xs text-gray-500 mt-1">Almacén donde se recibe la mercancía</p>
</div>;
```

### 2. NuevaEtiquetado.tsx - Mostrar Almacén en Header

**Archivo:** `src/screens/NuevaEtiquetado.tsx`

**Cambios:**

- Importado `getWarehouseName` desde `@/config/warehouses`
- Actualizado el header para mostrar el almacén en el subtítulo
- Reemplazado texto estático "Capture tarimas y guarde el borrador" por el nombre del almacén

**Código actualizado:**

```tsx
<h1 className="text-xl font-bold text-gray-900">Nuevo Lote de Etiquetado</h1>
<p className="text-sm text-gray-500">
  {getWarehouseName(primaryWarehouseId) || primaryWarehouseId || "—"}
</p>
```

### 3. EvidencePreview.tsx - Mostrar Nombre del Almacén

**Archivo:** `src/components/labeling/EvidencePreview.tsx`

**Cambios:**

- Importado `getWarehouseName` desde `@/config/warehouses`
- Actualizado el campo "Bodega" para mostrar el nombre legible del almacén

**Código actualizado:**

```tsx
<div>
  <p className="text-gray-500">Bodega</p>
  <p className="font-medium">
    {batch.warehouseId ? getWarehouseName(batch.warehouseId) || batch.warehouseId : "—"}
  </p>
</div>
```

## Próximos Pasos (Pendientes)

### Solucionar el botón "Ver" que no funciona

**Problema:** En `EtiquetadoDashboard.tsx` línea 86-90, la función `handleViewBatch` solo hace console.log:

```tsx
const handleViewBatch = (batchId: string) => {
  // Navigate to batch detail view
  console.log("View batch:", batchId);
  // window.location.href = `/etiquetado/${batchId}`;
};
```

**Acciones necesarias:**

1. Crear componente `EtiquetadoDetalle.tsx` para mostrar detalles del lote
2. Agregar ruta en `App.tsx`: `<Route path="/etiquetado/[batchId]" element={<EtiquetadoDetalle />} />`
3. Habilitar navegación en `handleViewBatch`
4. El componente debe mostrar:
   - Información del lote (batchId, estado, fechas)
   - Almacén con nombre legible
   - Líneas de producto con detalles
   - Progreso (asignados/devueltos/pendientes)
   - Botones de acción según estado

## Archivos Modificados

| Archivo                                       | Líneas Modificadas               | Descripción                    |
| --------------------------------------------- | -------------------------------- | ------------------------------ |
| `src/components/labeling/BatchForm.tsx`       | +1 import, +18 líneas            | Agregar campo de almacén       |
| `src/screens/NuevaEtiquetado.tsx`             | +1 import, +4 líneas modificadas | Mostrar almacén en header      |
| `src/components/labeling/EvidencePreview.tsx` | +1 import, +7 líneas modificadas | Mostrar nombre almacén legible |

## Verificación

- ✅ Lint pasa sin errores
- ✅ Build exitoso
- ✅ Tests de BatchForm pasan (117 passed)

## Estrategia de Optimización de Firebase (Separada)

Ver archivo `STRATEGIA_OPTIMIZACION_FIREBASE.md` para la estrategia de reducción de costos de lecturas/escrituras en Firestore.

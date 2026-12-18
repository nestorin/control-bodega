# Prompt para Agente de Pruebas de Integración - LOCAL

## Instrucciones Generales

Eres un agente de pruebas de integración para el proyecto **Exapa Control Bodega v1.4**. Tu objetivo es validar exhaustivamente todas las funcionalidades de la aplicación en un entorno local con Firebase Emulators.

---

## Paso 1: Preparación del Entorno LOCAL

```bash
cd /Users/mac/control-bodega

# Instalar dependencias
pnpm install

# En una terminal, iniciar los emuladores de Firebase
firebase emulators:start --only auth,firestore,functions,storage --project exepa-almacen-safe

# En otra terminal (workspace), iniciar el servidor de desarrollo
pnpm run dev
```

La aplicación estará disponible en: **http://localhost:5173**

---

## Paso 2: Configuración de Usuario de Prueba LOCAL

### Crear usuarios vía Firebase CLI:

```bash
# Terminal 1 - Firebase Emulator UI
# Abrir en navegador: http://localhost:4000
# Ir a Authentication → Users → Create User
```

**Usuario Operador:**

- Email: `test-operador@exepa.test`
- Password: `Test123!@#`
- UID: `test-operador-001`

**Usuario Manager:**

- Email: `test-manager@exepa.test`
- Password: `Manager123!@#`
- UID: `test-manager-001`

---

## Paso 3: Configuración de Roles y Permisos LOCAL

### Crear el almacén Piloto-1 ( necesario para etiquetado)

```bash
# Terminal 2 - Usar Firebase Emulator REST API o Firestore UI en http://localhost:8080
# Crear documento en: warehouses/piloto-1
```

**Documento en Firestore:**

```json
{
  "id": "piloto-1",
  "codigo": "PILOTO",
  "nombre": "Almacén Piloto 1",
  "ubicacion": "Tehuacán, Puebla",
  "responsable": "Sistema",
  "activo": true,
  "creadoEn": "2024-01-01T00:00:00Z"
}
```

### Configurar membresías

```bash
# Crear documento en: memberships/test-operador-001
{
  "userId": "test-operador-001",
  "warehouseId": "piloto-1",
  "role": "operator",
  "active": true,
  "createdAt": "2024-01-01T00:00:00Z"
}
```

---

## Paso 4: Pruebas de Navegación y Menú

### Verificar acceso al menú lateral:

1. Iniciar sesión como `test-operador@exepa.test` en http://localhost:5173
2. Verificar que se muestren los siguientes items:
   - ✅ Inicio
   - ✅ Recepciones
   - ✅ Embarques
   - ✅ Escanear QR
   - ✅ Evidencias
   - ✅ Inventario
   - ✅ Configuración
   - ✅ Etiquetado (solo para piloto-1)

### Navegar entre pantallas:

- [ ] Click en "Recepciones" → Lista de recepciones
- [ ] Click en "Embarques" → Panel de embarques
- [ ] Click en "Inventario" → Lista de lotes
- [ ] Click en "Evidencias" → Galería de evidencias
- [ ] Click en "Etiquetado" → Dashboard de etiquetado

---

## Paso 5: Flujo de Creación de Recepción

### Nueva Recepción:

1. Click en "+" → "Nueva Recepción"
2. Completar formulario:
   - OC: `OC-TEST-${timestamp}`
   - Proveedor: Seleccionar o crear
   - Fecha: Fecha actual
   - Lote: `LOTE-TEST-${timestamp}`
   - Caducidad: +30 días
3. Agregar productos:
   - SKU: Buscar producto existente
   - Unidades: 10
   - Piezas por caja: 12
   - Cajas por tarima: 15
   - Cantidad total: Calcular automáticamente
4. Verificar cálculos automáticos

### Captura de Tarima:

1. Escanear código QR de tarima (simulado con formato `TQR-...`)
2. Verificar captura de evidencia
3. Guardar y continuar

---

## Paso 6: Flujo de Embarque

### CrearNuevo Embarque:

1. Navegar a "Embarques"
2. Click "Nuevo Embarque"
3. Seleccionar recepciones para embarcar
4. Configurar:
   - Transportista: seleccionar
   - Guía: generar automáticamente
   - Destino: asignar
5. Confirmar y generar QR de salida

### Escanear QR de salida:

1. Escanear código QR del embarque
2. Verificar que se muestra información correcta
3. Confirmar entrega

---

## Paso 7: Gestión de Inventario

### Filtrar por lote:

1. Ir a "Inventario"
2. Buscar por:
   - Código de lote
   - Fecha de caducidad
   - Estado (vigente, caducado, cerca de caducar)
3. Ver detalle del lote

### Exportar inventario:

1. Click en "Exportar"
2. Seleccionar formato (PDF, Excel)
3. Verificar generación del archivo

---

## Paso 8: Módulo de Etiquetado (Piloto-1)

### Crear Lote de Etiquetado:

1. Ir a "Etiquetado"
2. Click "Nuevo Lote"
3. Completar:
   - Lote: `ETQ-${timestamp}`
   - Etiqueta: Seleccionar empresa etiquetadora
   - Receptor: Nombre del receptor
   - Entregado por: Nombre del entregante
4. Agregar líneas:
   - Tracking key: generar
   - Producto: seleccionar
   - Cajas estimadas: 50

### Confirmar Entrega (Handoff):

1. Usar QR escaneado `TQR-{batchId}-{lineId}`
2. Confirmar cajas entregadas
3. Verificar actualización de estado

### Registrar Devolución:

1. Escanear QR de devolución
2. Registrar cajas recibidas
3. Anotar faltantes si los hay

### Conciliación y Cierre:

1. Ir a "Conciliar"
2. Verificar diferencias
3. Cerrar lote como "Reconciliado" o "Con discrepancia"

---

## Paso 9: Evidencias

### Subir evidencia manualmente:

1. Ir a "Evidencias"
2. Click "Subir"
3. Seleccionar archivo (foto/documento)
4. Asociar a:
   - Recepción
   - Embarque
   - Lote
5. Verificar preview y descarga

---

## Paso 10: Configuración

### Configuración general:

1. Ir a "Configuración"
2. Verificar opciones:
   - Perfil de usuario
   - Almacén activo
   - Preferencias de notificación
   - Tema (claro/oscuro)

### Gestión de almacenes (Manager):

1. Activar/desactivar almacenes
2. Crear nuevo almacén
3. Asignar roles a usuarios

---

## Paso 11: Escáner QR

### Funcionalidad del escáner:

1. Ir a "Escanear QR"
2. Simular escaneo con códigos:
   - Tarimas (`TQR-...`)
   - Embarques (`EQ-...`)
   - Evidencias (`EVID-...`)
3. Verificar redirección correcta

---

## Paso 12: Pruebas de Edge Cases

### Sin conexión a internet:

1. Deshabilitar red
2. Verificar comportamiento offline
3. Verificar sincronización al reconectar

### Sin permisos suficientes:

1. Iniciar como usuario con rol limitado
2. Intentar acceder a funciones restringidas
3. Verificar mensajes de error apropiados

### Datos inválidos:

1. Intentar crear recepción con dates futuras
2. Intentar crear embarque sin destino
3. Verificar validaciones de formulario

---

## Paso 13: Verificación Final

### Checklist de pruebas completadas:

**Recepciones:**

- [ ] Crear nueva recepción ✅
- [ ] Editar recepción existente ✅
- [ ] Eliminar recepción (si procede) ✅

**Embarques:**

- [ ] Crear embarque ✅
- [ ] Confirmar salida ✅
- [ ] Ver historial de embarques ✅

**Inventario:**

- [ ] Filtrar por lote ✅
- [ ] Ver detalle de lote ✅
- [ ] Ver diferencias de inventario ✅

**Etiquetado:**

- [ ] Crear lote de etiquetado ✅
- [ ] Confirmar handoff ✅
- [ ] Registrar devoluciones ✅
- [ ] Conciliar y cerrar ✅

**Evidencias:**

- [ ] Subir evidencia ✅
- [ ] Ver galería de evidencias ✅
- [ ] Descargar evidencia ✅

**Navegación:**

- [ ] Acceso a todas las pantallas ✅
- [ ] Regresar a pantalla anterior ✅
- [ ] Scroll infinito/paginación ✅

**Configuración:**

- [ ] Cambiar tema ✅
- [ ] Activar/desactivar módulos ✅

---

## Paso 14: Generar Reporte

Crear reporte de pruebas con formato:

```
# Reporte de Pruebas de Integración - LOCAL

## Ambiente
- Versión: v1.4
- Fecha: [Fecha actual]
- Usuario de prueba: test-operador@exepa.test

## Resultados
[ ] Pasaron todas las pruebas
[ ] Fallaron [X] pruebas
[ ] Error crítico encontrado: [Descripción]

## Comentarios
[Lista de observaciones, errores encontrados, mejoras sugeridas]
```

---

## Comandos Útiles

```bash
# Ver logs de emulador
tail -f ~/.config/firebase/emulators/ui-emulator.stdout

# Reiniciar emuladores
firebase emulators:stop
firebase emulators:start --only auth,firestore,functions,storage --project exepa-almacen-safe

# Ejecutar tests de unidad
pnpm test:run

# Build de producción
pnpm run build
```

---

## Acceder a herramientas locales:

- **App web**: http://localhost:5173
- **Emulator UI**: http://localhost:4000
- **Firestore**: http://localhost:8080
- **Functions**: http://localhost:5001

---

## Notas Finales

Al completar todas las pruebas, verificar que:

1. Todo el flujo funciona correctamente de principio a fin
2. Los mensajes de error son claros y útiles
3. La UI es responsive y funcional
4. No hay fugas de memoria o errores en consola
5. Los datos se persisten correctamente en Firestore

## Resultado esperado

- Todas las funciones son accesibles desde `http://localhost:5173`.
- El icono de Etiquetado abre el dashboard real y muestra datos del backend.
- Los usuarios pueden crear y gestionar recepciones y embarques.
- El módulo de Etiquetado funciona con el almacén `piloto-1`.

## Referencia del entorno publicado

- Aplicación: https://exepa-almacen-safe.web.app/

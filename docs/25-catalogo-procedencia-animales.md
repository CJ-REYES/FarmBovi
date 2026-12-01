# Catálogo Ampliado de Procedencia de Animales

Este documento detalla las decisiones de modelado, el catálogo definitivo de procedencia de bovinos, las reglas condicionales, la migración reversible y las pruebas implementadas en Backend (.NET 10 / EF Core) y Frontend (React / TypeScript / Dexie / Sync Push-Pull).

---

## 1. Decisión arquitectónica: Origen histórico vs. Propiedad actual

- **Propiedad / pertenencia actual:** se determina exclusivamente por `IdRancho` y el estado operativo (`Estado = Activo` vs `Vendido` / `Baja`).
- **Origen histórico (`Procedencia`):** responde únicamente a *cómo ingresó históricamente el animal al rancho*.
- **Evaluación de `PROPIO`:**
  - En altas nuevas se recomienda elegir el origen histórico real (`NACIDO`, `COMPRADO`, `TRANSFERIDO`, `DONADO`, `INTERCAMBIO`, `HEREDADO` u `OTRO`).
  - Se conserva `PROPIO` en el catálogo tipado exclusivamente como **valor de compatibilidad para inventario base histórico preexistente** cuyo origen específico no se documentó al digitalizar el rancho, evitando mezclar propiedad actual con origen histórico y garantizando cero ruptura en registros legados.

---

## 2. Catálogo definitivo tipado y reglas condicionales

| Código canónico | Significado | Campos condicionales (`procedenciaDetalle`) | Obligatorios |
| :--- | :--- | :--- | :--- |
| `NACIDO` | Nacido en el propio rancho | `idMadre`, `referenciaMadre`, `idPadre`, `referenciaPadre`, `tipoNacimiento`, `notasGenealogia` (+ `fechaNacimiento` en `Animal`) | Cuando corresponda (valida UUIDs, madre ≠ padre, catálogo de tipo de nacimiento) |
| `COMPRADO` | Adquirido por compra | `fechaCompra`, `proveedor`, `precioCompra`, `documentoReferencia`, `ranchoOrigen` | Cuando corresponda (`precioCompra >= 0`, `fechaCompra <= fechaIngreso`) |
| `DONADO` | Recibido por donación | `fechaRecepcion`, `donante`, `documentoReferencia` | `fechaRecepcion` y `donante` obligatorios |
| `TRANSFERIDO` | Recibido desde otro rancho | `ranchoOrigen`, `fechaTransferencia`, `idMovimientoOrigen` | `ranchoOrigen` y `fechaTransferencia` obligatorios |
| `INTERCAMBIO` | Permuta de animales o bienes | `contraparte`, `fechaIntercambio`, `descripcionIntercambio` | `contraparte`, `fechaIntercambio` y `descripcionIntercambio` obligatorios |
| `HEREDADO` | Adquirido por herencia | `fechaHerencia`, `titularOrigen`, `documentoReferencia` | `fechaHerencia` y `titularOrigen` obligatorios |
| `OTRO` | Otra procedencia | `descripcionOtro` | `descripcionOtro` obligatorio |
| `PROPIO` | Inventario base histórico | `null` | Compatibilidad con registros antiguos (`"Propio"`, `"Rancho"`) |

Valores arbitrarios fuera del catálogo (salvo los alias legados normalizados) son rechazados tanto en Frontend (`validateCattleInput`) como en Backend (`AnimalDto`, `FarmDomainValidationService` y `SincronizacionController`).

---

## 3. Migración EF Core reversible y trazabilidad

- **Migración:** [`BackEnd/Migrations/20261127085725_ExpandAnimalProcedenciaCatalog.cs`](../BackEnd/Migrations/20261127085725_ExpandAnimalProcedenciaCatalog.cs).
- **Orden seguro en `Up()`:**
  1. Agrega `ProcedenciaDetalleJson` (`longtext`, nullable).
  2. Ejecuta migración SQL sobre `Animal` normalizando alias legados (`Propio` → `PROPIO`, `Compra` → `COMPRADO`, `Nacimiento en rancho` → `NACIDO`, `Traslado` → `TRANSFERIDO`, etc.) y preservando cualquier texto libre anterior en `ProcedenciaDetalleJson = JSON_OBJECT('descripcionOtro', TRIM(Procedencia))` con `Procedencia = 'OTRO'` (cero pérdida de datos).
  3. Acota `Procedencia` a `varchar(30)` y crea el índice `IX_Animal_Procedencia`.
- **Reversibilidad en `Down()`:** amplía `Procedencia` a `varchar(250)`, restaura `descripcionOtro` cuando aplica y elimina la columna e índice.
- **Integridad de módulos relacionados:** `GenealogiaAnimal` y `MovimientoAnimal` conservan exactamente su esquema y registros sin alteraciones destructivas.

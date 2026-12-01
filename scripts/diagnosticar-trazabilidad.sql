-- Ejecutar en una copia autorizada después de asignar @ganabivi_rancho al UUID del rancho.
-- Todas las tablas se consultan en lectura. Cada fila es una señal para cotejar con el expediente.
WITH animales AS (
    SELECT IdAnimal, IdLote, FechaIngreso, FechaSalida, Estado, EliminadoEn, VersionRegistro
    FROM Animal
    WHERE IdRancho = @ganabivi_rancho
),
hechos AS (
    SELECT m.IdAnimal, m.IdMovimiento, m.Tipo, m.Fecha, m.CreadoEn,
           m.IdLoteOrigen, m.IdLoteDestino, m.VersionRegistro, m.EliminadoEn, m.EsTransicionAplicada
    FROM MovimientoAnimal m JOIN animales a ON a.IdAnimal = m.IdAnimal
),
trayectoria AS (
    SELECT h.*,
           CASE WHEN LOWER(TRIM(Tipo)) IN ('venta','baja') THEN NULL ELSE IdLoteDestino END AS LoteResultante,
           CASE WHEN EsTransicionAplicada = 1 OR LOWER(TRIM(Tipo)) IN ('alta','venta','baja')
                     OR IdLoteDestino IS NOT NULL THEN 1 ELSE 0 END AS DestinoObservable
    FROM hechos h
    WHERE EliminadoEn IS NULL AND (EsTransicionAplicada IS NULL OR EsTransicionAplicada = 1)
      AND LOWER(TRIM(Tipo)) IN ('alta','cambiointerno','cambio interno','traslado','venta','baja')
),
secuencia AS (
    SELECT t.*,
           LAG(LoteResultante) OVER orden AS LoteAnterior,
           LAG(DestinoObservable) OVER orden AS DestinoAnteriorObservable,
           ROW_NUMBER() OVER (PARTITION BY IdAnimal ORDER BY Fecha DESC, CreadoEn DESC, IdMovimiento DESC) AS OrdenInverso
    FROM trayectoria t
    WINDOW orden AS (PARTITION BY IdAnimal ORDER BY Fecha, CreadoEn, IdMovimiento)
),
senal AS (
    SELECT IdAnimal, IdMovimiento, 'Movimiento eliminado' AS Motivo FROM hechos WHERE EliminadoEn IS NOT NULL
    UNION ALL
    SELECT IdAnimal, IdMovimiento, 'Cambio interno incompleto'
    FROM hechos WHERE LOWER(TRIM(Tipo)) IN ('cambiointerno','cambio interno')
      AND (EsTransicionAplicada IS NULL OR EsTransicionAplicada = 1)
      AND ((IdLoteDestino IS NULL AND (EsTransicionAplicada IS NULL OR IdLoteOrigen IS NULL))
           OR (IdLoteDestino IS NOT NULL AND IdLoteDestino = IdLoteOrigen))
    UNION ALL
    SELECT IdAnimal, IdMovimiento, 'Origen discontinuo'
    FROM secuencia
    WHERE DestinoAnteriorObservable = 1 AND LOWER(TRIM(Tipo)) <> 'alta'
      AND (EsTransicionAplicada = 1 OR IdLoteOrigen IS NOT NULL) AND NOT (LoteAnterior <=> IdLoteOrigen)
    UNION ALL
    SELECT s.IdAnimal, s.IdMovimiento, 'Último destino distinto de la asignación actual'
    FROM secuencia s JOIN animales a ON a.IdAnimal = s.IdAnimal
    WHERE s.OrdenInverso = 1 AND s.DestinoObservable = 1 AND a.EliminadoEn IS NULL
      AND LOWER(TRIM(a.Estado)) NOT IN ('venta','vendido','baja') AND NOT (s.LoteResultante <=> a.IdLote)
    UNION ALL
    SELECT a.IdAnimal, NULL, 'Ingreso sin evidencia de asignación inicial'
    FROM animales a
    WHERE NOT EXISTS (
        SELECT 1 FROM trayectoria t
        WHERE t.IdAnimal = a.IdAnimal AND LOWER(TRIM(t.Tipo)) = 'alta'
          AND DATE(t.Fecha) = a.FechaIngreso AND (t.EsTransicionAplicada = 1 OR t.IdLoteDestino IS NOT NULL)
    )
    UNION ALL
    SELECT h.IdAnimal, h.IdMovimiento, 'Fecha efectiva anterior al ingreso'
    FROM hechos h JOIN animales a ON a.IdAnimal = h.IdAnimal WHERE h.Fecha < a.FechaIngreso
)
SELECT s.IdAnimal, s.IdMovimiento, s.Motivo, a.FechaIngreso, a.FechaSalida,
       a.IdLote AS LoteVigente, a.VersionRegistro AS VersionAnimal,
       h.Fecha AS FechaMovimiento, h.IdLoteOrigen, h.IdLoteDestino, h.EliminadoEn,
       h.VersionRegistro AS VersionMovimiento, h.EsTransicionAplicada,
       c.IdCambio, c.Operacion AS OperacionAuditoria, c.Version AS VersionAuditoria, c.OcurrioEn,
       r.IdOperacion AS IdRecibo, r.VersionResultante AS VersionRecibo
FROM senal s JOIN animales a ON a.IdAnimal = s.IdAnimal
LEFT JOIN hechos h ON h.IdMovimiento = s.IdMovimiento
LEFT JOIN CambioServidor c ON c.IdRancho = @ganabivi_rancho AND
    ((c.Entidad = 'MovimientoAnimal' AND c.IdRegistro = h.IdMovimiento) OR
     (c.Entidad = 'Animal' AND c.IdRegistro = s.IdAnimal AND s.IdMovimiento IS NULL))
LEFT JOIN RegistroSyncServidor r ON r.IdOperacion = c.IdOperacion AND r.IdRancho = @ganabivi_rancho
ORDER BY s.IdAnimal, h.Fecha, s.IdMovimiento, s.Motivo, c.Version;

# BoviScale Vision

La PWA guarda las fotografías y las solicitudes pendientes en IndexedDB. Al recuperar la conexión, sincroniza la fotografía y solicita la inferencia con el mismo UUID de solicitud. El resultado aparece en el expediente únicamente después de que la API de GanaBivi lo valide y persista.

## Integración

- La PWA llama a `POST /api/boviscale/estimaciones` con los UUID de la solicitud, el bovino y la fotografía. La API verifica los permisos de escritura y la pertenencia del archivo privado al mismo bovino y rancho.
- ASP.NET Core envía el contrato JSON tipado a Python. La solicitud incluye la imagen en Base64 y la clave de idempotencia. La URL del servicio y sus credenciales se configuran en el backend mediante `BoviScale__BaseUrl`, `BoviScale__AnalyzeEndpoint` y `BoviScale__ApiKey`. El tiempo máximo se configura con `BoviScale__TimeoutSeconds`. El cliente acepta resultados en kg y limita la respuesta a 64 KiB.
- Una respuesta válida crea un registro de estimación con `pesoEstimadoKg`. Al consultarlo mediante `GET /api/boviscale/estimaciones/{idSolicitud}` o recibirlo por Pull se conserva el UUID de pesaje, el origen y el vínculo con la fotografía.

## Historial y métricas

`pesoRealKg` corresponde a lecturas de báscula. El formulario permite consultar la estimación de un bovino como referencia y requiere capturar manualmente la lectura. Dashboard, gráficas y métricas de crecimiento usan exclusivamente pesos de báscula. La exportación CSV identifica cada origen en columnas distintas.

La migración conserva el UUID de cada registro, sus versiones y vínculos. Mueve al campo de estimación los registros cuyo origen guardado es `boviscale_ia`. Los registros con indicios de BoviScale en una fuente u observación histórica, o con un origen desconocido, conservan el número como `pesoOrigenNoConfirmadoKg`. Si un registro antiguo quedó guardado como manual sin esos indicios, los datos disponibles carecen de evidencia para reclasificarlo.

Las pruebas locales ejercitan la integración HTTP de GanaBivi, la persistencia, Pull y el contrato del cliente Python mediante respuestas controladas. La aceptación contra el servicio externo requiere acceso autorizado y configuración de su URL.

## Validación del proveedor en preproducción

1. Registra SHA desplegado, navegador y versión, versión de API y modelo informadas por el proveedor y la fecha. Confirma con BoviScale la URL base, ruta, contrato JSON y autenticación vigentes. Configura el origen y la ruta en el backend. Guarda la credencial en el mecanismo de secretos del ambiente. `BoviScale__ApiKeyHeaderName` define el nombre de la cabecera si el proveedor requiere una.
2. Desde la PWA por HTTPS, inicia sesión como operador autorizado de un rancho de prueba. Selecciona un bovino y una fotografía lateral autorizada, sincroniza la foto y solicita la estimación. Conserva UUID de solicitud, fotografía y pesaje, estado HTTP, tiempos y versión del modelo. Excluye la fotografía y las credenciales de los registros de evidencia.
3. Comprueba que expediente y Pull muestran la estimación del mismo UUID. Repite la consulta con el mismo UUID de solicitud y confirma un único resultado. Registra también un pesaje de báscula y comprueba que ese valor alimenta las métricas de peso real.
4. Prueba la indisponibilidad del proveedor en el ambiente controlado. La UI reporta el error y permite retomar la solicitud. El pesaje manual y los módulos de rancho siguen disponibles.

Resultado externo pendiente. Se requiere una instancia autorizada del proveedor y su contrato vigente para registrar la comprobación.

# BoviScale Vision

La PWA guarda la fotografía y el UUID de la solicitud en IndexedDB antes del envío. Cuando recupera la conexión o se vuelve a abrir la aplicación, puede retomar la solicitud y usar la misma foto. El resultado aparece en el expediente después de que la API de GanaBivi lo valida y persiste.

## Integración

### Conectar con BoviScale-IA en Railway

El backend puede usar el contrato de BoviScale-IA hospedado en Railway configurando estas variables únicamente en el servidor:

```text
BoviScale__BaseUrl=https://boviscale-api-production.up.railway.app
BoviScale__AnalyzeEndpoint=/api/predict
BoviScale__ApiContract=boviscale-ia
BoviScale__ApiKeyHeaderName=Authorization
BoviScale__ApiKeyScheme=Bearer
BoviScale__ApiKey=<valor privado de BOVISCALE_API_KEY en Railway>
BoviScale__TimeoutSeconds=60
```

La clave se guarda como secreto en Railway o en User Secrets para desarrollo. No se incorpora a `appsettings.json`, al frontend ni a Git. Al usar este contrato, el adaptador envía `POST /api/predict` con `{"images":["<foto en Base64>"]}` y autenticación `Authorization: Bearer …`. Acepta `estimated_weight_kg` como respuesta, asume kg que es la unidad fija del modelo, y registra la versión leída de la cabecera `X-BoviScale-Model-Version`. Las demás configuraciones conservan el contrato legado.

FarmBovi almacena la fotografía en su almacenamiento privado y transfiere una copia en Base64 al servicio de inferencia durante la solicitud. La clave y la imagen no se escriben en los registros del backend.

- La PWA llama a `POST /api/boviscale/estimaciones` con los UUID de la solicitud, el bovino y la fotografía. La API verifica los permisos de escritura y la pertenencia del archivo privado al mismo bovino y rancho.
- El adaptador .NET incluido en GanaBivi implementa un `POST` JSON con metadatos, foto en Base64 y encabezado `X-Idempotency-Key` con el UUID de solicitud. Espera una respuesta JSON de hasta 64 KiB, estado `completed` y un peso estimado en kg dentro del rango configurado. La compatibilidad de este contrato con el proveedor real sigue pendiente de verificación.
- Una respuesta válida crea un registro de estimación con `pesoEstimadoKg`. Al consultarlo mediante `GET /api/boviscale/estimaciones/{idSolicitud}` o recibirlo por Pull se conserva el UUID de pesaje, el origen y el vínculo con la fotografía.
- Los fallos de inferencia conservan la fotografía y su estado de subida. Los errores definitivos quedan disponibles para revisión. Los reintentos automáticos transitorios respetan la espera creciente, el encabezado `Retry-After` aplicable y el máximo de 12 intentos por solicitud.

## Historial y métricas

`pesoRealKg` corresponde a lecturas de báscula. El formulario permite consultar la estimación de un bovino como referencia y requiere capturar manualmente la lectura. Dashboard, gráficas y métricas de crecimiento usan exclusivamente pesos de báscula. La exportación CSV identifica cada origen en columnas distintas.

La migración conserva el UUID de cada registro, sus versiones y vínculos. Mueve al campo de estimación los registros cuyo origen guardado es `boviscale_ia`. Los registros con indicios de BoviScale en una fuente u observación histórica, o con un origen desconocido, conservan el número como `pesoOrigenNoConfirmadoKg`. Si un registro antiguo quedó guardado como manual sin esos indicios, los datos disponibles carecen de evidencia para reclasificarlo.

Las pruebas locales ejercitan la integración HTTP de GanaBivi, la persistencia, Pull y el contrato del cliente Python mediante respuestas controladas. La aceptación contra el servicio externo requiere acceso autorizado y configuración de su URL.

## Validación del proveedor en preproducción

1. El contrato `boviscale-ia` quedó verificado contra BoviScale-IA en Railway con una fotografía de prueba. Antes de activar GanaBivi en producción, registra SHA desplegado, navegador, versión informada y fecha, y confirma los límites de foto y tiempos de espera. Contrasta el esquema con [el adaptador](../BackEnd/DTOs/BoviScaleDtos.cs).
2. En el backend de preproducción configura `BoviScale__BaseUrl`, `BoviScale__AnalyzeEndpoint` y `BoviScale__TimeoutSeconds`. Guarda la credencial mediante el mecanismo de secretos como `BoviScale__ApiKey` y configura `BoviScale__ApiKeyHeaderName` con el nombre acordado. Habilita la conexión si la especificación es compatible con el adaptador. Las únicas representaciones de peso e imagen implementadas actualmente son `kg` y `base64`.
3. Desde la PWA por HTTPS, inicia sesión como operador autorizado de un rancho de prueba. Selecciona un bovino y una fotografía lateral autorizada, sincroniza la foto y solicita la estimación. Conserva UUID de solicitud, fotografía y pesaje, estado HTTP, tiempos y versión del modelo. Excluye la fotografía y las credenciales de los registros de evidencia.
4. Comprueba que expediente y Pull muestran la estimación del mismo UUID. Reenvía el mismo UUID de solicitud tras perder la respuesta y confirma un único pesaje. Si hay réplicas de la API de GanaBivi, confirma con el proveedor que las solicitudes paralelas con la misma clave representan una sola inferencia. Registra un pesaje de báscula y comprueba su inclusión en las métricas de peso real.
5. En el ambiente controlado comprueba indisponibilidad, timeout, credencial rechazada, respuesta inválida y reintento tras reconexión. La UI muestra el resultado de la solicitud, conserva la foto y permite retomar los fallos transitorios. El pesaje manual y los módulos de rancho permanecen disponibles.

La inferencia directa desde Railway está comprobada. La aceptación del flujo completo a través de GanaBivi sigue pendiente de desplegar este adaptador con las variables secretas configuradas y ejecutar el flujo autorizado de preproducción.

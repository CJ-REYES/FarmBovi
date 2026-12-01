# BoviScale Vision

La PWA guarda la fotografía y el UUID de la solicitud en IndexedDB antes del envío. Cuando recupera la conexión o se vuelve a abrir la aplicación, puede retomar la solicitud y usar la misma foto. El resultado aparece en el expediente después de que la API de GanaBivi lo valida y persiste.

## Integración

### Perfil remoto BoviScale-IA en Railway

El perfil `boviscale-ia` se configura únicamente en el backend: `BoviScale__BaseUrl=https://boviscale-api-production.up.railway.app`, `BoviScale__AnalyzeEndpoint=/api/predict`, `BoviScale__ApiContract=boviscale-ia`, `BoviScale__ApiKeyHeaderName=Authorization`, `BoviScale__ApiKeyScheme=Bearer` y `BoviScale__TimeoutSeconds=60`. Guarda `BoviScale__ApiKey` como secreto Railway con al menos 32 caracteres aleatorios ASCII alfanuméricos, `-` o `_`. No la copies al frontend, archivos de variables rastreados ni logs. Los rangos por defecto son 15–2000 kg, unidad `kg` y transporte `base64`.

El adaptador valida HTTPS, la ruta `/api/predict`, credencial, esquema Bearer y opciones antes de enviar la foto. El perfil legado conserva su formato y configuración anterior. La API admite 1–2 imágenes JPEG, PNG o WebP, sin prefijo `data:`, hasta 8 MiB y 50 megapíxeles por imagen. El JSON puede crecer aproximadamente 4/3 respecto a los bytes originales: una imagen de 8 MiB ocupa unos 10.67 MiB en Base64, más el sobre JSON. FarmBovi envía una foto por solicitud y devuelve HTTP 413 sin reintentar cuando rebasa el límite.

El endpoint autenticado `GET /api/boviscale/capabilities` entrega al cliente límites sin secretos según el perfil: 40 s y sin un límite BoviScale adicional para `legacy`; 75 s de espera de navegador y 8 MiB por foto para `boviscale-ia`. El backend conserva su máximo de inferencia de 60 s en IA y hasta 120 s en el perfil legado. El cliente anterior al endpoint recibe compatibilidad al tratar un 404 como perfil legado. Railway documenta solicitudes activas de hasta 15 min, cierre tras 5 min sin transferencia y hasta 5 min para subir el cuerpo; el proveedor limita cada foto a 8 MiB.

- La PWA llama a `POST /api/boviscale/estimaciones` con los UUID de la solicitud, el bovino y la fotografía. La API verifica los permisos de escritura y la pertenencia del archivo privado al mismo bovino y rancho.
- Con `boviscale-ia`, el adaptador lee la fotografía privada y envía `POST /api/predict` con `{"images":["<foto Base64>"]}`, `Authorization: Bearer …` y `X-Idempotency-Key` igual al UUID de solicitud. Valida `estimated_weight_kg`. Si hay discrepancia, `X-BoviScale-Model-Version` es autoritativa; `model_version` del JSON se usa solo cuando falta la cabecera. Si ambos faltan, la versión se guarda como nula.
- Una respuesta válida crea un registro de estimación con `pesoEstimadoKg`. Al consultarlo mediante `GET /api/boviscale/estimaciones/{idSolicitud}` o recibirlo por Pull se conserva el UUID de pesaje, el origen y el vínculo con la fotografía.
- Los fallos de inferencia conservan la fotografía y su estado de subida. Los errores definitivos quedan disponibles para revisión. Los reintentos automáticos transitorios respetan la espera creciente, el encabezado `Retry-After` aplicable y el máximo de 12 intentos por solicitud.
- Si el proveedor rechaza su Bearer, FarmBovi responde HTTP 502 con `errorCode=BOVISCALE_UPSTREAM_AUTH_FAILED`; el cliente no cierra la sesión del productor ni agenda reintento automático. Tras corregir el secreto privado, el operador puede iniciar una nueva solicitud.

## Historial y métricas

`pesoRealKg` corresponde a lecturas de báscula. El formulario permite consultar la estimación de un bovino como referencia y requiere capturar manualmente la lectura. Dashboard, gráficas y métricas de crecimiento usan exclusivamente pesos de báscula. La exportación CSV identifica cada origen en columnas distintas.

La migración conserva el UUID de cada registro, sus versiones y vínculos. Mueve al campo de estimación los registros cuyo origen guardado es `boviscale_ia`. Los registros con indicios de BoviScale en una fuente u observación histórica, o con un origen desconocido, conservan el número como `pesoOrigenNoConfirmadoKg`. Si un registro antiguo quedó guardado como manual sin esos indicios, los datos disponibles carecen de evidencia para reclasificarlo.

Las pruebas automatizadas ejercitan foto privada, cuerpo JSON, respuesta, persistencia en `PesoEstimadoKg`, expediente, Pull, pérdida de respuesta, idempotencia y separación de `PesoRealKg`. El endpoint externo de inferencia no persiste resultados; un reintento puede repetir el cálculo, pero FarmBovi guarda un único pesaje por `IdSolicitud`.

## Validación del proveedor en preproducción

1. Registra SHA desplegado, navegador, versión de modelo y fecha. El contrato del proveedor en [remote_api.py](https://github.com/GabrielAngel19/BoviScale-IA/blob/main/remote_api.py), [inference.py](https://github.com/GabrielAngel19/BoviScale-IA/blob/main/inference.py) y [README.md](https://github.com/GabrielAngel19/BoviScale-IA/blob/main/README.md) exige `BOVISCALE_API_KEY` como Bearer con al menos 32 caracteres ASCII alfanuméricos, `-` o `_`; usa `POST /api/predict` con JSON `{ "images": ["<base64>"] }` de una o dos fotos, JPEG/PNG/WebP, hasta 8 MiB y 50 MP cada una, y devuelve `estimated_weight_kg` redondeado a 0.1 kg junto con `X-BoviScale-Model-Version`. El código limita el cuerpo a dos Base64 más 1024 bytes. Railway no publica un límite propio de cuerpo para solicitudes de aplicación; aplica el límite validado por el servicio. Consulta su [especificación de red pública](https://docs.railway.com/networking/public-networking/specs-and-limits).
2. Configura las opciones descritas arriba en el servicio backend y guarda el token únicamente como secreto. Mantén la foto privada en el almacenamiento de FarmBovi; la aplicación nunca envía el token al navegador.
3. Desde la PWA por HTTPS, inicia sesión como operador autorizado de un rancho de prueba. Selecciona un bovino y una fotografía lateral autorizada, sincroniza la foto y solicita la estimación. Conserva UUID de solicitud, fotografía y pesaje, estado HTTP, tiempos y versión del modelo. Excluye la fotografía y las credenciales de los registros de evidencia.
4. Comprueba que expediente y Pull muestran la estimación del mismo UUID. Reenvía el mismo UUID de solicitud tras perder la respuesta y confirma un único pesaje. Si hay réplicas de la API de GanaBivi, confirma con el proveedor que las solicitudes paralelas con la misma clave representan una sola inferencia. Registra un pesaje de báscula y comprueba su inclusión en las métricas de peso real.
5. En el ambiente controlado comprueba indisponibilidad, timeout, credencial rechazada, HTTP 413, respuesta inválida, cancelación y reintento tras reconexión. La UI no reintenta 413 y conserva la foto. El pesaje manual y los módulos de rancho permanecen disponibles.

Resultado externo pendiente. Se requiere una instancia autorizada del proveedor y su contrato vigente para registrar la comprobación.

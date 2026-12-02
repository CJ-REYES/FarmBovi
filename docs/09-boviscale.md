# BoviScale Vision

La PWA guarda la fotografía y el UUID de la solicitud en IndexedDB antes del envío. Cuando recupera la conexión o se vuelve a abrir la aplicación, puede retomar la solicitud y usar la misma foto. El resultado aparece en el expediente después de que la API de GanaBivi lo valida y persiste.

## Integración

### Perfil remoto BoviScale-IA en Railway

El perfil `boviscale-ia` se configura únicamente en el backend: `BoviScale__BaseUrl=https://boviscale-api-production.up.railway.app`, `BoviScale__AnalyzeEndpoint=/api/predict`, `BoviScale__ApiContract=boviscale-ia`, `BoviScale__ApiKeyHeaderName=Authorization`, `BoviScale__ApiKeyScheme=Bearer` y `BoviScale__TimeoutSeconds=60`. Guarda `BoviScale__ApiKey` como secreto Railway con al menos 32 caracteres aleatorios ASCII alfanuméricos, `-` o `_`. No la copies al frontend, archivos de variables rastreados ni logs. Los rangos por defecto son 15–2000 kg, unidad `kg` y transporte `base64`.

El adaptador valida HTTPS, la ruta `/api/predict`, credencial, esquema Bearer y opciones antes de enviar la foto. El perfil legado conserva su formato y configuración anterior. La API admite 1–2 imágenes JPEG, PNG o WebP, sin prefijo `data:`, hasta 8 MiB y 50 megapíxeles por imagen. El JSON puede crecer aproximadamente 4/3 respecto a los bytes originales: una imagen de 8 MiB ocupa unos 10.67 MiB en Base64, más el sobre JSON. FarmBovi envía una foto por solicitud y devuelve HTTP 413 sin reintentar cuando rebasa el límite.

Antes de solicitar cada estimación en línea, la PWA consulta los límites del perfil activo en `GET /api/boviscale/capabilities`. Con `boviscale-ia`, el proveedor tiene hasta 60 s para responder y el navegador espera 75 s. Con `legacy`, los valores predeterminados son 25 s y 40 s respectivamente. Si se configura un plazo mayor para el proveedor legado, el navegador le concede 15 s adicionales, hasta 135 s con el máximo de 120 s del backend. Si un backend anterior devuelve 404 al consultar los límites, la PWA usa los valores históricos de 40 s y el límite general de captura.

- La PWA llama a `POST /api/boviscale/estimaciones` con los UUID de la solicitud, el bovino y la fotografía. La API verifica los permisos de escritura y la pertenencia del archivo privado al mismo bovino y rancho.
- Con `boviscale-ia`, el adaptador lee la foto privada y envía `POST /api/predict` con `{"images":["<foto Base64>"]}`, el Bearer privado y el UUID de solicitud. Para guardar `estimated_weight_kg`, usa la versión de la cabecera `X-BoviScale-Model-Version`, incluso si el JSON indica otra. Si la cabecera falta o está vacía, usa `model_version` del JSON. El contrato legado toma la versión exclusivamente de `model_version`. Cuando la fuente correspondiente carece de versión, el campo queda nulo.
- Una respuesta válida crea un registro de estimación con `pesoEstimadoKg`. Al consultarlo mediante `GET /api/boviscale/estimaciones/{idSolicitud}` o recibirlo por Pull se conserva el UUID de pesaje, el origen y el vínculo con la fotografía.
- Los fallos de inferencia conservan la fotografía y su estado de subida. Los errores definitivos quedan disponibles para revisión. Los reintentos automáticos transitorios respetan la espera creciente, el encabezado `Retry-After` aplicable y el máximo de 12 intentos por solicitud.
- Una configuración inválida devuelve HTTP 503 con `BOVISCALE_PROVIDER_NOT_CONFIGURED`. Un rechazo de la credencial por el proveedor devuelve HTTP 502 con `BOVISCALE_UPSTREAM_AUTH_FAILED`. En ambos casos la PWA conserva la sesión y la foto, y detiene los reintentos automáticos de la solicitud. Una caída temporal del proveedor permite reintentar.

Las solicitudes de versiones anteriores vinculadas a `FotoPerfil` aparecen con opción de sustituir evidencia o cancelar. Antes de sustituirla se consulta el `idSolicitud` guardado. Si existe una estimación, se recupera su pesaje. Solo el 404 estructurado con `errorCode: BOVISCALE_ESTIMATION_NOT_FOUND` habilita sustituir la evidencia con una captura BoviScale y el mismo UUID. El cliente conserva el vínculo local con la foto anterior. Si se confirma la estimación anterior entre la consulta y el envío, el conflicto por evidencia se reconcilia con el resultado de ese mismo UUID.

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

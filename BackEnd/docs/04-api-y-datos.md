# API y datos de FarmBovi

Este documento refleja las rutas declaradas en `BackEnd/Controllers`. Las rutas de negocio requieren autenticación JWT, salvo `POST /api/auth/login` y `POST /api/auth/register`. La sonda `GET /health` es pública.

Envía el token así:

```http
Authorization: Bearer <token>
```

Los IDs de ranchos, animales y registros ganaderos son GUID. El ID de usuario es entero (`int`). El JSON usa nombres camelCase; los DTO del backend definen los campos requeridos y sus validaciones. Las respuestas y códigos HTTP indicados por cada acción se detallan en Swagger (`/swagger`) durante Development.

## Autenticación

| Método | Ruta | Acceso |
| --- | --- | --- |
| POST | `/api/auth/login` | Público |
| POST | `/api/auth/register` | Público |
| GET | `/api/auth/session` | JWT |
| POST | `/api/auth/logout` | JWT |

## Ranchos y miembros

| Método | Ruta | Identificador |
| --- | --- | --- |
| GET, POST | `/api/ranchos` | — |
| GET, PUT, DELETE | `/api/ranchos/{id}` | `id`: GUID |
| GET, POST | `/api/usuario-ranchos` | — |
| GET, PUT, DELETE | `/api/usuario-ranchos/{id}` | `id`: GUID |
| GET | `/api/usuarios` | — |
| GET, PUT, DELETE | `/api/usuarios/{id}` | `id`: entero |
| GET, PUT | `/api/usuarios/me` | — |
| PUT | `/api/usuarios/me/contrasena` | — |
| PUT | `/api/usuarios/me/configuracion` | — |
| POST, DELETE | `/api/usuarios/me/foto` | — |

La administración de membresías y de ranchos requiere rol administrativo sobre el rancho correspondiente. El acceso a datos ganaderos se limita a membresías activas.

## Operación ganadera

Las rutas con `{id}` reciben un GUID.

| Módulo | GET colección | GET por ID | POST | PUT por ID | DELETE por ID |
| --- | --- | --- | --- | --- | --- |
| Animales | `/api/animales` | `/api/animales/{id}` | `/api/animales` | `/api/animales/{id}` | `/api/animales/{id}` |
| Lotes | `/api/lotes` | `/api/lotes/{id}` | `/api/lotes` | `/api/lotes/{id}` | `/api/lotes/{id}` |
| Pesajes | `/api/pesajes` | `/api/pesajes/{id}` | `/api/pesajes` | `/api/pesajes/{id}` | `/api/pesajes/{id}` |
| Eventos sanitarios | `/api/eventos-sanitarios` | `/api/eventos-sanitarios/{id}` | `/api/eventos-sanitarios` | `/api/eventos-sanitarios/{id}` | `/api/eventos-sanitarios/{id}` |
| Tratamientos | `/api/tratamientos` | `/api/tratamientos/{id}` | `/api/tratamientos` | `/api/tratamientos/{id}` | `/api/tratamientos/{id}` |
| Alimentación | `/api/alimentacion` | `/api/alimentacion/{id}` | `/api/alimentacion` | `/api/alimentacion/{id}` | `/api/alimentacion/{id}` |
| Reproducción | `/api/reproduccion` | `/api/reproduccion/{id}` | `/api/reproduccion` | `/api/reproduccion/{id}` | `/api/reproduccion/{id}` |
| Eventos reproductivos | `/api/eventos-reproductivos` | `/api/eventos-reproductivos/{id}` | `/api/eventos-reproductivos` | `/api/eventos-reproductivos/{id}` | `/api/eventos-reproductivos/{id}` |
| Movimientos | `/api/movimientos-animales` | `/api/movimientos-animales/{id}` | `/api/movimientos-animales` | `/api/movimientos-animales/{id}` | `/api/movimientos-animales/{id}` |
| Genealogía | `/api/genealogia` | `/api/genealogia/{idGenealogia}` | `/api/genealogia` | `/api/genealogia/{idAnimal}` | `/api/genealogia/{idAnimal}` |

La genealogía también expone `GET /api/genealogia/{idAnimal}/padres` y `GET /api/genealogia/{idAnimal}/descendientes`. Los parámetros entre llaves son GUID.

## Sincronización, archivos y BoviScale

| Método | Ruta | Uso |
| --- | --- | --- |
| POST | `/api/sync/operaciones` | Enviar una operación offline |
| GET | `/api/sync/operaciones/{idOperacion}` | Consultar resultado de operación; `idOperacion` es GUID |
| GET | `/api/sync/auditoria` | Consultar auditoría |
| GET | `/api/sync/cambios` | Descargar cambios del servidor |
| GET, POST | `/api/media/archivos` | Consultar metadatos y cargar un archivo |
| GET | `/api/media/archivos/{id}` | Consultar metadatos; `id` es GUID |
| GET | `/api/media/archivos/{id}/contenido` | Descargar contenido; `id` es GUID |
| DELETE | `/api/media/archivos/{id}` | Eliminar archivo; `id` es GUID |
| POST | `/api/boviscale/estimaciones` | Solicitar estimación de peso |
| GET | `/api/boviscale/estimaciones/{idSolicitud}` | Consultar estimación; `idSolicitud` es GUID |
| GET | `/health` | Sonda pública de salud |

Los filtros y cuerpos específicos de sincronización, carga multimedia y estimación se definen en los DTO de sus controladores y aparecen en Swagger.

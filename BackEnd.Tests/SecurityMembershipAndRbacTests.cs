using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

/// <summary>
/// Pruebas de regresión de seguridad P0-01:
/// - Protección anti-BOLA/IDOR cross-tenant en POST/PUT/DELETE /api/usuario-ranchos.
/// - Matriz RBAC centralizada (RanchAccessService.CanWriteAsync / IsAdminAsync / CanTransferBetweenRanchesAsync).
/// - Protección de rol Consulta (solo lectura en REST, Sync Push, Media, Genealogía y Traslados).
/// - Protección del último administrador activo del rancho.
/// - Protección de traslados de animales y lotes entre ranchos (Admin en origen y destino).
/// - Integridad verificada en respuestas HTTP y estado real de base de datos (InMemory y MariaDB real).
/// </summary>
public sealed class SecurityMembershipAndRbacTests : IAsyncLifetime
{
    private readonly FarmBoviApiFactory _factory = new();

    private readonly Guid _adminA = Guid.NewGuid();
    private readonly Guid _operadorA = Guid.NewGuid();
    private readonly Guid _consultaA = Guid.NewGuid();
    private readonly Guid _adminB = Guid.NewGuid();
    private readonly Guid _ranchlessUser = Guid.NewGuid();
    private readonly Guid _multiAdmin = Guid.NewGuid();
    private readonly Guid _multiOperador = Guid.NewGuid();

    private readonly Guid _ranchA = Guid.NewGuid();
    private readonly Guid _ranchB = Guid.NewGuid();
    private readonly Guid _ranchC = Guid.NewGuid();

    private readonly Guid _membershipAdminA = Guid.NewGuid();
    private readonly Guid _membershipOperadorA = Guid.NewGuid();
    private readonly Guid _membershipConsultaA = Guid.NewGuid();
    private readonly Guid _membershipAdminB = Guid.NewGuid();
    private readonly Guid _membershipMultiAdminA = Guid.NewGuid();
    private readonly Guid _membershipMultiAdminC = Guid.NewGuid();

    private readonly Guid _lotA = Guid.NewGuid();
    private readonly Guid _lotB = Guid.NewGuid();
    private readonly Guid _lotC = Guid.NewGuid();
    private readonly Guid _animalA = Guid.NewGuid();
    private readonly Guid _animalB = Guid.NewGuid();
    private readonly Guid _mediaA = Guid.NewGuid();

    private static readonly byte[] ValidPngBytes =
    [
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
        0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
        0x42, 0x60, 0x82
    ];

    public async Task InitializeAsync()
    {
        var hasher = new PasswordHasher<Usuario>();
        Usuario NewUser(Guid id, string nombre, string correo)
        {
            var u = new Usuario { IdUsuario = id, Nombre = nombre, Correo = correo, Estado = "Activo" };
            u.Contrasena = hasher.HashPassword(u, "Seguridad2026!");
            return u;
        }

        await _factory.SeedAsync(db =>
        {
            db.Usuarios.AddRange(
                NewUser(_adminA, "Admin A", "admin-a@rbac.test"),
                NewUser(_operadorA, "Operador A", "operador-a@rbac.test"),
                NewUser(_consultaA, "Consulta A", "consulta-a@rbac.test"),
                NewUser(_adminB, "Admin B", "admin-b@rbac.test"),
                NewUser(_ranchlessUser, "Sin Rancho", "sinrancho@rbac.test"),
                NewUser(_multiAdmin, "Multi Admin", "multi-admin@rbac.test"),
                NewUser(_multiOperador, "Multi Operador", "multi-operador@rbac.test"));

            db.Ranchos.AddRange(
                new Rancho { IdRancho = _ranchA, Nombre = "Rancho Norte", Estado = "Activo" },
                new Rancho { IdRancho = _ranchB, Nombre = "Rancho Sur", Estado = "Activo" },
                new Rancho { IdRancho = _ranchC, Nombre = "Rancho Este", Estado = "Activo" });

            db.UsuarioRanchos.AddRange(
                // Rancho A: _adminA es el único Admin inicial (para probar protección último Admin),
                // salvo en pruebas dedicadas que usan _ranchC o agregan segundo Admin.
                new UsuarioRancho { IdUsuarioRancho = _membershipAdminA, IdUsuario = _adminA, IdRancho = _ranchA, Rol = "Admin", Estado = "Activo" },
                new UsuarioRancho { IdUsuarioRancho = _membershipOperadorA, IdUsuario = _operadorA, IdRancho = _ranchA, Rol = "Operador", Estado = "Activo" },
                new UsuarioRancho { IdUsuarioRancho = _membershipConsultaA, IdUsuario = _consultaA, IdRancho = _ranchA, Rol = "Consulta", Estado = "Activo" },
                // Rancho B: aislado completamente de Rancho A
                new UsuarioRancho { IdUsuarioRancho = _membershipAdminB, IdUsuario = _adminB, IdRancho = _ranchB, Rol = "Admin", Estado = "Activo" },
                // Multi-rancho: _multiAdmin es Admin de Rancho A (no único) y Rancho C? No:
                // para mantener _adminA como último admin de Rancho A, _multiAdmin será Admin de Rancho B y Rancho C,
                // o crearemos un rancho dedicado para último admin. Aquí _multiAdmin es Admin de Rancho B y Rancho C:
                new UsuarioRancho { IdUsuarioRancho = _membershipMultiAdminA, IdUsuario = _multiAdmin, IdRancho = _ranchB, Rol = "Admin", Estado = "Activo" },
                new UsuarioRancho { IdUsuarioRancho = _membershipMultiAdminC, IdUsuario = _multiAdmin, IdRancho = _ranchC, Rol = "Admin", Estado = "Activo" },
                // _multiOperador tiene rol Operador en Rancho A y Rancho C (NO es Admin en ninguno)
                new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = _multiOperador, IdRancho = _ranchA, Rol = "Operador", Estado = "Activo" },
                new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = _multiOperador, IdRancho = _ranchC, Rol = "Operador", Estado = "Activo" });

            db.Lotes.AddRange(
                new Lote { IdLote = _lotA, IdRancho = _ranchA, Nombre = "Potrero A1", Estado = "Activo" },
                new Lote { IdLote = _lotB, IdRancho = _ranchB, Nombre = "Potrero B1", Estado = "Activo" },
                new Lote { IdLote = _lotC, IdRancho = _ranchC, Nombre = "Potrero C1", Estado = "Activo" });

            db.Animales.AddRange(
                new Animal
                {
                    IdAnimal = _animalA,
                    IdRancho = _ranchA,
                    IdLote = _lotA,
                    IdAutor = _adminA,
                    Arete = "RBAC-A001",
                    Raza = "Brahman",
                    Sexo = "Hembra",
                    FechaIngreso = new DateTime(2025, 1, 10, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = "PROPIO",
                    Estado = "Activo"
                },
                new Animal
                {
                    IdAnimal = _animalB,
                    IdRancho = _ranchB,
                    IdLote = _lotB,
                    IdAutor = _adminB,
                    Arete = "RBAC-B001",
                    Raza = "Angus",
                    Sexo = "Macho",
                    FechaIngreso = new DateTime(2025, 1, 12, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = "PROPIO",
                    Estado = "Activo"
                });

            db.ArchivosMultimedia.Add(new ArchivoMultimedia
            {
                IdArchivo = _mediaA,
                IdRancho = _ranchA,
                IdAnimal = _animalA,
                EntidadRelacionada = "cattle",
                IdEntidadRelacionada = _animalA,
                Tipo = "FotoPerfil",
                NombreArchivo = "foto-a.png",
                MimeType = "image/png",
                Extension = ".png",
                TamanoBytes = ValidPngBytes.Length,
                ProveedorAlmacenamiento = "LocalFileSystem",
                RutaArchivo = "ranchos/a/foto-a.png",
                Estado = EstadosArchivoMultimedia.Disponible,
                IdAutor = _adminA,
                FechaCaptura = DateTime.UtcNow,
                FechaCarga = DateTime.UtcNow
            });

            return Task.CompletedTask;
        });
    }

    public Task DisposeAsync()
    {
        _factory.Dispose();
        return Task.CompletedTask;
    }

    private HttpClient Client(Guid userId)
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", FarmBoviApiFactory.CreateToken(userId));
        return client;
    }

    [Fact]
    public async Task MembershipIfMatch_RequiresSpecificVersion_AndRestorationRequiresConsent()
    {
        using var client = Client(_adminA);
        var path = $"/api/usuario-ranchos/{_membershipOperadorA}";
        var visibleMemberships = await client.GetFromJsonAsync<UsuarioRanchoResponseDto[]>("/api/usuario-ranchos");
        var listed = Assert.Single(visibleMemberships!, row => row.IdUsuarioRancho == _membershipOperadorA);
        Assert.DoesNotContain(visibleMemberships!, row => row.IdRancho == _ranchB);
        using var initialResponse = await client.GetAsync(path);
        var originalTag = Assert.IsType<EntityTagHeaderValue>(initialResponse.Headers.ETag);
        Assert.Equal($"\"{listed.VersionRegistro}\"", originalTag.Tag);

        var edit = new UsuarioRanchoUpdateDto
        {
            IdUsuario = _operadorA, IdRancho = _ranchA, Rol = "Veterinario", Estado = "Activo"
        };
        using var unversionedRevoke = await client.DeleteAsync(path);
        Assert.Equal(HttpStatusCode.PreconditionRequired, unversionedRevoke.StatusCode);
        using var wildcard = new HttpRequestMessage(HttpMethod.Delete, path);
        wildcard.Headers.IfMatch.Add(EntityTagHeaderValue.Any);
        using var wildcardResult = await client.SendAsync(wildcard);
        Assert.Equal(HttpStatusCode.BadRequest, wildcardResult.StatusCode);
        using var weakEdit = new HttpRequestMessage(HttpMethod.Put, path) { Content = JsonContent.Create(edit) };
        weakEdit.Headers.IfMatch.Add(new EntityTagHeaderValue(originalTag.Tag, isWeak: true));
        using var weakResult = await client.SendAsync(weakEdit);
        Assert.Equal(HttpStatusCode.BadRequest, weakResult.StatusCode);
        using var alternatives = new HttpRequestMessage(HttpMethod.Delete, path);
        alternatives.Headers.IfMatch.Add(originalTag);
        alternatives.Headers.IfMatch.Add(new EntityTagHeaderValue("\"99\""));
        using var alternativesResult = await client.SendAsync(alternatives);
        Assert.Equal(HttpStatusCode.BadRequest, alternativesResult.StatusCode);
        using var removal = await client.ConditionalAsync(HttpMethod.Delete, path, listed.VersionRegistro);
        Assert.Equal(HttpStatusCode.NoContent, removal.StatusCode);
        using var unversionedEdit = await client.PutAsJsonAsync(path, edit);
        Assert.Equal(HttpStatusCode.PreconditionRequired, unversionedEdit.StatusCode);
        using var staleEdit = new HttpRequestMessage(HttpMethod.Put, path) { Content = JsonContent.Create(edit) };
        staleEdit.Headers.IfMatch.Add(originalTag);
        using var staleEditResponse = await client.SendAsync(staleEdit);
        Assert.Equal(HttpStatusCode.PreconditionFailed, staleEditResponse.StatusCode);

        using var removedResponse = await client.GetAsync(path);
        var removed = await removedResponse.Content.ReadFromJsonAsync<UsuarioRanchoResponseDto>();
        Assert.Equal("Inactivo", removed!.Estado);
        Assert.Equal("Operador", removed.Rol);
        Assert.NotNull(removed.FechaBaja);
        Assert.Equal(listed.VersionRegistro + 1, removed.VersionRegistro);

        using var unchanged = await client.ConditionalAsync(HttpMethod.Put, path, removed.VersionRegistro,
            new { removed.IdUsuario, removed.IdRancho, removed.Rol, removed.Estado });
        Assert.Equal(HttpStatusCode.NoContent, unchanged.StatusCode);
        var sameRemoval = await client.GetFromJsonAsync<UsuarioRanchoResponseDto>(path);
        Assert.Equal(removed.FechaBaja, sameRemoval!.FechaBaja);
        Assert.Equal(removed.VersionRegistro, sameRemoval.VersionRegistro);

        var removedTag = Assert.IsType<EntityTagHeaderValue>(removedResponse.Headers.ETag);
        using var restore = new HttpRequestMessage(HttpMethod.Put, path) { Content = JsonContent.Create(edit) };
        restore.Headers.IfMatch.Add(removedTag);
        using var restoredResponse = await client.SendAsync(restore);
        Assert.Equal(HttpStatusCode.Conflict, restoredResponse.StatusCode);
        using var recipient = Client(_operadorA);
        var code = await client.IssueInvitationAsync(_ranchA, _operadorA, "Veterinario");
        using var accepted = await recipient.AcceptInvitationAsync(code);
        Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);

        using var staleRevoke = new HttpRequestMessage(HttpMethod.Delete, path);
        staleRevoke.Headers.IfMatch.Add(removedTag);
        using var staleRevokeResponse = await client.SendAsync(staleRevoke);
        Assert.Equal(HttpStatusCode.PreconditionFailed, staleRevokeResponse.StatusCode);
        var final = await client.GetFromJsonAsync<UsuarioRanchoResponseDto>(path);
        Assert.Equal("Veterinario", final!.Rol);
        Assert.Equal("Activo", final.Estado);
        Assert.Null(final.FechaBaja);
        Assert.Equal(removed.VersionRegistro + 1, final.VersionRegistro);
    }

    private async Task<T> QueryDbAsync<T>(Func<FarmDbContext, Task<T>> query)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        return await query(db);
    }

    // ---------- ESCENARIO 1: Anti-BOLA cross-tenant en POST /api/usuario-ranchos ----------

    [Fact]
    public async Task Escenario1_AdminRanchoA_NoPuedeVincularUnilateralmenteUsuarioAjenoNiEnumerarUuids()
    {
        var adminA = Client(_adminA);

        // 1a. Intentar adjuntar a _adminB (usuario de Rancho B) -> 403 Forbidden
        var attachForeignRes = await adminA.PostAsJsonAsync("/api/usuario-ranchos", new
        {
            idUsuario = _adminB,
            idRancho = _ranchA,
            rol = "Operador",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Forbidden, attachForeignRes.StatusCode);

        // 1b. Intentar adjuntar a _ranchlessUser (cuenta externa sin rancho) -> 403 Forbidden
        var attachRanchlessRes = await adminA.PostAsJsonAsync("/api/usuario-ranchos", new
        {
            idUsuario = _ranchlessUser,
            idRancho = _ranchA,
            rol = "Operador",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Forbidden, attachRanchlessRes.StatusCode);

        // 1c. Intentar adjuntar un UUID inexistente -> mismo 403 uniforme (sin oráculo de existencia de usuarios)
        var attachUnknownRes = await adminA.PostAsJsonAsync("/api/usuario-ranchos", new
        {
            idUsuario = Guid.NewGuid(),
            idRancho = _ranchA,
            rol = "Operador",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Forbidden, attachUnknownRes.StatusCode);

        // Verificar estado real en BD: no se creó ninguna membresía para _adminB ni _ranchlessUser en Rancho A
        var leakedMemberships = await QueryDbAsync(db =>
            db.UsuarioRanchos.AsNoTracking().CountAsync(ur =>
                ur.IdRancho == _ranchA && (ur.IdUsuario == _adminB || ur.IdUsuario == _ranchlessUser)));
        Assert.Equal(0, leakedMemberships);

        // _adminA sigue sin poder consultar ni desactivar a _adminB ni a _ranchlessUser
        Assert.Equal(HttpStatusCode.NotFound, (await adminA.GetAsync($"/api/usuarios/{_adminB}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await adminA.PutAsJsonAsync($"/api/usuarios/{_adminB}", new
        {
            nombre = "Hackeado",
            correo = "admin-b@rbac.test",
            estado = "Inactivo"
        })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await adminA.GetAsync($"/api/usuarios/{_ranchlessUser}")).StatusCode);
    }

    // ---------- ESCENARIOS 2, 3 y 4: Rol Consulta (lectura sí, crear/modificar/eliminar 403) ----------

    [Fact]
    public async Task Escenarios2_3_4_UsuarioConsulta_BloqueadoEnCrearModificarEliminarYPermitidoEnLectura()
    {
        var consulta = Client(_consultaA);

        // Escenario 2: Crear registro en REST, Sync Push, Media y Genealogía -> 403 Forbidden
        var createAnimalRes = await consulta.PostAsJsonAsync("/api/animales", new
        {
            idRancho = _ranchA,
            idLote = _lotA,
            arete = "CONSULTA-BLOCK-1",
            raza = "Brahman",
            sexo = "Hembra",
            fechaIngreso = "2026-01-01T00:00:00Z",
            procedencia = "PROPIO",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Forbidden, createAnimalRes.StatusCode);

        var createLoteRes = await consulta.PostAsJsonAsync("/api/lotes", new
        {
            idRancho = _ranchA,
            nombre = "Lote Prohibido Consulta",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Forbidden, createLoteRes.StatusCode);

        var createSyncRes = await consulta.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = "pwa-consulta-1",
            entidad = "Lote",
            operacion = "Crear",
            idRegistro = Guid.NewGuid(),
            payload = new { idRancho = _ranchA, nombre = "Lote Sync Consulta", estado = "Activo" }
        });
        Assert.Equal(HttpStatusCode.Forbidden, createSyncRes.StatusCode);

        using (var form = new MultipartFormDataContent())
        {
            var fileContent = new ByteArrayContent(ValidPngBytes);
            fileContent.Headers.ContentType = new MediaTypeHeaderValue("image/png");
            form.Add(fileContent, "archivo", "consulta.png");
            form.Add(new StringContent(_animalA.ToString()), "idAnimal");
            form.Add(new StringContent(_ranchA.ToString()), "idRancho");
            var uploadRes = await consulta.PostAsync("/api/media/archivos", form);
            Assert.Equal(HttpStatusCode.Forbidden, uploadRes.StatusCode);
        }

        // Escenario 3: Modificar registro en REST y Sync Push -> 403 Forbidden
        var updateAnimalRes = await consulta.PutAsJsonAsync($"/api/animales/{_animalA}", new
        {
            idRancho = _ranchA,
            idLote = _lotA,
            arete = "RBAC-A001-EDIT",
            raza = "Brahman",
            sexo = "Hembra",
            fechaIngreso = "2025-01-10T00:00:00Z",
            procedencia = "PROPIO",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Forbidden, updateAnimalRes.StatusCode);

        var updateSyncRes = await consulta.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = "pwa-consulta-1",
            entidad = "Animal",
            operacion = "Actualizar",
            idRegistro = _animalA,
            versionBase = 1,
            payload = new { observaciones = "Editado por Consulta" }
        });
        Assert.Equal(HttpStatusCode.Forbidden, updateSyncRes.StatusCode);

        // Escenario 4: Eliminar registro en REST, Media y Sync Push -> 403 Forbidden
        Assert.Equal(HttpStatusCode.Forbidden, (await consulta.DeleteAsync($"/api/animales/{_animalA}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await consulta.DeleteAsync($"/api/lotes/{_lotA}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await consulta.DeleteAsync($"/api/media/archivos/{_mediaA}")).StatusCode);
        var deleteSyncRes = await consulta.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = Guid.NewGuid(),
            idRancho = _ranchA,
            idDispositivo = "pwa-consulta-1",
            entidad = "Animal",
            operacion = "Eliminar",
            idRegistro = _animalA,
            versionBase = 1,
            payload = new { }
        });
        Assert.Equal(HttpStatusCode.Forbidden, deleteSyncRes.StatusCode);

        // Verificar en BD que nada fue creado, modificado ni eliminado
        var animalDb = await QueryDbAsync(db => db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == _animalA));
        Assert.Equal("RBAC-A001", animalDb.Arete);
        Assert.Null(animalDb.EliminadoEn);
        Assert.Equal(1, await QueryDbAsync(db => db.Animales.AsNoTracking().CountAsync(a => a.IdRancho == _ranchA)));
        Assert.Equal(1, await QueryDbAsync(db => db.Lotes.AsNoTracking().CountAsync(l => l.IdRancho == _ranchA)));
        var mediaDb = await QueryDbAsync(db => db.ArchivosMultimedia.AsNoTracking().SingleAsync(m => m.IdArchivo == _mediaA));
        Assert.Null(mediaDb.EliminadoEn);

        // Lecturas legítimas de Consulta siguen autorizadas (200 OK)
        Assert.Equal(HttpStatusCode.OK, (await consulta.GetAsync($"/api/animales/{_animalA}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await consulta.GetAsync($"/api/lotes/{_lotA}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await consulta.GetAsync($"/api/media/archivos/{_mediaA}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await consulta.GetAsync($"/api/sync/cambios?entidad=cattle&idRancho={_ranchA}")).StatusCode);
    }

    // ---------- ESCENARIO 5: Operador bloqueado en operaciones administrativas y traslados entre ranchos ----------

    [Fact]
    public async Task Escenario5_Operador_BloqueadoEnOperacionesAdministrativasYTrasladosEntreRanchos()
    {
        var operador = Client(_operadorA);
        var multiOp = Client(_multiOperador);

        // Operador intenta modificar/eliminar rancho -> 403
        Assert.Equal(HttpStatusCode.Forbidden, (await operador.PutAsJsonAsync($"/api/ranchos/{_ranchA}", new
        {
            nombre = "Rancho Tomado",
            estado = "Activo"
        })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await operador.DeleteAsync($"/api/ranchos/{_ranchA}")).StatusCode);

        // Operador intenta consultar bitácora de auditoría Sync -> 403
        Assert.Equal(HttpStatusCode.Forbidden, (await operador.GetAsync($"/api/sync/auditoria?idRancho={_ranchA}")).StatusCode);

        // Operador intenta gestionar membresías -> 403
        Assert.Equal(HttpStatusCode.Forbidden, (await operador.DeleteAsync($"/api/usuario-ranchos/{_membershipConsultaA}")).StatusCode);

        // Operador con membresía activa en AMBOS ranchos (A y C) intenta trasladar animal y lote entre ranchos -> 403
        var transferAnimalRes = await multiOp.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/animal", new
        {
            idAnimal = _animalA,
            idRanchoDestino = _ranchC,
            idLoteDestino = _lotC,
            motivo = "Intento de traslado por Operador"
        });
        Assert.Equal(HttpStatusCode.Forbidden, transferAnimalRes.StatusCode);

        var transferLotRes = await multiOp.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/lote", new
        {
            idLote = _lotA,
            idRanchoDestino = _ranchC,
            modoLote = "MoverLoteCompleto",
            motivo = "Intento de traslado de lote por Operador"
        });
        Assert.Equal(HttpStatusCode.Forbidden, transferLotRes.StatusCode);

        // Verificar en BD que el animal y el lote permanecen en Rancho A
        var animalDb = await QueryDbAsync(db => db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == _animalA));
        var loteDb = await QueryDbAsync(db => db.Lotes.AsNoTracking().SingleAsync(l => l.IdLote == _lotA));
        Assert.Equal(_ranchA, animalDb.IdRancho);
        Assert.Equal(_ranchA, loteDb.IdRancho);
    }

    // ---------- ESCENARIO 6: Usuarios legítimos conservan todos sus permisos ----------

    [Fact]
    public async Task Escenario6_OperadorYAdminLegitimos_ConservanPermisosOperativosYAdministrativos()
    {
        // 6a. Operador crea y actualiza un lote legítimamente en su rancho
        var operador = Client(_operadorA);
        var createLotRes = await operador.PostAsJsonAsync("/api/lotes", new
        {
            idRancho = _ranchA,
            nombre = "Potrero Operador Legitimo",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Created, createLotRes.StatusCode);
        var createdLot = await createLotRes.Content.ReadFromJsonAsync<LoteResponseDto>();
        Assert.NotNull(createdLot);

        var updateLotRes = await operador.PutAsJsonAsync($"/api/lotes/{createdLot!.IdLote}", new
        {
            idRancho = _ranchA,
            nombre = "Potrero Operador Editado",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.NoContent, updateLotRes.StatusCode);

        // 6b. Operador ejecuta Sync Push legítimo
        var syncOpId = Guid.NewGuid();
        var syncLotId = Guid.NewGuid();
        var syncPushRes = await operador.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = syncOpId,
            idRancho = _ranchA,
            idDispositivo = "pwa-operador-ok",
            entidad = "Lote",
            operacion = "Crear",
            idRegistro = syncLotId,
            payload = new { idRancho = _ranchA, nombre = "Lote Sync Operador", estado = "Activo" }
        });
        Assert.Equal(HttpStatusCode.Created, syncPushRes.StatusCode);

        // 6c. Admin consulta auditoría de su rancho -> 200 OK
        var adminA = Client(_adminA);
        Assert.Equal(HttpStatusCode.OK, (await adminA.GetAsync($"/api/sync/auditoria?idRancho={_ranchA}")).StatusCode);

        // 6d. Multi-Admin (Admin en Rancho B y Rancho C) traslada animal de Rancho B a Rancho C -> 200 OK y BD actualizada
        var multiAdmin = Client(_multiAdmin);
        var transferOk = await multiAdmin.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/animal", new
        {
            idAnimal = _animalB,
            idRanchoDestino = _ranchC,
            idLoteDestino = _lotC,
            motivo = "Traslado administrativo legítimo"
        });
        Assert.Equal(HttpStatusCode.OK, transferOk.StatusCode);

        var movedAnimal = await QueryDbAsync(db => db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == _animalB));
        Assert.Equal(_ranchC, movedAnimal.IdRancho);
        Assert.Equal(_lotC, movedAnimal.IdLote);
    }

    // ---------- ESCENARIO 7: Aislamiento estricto entre ranchos ----------

    [Fact]
    public async Task Escenario7_UsuarioDeRanchoA_NoPuedeConsultarModificarNiTrasladarRecursosDeRanchoB()
    {
        var adminA = Client(_adminA);

        Assert.Equal(HttpStatusCode.NotFound, (await adminA.GetAsync($"/api/animales/{_animalB}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await adminA.PutAsJsonAsync($"/api/animales/{_animalB}", new
        {
            idRancho = _ranchB,
            arete = "HACK-B",
            raza = "Angus",
            sexo = "Macho",
            fechaIngreso = "2025-01-12T00:00:00Z",
            procedencia = "PROPIO",
            estado = "Activo"
        })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await adminA.GetAsync($"/api/sync/cambios?entidad=cattle&idRancho={_ranchB}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await adminA.GetAsync($"/api/sync/auditoria?idRancho={_ranchB}")).StatusCode);

        // Intento de traslado usando UUID del animal de Rancho B hacia Rancho A -> 403
        var hijackTransferRes = await adminA.PostAsJsonAsync("/api/movimientos-animales/traslado-rancho/animal", new
        {
            idAnimal = _animalB,
            idRanchoDestino = _ranchA,
            idLoteDestino = _lotA,
            motivo = "Intento de exfiltración cross-tenant"
        });
        Assert.Equal(HttpStatusCode.Forbidden, hijackTransferRes.StatusCode);

        // Intento de crear movimiento directo con lote destino de otro rancho -> 403/400 y sin crear movimiento
        var crossLotMovRes = await adminA.PostAsJsonAsync("/api/movimientos-animales", new
        {
            idAnimal = _animalA,
            idLoteOrigen = _lotA,
            idLoteDestino = _lotB,
            tipo = "Traslado",
            fecha = "2026-03-01T10:00:00Z",
            motivo = "Bypass cross-ranch"
        });
        Assert.Equal(HttpStatusCode.Forbidden, crossLotMovRes.StatusCode);

        var animalBDb = await QueryDbAsync(db => db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == _animalB));
        Assert.Equal(_ranchB, animalBDb.IdRancho);
        Assert.Equal("RBAC-B001", animalBDb.Arete);
    }

    // ---------- ESCENARIO 8: Protección del último administrador activo ----------

    [Fact]
    public async Task Escenario8_UltimoAdministradorActivo_NoPuedeRevocarseDegradarseNiDesactivarse()
    {
        var adminA = Client(_adminA);

        // 8a. DELETE del último Admin de Rancho A -> 409 Conflict
        var delLastAdmin = await adminA.ConditionalAsync(HttpMethod.Delete, $"/api/usuario-ranchos/{_membershipAdminA}", 1);
        Assert.Equal(HttpStatusCode.Conflict, delLastAdmin.StatusCode);

        // 8b. PUT degradando rol a Operador -> 409 Conflict
        var demoteLastAdmin = await adminA.ConditionalAsync(HttpMethod.Put, $"/api/usuario-ranchos/{_membershipAdminA}", 1, new
        {
            idUsuario = _adminA,
            idRancho = _ranchA,
            rol = "Operador",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Conflict, demoteLastAdmin.StatusCode);

        // 8c. PUT desactivando estado a Inactivo -> 409 Conflict
        var deactivateLastAdmin = await adminA.ConditionalAsync(HttpMethod.Put, $"/api/usuario-ranchos/{_membershipAdminA}", 1, new
        {
            idUsuario = _adminA,
            idRancho = _ranchA,
            rol = "Admin",
            estado = "Inactivo"
        });
        Assert.Equal(HttpStatusCode.Conflict, deactivateLastAdmin.StatusCode);

        // Verificar en BD que _membershipAdminA sigue Admin, Activo y sin FechaBaja
        var adminMembershipDb = await QueryDbAsync(db =>
            db.UsuarioRanchos.AsNoTracking().SingleAsync(ur => ur.IdUsuarioRancho == _membershipAdminA));
        Assert.Equal("Admin", adminMembershipDb.Rol);
        Assert.Equal("Activo", adminMembershipDb.Estado);
        Assert.Null(adminMembershipDb.FechaBaja);

        // 8d. Cuando existe un segundo Admin activo (promovemos a _operadorA), sí permite degradar al primero
        var promoteSecond = await adminA.ConditionalAsync(HttpMethod.Put, $"/api/usuario-ranchos/{_membershipOperadorA}", 1, new
        {
            idUsuario = _operadorA,
            idRancho = _ranchA,
            rol = "Admin",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.NoContent, promoteSecond.StatusCode);

        var demoteNowAllowed = await adminA.ConditionalAsync(HttpMethod.Put, $"/api/usuario-ranchos/{_membershipAdminA}", 1, new
        {
            idUsuario = _adminA,
            idRancho = _ranchA,
            rol = "Operador",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.NoContent, demoteNowAllowed.StatusCode);
    }

    // ---------- ESCENARIO 9: Prevención de alteración de rol por DTO manipulado y duplicados ----------

    [Fact]
    public async Task Escenario9_DtoManipuladoODuplicado_NoPermiteAlterarRolNiEscalarPrivilegios()
    {
        var adminA = Client(_adminA);
        var operador = Client(_operadorA);
        var consulta = Client(_consultaA);

        // 9a. Rol fuera del catálogo en POST -> 400 BadRequest
        var badRoleCreate = await adminA.PostAsJsonAsync("/api/usuario-ranchos", new
        {
            idUsuario = _operadorA,
            idRancho = _ranchA,
            rol = "SuperAdminRoot",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badRoleCreate.StatusCode);

        // 9b. Rol fuera del catálogo en PUT -> 400 BadRequest
        var badRoleUpdate = await adminA.ConditionalAsync(HttpMethod.Put, $"/api/usuario-ranchos/{_membershipOperadorA}", 1, new
        {
            idUsuario = _operadorA,
            idRancho = _ranchA,
            rol = "OwnerBypass",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badRoleUpdate.StatusCode);

        // 9c. POST duplicado sobre una membresía activa existente (intentando escalar Operador a Admin vía POST) -> 409 Conflict
        var duplicateCreate = await adminA.PostAsJsonAsync("/api/usuario-ranchos", new
        {
            idUsuario = _operadorA,
            idRancho = _ranchA,
            rol = "Admin",
            estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Conflict, duplicateCreate.StatusCode);

        // 9d. Operador y Consulta intentan auto-escalar su propio rol mediante PUT o POST -> 403 Forbidden
        Assert.Equal(HttpStatusCode.Forbidden, (await operador.PutAsJsonAsync($"/api/usuario-ranchos/{_membershipOperadorA}", new
        {
            idUsuario = _operadorA,
            idRancho = _ranchA,
            rol = "Admin",
            estado = "Activo"
        })).StatusCode);

        Assert.Equal(HttpStatusCode.Forbidden, (await consulta.PostAsJsonAsync("/api/usuario-ranchos", new
        {
            idUsuario = _consultaA,
            idRancho = _ranchA,
            rol = "Admin",
            estado = "Activo"
        })).StatusCode);

        // Verificar estado real en BD: roles intactos y sin filas duplicadas
        var opDb = await QueryDbAsync(db => db.UsuarioRanchos.AsNoTracking().SingleAsync(ur => ur.IdUsuarioRancho == _membershipOperadorA));
        var consDb = await QueryDbAsync(db => db.UsuarioRanchos.AsNoTracking().SingleAsync(ur => ur.IdUsuarioRancho == _membershipConsultaA));
        Assert.Equal("Operador", opDb.Rol);
        Assert.Equal("Consulta", consDb.Rol);
        Assert.Equal(1, await QueryDbAsync(db =>
            db.UsuarioRanchos.AsNoTracking().CountAsync(ur => ur.IdUsuario == _operadorA && ur.IdRancho == _ranchA)));
    }
}

/// <summary>
/// Verificación sobre MariaDB/MySQL real de la matriz centralizada RanchAccessService
/// (CanWriteAsync, CanTransferBetweenRanchesAsync, CanAssignUserToRanchAsync y HasAnotherActiveAdminAsync).
/// </summary>
public sealed class MariaDbRbacIntegrationTests
{
    [MySqlIntegrationFact]
    public async Task MariaDB_MatrizRbacYAislamientoMultiTenant_SeEvaluanCorrectamenteSobreMotorReal()
    {
        var baseCs = MySqlTestHelper.GetBaseConnectionString();
        var dbName = $"farmbovi_rbac_{Guid.NewGuid():N}"[..30];
        var csBuilder = new MySql.Data.MySqlClient.MySqlConnectionStringBuilder(baseCs) { Database = dbName };
        var cs = csBuilder.ConnectionString;

        try
        {
            await using var conn = new MySql.Data.MySqlClient.MySqlConnection(baseCs);
            await conn.OpenAsync();
            await using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = $"CREATE DATABASE `{dbName}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;";
                await cmd.ExecuteNonQueryAsync();
            }

            var options = new DbContextOptionsBuilder<FarmDbContext>()
                .UseMySQL(cs)
                .ReplaceService<IHistoryRepository, MariaDbCompatibleHistoryRepository>()
                .Options;

            var adminA = Guid.NewGuid();
            var operadorA = Guid.NewGuid();
            var consultaA = Guid.NewGuid();
            var adminB = Guid.NewGuid();
            var ranchA = Guid.NewGuid();
            var ranchB = Guid.NewGuid();
            var membershipAdminA = Guid.NewGuid();

            await using (var db = new FarmDbContext(options))
            {
                await db.Database.MigrateAsync();

                db.Usuarios.AddRange(
                    new Usuario { IdUsuario = adminA, Nombre = "Admin A", Correo = "a@mdb.test", Contrasena = "hash", Estado = "Activo" },
                    new Usuario { IdUsuario = operadorA, Nombre = "Op A", Correo = "op@mdb.test", Contrasena = "hash", Estado = "Activo" },
                    new Usuario { IdUsuario = consultaA, Nombre = "Cons A", Correo = "c@mdb.test", Contrasena = "hash", Estado = "Activo" },
                    new Usuario { IdUsuario = adminB, Nombre = "Admin B", Correo = "b@mdb.test", Contrasena = "hash", Estado = "Activo" });

                db.Ranchos.AddRange(
                    new Rancho { IdRancho = ranchA, Nombre = "Rancho A Real", Estado = "Activo", IdAutor = adminA },
                    new Rancho { IdRancho = ranchB, Nombre = "Rancho B Real", Estado = "Activo", IdAutor = adminB });

                db.UsuarioRanchos.AddRange(
                    new UsuarioRancho { IdUsuarioRancho = membershipAdminA, IdUsuario = adminA, IdRancho = ranchA, Rol = "Admin", Estado = "Activo" },
                    new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = operadorA, IdRancho = ranchA, Rol = "Operador", Estado = "Activo" },
                    new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = consultaA, IdRancho = ranchA, Rol = "Consulta", Estado = "Activo" },
                    new UsuarioRancho { IdUsuarioRancho = Guid.NewGuid(), IdUsuario = adminB, IdRancho = ranchB, Rol = "Admin", Estado = "Activo" });

                await db.SaveChangesAsync();

                var access = new RanchAccessService(db);

                // Consulta: lectura sí, escritura no, admin no
                Assert.True(await access.CanAccessAsync(consultaA, ranchA, CancellationToken.None));
                Assert.False(await access.CanWriteAsync(consultaA, ranchA, CancellationToken.None));
                Assert.False(await access.IsAdminAsync(consultaA, ranchA, CancellationToken.None));

                // Operador: lectura sí, escritura sí, admin no
                Assert.True(await access.CanAccessAsync(operadorA, ranchA, CancellationToken.None));
                Assert.True(await access.CanWriteAsync(operadorA, ranchA, CancellationToken.None));
                Assert.False(await access.IsAdminAsync(operadorA, ranchA, CancellationToken.None));

                // Admin A: no puede vincular a Admin B en Rancho A ni trasladar hacia Rancho B
                Assert.False(await access.CanAssignUserToRanchAsync(adminA, adminB, ranchA, CancellationToken.None));
                Assert.False(await access.CanTransferBetweenRanchesAsync(adminA, ranchA, ranchB, CancellationToken.None));

                // Protección último administrador en MariaDB real
                Assert.False(await access.HasAnotherActiveAdminAsync(ranchA, membershipAdminA, CancellationToken.None));
            }
        }
        finally
        {
            await using var dropConn = new MySql.Data.MySqlClient.MySqlConnection(baseCs);
            await dropConn.OpenAsync();
            await using var dropCmd = dropConn.CreateCommand();
            dropCmd.CommandText = $"DROP DATABASE IF EXISTS `{dbName}`;";
            await dropCmd.ExecuteNonQueryAsync();
        }
    }
}

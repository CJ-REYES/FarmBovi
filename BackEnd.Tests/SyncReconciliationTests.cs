using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Xunit;

namespace FarmBovi.Tests;

public sealed class SyncReconciliationTests
{
    private static FarmDbContext CreateInMemoryDb(string dbName) => new(
        new DbContextOptionsBuilder<FarmDbContext>()
            .UseInMemoryDatabase(dbName)
            .ConfigureWarnings(w => w.Ignore(InMemoryEventId.TransactionIgnoredWarning))
            .Options);

    private static void AttachUser(ControllerBase controller, Guid userId)
    {
        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, userId.ToString("D")),
            new(ClaimTypes.NameIdentifier, userId.ToString("D")),
            new(ClaimTypes.Name, "Productor"),
            new(ClaimTypes.Email, "prod@ganabivi.local")
        };

        controller.ControllerContext = new ControllerContext
        {
            HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity(claims, "Bearer"))
            }
        };
    }

    private static async Task<(Guid UserId, Guid RanchId)> SeedUserAndRanchAsync(FarmDbContext db)
    {
        var userId = Guid.NewGuid();
        var ranchId = Guid.NewGuid();

        db.Usuarios.Add(new Usuario
        {
            IdUsuario = userId,
            Nombre = "Productor",
            Correo = $"prod-{userId:N}@ganabivi.local",
            Contrasena = "hash",
            Estado = "Activo"
        });
        db.Ranchos.Add(new Rancho
        {
            IdRancho = ranchId,
            Nombre = "Rancho Reconciliacion",
            UbicacionGeneral = "Norte",
            Estado = "Activo",
            IdAutor = userId,
            VersionRegistro = 1
        });
        db.UsuarioRanchos.Add(new UsuarioRancho
        {
            IdUsuarioRancho = Guid.NewGuid(),
            IdUsuario = userId,
            IdRancho = ranchId,
            Rol = "Admin",
            Estado = "Activo",
            FechaAlta = DateTime.UtcNow
        });

        await db.SaveChangesAsync();
        return (userId, ranchId);
    }

    [Fact]
    public async Task ObtenerOperacion_CuandoFueAplicada_DevuelveEstadoAppliedConVersionYDatos()
    {
        var dbName = $"reconcile-applied-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryDb(dbName);
        var (userId, ranchId) = await SeedUserAndRanchAsync(db);

        var pushController = new SincronizacionController(db);
        AttachUser(pushController, userId);

        var opId = Guid.NewGuid();
        var animalId = Guid.NewGuid();
        var payload = JsonSerializer.SerializeToElement(new
        {
            arete = "REC-001",
            raza = "Brahman",
            sexo = "Hembra",
            procedencia = "PROPIO",
            estado = "Activo"
        });

        var pushResult = await pushController.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = opId,
            IdRancho = ranchId,
            IdDispositivo = "mobile-field-01",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Crear",
            Payload = payload
        }, CancellationToken.None);

        Assert.IsType<CreatedAtActionResult>(pushResult);

        // Escenario A: el cliente pierde la respuesta HTTP y consulta GET /api/sync/operaciones/{idOperacion}
        var statusResult = await pushController.ObtenerOperacion(opId, CancellationToken.None);
        var ok = Assert.IsType<OkObjectResult>(statusResult);
        var body = Assert.IsType<EstadoOperacionSyncResponse>(ok.Value);

        Assert.Equal(opId, body.IdOperacion);
        Assert.Equal("applied", body.Estado);
        Assert.True(body.Aplicada);
        Assert.Equal("Animal", body.Entidad);
        Assert.Equal(animalId, body.IdRegistro);
        Assert.Equal("Crear", body.Operacion);
        Assert.Equal(1, body.Version);
        Assert.Equal(1, body.VersionResultante);
        Assert.Equal(ranchId, body.IdRancho);
        Assert.Equal("mobile-field-01", body.IdDispositivo);
        Assert.False(body.Eliminado);
        Assert.NotNull(body.IdCambio);
        Assert.NotEqual(Guid.Empty, body.IdCambio!.Value);
        Assert.True(body.Datos.HasValue);
    }

    [Fact]
    public async Task ObtenerOperacion_CuandoNoExiste_Devuelve404ConContratoNotFoundEstructurado()
    {
        var dbName = $"reconcile-notfound-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryDb(dbName);
        var (userId, _) = await SeedUserAndRanchAsync(db);

        var controller = new SincronizacionController(db);
        AttachUser(controller, userId);

        var missingOpId = Guid.NewGuid();
        var result = await controller.ObtenerOperacion(missingOpId, CancellationToken.None);
        var notFound = Assert.IsType<NotFoundObjectResult>(result);
        var body = Assert.IsType<EstadoOperacionSyncResponse>(notFound.Value);

        Assert.Equal(missingOpId, body.IdOperacion);
        Assert.Equal("not_found", body.Estado);
        Assert.False(body.Aplicada);
        Assert.Null(body.Version);
        Assert.Null(body.IdRegistro);
    }

    [Fact]
    public async Task ObtenerOperacion_UsuarioDeOtroRancho_Devuelve403Forbidden()
    {
        var dbName = $"reconcile-forbidden-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryDb(dbName);
        var (ownerId, ranchId) = await SeedUserAndRanchAsync(db);

        var otherUserId = Guid.NewGuid();
        db.Usuarios.Add(new Usuario
        {
            IdUsuario = otherUserId,
            Nombre = "Otro",
            Correo = $"otro-{otherUserId:N}@ganabivi.local",
            Contrasena = "hash",
            Estado = "Activo"
        });
        await db.SaveChangesAsync();

        var ownerCtrl = new SincronizacionController(db);
        AttachUser(ownerCtrl, ownerId);

        var opId = Guid.NewGuid();
        var animalId = Guid.NewGuid();
        await ownerCtrl.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = opId,
            IdRancho = ranchId,
            IdDispositivo = "mobile-owner",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Crear",
            Payload = JsonSerializer.SerializeToElement(new
            {
                arete = "FORB-1",
                raza = "Angus",
                sexo = "Macho",
                procedencia = "PROPIO",
                estado = "Activo"
            })
        }, CancellationToken.None);

        var otherCtrl = new SincronizacionController(db);
        AttachUser(otherCtrl, otherUserId);
        var result = await otherCtrl.ObtenerOperacion(opId, CancellationToken.None);
        var obj = Assert.IsType<ObjectResult>(result);
        Assert.Equal(StatusCodes.Status403Forbidden, obj.StatusCode);
    }

    [Fact]
    public async Task PullCambios_IncluyeIdOperacionParaCorrelacionarOperacionLocalYEvitarFalsosConflictos()
    {
        var dbName = $"reconcile-pull-opid-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryDb(dbName);
        var (userId, ranchId) = await SeedUserAndRanchAsync(db);

        var pushController = new SincronizacionController(db);
        AttachUser(pushController, userId);

        var opId = Guid.NewGuid();
        var animalId = Guid.NewGuid();
        var pushRes = await pushController.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = opId,
            IdRancho = ranchId,
            IdDispositivo = "mobile-pull-corr",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Crear",
            Payload = JsonSerializer.SerializeToElement(new
            {
                arete = "CORR-100",
                raza = "Suizo",
                sexo = "Hembra",
                procedencia = "PROPIO",
                estado = "Activo"
            })
        }, CancellationToken.None);
        Assert.IsType<CreatedAtActionResult>(pushRes);

        var pullController = new SyncController(db);
        AttachUser(pullController, userId);

        var pullAction = await pullController.GetCambios(
            entidad: "cattle",
            idRancho: ranchId,
            ranchId: null,
            cursor: null,
            cursorOpaco: null,
            limite: 50,
            ct: CancellationToken.None);

        var ok = Assert.IsType<OkObjectResult>(pullAction.Result);
        var pullResponse = Assert.IsType<CambiosPullResponse>(ok.Value);
        var change = Assert.Single(pullResponse.Cambios);

        Assert.Equal(animalId, change.RemoteId);
        Assert.Equal(1, change.VersionServidor);
        Assert.Equal(opId, change.IdOperacion);
    }

    [Fact]
    public async Task DosDispositivosModificanMismoRegistro_SegundoRecibe409VersionMismatchYPrimeroConservaIdempotencia()
    {
        var dbName = $"reconcile-two-devices-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryDb(dbName);
        var (userId, ranchId) = await SeedUserAndRanchAsync(db);

        var ctrl = new SincronizacionController(db);
        AttachUser(ctrl, userId);

        var animalId = Guid.NewGuid();
        var createOpId = Guid.NewGuid();
        var createRes = await ctrl.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = createOpId,
            IdRancho = ranchId,
            IdDispositivo = "web-01",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Crear",
            Payload = JsonSerializer.SerializeToElement(new
            {
                arete = "CONC-1",
                raza = "Angus",
                sexo = "Macho",
                procedencia = "PROPIO",
                estado = "Activo"
            })
        }, CancellationToken.None);
        Assert.IsType<CreatedAtActionResult>(createRes);

        // Dispositivo 1 actualiza v1 -> v2
        var opDevice1 = Guid.NewGuid();
        var reqDevice1 = new OperacionSyncRequest
        {
            IdOperacion = opDevice1,
            IdRancho = ranchId,
            IdDispositivo = "web-01",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Actualizar",
            VersionBase = 1,
            Payload = JsonSerializer.SerializeToElement(new { raza = "Hereford" })
        };
        var resDevice1 = await ctrl.RecibirOperacion(reqDevice1, CancellationToken.None);
        var ok1 = Assert.IsType<OkObjectResult>(resDevice1);
        var body1 = Assert.IsType<OperacionSyncResponse>(ok1.Value);
        Assert.Equal(2, body1.Version);
        Assert.False(body1.DuplicadoIgnorado);

        // Reenvío idempotente de Dispositivo 1 con mismo idOperacion devuelve 200 DuplicadoIgnorado
        var retryDevice1 = await ctrl.RecibirOperacion(reqDevice1, CancellationToken.None);
        var okRetry = Assert.IsType<OkObjectResult>(retryDevice1);
        var bodyRetry = Assert.IsType<OperacionSyncResponse>(okRetry.Value);
        Assert.Equal(2, bodyRetry.Version);
        Assert.True(bodyRetry.DuplicadoIgnorado);

        // Dispositivo 2 intenta actualizar desde v1 (desactualizada) -> 409 VERSION_MISMATCH
        var opDevice2 = Guid.NewGuid();
        var resDevice2 = await ctrl.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = opDevice2,
            IdRancho = ranchId,
            IdDispositivo = "mobile-02",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Actualizar",
            VersionBase = 1,
            Payload = JsonSerializer.SerializeToElement(new { raza = "Charolais" })
        }, CancellationToken.None);

        var conflict = Assert.IsType<ConflictObjectResult>(resDevice2);
        var conflictBody = Assert.IsType<ConflictoSyncResponse>(conflict.Value);
        Assert.Equal("VERSION_MISMATCH", conflictBody.TipoConflicto);
        Assert.Equal(2, conflictBody.VersionServidor);
        Assert.Equal(1, conflictBody.VersionEnviada);

        // Verificar que GET /api/sync/operaciones/{opDevice2} reporta not_found (rechazada, no aplicada)
        var statusOp2 = await ctrl.ObtenerOperacion(opDevice2, CancellationToken.None);
        var notFoundOp2 = Assert.IsType<NotFoundObjectResult>(statusOp2);
        var bodyOp2 = Assert.IsType<EstadoOperacionSyncResponse>(notFoundOp2.Value);
        Assert.Equal("not_found", bodyOp2.Estado);
        Assert.False(bodyOp2.Aplicada);
    }

    [Fact]
    public async Task EliminacionAplicada_ObtenerOperacionDevuelveEliminadoTrueSinErrorDeJson()
    {
        var dbName = $"reconcile-delete-{Guid.NewGuid():N}";
        await using var db = CreateInMemoryDb(dbName);
        var (userId, ranchId) = await SeedUserAndRanchAsync(db);

        var ctrl = new SincronizacionController(db);
        AttachUser(ctrl, userId);

        var animalId = Guid.NewGuid();
        await ctrl.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = Guid.NewGuid(),
            IdRancho = ranchId,
            IdDispositivo = "mobile-del",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Crear",
            Payload = JsonSerializer.SerializeToElement(new
            {
                arete = "DEL-01",
                raza = "Angus",
                sexo = "Macho",
                procedencia = "PROPIO",
                estado = "Activo"
            })
        }, CancellationToken.None);

        var deleteOpId = Guid.NewGuid();
        var deleteRes = await ctrl.RecibirOperacion(new OperacionSyncRequest
        {
            IdOperacion = deleteOpId,
            IdRancho = ranchId,
            IdDispositivo = "mobile-del",
            Entidad = "Animal",
            IdRegistro = animalId,
            Operacion = "Eliminar",
            VersionBase = 1,
            Payload = JsonSerializer.SerializeToElement(new { idAnimal = animalId })
        }, CancellationToken.None);
        Assert.IsType<OkObjectResult>(deleteRes);

        var statusRes = await ctrl.ObtenerOperacion(deleteOpId, CancellationToken.None);
        var ok = Assert.IsType<OkObjectResult>(statusRes);
        var body = Assert.IsType<EstadoOperacionSyncResponse>(ok.Value);

        Assert.Equal("applied", body.Estado);
        Assert.True(body.Aplicada);
        Assert.True(body.Eliminado);
        Assert.Equal("Eliminar", body.Operacion);
        Assert.Equal(2, body.Version);
    }
}

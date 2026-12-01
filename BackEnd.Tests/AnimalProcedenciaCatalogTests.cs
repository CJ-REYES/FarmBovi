using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

public sealed class AnimalProcedenciaCatalogTests : IAsyncLifetime
{
    private static readonly PasswordHasher<Usuario> Hasher = new();

    private readonly FarmBoviApiFactory _factory = new();
    private readonly Guid _userA = Guid.NewGuid();
    private readonly Guid _ranchA = Guid.NewGuid();
    private readonly Guid _loteA = Guid.NewGuid();
    private readonly Guid _madreA = Guid.NewGuid();
    private readonly Guid _padreA = Guid.NewGuid();

    public async Task InitializeAsync()
    {
        await _factory.SeedAsync(db =>
        {
            var user = new Usuario
            {
                IdUsuario = _userA,
                Nombre = "Productor Procedencia",
                Correo = $"procedencia.{_userA:N}@farmbovi.test",
                Estado = "Activo"
            };
            user.Contrasena = Hasher.HashPassword(user, "ClaveSegura123!");

            db.Usuarios.Add(user);
            db.Ranchos.Add(new Rancho
            {
                IdRancho = _ranchA,
                Nombre = "Rancho Procedencia",
                UbicacionGeneral = "Zona Ganadera",
                Estado = "Activo",
                IdAutor = _userA
            });
            db.UsuarioRanchos.Add(new UsuarioRancho
            {
                IdUsuarioRancho = Guid.NewGuid(),
                IdUsuario = _userA,
                IdRancho = _ranchA,
                Rol = "Admin",
                Estado = "Activo"
            });
            db.Lotes.Add(new Lote
            {
                IdLote = _loteA,
                IdRancho = _ranchA,
                Nombre = "Potrero 1",
                Estado = "Activo",
                IdAutor = _userA
            });
            db.Animales.AddRange(
                new Animal
                {
                    IdAnimal = _madreA,
                    IdRancho = _ranchA,
                    IdLote = _loteA,
                    Arete = "MADRE-01",
                    Raza = "Brahman",
                    Sexo = "Hembra",
                    FechaIngreso = new DateTime(2022, 1, 10, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = nameof(ProcedenciaAnimal.PROPIO),
                    Estado = "Activo",
                    IdAutor = _userA
                },
                new Animal
                {
                    IdAnimal = _padreA,
                    IdRancho = _ranchA,
                    IdLote = _loteA,
                    Arete = "PADRE-01",
                    Raza = "Brahman",
                    Sexo = "Macho",
                    FechaIngreso = new DateTime(2021, 5, 10, 0, 0, 0, DateTimeKind.Utc),
                    Procedencia = nameof(ProcedenciaAnimal.PROPIO),
                    Estado = "Activo",
                    IdAutor = _userA
                });
            return Task.CompletedTask;
        });
    }

    public Task DisposeAsync()
    {
        _factory.Dispose();
        return Task.CompletedTask;
    }

    private HttpClient Client()
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", FarmBoviApiFactory.CreateToken(_userA));
        return client;
    }

    [Fact]
    public async Task Alta_ConCadaUnaDeLasOchoProcedencias_PersisteYDevuelveDetallesTipados()
    {
        var client = Client();
        var casos = new (string Arete, string Procedencia, ProcedenciaDetalleDto? Detalle, DateTime? FechaNac)[]
        {
            ("PROC-01", "PROPIO", null, null),
            ("PROC-02", "COMPRADO", new ProcedenciaDetalleDto
            {
                FechaCompra = new DateTime(2026, 4, 15, 0, 0, 0, DateTimeKind.Utc),
                Proveedor = "Ganadería San José",
                PrecioCompra = 28500.50m,
                DocumentoReferencia = "FAC-2026-881",
                RanchoOrigen = "Rancho El Encino"
            }, null),
            ("PROC-03", "NACIDO", new ProcedenciaDetalleDto
            {
                IdMadre = _madreA,
                IdPadre = _padreA,
                TipoNacimiento = "Natural",
                NotasGenealogia = "Parto normal en potrero"
            }, new DateTime(2026, 4, 10, 0, 0, 0, DateTimeKind.Utc)),
            ("PROC-04", "DONADO", new ProcedenciaDetalleDto
            {
                FechaRecepcion = new DateTime(2026, 4, 18, 0, 0, 0, DateTimeKind.Utc),
                Donante = "Asociación Ganadera Regional",
                DocumentoReferencia = "ACTA-DON-09"
            }, null),
            ("PROC-05", "TRANSFERIDO", new ProcedenciaDetalleDto
            {
                RanchoOrigen = "Unidad Productiva Norte",
                FechaTransferencia = new DateTime(2026, 4, 19, 0, 0, 0, DateTimeKind.Utc),
                IdMovimientoOrigen = "MOV-TR-442"
            }, null),
            ("PROC-06", "INTERCAMBIO", new ProcedenciaDetalleDto
            {
                Contraparte = "Rancho La Palma",
                FechaIntercambio = new DateTime(2026, 4, 20, 0, 0, 0, DateTimeKind.Utc),
                DescripcionIntercambio = "Permuta 1 novilla por 1 torete Brahman"
            }, null),
            ("PROC-07", "HEREDADO", new ProcedenciaDetalleDto
            {
                FechaHerencia = new DateTime(2026, 4, 12, 0, 0, 0, DateTimeKind.Utc),
                TitularOrigen = "Sucesión Familia Reyes",
                DocumentoReferencia = "ESC-4410"
            }, null),
            ("PROC-08", "OTRO", new ProcedenciaDetalleDto
            {
                DescripcionOtro = "Rescate sanitario autorizado por comité local"
            }, null)
        };

        foreach (var (arete, procedencia, detalle, fechaNac) in casos)
        {
            var response = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
            {
                IdRancho = _ranchA,
                IdLote = _loteA,
                Arete = arete,
                Raza = "Brahman",
                Sexo = "Hembra",
                FechaNacimiento = fechaNac,
                FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
                Procedencia = procedencia,
                ProcedenciaDetalle = detalle,
                Estado = "Activo"
            });

            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            var created = await response.Content.ReadFromJsonAsync<AnimalResponseDto>();
            Assert.NotNull(created);
            Assert.Equal(procedencia, created!.Procedencia);

            if (detalle is not null)
            {
                Assert.NotNull(created.ProcedenciaDetalle);
            }
        }
    }

    [Fact]
    public async Task Validaciones_RechazanProcedenciaArbitrariaYCamposCondicionalesFaltantes()
    {
        var client = Client();

        // 1. Valor arbitrario fuera de catálogo
        var badCatalog = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
        {
            IdRancho = _ranchA,
            Arete = "ERR-01",
            Raza = "Angus",
            Sexo = "Macho",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "ValorArbitrarioNoPermitido",
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badCatalog.StatusCode);

        // 2. OTRO sin descripción obligatoria
        var badOtro = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
        {
            IdRancho = _ranchA,
            Arete = "ERR-02",
            Raza = "Angus",
            Sexo = "Macho",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "OTRO",
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badOtro.StatusCode);

        // 3. DONADO sin donante / fechaRecepcion
        var badDonado = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
        {
            IdRancho = _ranchA,
            Arete = "ERR-03",
            Raza = "Angus",
            Sexo = "Hembra",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "DONADO",
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badDonado.StatusCode);

        // 4. INTERCAMBIO sin descripción
        var badIntercambio = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
        {
            IdRancho = _ranchA,
            Arete = "ERR-04",
            Raza = "Angus",
            Sexo = "Hembra",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "INTERCAMBIO",
            ProcedenciaDetalle = new ProcedenciaDetalleDto
            {
                Contraparte = "Vecino",
                FechaIntercambio = new DateTime(2026, 4, 20, 0, 0, 0, DateTimeKind.Utc)
            },
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badIntercambio.StatusCode);

        // 5. COMPRADO con precio negativo
        var badCompra = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
        {
            IdRancho = _ranchA,
            Arete = "ERR-05",
            Raza = "Angus",
            Sexo = "Macho",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "COMPRADO",
            ProcedenciaDetalle = new ProcedenciaDetalleDto { PrecioCompra = -100m },
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badCompra.StatusCode);
    }

    [Fact]
    public async Task Edicion_ActualizaProcedenciaYDetalleManteniendoTrazabilidadDeVersion()
    {
        var client = Client();
        var createRes = await client.PostAsJsonAsync("/api/animales", new AnimalCreateDto
        {
            IdRancho = _ranchA,
            Arete = "EDIT-PROC-01",
            Raza = "Suizo",
            Sexo = "Hembra",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "Propio", // alias legado
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.Created, createRes.StatusCode);
        var created = (await createRes.Content.ReadFromJsonAsync<AnimalResponseDto>())!;
        Assert.Equal("PROPIO", created.Procedencia);

        var updateRes = await client.PutAsJsonAsync($"/api/animales/{created.IdAnimal}", new AnimalUpdateDto
        {
            Arete = "EDIT-PROC-01",
            Raza = "Suizo",
            Sexo = "Hembra",
            FechaIngreso = new DateTime(2026, 5, 1, 0, 0, 0, DateTimeKind.Utc),
            Procedencia = "HEREDADO",
            ProcedenciaDetalle = new ProcedenciaDetalleDto
            {
                FechaHerencia = new DateTime(2026, 4, 15, 0, 0, 0, DateTimeKind.Utc),
                TitularOrigen = "Abuelo Materno",
                DocumentoReferencia = "TEST-77"
            },
            Estado = "Activo"
        });
        Assert.Equal(HttpStatusCode.NoContent, updateRes.StatusCode);

        var fetched = await client.GetFromJsonAsync<AnimalResponseDto>($"/api/animales/{created.IdAnimal}");
        Assert.NotNull(fetched);
        Assert.Equal("HEREDADO", fetched!.Procedencia);
        Assert.Equal("Abuelo Materno", fetched.ProcedenciaDetalle?.TitularOrigen);
        Assert.Equal(2, fetched.VersionRegistro);
    }

    [Fact]
    public async Task Sincronizacion_PushPullYConflictoPreservanProcedenciaYDetalle()
    {
        var client = Client();
        var animalId = Guid.NewGuid();
        var opCreate = Guid.NewGuid();

        var pushRes = await client.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = opCreate,
            idDispositivo = "dev-procedencia-01",
            idRancho = _ranchA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Crear",
            payload = new
            {
                idAnimal = animalId,
                idRancho = _ranchA,
                idLote = _loteA,
                arete = "SYNC-PROC-1",
                raza = "Brahman",
                sexo = "Macho",
                fechaIngreso = "2026-05-01T00:00:00Z",
                procedencia = "TRANSFERIDO",
                procedenciaDetalle = new
                {
                    ranchoOrigen = "Rancho Sur",
                    fechaTransferencia = "2026-04-28T00:00:00Z",
                    idMovimientoOrigen = "MOV-991"
                },
                estado = "Activo"
            }
        });
        Assert.Equal(HttpStatusCode.Created, pushRes.StatusCode);

        // Pull devuelve procedencia + procedenciaDetalle
        var pullRes = await client.GetFromJsonAsync<JsonElement>(
            $"/api/sync/cambios?idRancho={_ranchA}&entidad=cattle");
        var cambios = pullRes.GetProperty("cambios").EnumerateArray().ToList();
        var createdChange = cambios.Single(c => c.GetProperty("remoteId").GetGuid() == animalId);
        var datos = createdChange.GetProperty("datos");
        Assert.Equal("TRANSFERIDO", datos.GetProperty("procedencia").GetString());
        Assert.Equal("Rancho Sur", datos.GetProperty("procedenciaDetalle").GetProperty("ranchoOrigen").GetString());

        // Actualizar con versión 1 -> sube a versión 2; luego reenviar versión 1 -> 409 conflicto
        var opUpdate1 = Guid.NewGuid();
        var upd1 = await client.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = opUpdate1,
            idDispositivo = "dev-procedencia-01",
            idRancho = _ranchA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Actualizar",
            versionBase = 1,
            payload = new
            {
                procedencia = "OTRO",
                procedenciaDetalle = new { descripcionOtro = "Convenio ganadero" }
            }
        });
        Assert.Equal(HttpStatusCode.OK, upd1.StatusCode);

        var opConflict = Guid.NewGuid();
        var conflictRes = await client.PostAsJsonAsync("/api/sync/operaciones", new
        {
            idOperacion = opConflict,
            idDispositivo = "dev-procedencia-02",
            idRancho = _ranchA,
            entidad = "Animal",
            idRegistro = animalId,
            operacion = "Actualizar",
            versionBase = 1,
            payload = new
            {
                procedencia = "PROPIO"
            }
        });
        Assert.Equal(HttpStatusCode.Conflict, conflictRes.StatusCode);

        // Confirmar en DB que no se alteró GenealogiaAnimal ni se corrompió el registro
        using var scope = _factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmBovi.Api.Data.FarmDbContext>();
        var persisted = await db.Animales.AsNoTracking().SingleAsync(a => a.IdAnimal == animalId);
        Assert.Equal("OTRO", persisted.Procedencia);
        Assert.Contains("Convenio ganadero", persisted.ProcedenciaDetalleJson);
    }
}

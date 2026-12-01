using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

public sealed class RanchPersonnelApiTests
{
    [Fact]
    public async Task InvitacionVinculaSoloAlDestinatarioQueConsiente_YSeConsumeUnaVez()
    {
        using var api = new FarmBoviApiFactory();
        var admin = NewUser();
        var worker = NewUser();
        var stranger = NewUser();
        var ranch = NewRanch(admin);
        await api.SeedAsync(db =>
        {
            db.AddRange(admin, worker, stranger, ranch, Membership(admin, ranch, "Admin"));
            return Task.CompletedTask;
        });

        using var adminClient = Client(api, admin);
        using var workerClient = Client(api, worker);
        using var strangerClient = Client(api, stranger);
        var url = $"/api/personal-rancho/{ranch.IdRancho}/invitaciones";
        using var created = await adminClient.PostAsJsonAsync(url, new { worker.Correo, Rol = "Operador" });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var code = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("codigo").GetString();
        Assert.False(string.IsNullOrWhiteSpace(code));

        using var noAccessYet = await workerClient.GetAsync($"/api/ranchos/{ranch.IdRancho}");
        Assert.Equal(HttpStatusCode.NotFound, noAccessYet.StatusCode);
        var proof = new { Codigo = code };
        using var wrongAccount = await strangerClient.PostAsJsonAsync("/api/personal-rancho/invitaciones/aceptar", proof);
        Assert.Equal(HttpStatusCode.NotFound, wrongAccount.StatusCode);
        using var preview = await workerClient.PostAsJsonAsync("/api/personal-rancho/invitaciones/consultar", proof);
        Assert.Equal(HttpStatusCode.OK, preview.StatusCode);

        using var accepted = await workerClient.PostAsJsonAsync("/api/personal-rancho/invitaciones/aceptar", proof);
        Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        using var repeat = await workerClient.PostAsJsonAsync("/api/personal-rancho/invitaciones/aceptar", proof);
        Assert.Equal(HttpStatusCode.OK, repeat.StatusCode);

        await using var scope = api.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        var member = await db.UsuarioRanchos.SingleAsync(m => m.IdUsuario == worker.IdUsuario && m.IdRancho == ranch.IdRancho);
        Assert.Equal("Operador", member.Rol);
        Assert.Equal(1, member.VersionRegistro);
        Assert.Equal(HttpStatusCode.OK, (await workerClient.GetAsync($"/api/ranchos/{ranch.IdRancho}")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await adminClient.DeleteAsync($"/api/usuario-ranchos/{member.IdUsuarioRancho}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await workerClient.PostAsJsonAsync("/api/personal-rancho/invitaciones/aceptar", proof)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await workerClient.GetAsync($"/api/ranchos/{ranch.IdRancho}")).StatusCode);
        Assert.Equal(worker.Correo, (await db.Usuarios.AsNoTracking().SingleAsync(u => u.IdUsuario == worker.IdUsuario)).Correo);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task InvitacionCanceladaOVencidaNoConcedePermisos(bool cancel)
    {
        using var api = new FarmBoviApiFactory();
        var admin = NewUser();
        var worker = NewUser();
        var ranch = NewRanch(admin);
        await api.SeedAsync(db =>
        {
            db.AddRange(admin, worker, ranch, Membership(admin, ranch, "Admin"));
            return Task.CompletedTask;
        });
        using var administrator = Client(api, admin);
        using var recipient = Client(api, worker);
        var url = $"/api/personal-rancho/{ranch.IdRancho}/invitaciones";
        using var issued = await administrator.PostAsJsonAsync(url, new { worker.Correo, Rol = "Operador" });
        Assert.Equal(HttpStatusCode.Created, issued.StatusCode);
        var payload = await issued.Content.ReadFromJsonAsync<JsonElement>();
        var id = payload.GetProperty("invitacion").GetProperty("idInvitacion").GetGuid();
        var code = payload.GetProperty("codigo").GetString();

        if (cancel)
        {
            using var removed = await administrator.DeleteAsync($"{url}/{id}");
            Assert.Equal(HttpStatusCode.NoContent, removed.StatusCode);
        }
        else
        {
            await api.SeedAsync(async db =>
            {
                var invite = await db.InvitacionesPersonalRancho.SingleAsync(item => item.IdInvitacion == id);
                invite.CreadaEn = DateTime.UtcNow.AddDays(-8);
                invite.ExpiraEn = invite.CreadaEn.AddDays(7);
            });
        }

        var proof = new { Codigo = code };
        using var preview = await recipient.PostAsJsonAsync("/api/personal-rancho/invitaciones/consultar", proof);
        using var accepted = await recipient.PostAsJsonAsync("/api/personal-rancho/invitaciones/aceptar", proof);
        Assert.Equal(HttpStatusCode.NotFound, preview.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, accepted.StatusCode);
        await using var scope = api.Services.CreateAsyncScope();
        var state = scope.ServiceProvider.GetRequiredService<FarmDbContext>();
        Assert.False(await state.UsuarioRanchos.AnyAsync(row => row.IdUsuario == worker.IdUsuario));
        Assert.Null((await state.InvitacionesPersonalRancho.SingleAsync()).AceptadaEn);
    }

    [Fact]
    public async Task ElegibilidadOcultaCuentasConRanchosFueraDelAmbito()
    {
        using var api = new FarmBoviApiFactory();
        var admin = NewUser();
        var eligible = NewUser();
        var ineligible = NewUser();
        var target = NewRanch(admin);
        var shared = NewRanch(admin);
        var external = NewRanch(ineligible);
        await api.SeedAsync(db =>
        {
            db.AddRange(admin, eligible, ineligible, target, shared, external,
                Membership(admin, target, "Admin"), Membership(admin, shared, "Admin"),
                Membership(eligible, shared, "Consulta"), Membership(ineligible, shared, "Consulta"),
                Membership(ineligible, external, "Admin"));
            return Task.CompletedTask;
        });
        using var client = Client(api, admin);
        using var response = await client.GetAsync($"/api/personal-rancho/{target.IdRancho}/elegibles");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var accounts = (await response.Content.ReadFromJsonAsync<JsonElement>()).EnumerateArray();
        Assert.Equal(eligible.IdUsuario, Assert.Single(accounts).GetProperty("idUsuario").GetGuid());
    }

    private static HttpClient Client(FarmBoviApiFactory api, Usuario user)
    {
        var client = api.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", FarmBoviApiFactory.CreateToken(user.IdUsuario));
        return client;
    }

    private static Usuario NewUser() => new()
    {
        IdUsuario = Guid.NewGuid(), Nombre = "Cuenta sintética", Correo = $"{Guid.NewGuid():N}@example.test",
        Contrasena = "unused-test-hash", Estado = "Activo"
    };

    private static Rancho NewRanch(Usuario owner) => new()
    {
        IdRancho = Guid.NewGuid(), IdAutor = owner.IdUsuario, Nombre = "Rancho sintético", UbicacionGeneral = "Prueba", Estado = "Activo"
    };

    private static UsuarioRancho Membership(Usuario user, Rancho ranch, string role) => new()
    {
        IdUsuarioRancho = Guid.NewGuid(), IdUsuario = user.IdUsuario, IdRancho = ranch.IdRancho, Rol = role, Estado = "Activo"
    };
}

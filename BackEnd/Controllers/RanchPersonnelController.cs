using System.ComponentModel.DataAnnotations;
using System.Security.Cryptography;
using System.Text;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FarmBovi.Api.Controllers;

public sealed record CuentaElegiblePersonalDto(Guid IdUsuario, string Nombre, string Correo);
public sealed record CrearInvitacionPersonalRequest(
    [Required, EmailAddress, MaxLength(254)] string Correo, [Required, MaxLength(30)] string Rol);
public sealed record CodigoInvitacionPersonalRequest([Required, StringLength(64, MinimumLength = 64)] string Codigo);
public sealed record InvitacionPersonalDto(Guid IdInvitacion, string Correo, string Rol, DateTime ExpiraEn, string Estado);
public sealed record InvitacionPersonalCreadaDto(InvitacionPersonalDto Invitacion, string Codigo);
public sealed record ConsultaInvitacionPersonalDto(Guid IdRancho, string NombreRancho, string Rol, DateTime ExpiraEn);
public sealed record InvitacionPersonalAceptadaDto(Guid IdRancho, bool YaAceptada);

[ApiController]
[Authorize]
[Route("api/personal-rancho")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[RanchAdministrationContention]
public sealed class RanchPersonnelController(
    FarmDbContext db, RanchAccessService access, IDeviceSessionService sessions) : ControllerBase
{
    private static readonly TimeSpan InvitationLifetime = TimeSpan.FromDays(7);

    [HttpGet("{ranchId:guid}/elegibles")]
    public async Task<ActionResult<IReadOnlyList<CuentaElegiblePersonalDto>>> Eligible(Guid ranchId, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } actor) return this.UnauthorizedProblem();
        if (!await access.IsAdminAsync(actor, ranchId, ct)) return this.ForbiddenProblem("No administras este rancho.");

        var accounts = await access.EligibleNewMembershipAccounts(actor, ranchId)
            .OrderBy(user => user.Nombre).ThenBy(user => user.IdUsuario)
            .Select(user => new CuentaElegiblePersonalDto(user.IdUsuario, user.Nombre, user.Correo))
            .ToListAsync(ct);
        return Ok(accounts);
    }

    [HttpGet("{ranchId:guid}/invitaciones")]
    public async Task<ActionResult<IReadOnlyList<InvitacionPersonalDto>>> List(Guid ranchId, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } actor) return this.UnauthorizedProblem();
        if (!await access.IsAdminAsync(actor, ranchId, ct)) return this.ForbiddenProblem("No administras este rancho.");

        var now = DateTime.UtcNow;
        var invites = await db.InvitacionesPersonalRancho.AsNoTracking()
            .Where(row => row.IdRancho == ranchId && row.ExpiraEn > now && row.CanceladaEn == null && row.AceptadaEn == null)
            .OrderBy(row => row.ExpiraEn)
            .ToListAsync(ct);
        return Ok(invites.Select(row => ToDto(row, now)).ToList());
    }

    [HttpPost("{ranchId:guid}/invitaciones")]
    public async Task<ActionResult<InvitacionPersonalCreadaDto>> Create(
        Guid ranchId, CrearInvitacionPersonalRequest request, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } actor) return this.UnauthorizedProblem();
        if (!await access.IsAdminAsync(actor, ranchId, ct)) return this.ForbiddenProblem("No administras este rancho.");
        if (!RanchAccessService.IsValidRole(request.Rol))
            return this.ValidationError("Elige un rol del catálogo de personal.", "rol");

        var email = request.Correo.Trim().ToLowerInvariant();
        var recipient = await db.Usuarios.AsNoTracking().Where(user => user.Correo.ToLower() == email)
            .Select(user => (Guid?)user.IdUsuario).SingleOrDefaultAsync(ct);
        await using var transaction = await access.BeginRanchAdministrationAsync(ranchId, actor, recipient ?? actor, ct);
        if (!await access.IsAdminAsync(actor, ranchId, ct)) return this.ForbiddenProblem("No administras este rancho.");
        if (recipient == actor) return this.ValidationError("Usa el correo de la persona invitada.", "correo");

        var now = DateTime.UtcNow;
        if (await db.InvitacionesPersonalRancho.AnyAsync(row => row.IdRancho == ranchId &&
            row.CorreoDestinatario == email && row.CanceladaEn == null && row.AceptadaEn == null && row.ExpiraEn > now, ct))
            return this.ConflictProblem("Ya hay una invitación vigente para ese correo. Cancélala antes de generar otro código.");

        var existingMembership = recipient is null ? null : await FindMembership(ranchId, recipient.Value, ct);
        var code = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        var invite = new InvitacionPersonalRancho
        {
            IdRancho = ranchId,
            IdEmisor = actor,
            IdDestinatario = recipient,
            CorreoDestinatario = email,
            Rol = RanchAccessService.NormalizeRole(request.Rol),
            HashCodigo = HashCodeValue(code),
            IdMembresiaPrevista = existingMembership?.IdUsuarioRancho,
            VersionMembresiaPrevista = existingMembership?.VersionRegistro,
            CreadaEn = now,
            ExpiraEn = now.Add(InvitationLifetime)
        };
        db.InvitacionesPersonalRancho.Add(invite);
        await db.SaveChangesAsync(ct);
        if (transaction is not null) await transaction.CommitAsync(ct);
        return StatusCode(StatusCodes.Status201Created, new InvitacionPersonalCreadaDto(ToDto(invite, now), code));
    }

    [HttpDelete("{ranchId:guid}/invitaciones/{inviteId:guid}")]
    public async Task<IActionResult> Cancel(Guid ranchId, Guid inviteId, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } actor) return this.UnauthorizedProblem();
        if (!await access.IsAdminAsync(actor, ranchId, ct)) return this.ForbiddenProblem("No administras este rancho.");

        await using var transaction = await access.BeginRanchAdministrationAsync(ranchId, actor, actor, ct);
        if (!await access.IsAdminAsync(actor, ranchId, ct)) return this.ForbiddenProblem("No administras este rancho.");
        var invite = await db.InvitacionesPersonalRancho.SingleOrDefaultAsync(
            row => row.IdRancho == ranchId && row.IdInvitacion == inviteId, ct);
        if (invite is null) return InvitationUnavailable();
        if (invite.AceptadaEn is not null) return this.ConflictProblem("La invitación ya se aceptó. Administra el acceso del personal.");
        if (invite.CanceladaEn is null)
        {
            invite.CanceladaEn = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);
        }
        if (transaction is not null) await transaction.CommitAsync(ct);
        return NoContent();
    }

    [HttpPost("invitaciones/consultar")]
    public async Task<ActionResult<ConsultaInvitacionPersonalDto>> Preview(CodigoInvitacionPersonalRequest request, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } actor) return this.UnauthorizedProblem();
        var invite = await FindByCode(request.Codigo, ct);
        if (invite is null || !await MatchesRecipient(invite, actor, ct) ||
            !IsPending(invite, DateTime.UtcNow) || !await access.IsAdminAsync(invite.IdEmisor, invite.IdRancho, ct))
            return InvitationUnavailable();

        var ranchName = await db.Ranchos.AsNoTracking().Where(row => row.IdRancho == invite.IdRancho)
            .Select(row => row.Nombre).SingleAsync(ct);
        return Ok(new ConsultaInvitacionPersonalDto(invite.IdRancho, ranchName, invite.Rol, AsUtc(invite.ExpiraEn)));
    }

    [HttpPost("invitaciones/aceptar")]
    public async Task<ActionResult<InvitacionPersonalAceptadaDto>> Accept(CodigoInvitacionPersonalRequest request, CancellationToken ct)
    {
        if (RanchAccessService.GetUserId(User) is not { } actor) return this.UnauthorizedProblem();
        var initial = await FindByCode(request.Codigo, ct);
        if (initial is null || !await MatchesRecipient(initial, actor, ct)) return InvitationUnavailable();

        await using var transaction = await access.BeginRanchAdministrationAsync(initial.IdRancho, initial.IdEmisor, actor, ct);
        var invite = await db.InvitacionesPersonalRancho.SingleAsync(row => row.IdInvitacion == initial.IdInvitacion, ct);
        if (!await MatchesRecipient(invite, actor, ct)) return InvitationUnavailable();
        if (invite.IdAceptadaPor == actor)
            return Ok(new InvitacionPersonalAceptadaDto(invite.IdRancho, YaAceptada: true));

        var now = DateTime.UtcNow;
        if (!IsPending(invite, now) || !await access.IsAdminAsync(invite.IdEmisor, invite.IdRancho, ct))
            return InvitationUnavailable();

        var member = await FindMembership(invite.IdRancho, actor, ct);
        if (member?.IdUsuarioRancho != invite.IdMembresiaPrevista || member?.VersionRegistro != invite.VersionMembresiaPrevista ||
            (member is { FechaBaja: null } && string.Equals(member.Estado, "Activo", StringComparison.OrdinalIgnoreCase)))
            return this.ConflictProblem("El acceso al rancho cambió. Solicita una nueva invitación si necesitas restablecerlo.");

        if (member is null)
        {
            member = new UsuarioRancho { IdRancho = invite.IdRancho, IdUsuario = actor, FechaAlta = now };
            db.UsuarioRanchos.Add(member);
        }
        else
        {
            member.VersionRegistro++;
        }

        member.Estado = "Activo";
        member.FechaBaja = null;
        member.Rol = invite.Rol;
        invite.AceptadaEn = now;
        invite.IdAceptadaPor = actor;
        await sessions.LogSecurityEventAsync(actor, null, null, "RANCH_INVITATION_ACCEPTED",
            $"Invitación {invite.IdInvitacion} aceptada para el rancho {invite.IdRancho}.", HttpContext.Connection.RemoteIpAddress?.ToString(), ct);
        if (transaction is not null) await transaction.CommitAsync(ct);
        return Ok(new InvitacionPersonalAceptadaDto(invite.IdRancho, YaAceptada: false));
    }

    private Task<UsuarioRancho?> FindMembership(Guid ranch, Guid user, CancellationToken ct) =>
        db.UsuarioRanchos.SingleOrDefaultAsync(row => row.IdRancho == ranch && row.IdUsuario == user, ct);

    private Task<bool> MatchesRecipient(InvitacionPersonalRancho invite, Guid actor, CancellationToken ct) =>
        invite.IdDestinatario is { } bound && bound != actor
            ? Task.FromResult(false)
            : db.Usuarios.AsNoTracking().AnyAsync(user =>
                user.IdUsuario == actor && user.Estado.ToLower() == "activo" &&
                user.Correo.ToLower() == invite.CorreoDestinatario, ct);

    private async Task<InvitacionPersonalRancho?> FindByCode(string code, CancellationToken ct)
    {
        code = code.Trim();
        if (code.Length != 64 || !code.All(char.IsAsciiHexDigit)) return null;
        var hash = HashCodeValue(code);
        return await db.InvitacionesPersonalRancho.AsNoTracking().SingleOrDefaultAsync(row => row.HashCodigo == hash, ct);
    }

    private static bool IsPending(InvitacionPersonalRancho invite, DateTime now) =>
        invite.CanceladaEn is null && invite.AceptadaEn is null && invite.ExpiraEn > now;

    private ActionResult InvitationUnavailable() => this.NotFoundProblem("La invitación no está disponible para esta cuenta.");

    private static string HashCodeValue(string code) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.ASCII.GetBytes(code.ToLowerInvariant())));

    private static DateTime AsUtc(DateTime value) => DateTime.SpecifyKind(value, DateTimeKind.Utc);

    private static InvitacionPersonalDto ToDto(InvitacionPersonalRancho invite, DateTime now) =>
        new(invite.IdInvitacion, invite.CorreoDestinatario, invite.Rol, AsUtc(invite.ExpiraEn),
            invite.AceptadaEn is not null ? "Aceptada" : invite.CanceladaEn is not null ? "Cancelada" :
            invite.ExpiraEn <= now ? "Vencida" : "Pendiente");
}

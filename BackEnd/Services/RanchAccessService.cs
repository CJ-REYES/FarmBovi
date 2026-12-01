using System.Data;
using System.Security.Claims;
using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;

namespace FarmBovi.Api.Services;

/// <summary>
/// Reglas centralizadas de acceso por rancho. Un usuario solo puede consultar o modificar
/// información de ranchos donde tiene una membresía activa (UsuarioRancho activo, sin FechaBaja,
/// usuario activo y rancho no eliminado). Las acciones administrativas requieren un rol administrador.
/// </summary>
public sealed class RanchAccessService(FarmDbContext db)
{
    /// <summary>Roles (comparados en minúsculas) con permisos de administración sobre un rancho.</summary>
    public static readonly string[] AdminRoles = ["admin", "administrador", "propietario"];

    /// <summary>Roles operativos con permisos de lectura y escritura sobre registros del rancho (sin administración).</summary>
    public static readonly string[] OperationalWriteRoles = ["operador", "veterinario", "vaquero", "encargado"];

    /// <summary>Todos los roles autorizados a ejecutar mutaciones de negocio (administradores + operativos).</summary>
    public static readonly string[] WriteRoles = [.. AdminRoles, .. OperationalWriteRoles];

    /// <summary>Roles estrictamente de solo lectura: pueden consultar información, pero nunca modificarla.</summary>
    public static readonly string[] ReadOnlyRoles = ["consulta", "lectura", "visualizador", "auditor"];

    /// <summary>Catálogo completo de roles válidos aceptados en asignaciones UsuarioRancho.</summary>
    public static readonly string[] AllowedRoles = [.. WriteRoles, .. ReadOnlyRoles];

    private static readonly IReadOnlyDictionary<string, string> CanonicalRoleNames =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["admin"] = "Admin",
            ["administrador"] = "Administrador",
            ["propietario"] = "Propietario",
            ["operador"] = "Operador",
            ["veterinario"] = "Veterinario",
            ["vaquero"] = "Vaquero",
            ["encargado"] = "Encargado",
            ["consulta"] = "Consulta",
            ["lectura"] = "Lectura",
            ["visualizador"] = "Visualizador",
            ["auditor"] = "Auditor"
        };

    public static bool IsValidRole(string? role) =>
        !string.IsNullOrWhiteSpace(role) && CanonicalRoleNames.ContainsKey(role.Trim());

    public static bool IsAdminRole(string? role) =>
        !string.IsNullOrWhiteSpace(role) && AdminRoles.Contains(role.Trim().ToLowerInvariant());

    public static bool IsWriteRole(string? role) =>
        !string.IsNullOrWhiteSpace(role) && WriteRoles.Contains(role.Trim().ToLowerInvariant());

    public static bool IsReadOnlyRole(string? role) =>
        !string.IsNullOrWhiteSpace(role) && ReadOnlyRoles.Contains(role.Trim().ToLowerInvariant());

    public static string NormalizeRole(string role) =>
        CanonicalRoleNames.TryGetValue(role.Trim(), out var canonical) ? canonical : role.Trim();

    public static Guid? GetUserId(ClaimsPrincipal user)
    {
        var text = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
        return Guid.TryParse(text, out var id) && id != Guid.Empty ? id : null;
    }

    /// <summary>Ranchos donde el usuario tiene una membresía activa (acceso mínimo de lectura).</summary>
    public IQueryable<Guid> ActiveRanchIds(Guid userId) =>
        from ur in db.UsuarioRanchos.AsNoTracking()
        join u in db.Usuarios.AsNoTracking() on ur.IdUsuario equals u.IdUsuario
        join r in db.Ranchos.AsNoTracking() on ur.IdRancho equals r.IdRancho
        where ur.IdUsuario == userId && ur.FechaBaja == null && ur.Estado.ToLower() == "activo" &&
              u.Estado.ToLower() == "activo" && r.EliminadoEn == null
        select ur.IdRancho;

    /// <summary>Ranchos donde el usuario tiene permisos activos de escritura (deniega Consulta/Lectura y roles desconocidos por defecto).</summary>
    public IQueryable<Guid> WriteRanchIds(Guid userId) =>
        from ur in db.UsuarioRanchos.AsNoTracking()
        join u in db.Usuarios.AsNoTracking() on ur.IdUsuario equals u.IdUsuario
        join r in db.Ranchos.AsNoTracking() on ur.IdRancho equals r.IdRancho
        where ur.IdUsuario == userId && ur.FechaBaja == null && ur.Estado.ToLower() == "activo" &&
              u.Estado.ToLower() == "activo" && r.EliminadoEn == null &&
              WriteRoles.Contains(ur.Rol.ToLower())
        select ur.IdRancho;

    /// <summary>Ranchos donde el usuario es administrador activo.</summary>
    public IQueryable<Guid> AdminRanchIds(Guid userId) =>
        from ur in db.UsuarioRanchos.AsNoTracking()
        join u in db.Usuarios.AsNoTracking() on ur.IdUsuario equals u.IdUsuario
        join r in db.Ranchos.AsNoTracking() on ur.IdRancho equals r.IdRancho
        where ur.IdUsuario == userId && ur.FechaBaja == null && ur.Estado.ToLower() == "activo" &&
              u.Estado.ToLower() == "activo" && r.EliminadoEn == null &&
              AdminRoles.Contains(ur.Rol.ToLower())
        select ur.IdRancho;

    public Task<bool> CanAccessAsync(Guid userId, Guid ranchId, CancellationToken ct) =>
        ActiveRanchIds(userId).AnyAsync(id => id == ranchId, ct);

    public Task<bool> CanWriteAsync(Guid userId, Guid ranchId, CancellationToken ct) =>
        WriteRanchIds(userId).AnyAsync(id => id == ranchId, ct);

    public Task<bool> IsAdminAsync(Guid userId, Guid ranchId, CancellationToken ct) =>
        AdminRanchIds(userId).AnyAsync(id => id == ranchId, ct);

    public Task<bool> IsActiveAccountAsync(Guid userId, CancellationToken ct) =>
        db.Usuarios.AsNoTracking().AnyAsync(u => u.IdUsuario == userId && u.Estado.ToLower() == "activo", ct);

    public async Task<IDbContextTransaction?> BeginRanchAdministrationAsync(
        Guid ranchId, Guid actorId, Guid memberId, CancellationToken ct)
    {
        if (!db.Database.IsRelational()) return null;

        var transaction = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        try
        {
            // Las mutaciones de membresía y el cierre del rancho bloquean primero las cuentas
            // en el mismo orden y luego el rancho, incluso cuando llegan a distintas instancias.
            foreach (var userId in new[] { actorId, memberId }.Distinct().Order())
            {
                await db.Database.SqlQuery<Guid>(
                    $"SELECT `IdUsuario` AS `Value` FROM `Usuario` WHERE `IdUsuario` = {userId.ToString("D")} FOR UPDATE")
                    .ToListAsync(ct);
            }

            // La fila del rancho serializa la autorización, el conteo y la mutación de todo el conjunto.
            await db.Database.SqlQuery<Guid>(
                $"SELECT `IdRancho` AS `Value` FROM `Rancho` WHERE `IdRancho` = {ranchId.ToString("D")} FOR UPDATE")
                .ToListAsync(ct);

            return transaction;
        }
        catch
        {
            await transaction.DisposeAsync();
            throw;
        }
    }

    // El llamador mantiene el bloqueo del rancho y guarda esta baja junto con el cierre del rancho.
    public async Task StageClosingMemberAsync(Guid ranchId, Guid actorId, DateTime now, CancellationToken ct)
    {
        var membership = await db.UsuarioRanchos.SingleOrDefaultAsync(
            ur => ur.IdRancho == ranchId && ur.IdUsuario == actorId && ur.FechaBaja == null, ct);
        if (membership is null)
            return;

        membership.Estado = "Inactivo";
        membership.FechaBaja = membership.FechaAlta > now ? membership.FechaAlta : now;
        membership.VersionRegistro++;
    }

    /// <summary>
    /// Los traslados de animales o lotes entre ranchos modifican la propiedad multi-tenant del hato,
    /// por lo que exigen privilegios de administrador activo tanto en el rancho de origen como en el destino.
    /// </summary>
    public async Task<bool> CanTransferBetweenRanchesAsync(
        Guid userId,
        Guid originRanchId,
        Guid destinationRanchId,
        CancellationToken ct)
    {
        if (originRanchId == Guid.Empty || destinationRanchId == Guid.Empty || originRanchId == destinationRanchId)
            return false;

        return await IsAdminAsync(userId, originRanchId, ct) &&
               await IsAdminAsync(userId, destinationRanchId, ct);
    }

    /// <summary>
    /// Verifica si <paramref name="actorId"/> (administrador de <paramref name="targetRanchId"/>) está autorizado
    /// a vincular a <paramref name="targetUserId"/> en dicho rancho sin existir un flujo formal de invitaciones:
    /// <list type="bullet">
    /// <item>Impide vincular unilateralmente usuarios que pertenecen a ranchos ajenos (anti-BOLA cross-tenant).</item>
    /// <item>Impide apropiarse de cuentas externas sin rancho (anti-enumeración y anti-takeover).</item>
    /// <item>Exige una cuenta global activa. Permite al propio administrador, a una cuenta con todos sus ranchos
    /// activos dentro del ámbito del actor o a un exmiembro del mismo rancho sin otros ranchos activos.</item>
    /// </list>
    /// </summary>
    public async Task<bool> CanAssignUserToRanchAsync(
        Guid actorId,
        Guid targetUserId,
        Guid targetRanchId,
        CancellationToken ct)
    {
        if (actorId == Guid.Empty || targetUserId == Guid.Empty || targetRanchId == Guid.Empty)
            return false;

        if (!await IsAdminAsync(actorId, targetRanchId, ct))
            return false;

        if (targetUserId == actorId)
            return true;

        return await AssignableAccounts(actorId, targetRanchId).AnyAsync(user => user.IdUsuario == targetUserId, ct);
    }

    public IQueryable<Usuario> EligibleNewMembershipAccounts(Guid actorId, Guid targetRanchId) =>
        AssignableAccounts(actorId, targetRanchId).Where(user =>
            AdminRanchIds(actorId).Contains(targetRanchId) &&
            !db.UsuarioRanchos.Any(member => member.IdUsuario == user.IdUsuario && member.IdRancho == targetRanchId));

    private IQueryable<Usuario> AssignableAccounts(Guid actorId, Guid targetRanchId)
    {
        var adminRanches = AdminRanchIds(actorId);
        var activeMemberships = from member in db.UsuarioRanchos
                                join ranch in db.Ranchos on member.IdRancho equals ranch.IdRancho
                                where member.FechaBaja == null && member.Estado.ToLower() == "activo" && ranch.EliminadoEn == null
                                select member;
        return db.Usuarios.AsNoTracking().Where(user => user.Estado.ToLower() == "activo" &&
            !activeMemberships.Any(member => member.IdUsuario == user.IdUsuario && !adminRanches.Contains(member.IdRancho)) &&
            (activeMemberships.Any(member => member.IdUsuario == user.IdUsuario) ||
             db.UsuarioRanchos.Any(member => member.IdUsuario == user.IdUsuario && member.IdRancho == targetRanchId)));
    }

    /// <summary>Indica si el rancho conserva al menos otro administrador activo distinto de la membresía indicada.</summary>
    public Task<bool> HasAnotherActiveAdminAsync(
        Guid ranchId,
        Guid excludingMembershipId,
        CancellationToken ct) =>
        (from ur in db.UsuarioRanchos.AsNoTracking()
         join u in db.Usuarios.AsNoTracking() on ur.IdUsuario equals u.IdUsuario
         where ur.IdRancho == ranchId &&
               ur.IdUsuarioRancho != excludingMembershipId &&
               ur.FechaBaja == null &&
               ur.Estado.ToLower() == "activo" &&
               u.Estado.ToLower() == "activo" &&
               AdminRoles.Contains(ur.Rol.ToLower())
         select ur.IdUsuarioRancho).AnyAsync(ct);

    /// <summary>Ranchos activos (no dados de baja ni eliminados) a los que pertenece un usuario objetivo.</summary>
    public IQueryable<Guid> MembershipRanchIds(Guid userId) =>
        from ur in db.UsuarioRanchos.AsNoTracking()
        join r in db.Ranchos.AsNoTracking() on ur.IdRancho equals r.IdRancho
        where ur.IdUsuario == userId && ur.FechaBaja == null &&
              ur.Estado.ToLower() == "activo" && r.EliminadoEn == null
        select ur.IdRancho;

    /// <summary>Puede ver a otro usuario si comparte al menos un rancho donde el solicitante es administrador.</summary>
    public async Task<bool> CanViewUserAsync(Guid requesterId, Guid targetId, CancellationToken ct)
    {
        if (requesterId == targetId) return true;
        var adminRanchIds = AdminRanchIds(requesterId);
        return await MembershipRanchIds(targetId).AnyAsync(id => adminRanchIds.Contains(id), ct);
    }

    // ---- Resolución del rancho propietario de cada recurso ----

    public Task<Guid?> RanchOfRanchAsync(Guid id, CancellationToken ct) =>
        db.Ranchos.AsNoTracking().Where(r => r.IdRancho == id).Select(r => (Guid?)r.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfLoteAsync(Guid id, CancellationToken ct) =>
        db.Lotes.AsNoTracking().Where(l => l.IdLote == id).Select(l => (Guid?)l.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfAnimalAsync(Guid id, CancellationToken ct) =>
        db.Animales.AsNoTracking().Where(a => a.IdAnimal == id).Select(a => (Guid?)a.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfEventoSanitarioAsync(Guid id, CancellationToken ct) =>
        (from e in db.EventosSanitarios.AsNoTracking()
         join a in db.Animales.AsNoTracking() on e.IdAnimal equals a.IdAnimal
         where e.IdEventoSanitario == id
         select (Guid?)a.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfTratamientoAsync(Guid id, CancellationToken ct) =>
        (from t in db.Tratamientos.AsNoTracking()
         join e in db.EventosSanitarios.AsNoTracking() on t.IdEventoSanitario equals e.IdEventoSanitario
         join a in db.Animales.AsNoTracking() on e.IdAnimal equals a.IdAnimal
         where t.IdTratamiento == id
         select (Guid?)a.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfRecordatorioAsync(Guid id, CancellationToken ct) =>
        db.Recordatorios.AsNoTracking().Where(r => r.IdRecordatorio == id).Select(r => (Guid?)r.IdRancho).FirstOrDefaultAsync(ct);

    public async Task<Guid?> RanchOfAlimentacionAsync(Guid id, CancellationToken ct)
    {
        var item = await db.Alimentaciones.AsNoTracking().Where(a => a.IdAlimentacion == id)
            .Select(a => new { a.IdAnimal, a.IdLote }).FirstOrDefaultAsync(ct);
        if (item is null) return null;
        if (item.IdAnimal is { } animalId && await RanchOfAnimalAsync(animalId, ct) is { } r1) return r1;
        if (item.IdLote is { } loteId && await RanchOfLoteAsync(loteId, ct) is { } r2) return r2;
        return Guid.Empty; // existe pero sin rancho resoluble: se trata como no autorizado
    }

    public Task<Guid?> RanchOfMovimientoAsync(Guid id, CancellationToken ct) =>
        (from m in db.MovimientosAnimales.AsNoTracking()
         join a in db.Animales.AsNoTracking() on m.IdAnimal equals a.IdAnimal
         where m.IdMovimiento == id
         select (Guid?)a.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfUsuarioRanchoAsync(Guid id, CancellationToken ct) =>
        db.UsuarioRanchos.AsNoTracking().Where(ur => ur.IdUsuarioRancho == id).Select(ur => (Guid?)ur.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfPesajeAsync(Guid id, CancellationToken ct) =>
        (from p in db.Pesajes.AsNoTracking()
         join a in db.Animales.AsNoTracking() on p.IdAnimal equals a.IdAnimal
         where p.IdPesaje == id
         select (Guid?)a.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfEventoReproductivoAsync(Guid id, CancellationToken ct) =>
        (from e in db.EventosReproductivos.AsNoTracking()
         join a in db.Animales.AsNoTracking() on e.IdAnimal equals a.IdAnimal
         where e.IdEventoReproductivo == id
         select (Guid?)a.IdRancho).FirstOrDefaultAsync(ct);

    public Task<Guid?> RanchOfArchivoMultimediaAsync(Guid id, CancellationToken ct) =>
        db.ArchivosMultimedia.AsNoTracking()
            .Where(m => m.IdArchivo == id)
            .Select(m => (Guid?)m.IdRancho)
            .FirstOrDefaultAsync(ct);

    internal Task<Guid?> ResolveResourceRanchAsync(RanchResource resource, Guid id, CancellationToken ct) => resource switch
    {
        RanchResource.Rancho => RanchOfRanchAsync(id, ct),
        RanchResource.Lote => RanchOfLoteAsync(id, ct),
        RanchResource.Potrero => db.Potreros.AsNoTracking().Where(p => p.IdPotrero == id)
            .Select(p => (Guid?)p.IdRancho).FirstOrDefaultAsync(ct),
        RanchResource.Animal => RanchOfAnimalAsync(id, ct),
        RanchResource.EventoSanitario => RanchOfEventoSanitarioAsync(id, ct),
        RanchResource.EventoReproductivo => RanchOfEventoReproductivoAsync(id, ct),
        RanchResource.Tratamiento => RanchOfTratamientoAsync(id, ct),
        RanchResource.Recordatorio => RanchOfRecordatorioAsync(id, ct),
        RanchResource.Alimentacion => RanchOfAlimentacionAsync(id, ct),
        RanchResource.MovimientoAnimal => RanchOfMovimientoAsync(id, ct),
        RanchResource.UsuarioRancho => RanchOfUsuarioRanchoAsync(id, ct),
        RanchResource.Pesaje => RanchOfPesajeAsync(id, ct),
        RanchResource.ArchivoMultimedia => RanchOfArchivoMultimediaAsync(id, ct),
        RanchResource.GenealogiaAnimal => (from g in db.GenealogiasAnimales.AsNoTracking()
            join a in db.Animales.AsNoTracking() on g.IdAnimal equals a.IdAnimal
            where g.IdGenealogia == id
            select (Guid?)a.IdRancho).FirstOrDefaultAsync(ct),
        _ => Task.FromResult<Guid?>(null)
    };

    internal async Task<bool> CanWriteResourceAsync(Guid? userId, RanchResource resource, Guid id, CancellationToken ct) =>
        userId.HasValue && await ResolveResourceRanchAsync(resource, id, ct) is { } ranchId &&
        await CanWriteAsync(userId.Value, ranchId, ct);
}

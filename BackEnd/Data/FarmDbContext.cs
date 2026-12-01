using System.Security.Claims;
using System.Text.Json;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.ChangeTracking;

namespace FarmBovi.Api.Data;

public sealed record PushTraceMetadata(
    Guid IdCambio,
    Guid IdOperacion,
    Guid IdUsuario,
    Guid IdRancho,
    string Entidad,
    Guid IdRegistro,
    string Operacion,
    long Version,
    string? AntesJson,
    string? DespuesJson,
    string? DatosPullJson,
    DateTime OcurrioEn);

public sealed class FarmDbContext(
    DbContextOptions<FarmDbContext> options,
    IHttpContextAccessor? httpContextAccessor = null) : DbContext(options)
{
    private static readonly JsonSerializerOptions TraceJsonOptions = new(JsonSerializerDefaults.Web);

    private PushTraceMetadata? _pendingPushMetadata;
    private bool _preparingServerChanges;

    public DbSet<Animal> Animales => Set<Animal>();
    public DbSet<GenealogiaAnimal> GenealogiasAnimales => Set<GenealogiaAnimal>();
    public DbSet<Lote> Lotes => Set<Lote>();
    public DbSet<Potrero> Potreros => Set<Potrero>();
    public DbSet<Rancho> Ranchos => Set<Rancho>();
    public DbSet<Usuario> Usuarios => Set<Usuario>();
    public DbSet<UsuarioRancho> UsuarioRanchos => Set<UsuarioRancho>();
    public DbSet<InvitacionPersonalRancho> InvitacionesPersonalRancho => Set<InvitacionPersonalRancho>();
    public DbSet<MovimientoAnimal> MovimientosAnimales => Set<MovimientoAnimal>();
    public DbSet<Pesaje> Pesajes => Set<Pesaje>();
    public DbSet<Alimentacion> Alimentaciones => Set<Alimentacion>();
    public DbSet<EventoSanitario> EventosSanitarios => Set<EventoSanitario>();
    public DbSet<EventoReproductivo> EventosReproductivos => Set<EventoReproductivo>();
    public DbSet<Tratamiento> Tratamientos => Set<Tratamiento>();
    public DbSet<Recordatorio> Recordatorios => Set<Recordatorio>();
    public DbSet<ArchivoMultimedia> ArchivosMultimedia => Set<ArchivoMultimedia>();
    public DbSet<RegistroSyncServidor> RegistrosSyncServidor => Set<RegistroSyncServidor>();
    public DbSet<CambioServidor> CambiosServidor => Set<CambioServidor>();
    public DbSet<DispositivoUsuario> DispositivosUsuario => Set<DispositivoUsuario>();
    public DbSet<SesionDispositivo> SesionesDispositivo => Set<SesionDispositivo>();
    public DbSet<TokenRenovacionHistorial> TokensRenovacionHistorial => Set<TokenRenovacionHistorial>();
    public DbSet<EventoSeguridadSesion> EventosSeguridadSesion => Set<EventoSeguridadSesion>();

    public void SetPendingPushMetadata(PushTraceMetadata metadata) =>
        _pendingPushMetadata = metadata;

    public void ClearPendingPushMetadata() =>
        _pendingPushMetadata = null;

    public override int SaveChanges() =>
        SaveChanges(acceptAllChangesOnSuccess: true);

    public override int SaveChanges(bool acceptAllChangesOnSuccess)
    {
        if (_preparingServerChanges)
            return base.SaveChanges(acceptAllChangesOnSuccess);

        _preparingServerChanges = true;
        try
        {
            PrepareChangesSync();
            return base.SaveChanges(acceptAllChangesOnSuccess);
        }
        finally
        {
            _preparingServerChanges = false;
        }
    }

    public override async Task<int> SaveChangesAsync(CancellationToken cancellationToken = default) =>
        await SaveChangesAsync(acceptAllChangesOnSuccess: true, cancellationToken);

    public override async Task<int> SaveChangesAsync(
        bool acceptAllChangesOnSuccess,
        CancellationToken cancellationToken = default)
    {
        if (_preparingServerChanges)
            return await base.SaveChangesAsync(acceptAllChangesOnSuccess, cancellationToken);

        _preparingServerChanges = true;
        try
        {
            await PrepareChangesAsync(cancellationToken);
            return await base.SaveChangesAsync(acceptAllChangesOnSuccess, cancellationToken);
        }
        finally
        {
            _preparingServerChanges = false;
        }
    }

    private void PrepareChangesSync()
    {
        ChangeTracker.DetectChanges();

        var ahora = DateTime.UtcNow;
        StampAuditTimestamps(ahora);

        var apiEntries = GetSynchronizableEntries(TryEnqueuePendingPushMetadata());
        if (apiEntries.Count == 0) return;

        foreach (var entry in apiEntries)
        {
            var idRancho = ResolveEntityRanchoIdSync(entry);
            EnqueueApiChangeRecord(entry, idRancho, ahora);
        }
    }

    private async Task PrepareChangesAsync(CancellationToken ct)
    {
        ChangeTracker.DetectChanges();

        var ahora = DateTime.UtcNow;
        StampAuditTimestamps(ahora);

        var apiEntries = GetSynchronizableEntries(TryEnqueuePendingPushMetadata());
        if (apiEntries.Count == 0) return;

        foreach (var entry in apiEntries)
        {
            var idRancho = await ResolveEntityRanchoIdAsync(entry, ct);
            EnqueueApiChangeRecord(entry, idRancho, ahora);
        }
    }

    private void StampAuditTimestamps(DateTime ahoraUtc)
    {
        foreach (var entry in ChangeTracker.Entries())
        {
            if (entry.State is not (EntityState.Added or EntityState.Modified))
                continue;

            var updatedProp = entry.Metadata.FindProperty("ActualizadoEn");
            if (updatedProp is not null && updatedProp.ClrType == typeof(DateTime))
            {
                entry.Property("ActualizadoEn").CurrentValue = ahoraUtc;
            }

            if (entry.State == EntityState.Added)
            {
                var versionProp = entry.Metadata.FindProperty("VersionRegistro");
                if (versionProp is not null && versionProp.ClrType == typeof(long))
                {
                    var currentVersion = entry.Property("VersionRegistro").CurrentValue is long v ? v : 0L;
                    if (currentVersion < 1)
                        entry.Property("VersionRegistro").CurrentValue = 1L;
                }
            }
        }
    }

    private PushTraceMetadata? TryEnqueuePendingPushMetadata()
    {
        if (_pendingPushMetadata is not { } pushMeta)
            return null;

        _pendingPushMetadata = null;
        CambiosServidor.Add(new CambioServidor
        {
            IdCambio = pushMeta.IdCambio,
            IdRancho = pushMeta.IdRancho,
            Entidad = pushMeta.Entidad,
            IdRegistro = pushMeta.IdRegistro,
            Operacion = pushMeta.Operacion,
            Version = pushMeta.Version,
            OcurrioEn = pushMeta.OcurrioEn,
            IdUsuario = pushMeta.IdUsuario,
            IdOperacion = pushMeta.IdOperacion,
            Origen = "PUSH",
            Antes = pushMeta.AntesJson,
            Despues = pushMeta.DespuesJson,
            Datos = pushMeta.DatosPullJson
        });

        return pushMeta;
    }

    private List<EntityEntry> GetSynchronizableEntries(PushTraceMetadata? push) =>
        ChangeTracker.Entries()
            .Where(e => IsSynchronizableEntity(e.Entity)
                     && e.State is EntityState.Added or EntityState.Modified or EntityState.Deleted
                     && (push is null ||
                         e.Entity is MovimientoAnimal && e.State == EntityState.Added && push.Entidad == nameof(Animal) ||
                         e.Entity is Animal && e.State == EntityState.Modified && push.Entidad == nameof(MovimientoAnimal)))
            .ToList();

    private void EnqueueApiChangeRecord(EntityEntry entry, Guid idRancho, DateTime ahora)
    {
        var cambio = BuildApiChangeRecord(entry, idRancho, ahora);
        if (cambio is null) return;

        var alreadyTracked = ChangeTracker.Entries<CambioServidor>().Any(e =>
            e.Entity.IdRancho == cambio.IdRancho &&
            e.Entity.Entidad == cambio.Entidad &&
            e.Entity.IdRegistro == cambio.IdRegistro &&
            e.Entity.Version == cambio.Version);

        if (!alreadyTracked)
        {
            CambiosServidor.Add(cambio);
        }
    }

    private static bool IsSynchronizableEntity(object entity) =>
        entity is Animal or Lote or Potrero or Rancho or Alimentacion or MovimientoAnimal
            or Pesaje or EventoSanitario or EventoReproductivo or Tratamiento or Recordatorio or GenealogiaAnimal;

    private CambioServidor? BuildApiChangeRecord(EntityEntry entry, Guid idRancho, DateTime ahora)
    {
        if (idRancho == Guid.Empty) return null;

        var primaryKey = entry.Metadata.FindPrimaryKey();
        if (primaryKey is null) return null;

        var keyProp = primaryKey.Properties[0].Name;
        var keyVal = entry.State == EntityState.Deleted
            ? entry.Property(keyProp).OriginalValue
            : entry.Property(keyProp).CurrentValue;

        if (keyVal is not Guid idRegistro || idRegistro == Guid.Empty) return null;

        var userIdText = httpContextAccessor?.HttpContext?.User.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? httpContextAccessor?.HttpContext?.User.FindFirstValue("sub");
        Guid? idUsuario = Guid.TryParse(userIdText, out var parsedUser) && parsedUser != Guid.Empty
            ? parsedUser
            : TryGetGuidProperty(entry, "IdAutor") is var autor && autor != Guid.Empty ? autor : null;

        var version = TryGetLongProperty(entry, "VersionRegistro") ?? 1L;
        var wasSoftDeleted = entry.State == EntityState.Modified
            && entry.Properties.Any(p => p.Metadata.Name == "EliminadoEn")
            && entry.Property("EliminadoEn").OriginalValue is null
            && entry.Property("EliminadoEn").CurrentValue is not null;

        var operacion = entry.State switch
        {
            EntityState.Added => "Crear",
            EntityState.Deleted => "Eliminar",
            _ when wasSoftDeleted => "Eliminar",
            _ => "Actualizar"
        };

        string? antesJson = null;
        if (entry.State is EntityState.Modified or EntityState.Deleted)
        {
            var originalDict = entry.Properties.ToDictionary(
                p => JsonNamingPolicy.CamelCase.ConvertName(p.Metadata.Name),
                p => p.OriginalValue);
            antesJson = JsonSerializer.Serialize(originalDict, TraceJsonOptions);
        }

        var despuesJson = entry.State == EntityState.Deleted
            ? null
            : JsonSerializer.Serialize(entry.Entity, entry.Metadata.ClrType, TraceJsonOptions);

        return new CambioServidor
        {
            IdCambio = Guid.NewGuid(),
            IdRancho = idRancho,
            Entidad = entry.Metadata.ClrType.Name,
            IdRegistro = idRegistro,
            Operacion = operacion,
            Version = version,
            OcurrioEn = ahora,
            IdUsuario = idUsuario,
            IdOperacion = null,
            Origen = "API",
            Antes = antesJson,
            Despues = despuesJson,
            Datos = operacion == "Eliminar" ? null : despuesJson
        };
    }

    private static Guid TryGetGuidProperty(EntityEntry entry, string propName)
    {
        var prop = entry.Metadata.FindProperty(propName);
        if (prop is null) return Guid.Empty;
        var val = entry.State == EntityState.Deleted
            ? entry.Property(propName).OriginalValue
            : entry.Property(propName).CurrentValue;
        return val is Guid g ? g : Guid.Empty;
    }

    private static long? TryGetLongProperty(EntityEntry entry, string propName)
    {
        var prop = entry.Metadata.FindProperty(propName);
        if (prop is null) return null;
        var val = entry.Property(propName).CurrentValue;
        return val is long l ? l : null;
    }

    private Guid ResolveEntityRanchoIdSync(EntityEntry entry)
    {
        if (entry.Entity is Rancho r) return r.IdRancho;

        var directRancho = TryGetGuidProperty(entry, "IdRancho");
        if (directRancho != Guid.Empty) return directRancho;

        var idAnimal = TryGetGuidProperty(entry, "IdAnimal");
        if (idAnimal != Guid.Empty)
        {
            var localAnimal = Animales.Local.FirstOrDefault(a => a.IdAnimal == idAnimal);
            if (localAnimal is not null) return localAnimal.IdRancho;

            var dbRancho = Animales.AsNoTracking()
                .Where(a => a.IdAnimal == idAnimal)
                .Select(a => a.IdRancho)
                .FirstOrDefault();
            if (dbRancho != Guid.Empty) return dbRancho;
        }

        var idLote = TryGetGuidProperty(entry, "IdLote");
        if (idLote != Guid.Empty)
        {
            var localLote = Lotes.Local.FirstOrDefault(l => l.IdLote == idLote);
            if (localLote is not null) return localLote.IdRancho;

            var dbRancho = Lotes.AsNoTracking()
                .Where(l => l.IdLote == idLote)
                .Select(l => l.IdRancho)
                .FirstOrDefault();
            if (dbRancho != Guid.Empty) return dbRancho;
        }

        var idEvento = TryGetGuidProperty(entry, "IdEventoSanitario");
        if (idEvento != Guid.Empty)
        {
            var evAnimalId = EventosSanitarios.Local.FirstOrDefault(e => e.IdEventoSanitario == idEvento)?.IdAnimal
                ?? EventosSanitarios.AsNoTracking()
                    .Where(e => e.IdEventoSanitario == idEvento)
                    .Select(e => e.IdAnimal)
                    .FirstOrDefault();

            if (evAnimalId != Guid.Empty)
            {
                var localAnimal = Animales.Local.FirstOrDefault(a => a.IdAnimal == evAnimalId);
                if (localAnimal is not null) return localAnimal.IdRancho;

                return Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == evAnimalId)
                    .Select(a => a.IdRancho)
                    .FirstOrDefault();
            }
        }

        return Guid.Empty;
    }

    private async Task<Guid> ResolveEntityRanchoIdAsync(EntityEntry entry, CancellationToken ct)
    {
        if (entry.Entity is Rancho r) return r.IdRancho;

        var directRancho = TryGetGuidProperty(entry, "IdRancho");
        if (directRancho != Guid.Empty) return directRancho;

        var idAnimal = TryGetGuidProperty(entry, "IdAnimal");
        if (idAnimal != Guid.Empty)
        {
            var localAnimal = Animales.Local.FirstOrDefault(a => a.IdAnimal == idAnimal);
            if (localAnimal is not null) return localAnimal.IdRancho;

            var dbRancho = await Animales.AsNoTracking()
                .Where(a => a.IdAnimal == idAnimal)
                .Select(a => a.IdRancho)
                .FirstOrDefaultAsync(ct);
            if (dbRancho != Guid.Empty) return dbRancho;
        }

        var idLote = TryGetGuidProperty(entry, "IdLote");
        if (idLote != Guid.Empty)
        {
            var localLote = Lotes.Local.FirstOrDefault(l => l.IdLote == idLote);
            if (localLote is not null) return localLote.IdRancho;

            var dbRancho = await Lotes.AsNoTracking()
                .Where(l => l.IdLote == idLote)
                .Select(l => l.IdRancho)
                .FirstOrDefaultAsync(ct);
            if (dbRancho != Guid.Empty) return dbRancho;
        }

        var idEvento = TryGetGuidProperty(entry, "IdEventoSanitario");
        if (idEvento != Guid.Empty)
        {
            var evAnimalId = EventosSanitarios.Local.FirstOrDefault(e => e.IdEventoSanitario == idEvento)?.IdAnimal
                ?? await EventosSanitarios.AsNoTracking()
                    .Where(e => e.IdEventoSanitario == idEvento)
                    .Select(e => e.IdAnimal)
                    .FirstOrDefaultAsync(ct);

            if (evAnimalId != Guid.Empty)
            {
                var localAnimal = Animales.Local.FirstOrDefault(a => a.IdAnimal == evAnimalId);
                if (localAnimal is not null) return localAnimal.IdRancho;

                return await Animales.AsNoTracking()
                    .Where(a => a.IdAnimal == evAnimalId)
                    .Select(a => a.IdRancho)
                    .FirstOrDefaultAsync(ct);
            }
        }

        return Guid.Empty;
    }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyConfiguration(new InvitacionPersonalRanchoConfiguration());
        modelBuilder.Entity<Usuario>(e =>
        {
            e.ToTable("Usuario", t =>
            {
                t.HasCheckConstraint("CK_Usuario_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdUsuario);
            e.Property(x => x.IdUsuario).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.Nombre).HasMaxLength(120).IsRequired();
            e.Property(x => x.Correo).HasMaxLength(254).IsRequired();
            e.Property(x => x.Contrasena).HasMaxLength(500).IsRequired();
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.FotoPerfilRuta).HasMaxLength(500);
            e.Property(x => x.ConfiguracionJson).HasMaxLength(4000);
            e.Property(x => x.CreadoEn).IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.Correo).IsUnique();
        });

        modelBuilder.Entity<Rancho>(e =>
        {
            e.ToTable("Rancho", t =>
            {
                t.HasCheckConstraint("CK_Rancho_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdRancho);
            e.Property(x => x.IdRancho).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.Nombre).HasMaxLength(120).IsRequired();
            e.Property(x => x.UbicacionGeneral).HasMaxLength(250).IsRequired();
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<UsuarioRancho>(e =>
        {
            e.ToTable("UsuarioRancho", t =>
            {
                t.HasCheckConstraint("CK_UsuarioRancho_Fechas", "`FechaBaja` IS NULL OR `FechaBaja` >= `FechaAlta`");
                t.HasCheckConstraint("CK_UsuarioRancho_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdUsuarioRancho);
            e.Property(x => x.IdUsuarioRancho).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Rol).HasMaxLength(30).IsRequired();
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => new { x.IdUsuario, x.IdRancho }).IsUnique();
            e.HasIndex(x => new { x.IdUsuario, x.Estado, x.FechaBaja });
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Lote>(e =>
        {
            e.ToTable("Lote", t =>
            {
                t.HasCheckConstraint("CK_Lote_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdLote);
            e.Property(x => x.IdLote).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Nombre).HasMaxLength(120).IsRequired();
            e.Property(x => x.Ubicacion).HasMaxLength(250);
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => new { x.IdRancho, x.Nombre }).IsUnique();
            e.HasIndex(x => new { x.IdRancho, x.EliminadoEn });
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Potrero>(e =>
        {
            e.ToTable("Potrero", t =>
            {
                t.HasCheckConstraint("CK_Potrero_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdPotrero);
            e.Property(x => x.IdPotrero).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Nombre).HasMaxLength(120).IsRequired();
            e.Property(x => x.Ubicacion).HasMaxLength(250);
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => new { x.IdRancho, x.Nombre }).IsUnique();
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Animal>(e =>
        {
            e.ToTable("Animal", t =>
            {
                t.HasCheckConstraint("CK_Animal_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdAnimal);
            e.Property(x => x.IdAnimal).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdLote).HasColumnType("char(36)");
            e.Property(x => x.IdPotrero).HasColumnType("char(36)");
            e.Property(x => x.Arete).HasMaxLength(AnimalEarTag.MaxLength).IsRequired();
            e.Property<string>(AnimalEarTag.NormalizedColumn)
                .HasMaxLength(AnimalEarTag.MaxLength)
                .UseCollation(AnimalEarTag.Collation)
                .HasComputedColumnSql("TRIM(`Arete`)", stored: true);
            e.Property(x => x.Raza).HasMaxLength(80).IsRequired();
            e.Property(x => x.Sexo).HasMaxLength(15).IsRequired();
            e.Property(x => x.FechaNacimiento).HasColumnType("date");
            e.Property(x => x.FechaIngreso).HasColumnType("date").IsRequired();
            e.Property(x => x.Procedencia).HasMaxLength(30).IsRequired();
            e.Property(x => x.ProcedenciaDetalleJson).HasColumnType("longtext");
            e.Property(x => x.Estado).HasMaxLength(25).IsRequired();
            e.Property(x => x.FechaSalida).HasColumnType("date");
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(AnimalEarTag.NormalizedColumn).HasDatabaseName(AnimalEarTag.UniqueIndex).IsUnique();
            e.HasIndex(x => new { x.IdRancho, x.EliminadoEn });
            e.HasIndex(x => new { x.IdRancho, x.Estado });
            e.HasIndex(x => x.Procedencia);
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Lote>().WithMany().HasForeignKey(x => x.IdLote).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Potrero>().WithMany()
                .HasForeignKey(x => new { x.IdRancho, x.IdPotrero })
                .HasPrincipalKey(x => new { x.IdRancho, x.IdPotrero })
                .OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Alimentacion>(e =>
        {
            e.ToTable("Alimentacion", t =>
            {
                t.HasCheckConstraint("CK_Alimentacion_Cantidad_Positiva", "`Cantidad` > 0");
                t.HasCheckConstraint("CK_Alimentacion_Target_Exclusivo", "(`IdAnimal` IS NOT NULL AND `IdLote` IS NULL) OR (`IdAnimal` IS NULL AND `IdLote` IS NOT NULL)");
                t.HasCheckConstraint("CK_Alimentacion_Fechas", "`Fin` IS NULL OR `Fin` >= `Inicio`");
                t.HasCheckConstraint("CK_Alimentacion_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdAlimentacion);
            e.Property(x => x.IdAlimentacion).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)");
            e.Property(x => x.IdLote).HasColumnType("char(36)");
            e.Property(x => x.Alimento).HasMaxLength(150).IsRequired();
            e.Property(x => x.Racion).HasMaxLength(150).IsRequired();
            e.Property(x => x.Cantidad).HasPrecision(10, 3).IsRequired();
            e.Property(x => x.Unidad).HasMaxLength(20).IsRequired();
            e.Property(x => x.Frecuencia).HasMaxLength(80).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => x.IdLote);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Lote>().WithMany().HasForeignKey(x => x.IdLote).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<MovimientoAnimal>(e =>
        {
            e.ToTable("MovimientoAnimal", t =>
            {
                t.HasCheckConstraint("CK_MovimientoAnimal_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdMovimiento);
            e.Property(x => x.IdMovimiento).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdLoteOrigen).HasColumnType("char(36)");
            e.Property(x => x.IdLoteDestino).HasColumnType("char(36)");
            e.Property(x => x.IdPotreroOrigen).HasColumnType("char(36)");
            e.Property(x => x.IdPotreroDestino).HasColumnType("char(36)");
            e.Property(x => x.Tipo).HasMaxLength(30).IsRequired();
            e.Property(x => x.OrigenExterno).HasMaxLength(250);
            e.Property(x => x.DestinoExterno).HasMaxLength(250);
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => x.Fecha);
            e.HasIndex(x => new { x.IdAnimal, x.Fecha });
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Lote>().WithMany().HasForeignKey(x => x.IdLoteOrigen).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Lote>().WithMany().HasForeignKey(x => x.IdLoteDestino).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Potrero>().WithMany().HasForeignKey(x => x.IdPotreroOrigen).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Potrero>().WithMany().HasForeignKey(x => x.IdPotreroDestino).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<EventoSanitario>(e =>
        {
            e.ToTable("EventoSanitario", t =>
            {
                t.HasCheckConstraint("CK_EventoSanitario_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdEventoSanitario);
            e.Property(x => x.IdEventoSanitario).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Tipo).HasMaxLength(35).IsRequired();
            e.Property(x => x.ProfesionalDiagnostico).HasMaxLength(180);
            e.Property(x => x.EvidenciaDiagnosticoUri).HasMaxLength(500);
            e.Property(x => x.Responsable).HasMaxLength(180).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => new { x.IdAnimal, x.Fecha });
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Tratamiento>(e =>
        {
            e.ToTable("Tratamiento", t =>
            {
                t.HasCheckConstraint("CK_Tratamiento_Dosis_Positiva", "`Dosis` > 0");
                t.HasCheckConstraint("CK_Tratamiento_Fechas", "`FechaFin` IS NULL OR `FechaFin` >= `FechaInicio`");
                t.HasCheckConstraint("CK_Tratamiento_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdTratamiento);
            e.Property(x => x.IdTratamiento).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdEventoSanitario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Producto).HasMaxLength(150).IsRequired();
            e.Property(x => x.Dosis).HasPrecision(10, 3).IsRequired();
            e.Property(x => x.UnidadDosis).HasMaxLength(20).IsRequired();
            e.Property(x => x.ViaAdministracion).HasMaxLength(60);
            e.Property(x => x.Frecuencia).HasMaxLength(80).IsRequired();
            e.Property(x => x.Responsable).HasMaxLength(180).IsRequired();
            e.Property(x => x.PrescripcionUri).HasMaxLength(500);
            e.Property(x => x.Estado).HasMaxLength(25).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdEventoSanitario);
            e.HasOne<EventoSanitario>().WithMany().HasForeignKey(x => x.IdEventoSanitario).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Recordatorio>(e =>
        {
            e.ToTable("Recordatorio", t =>
            {
                t.HasCheckConstraint("CK_Recordatorio_Target_NoAmbos", "NOT (`IdAnimal` IS NOT NULL AND `IdLote` IS NOT NULL)");
                t.HasCheckConstraint("CK_Recordatorio_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdRecordatorio);
            e.Property(x => x.IdRecordatorio).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)");
            e.Property(x => x.IdLote).HasColumnType("char(36)");
            e.Property(x => x.IdTratamiento).HasColumnType("char(36)");
            e.Property(x => x.IdResponsable).HasColumnType("char(36)");
            e.Property(x => x.Tipo).HasMaxLength(35).IsRequired();
            e.Property(x => x.Descripcion).HasMaxLength(250).IsRequired();
            e.Property(x => x.Estado).HasMaxLength(25).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdRancho);
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => x.IdLote);
            e.HasIndex(x => x.IdTratamiento);
            e.HasIndex(x => x.IdResponsable);
            e.HasIndex(x => x.FechaProgramada);
            e.HasIndex(x => new { x.IdRancho, x.EliminadoEn, x.FechaProgramada });
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Lote>().WithMany().HasForeignKey(x => x.IdLote).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Tratamiento>().WithMany().HasForeignKey(x => x.IdTratamiento).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdResponsable).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<RegistroSyncServidor>(e =>
        {
            e.ToTable("RegistroSyncServidor", t =>
            {
                t.HasCheckConstraint("CK_RegistroSyncServidor_VersionResultante_Positiva", "`VersionResultante` >= 1");
            });
            e.HasKey(x => x.IdOperacion);
            e.Property(x => x.IdOperacion).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdDispositivo).HasMaxLength(120).IsRequired();
            e.Property(x => x.HashSolicitud).HasColumnType("char(64)").HasMaxLength(64).IsRequired();
            e.Property(x => x.Entidad).HasMaxLength(80).IsRequired();
            e.Property(x => x.IdRegistro).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Resultado).HasColumnType("longtext").IsRequired();
            e.Property(x => x.VersionResultante).IsRequired();
            e.Property(x => x.AplicadoEn).HasPrecision(6).IsRequired();
            e.HasIndex(x => new { x.IdRancho, x.Entidad, x.IdRegistro });
            e.HasIndex(x => new { x.IdUsuario, x.AplicadoEn });
            e.HasIndex(x => new { x.IdRancho, x.IdDispositivo, x.AplicadoEn });
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<CambioServidor>(e =>
        {
            e.ToTable("CambioServidor", t =>
            {
                t.HasCheckConstraint("CK_CambioServidor_Version_Positiva", "`Version` >= 1");
            });
            e.HasKey(x => x.IdCambio);
            e.Property(x => x.IdCambio).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Entidad).HasMaxLength(80).IsRequired();
            e.Property(x => x.IdRegistro).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.Operacion).HasMaxLength(20).IsRequired();
            e.Property(x => x.Version).IsRequired();
            e.Property(x => x.OcurrioEn).HasPrecision(6).IsRequired();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)");
            e.Property(x => x.IdOperacion).HasColumnType("char(36)");
            e.Property(x => x.Origen).HasMaxLength(25).IsRequired();
            e.Property(x => x.Antes).HasColumnType("longtext");
            e.Property(x => x.Despues).HasColumnType("longtext");
            e.Property(x => x.Datos).HasColumnType("longtext");
            e.HasIndex(x => new { x.IdRancho, x.OcurrioEn, x.IdCambio });
            e.HasIndex(x => new { x.IdRancho, x.Entidad, x.OcurrioEn, x.IdCambio });
            e.HasIndex(x => new { x.IdRancho, x.Entidad, x.IdRegistro, x.Version }).IsUnique();
            e.HasIndex(x => x.IdOperacion).IsUnique();
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<RegistroSyncServidor>().WithMany().HasForeignKey(x => x.IdOperacion).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<GenealogiaAnimal>(e =>
        {
            e.ToTable("GenealogiaAnimal", t =>
            {
                t.HasCheckConstraint(
                    "CK_GenealogiaAnimal_ProgenitoresValidos",
                    "(`IdPadre` IS NOT NULL OR `IdMadre` IS NOT NULL) AND (`IdPadre` IS NULL OR `IdPadre` <> `IdAnimal`) AND (`IdMadre` IS NULL OR `IdMadre` <> `IdAnimal`) AND (`IdPadre` IS NULL OR `IdMadre` IS NULL OR `IdPadre` <> `IdMadre`)");
                t.HasCheckConstraint("CK_GenealogiaAnimal_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
                t.HasCheckConstraint("CK_GenealogiaAnimal_DocumentoPadre",
                    "`IdPadre` IS NOT NULL OR (`FuentePadre` IS NULL AND `ObservacionesPadre` IS NULL)");
                t.HasCheckConstraint("CK_GenealogiaAnimal_DocumentoMadre",
                    "`IdMadre` IS NOT NULL OR (`FuenteMadre` IS NULL AND `ObservacionesMadre` IS NULL)");
            });
            e.HasKey(x => x.IdGenealogia);
            e.Property(x => x.IdGenealogia).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdPadre).HasColumnType("char(36)");
            e.Property(x => x.IdMadre).HasColumnType("char(36)");
            e.Property(x => x.Observaciones).HasMaxLength(500);
            e.Property(x => x.FuentePadre).HasMaxLength(250);
            e.Property(x => x.ObservacionesPadre).HasMaxLength(500);
            e.Property(x => x.FuenteMadre).HasMaxLength(250);
            e.Property(x => x.ObservacionesMadre).HasMaxLength(500);
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdAnimal).IsUnique();
            e.HasIndex(x => x.IdPadre);
            e.HasIndex(x => x.IdMadre);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdPadre).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdMadre).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<ArchivoMultimedia>(e =>
        {
            e.ToTable("ArchivoMultimedia", t =>
            {
                t.HasCheckConstraint("CK_ArchivoMultimedia_TamanoBytes_NoNegativo", "`TamanoBytes` >= 0");
                t.HasCheckConstraint("CK_ArchivoMultimedia_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdArchivo);
            e.Property(x => x.IdArchivo).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdRancho).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)");
            e.Property(x => x.EntidadRelacionada).HasMaxLength(40).IsRequired();
            e.Property(x => x.IdEntidadRelacionada).HasColumnType("char(36)");
            e.Property(x => x.Tipo).HasMaxLength(30).IsRequired();
            e.Property(x => x.NombreArchivo).HasMaxLength(255).IsRequired();
            e.Property(x => x.MimeType).HasMaxLength(60).IsRequired();
            e.Property(x => x.Extension).HasMaxLength(15).IsRequired();
            e.Property(x => x.ChecksumSha256).HasMaxLength(64);
            e.Property(x => x.ProveedorAlmacenamiento).HasMaxLength(40).IsRequired();
            e.Property(x => x.RutaArchivo).HasMaxLength(500).IsRequired();
            e.Property(x => x.Estado).HasMaxLength(30).IsRequired();
            e.Property(x => x.FechaCaptura).IsRequired();
            e.Property(x => x.OrigenFechaCaptura).HasMaxLength(10);
            e.Property(x => x.VistaCaptura).HasMaxLength(100);
            e.Property(x => x.CondicionesCaptura).HasMaxLength(500);
            e.Property(x => x.FechaCarga).IsRequired();
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdRancho);
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => x.FechaCaptura);
            e.HasIndex(x => x.FechaCarga);
            e.HasIndex(x => x.Estado);
            e.HasIndex(x => new { x.IdRancho, x.IdAnimal, x.Estado });
            e.HasIndex(x => new { x.EntidadRelacionada, x.IdEntidadRelacionada });
            e.HasIndex(x => new { x.IdRancho, x.ChecksumSha256 });
            e.HasIndex(x => x.RutaArchivo).IsUnique();
            e.HasOne<Rancho>().WithMany().HasForeignKey(x => x.IdRancho).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<Pesaje>(e =>
        {
            e.ToTable("Pesaje", t =>
            {
                t.HasCheckConstraint("CK_Pesaje_PesoPorOrigen", """
                    (`OrigenPesaje` = 'manual' AND `PesoRealKg` IS NOT NULL AND `PesoRealKg` > 0
                        AND `PesoEstimadoKg` IS NULL AND `PesoOrigenNoConfirmadoKg` IS NULL)
                    OR (`OrigenPesaje` = 'boviscale_ia' AND `PesoEstimadoKg` IS NOT NULL AND `PesoEstimadoKg` > 0
                        AND `PesoRealKg` IS NULL AND `PesoOrigenNoConfirmadoKg` IS NULL)
                    OR (`OrigenPesaje` = 'historico_sin_verificar' AND `PesoOrigenNoConfirmadoKg` IS NOT NULL
                        AND `PesoOrigenNoConfirmadoKg` > 0 AND `PesoRealKg` IS NULL AND `PesoEstimadoKg` IS NULL)
                    """);
                t.HasCheckConstraint("CK_Pesaje_ConfianzaModelo_Rango", "`ConfianzaModelo` IS NULL OR (`ConfianzaModelo` >= 0 AND `ConfianzaModelo` <= 1)");
                t.HasCheckConstraint("CK_Pesaje_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdPesaje);
            e.Property(x => x.IdPesaje).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.PesoRealKg).HasPrecision(10, 3);
            e.Property(x => x.PesoEstimadoKg).HasPrecision(10, 3);
            e.Property(x => x.PesoOrigenNoConfirmadoKg).HasPrecision(10, 3);
            e.Property(x => x.Fecha).IsRequired();
            e.Property(x => x.FuenteBascula).HasMaxLength(150).IsRequired();
            e.Property(x => x.Responsable).HasMaxLength(180).IsRequired();
            e.Property(x => x.Observaciones).HasMaxLength(500);
            e.Property(x => x.OrigenPesaje).HasMaxLength(30).IsRequired();
            e.Property(x => x.IdSolicitud).HasColumnType("char(36)");
            e.Property(x => x.IdArchivoMultimedia).HasColumnType("char(36)");
            e.Property(x => x.ConfianzaModelo).HasPrecision(5, 4);
            e.Property(x => x.VersionModelo).HasMaxLength(80);
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => x.Fecha);
            e.HasIndex(x => new { x.IdAnimal, x.Fecha });
            e.HasIndex(x => x.IdSolicitud).IsUnique();
            e.HasIndex(x => x.IdArchivoMultimedia);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<ArchivoMultimedia>().WithMany().HasForeignKey(x => x.IdArchivoMultimedia).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<EventoReproductivo>(e =>
        {
            e.ToTable("EventoReproductivo", t =>
            {
                t.HasCheckConstraint("CK_EventoReproductivo_SementalDistinto", "`IdSemental` IS NULL OR `IdSemental` <> `IdAnimal`");
                t.HasCheckConstraint("CK_EventoReproductivo_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdEventoReproductivo);
            e.Property(x => x.IdEventoReproductivo).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdAnimal).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdSemental).HasColumnType("char(36)");
            e.Property(x => x.Tipo).HasMaxLength(60).IsRequired();
            e.Property(x => x.Fecha).IsRequired();
            e.Property(x => x.Resultado).HasMaxLength(120);
            e.Property(x => x.Observaciones).HasMaxLength(1000);
            e.Property(x => x.IdAutor).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.CreadoEn).IsRequired();
            e.Property(x => x.ActualizadoEn).HasPrecision(6).IsRequired();
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.IdAnimal);
            e.HasIndex(x => x.IdSemental);
            e.HasIndex(x => x.Fecha);
            e.HasIndex(x => new { x.IdAnimal, x.Fecha });
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdAnimal).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Animal>().WithMany().HasForeignKey(x => x.IdSemental).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdAutor).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<DispositivoUsuario>(e =>
        {
            e.ToTable("DispositivoUsuario");
            e.HasKey(x => x.IdDispositivoUsuario);
            e.Property(x => x.IdDispositivoUsuario).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdentificadorCliente).HasMaxLength(120).IsRequired();
            e.Property(x => x.NombreDispositivo).HasMaxLength(120).IsRequired();
            e.Property(x => x.Plataforma).HasMaxLength(40).IsRequired();
            e.Property(x => x.VersionApp).HasMaxLength(40);
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.RegistradoEnUtc).HasPrecision(6).IsRequired();
            e.Property(x => x.UltimaActividadUtc).HasPrecision(6).IsRequired();
            e.Property(x => x.RevocadoEnUtc).HasPrecision(6);
            e.Property(x => x.MotivoRevocacion).HasMaxLength(200);
            e.HasIndex(x => new { x.IdUsuario, x.IdentificadorCliente }).IsUnique();
            e.HasIndex(x => new { x.IdUsuario, x.Estado });
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<SesionDispositivo>(e =>
        {
            e.ToTable("SesionDispositivo", t =>
            {
                t.HasCheckConstraint("CK_SesionDispositivo_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
            });
            e.HasKey(x => x.IdSesion);
            e.Property(x => x.IdSesion).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdDispositivoUsuario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.FamiliaTokenId).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.RefreshTokenHash).HasColumnType("char(64)").HasMaxLength(64).IsRequired();
            e.Property(x => x.Estado).HasMaxLength(20).IsRequired();
            e.Property(x => x.CreadaEnUtc).HasPrecision(6).IsRequired();
            e.Property(x => x.UltimaRevalidacionUtc).HasPrecision(6).IsRequired();
            e.Property(x => x.ExpiraEnUtc).HasPrecision(6).IsRequired();
            e.Property(x => x.RevocadaEnUtc).HasPrecision(6);
            e.Property(x => x.MotivoRevocacion).HasMaxLength(200);
            e.Property(x => x.IpOrigen).HasMaxLength(64);
            e.Property(x => x.UserAgent).HasMaxLength(256);
            e.Property(x => x.VersionRegistro).IsConcurrencyToken();
            e.HasIndex(x => x.RefreshTokenHash).IsUnique();
            e.HasIndex(x => new { x.IdUsuario, x.Estado });
            e.HasIndex(x => new { x.IdDispositivoUsuario, x.Estado });
            e.HasIndex(x => x.FamiliaTokenId);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<DispositivoUsuario>().WithMany().HasForeignKey(x => x.IdDispositivoUsuario).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<TokenRenovacionHistorial>(e =>
        {
            e.ToTable("TokenRenovacionHistorial");
            e.HasKey(x => x.IdHistorial);
            e.Property(x => x.IdHistorial).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdSesion).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.FamiliaTokenId).HasColumnType("char(36)").IsRequired();
            e.Property(x => x.TokenHash).HasColumnType("char(64)").HasMaxLength(64).IsRequired();
            e.Property(x => x.ConsumidoEnUtc).HasPrecision(6).IsRequired();
            e.Property(x => x.ExpiraEnUtc).HasPrecision(6).IsRequired();
            e.HasIndex(x => x.TokenHash).IsUnique();
            e.HasIndex(x => x.FamiliaTokenId);
            e.HasIndex(x => x.IdSesion);
            e.HasOne<SesionDispositivo>().WithMany().HasForeignKey(x => x.IdSesion).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<EventoSeguridadSesion>(e =>
        {
            e.ToTable("EventoSeguridadSesion");
            e.HasKey(x => x.IdEvento);
            e.Property(x => x.IdEvento).HasColumnType("char(36)").ValueGeneratedNever();
            e.Property(x => x.IdUsuario).HasColumnType("char(36)");
            e.Property(x => x.IdSesion).HasColumnType("char(36)");
            e.Property(x => x.IdDispositivoUsuario).HasColumnType("char(36)");
            e.Property(x => x.TipoEvento).HasMaxLength(64).IsRequired();
            e.Property(x => x.Detalle).HasMaxLength(500).IsRequired();
            e.Property(x => x.IpOrigen).HasMaxLength(64);
            e.Property(x => x.OcurrioEnUtc).HasPrecision(6).IsRequired();
            e.HasIndex(x => new { x.IdUsuario, x.OcurrioEnUtc });
            e.HasIndex(x => new { x.TipoEvento, x.OcurrioEnUtc });
            e.HasIndex(x => x.IdSesion);
            e.HasIndex(x => x.IdDispositivoUsuario);
            e.HasOne<Usuario>().WithMany().HasForeignKey(x => x.IdUsuario).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<SesionDispositivo>().WithMany().HasForeignKey(x => x.IdSesion).OnDelete(DeleteBehavior.Restrict);
            e.HasOne<DispositivoUsuario>().WithMany().HasForeignKey(x => x.IdDispositivoUsuario).OnDelete(DeleteBehavior.Restrict);
        });
    }
}

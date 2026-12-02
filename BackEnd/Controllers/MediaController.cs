using FarmBovi.Api.Data;
using FarmBovi.Api.DTOs;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using FarmBovi.Api.Services.Storage;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using MySql.Data.MySqlClient;

namespace FarmBovi.Api.Controllers;

[ApiController]
[Route("api/media")]
public sealed class MediaController(
    FarmDbContext db,
    IMediaStorageProvider mediaStorage,
    MediaFileValidationService fileValidator,
    ProfilePhotoStorageService profileStorage,
    RanchAccessService access) : ControllerBase
{
    private const long MultipartRequestCeilingBytes = 12 * 1024 * 1024; // 10 MB de archivo + margen multipart

    private static readonly HashSet<string> AllowedTipos = new(StringComparer.OrdinalIgnoreCase)
    {
        "FotoPerfil",
        "BoviScaleVision",
        "Documento"
    };

    /// <summary>
    /// Lista metadatos de archivos multimedia pertenecientes a los ranchos activos del usuario autenticado.
    /// </summary>
    [HttpGet("archivos")]
    [EnableRateLimiting(ApiRateLimits.Media)]
    [Authorize]
    [ProducesResponseType(typeof(List<ArchivoMultimediaDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    public async Task<ActionResult<List<ArchivoMultimediaDto>>> ListArchivos(
        [FromQuery] Guid? idRancho = null,
        [FromQuery] Guid? idAnimal = null,
        [FromQuery] string? tipo = null,
        [FromQuery] string? estado = null,
        [FromQuery] bool incluirEliminados = false,
        CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        if (idRancho is { } requestedRanchId)
        {
            if (requestedRanchId == Guid.Empty)
                return this.ValidationError("El identificador del rancho (idRancho) no es válido.", nameof(idRancho));

            if (!await access.CanAccessAsync(userId.Value, requestedRanchId, ct))
                return this.ForbiddenProblem("No tienes permisos sobre el rancho solicitado.");
        }

        if (idAnimal is { } requestedAnimalId)
        {
            if (requestedAnimalId == Guid.Empty)
                return this.ValidationError("El identificador del animal (idAnimal) no es válido.", nameof(idAnimal));

            var animalRanch = await access.RanchOfAnimalAsync(requestedAnimalId, ct);
            if (animalRanch is not { } ownerRanch || !await access.CanAccessAsync(userId.Value, ownerRanch, ct))
                return this.ForbiddenProblem("El recurso relacionado no está disponible.");

            if (idRancho.HasValue && idRancho.Value != ownerRanch)
                return this.ValidationError("El animal indicado no pertenece al rancho solicitado.", nameof(idAnimal));
        }

        string? normalizedTipo = null;
        if (!string.IsNullOrWhiteSpace(tipo))
        {
            if (!AllowedTipos.Contains(tipo.Trim()))
                return this.ValidationError("Tipo multimedia no válido. Valores permitidos: FotoPerfil, BoviScaleVision, Documento.", nameof(tipo));
            normalizedTipo = NormalizeTipo(tipo);
        }

        string? normalizedEstado = null;
        if (!string.IsNullOrWhiteSpace(estado))
        {
            normalizedEstado = EstadosArchivoMultimedia.Normalize(estado);
            if (normalizedEstado is null)
                return this.ValidationError("Estado de archivo no válido. Valores permitidos: Pendiente, Disponible, Eliminado, Error.", nameof(estado));
        }

        var query = VisibleMedia(userId.Value).AsNoTracking();

        if (!incluirEliminados)
            query = query.Where(m => m.EliminadoEn == null && m.Estado != EstadosArchivoMultimedia.Eliminado);

        if (idRancho is { } filterRanch && filterRanch != Guid.Empty)
            query = query.Where(m => m.IdRancho == filterRanch);

        if (idAnimal is { } filterAnimal && filterAnimal != Guid.Empty)
            query = query.Where(m => m.IdAnimal == filterAnimal);

        if (normalizedTipo is not null)
            query = query.Where(m => m.Tipo == normalizedTipo);

        if (normalizedEstado is not null)
            query = query.Where(m => m.Estado == normalizedEstado);

        var rows = await query
            .OrderByDescending(m => m.FechaCaptura)
            .ThenByDescending(m => m.FechaCarga)
            .ToListAsync(ct);

        return Ok(rows.Select(ToDto).ToList());
    }

    /// <summary>
    /// Consulta los metadatos de un archivo multimedia específico verificando pertenencia al rancho.
    /// </summary>
    [HttpGet("archivos/{id:guid}")]
    [EnableRateLimiting(ApiRateLimits.Media)]
    [Authorize]
    [ProducesResponseType(typeof(ArchivoMultimediaDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<ArchivoMultimediaDto>> GetArchivo(Guid id, CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        var item = await VisibleMedia(userId.Value).AsNoTracking()
            .FirstOrDefaultAsync(m => m.IdArchivo == id, ct);
        if (item is null)
            return this.ResourceUnavailable();

        return Ok(ToDto(item));
    }

    [HttpPut("archivos/{id:guid}/seleccion-perfil")]
    [EnableRateLimiting(ApiRateLimits.Media)]
    [Authorize]
    public async Task<ActionResult<ArchivoMultimediaDto>> SelectProfilePhoto(
        Guid id, [FromBody] SeleccionarFotoPerfilDto selection, CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        var item = await VisibleMedia(userId.Value).AsTracking()
            .FirstOrDefaultAsync(m => m.IdArchivo == id && m.EliminadoEn == null, ct);
        if (item is null)
            return this.ResourceUnavailable();
        if (!await access.CanWriteAsync(userId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Tu rol en el rancho no tiene permisos para seleccionar la foto de perfil.");
        if (item.Tipo != "FotoPerfil" || item.IdAnimal is null || item.EntidadRelacionada != "cattle" ||
            item.Estado != EstadosArchivoMultimedia.Disponible)
            return this.ValidationError("Selecciona una foto de perfil disponible del bovino.", nameof(id));

        var selectedAt = selection.FechaSeleccionPerfil.UtcDateTime;
        if (selectedAt.Year < 2000)
            return this.ValidationError("La fecha de selección no es válida.", nameof(selection.FechaSeleccionPerfil));

        if (item.FechaSeleccionPerfil is null || item.FechaSeleccionPerfil < selectedAt)
        {
            item.FechaSeleccionPerfil = selectedAt;
            item.VersionRegistro++;
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateConcurrencyException)
            {
                return this.ConflictProblem("La fotografía cambió durante la selección. Reintenta la misma operación.");
            }
        }

        return Ok(ToDto(item));
    }

    /// <summary>
    /// Descarga/transmite de forma autorizada el contenido binario de una fotografía privada de animal/rancho.
    /// Exige JWT válido (header Bearer o cookie HttpOnly) y membresía activa en el rancho propietario.
    /// </summary>
    [HttpGet("archivos/{id:guid}/contenido")]
    [EnableRateLimiting(ApiRateLimits.Media)]
    [Authorize]
    [ProducesResponseType(StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> GetArchivoContenido(Guid id, CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        var item = await VisibleMedia(userId.Value).AsNoTracking()
            .FirstOrDefaultAsync(m => m.IdArchivo == id, ct);
        if (item is null)
            return this.ResourceUnavailable();

        if (item.EliminadoEn is not null ||
            !string.Equals(item.Estado, EstadosArchivoMultimedia.Disponible, StringComparison.OrdinalIgnoreCase))
        {
            return this.NotFoundProblem("El archivo multimedia ya no está disponible.");
        }

        var media = await mediaStorage.OpenReadAsync(item.RutaArchivo, item.MimeType, ct);
        if (media is null)
            return this.NotFoundProblem("El objeto binario del archivo no fue encontrado en el almacenamiento.");

        Response.Headers.CacheControl = "private, no-store";
        Response.Headers["X-Content-Type-Options"] = "nosniff";
        Response.Headers.ContentDisposition = $"inline; filename=\"{SanitizeHeaderFileName(item.NombreArchivo, item.Extension)}\"";

        return File(media.Content, media.ContentType, enableRangeProcessing: true);
    }

    /// <summary>
    /// Carga y almacena una fotografía asociada a un animal y rancho de forma segura.
    /// Persiste el binario únicamente a través de <see cref="IMediaStorageProvider"/> (fuera de BD y fuera de rutas públicas)
    /// y registra los metadatos en <c>ArchivoMultimedia</c>.
    /// </summary>
    [HttpPost("archivos")]
    [EnableRateLimiting(ApiRateLimits.Media)]
    [Authorize]
    [Consumes("multipart/form-data")]
    [RequestSizeLimit(MultipartRequestCeilingBytes)]
    [ProducesResponseType(typeof(ArchivoMultimediaDto), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(ArchivoMultimediaDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ValidationProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status413PayloadTooLarge)]
    public async Task<ActionResult<ArchivoMultimediaDto>> UploadArchivo(
        [FromForm] UploadArchivoMultimediaForm form,
        CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        if (form.IdArchivo is { } rawMediaId && rawMediaId == Guid.Empty)
            return this.ValidationError("El identificador del archivo (idArchivo) no es válido.", nameof(form.IdArchivo));
        if (form.ConfirmarBaja && (!form.IdArchivo.HasValue || form.Archivo is not null))
            return this.ValidationError("La confirmación de baja requiere el identificador original y no admite un binario.", nameof(form.IdArchivo));
        if (form.IdRancho is { } rawRanchoId && rawRanchoId == Guid.Empty)
            return this.ValidationError("El identificador del rancho (idRancho) no es válido.", nameof(form.IdRancho));
        if (form.IdAnimal is { } rawAnimalId && rawAnimalId == Guid.Empty)
            return this.ValidationError("El identificador del animal (idAnimal) no es válido.", nameof(form.IdAnimal));

        var mediaId = form.IdArchivo ?? Guid.NewGuid();

        // Validación estricta de pertenencia de Animal y Rancho
        Guid resolvedRanchId = form.IdRancho ?? Guid.Empty;
        Guid? resolvedAnimalId = form.IdAnimal;

        if (resolvedAnimalId.HasValue)
        {
            var animal = await db.Animales.AsNoTracking()
                .FirstOrDefaultAsync(a => a.IdAnimal == resolvedAnimalId.Value && a.EliminadoEn == null, ct);
            if (animal is null || !await access.CanWriteAsync(userId.Value, animal.IdRancho, ct))
                return this.ForbiddenProblem("El recurso relacionado no está disponible.");

            if (form.IdRancho.HasValue && form.IdRancho.Value != animal.IdRancho)
            {
                if (!await access.CanWriteAsync(userId.Value, form.IdRancho.Value, ct))
                    return this.ForbiddenProblem("Tu rol en el rancho especificado no tiene permisos de escritura.");

                return this.ValidationError(
                    "El bovino especificado no pertenece al rancho indicado.",
                    nameof(form.IdAnimal));
            }

            resolvedRanchId = animal.IdRancho;
        }
        else
        {
            if (resolvedRanchId == Guid.Empty)
                return this.ValidationError("Debes indicar el animal o rancho al que pertenece la fotografía.", nameof(form.IdAnimal));

            if (!await access.CanWriteAsync(userId.Value, resolvedRanchId, ct))
                return this.ForbiddenProblem("Tu rol en el rancho no tiene permisos para subir fotografías.");
        }

        var entityType = form.EntidadRelacionada?.Trim().ToLowerInvariant() switch
        {
            null or "" or "cattle" => "cattle",
            "weighings" => "weighings",
            "healthrecords" => "healthRecords",
            _ => null
        };
        if (entityType is null)
            return this.ValidationError("El tipo de recurso relacionado no es válido.", nameof(form.EntidadRelacionada));

        var relatedId = form.IdEntidadRelacionada ?? (entityType == "cattle" ? resolvedAnimalId : null);
        if (entityType == "cattle")
        {
            if (relatedId != resolvedAnimalId)
                return this.ValidationError("El recurso relacionado no corresponde al animal indicado.", nameof(form.IdEntidadRelacionada));
        }
        else
        {
            var relatedAnimals = entityType == "weighings"
                ? db.Pesajes.Where(p => p.IdPesaje == relatedId && p.EliminadoEn == null).Select(p => p.IdAnimal)
                : db.EventosSanitarios.Where(e => e.IdEventoSanitario == relatedId && e.EliminadoEn == null).Select(e => e.IdAnimal);
            var relatedAnimal = await db.Animales.AsNoTracking()
                .Where(a => a.IdRancho == resolvedRanchId && a.EliminadoEn == null && relatedAnimals.Contains(a.IdAnimal))
                .Select(a => (Guid?)a.IdAnimal).FirstOrDefaultAsync(ct);
            if (!relatedAnimal.HasValue || (resolvedAnimalId.HasValue && resolvedAnimalId != relatedAnimal))
                return this.ValidationError("El recurso relacionado no está disponible para este animal.", nameof(form.IdEntidadRelacionada));
            resolvedAnimalId = relatedAnimal;
        }

        string tipoNormalizado;
        if (string.IsNullOrWhiteSpace(form.Tipo))
        {
            tipoNormalizado = "FotoPerfil";
        }
        else if (AllowedTipos.Contains(form.Tipo.Trim()))
        {
            tipoNormalizado = NormalizeTipo(form.Tipo);
        }
        else
        {
            return this.ValidationError(
                "Tipo multimedia no válido. Valores permitidos: FotoPerfil, BoviScaleVision, Documento.",
                nameof(form.Tipo));
        }

        if (form.ConfirmarBaja)
            return await ConfirmPendingDeletionAsync(form, userId.Value, mediaId, resolvedRanchId,
                resolvedAnimalId, entityType, relatedId, tipoNormalizado, ct);

        if (form.FechaSeleccionPerfil is { } selected &&
            (selected.Year < 2000 || tipoNormalizado != "FotoPerfil" || resolvedAnimalId is null || entityType != "cattle"))
            return this.ValidationError("La selección requiere una fecha válida y una foto de perfil del bovino.", nameof(form.FechaSeleccionPerfil));

        form.OrigenFechaCaptura = OptionalText(form.OrigenFechaCaptura)?.ToLowerInvariant();
        form.VistaCaptura = OptionalText(form.VistaCaptura);
        form.CondicionesCaptura = OptionalText(form.CondicionesCaptura);
        if (form.OrigenFechaCaptura is not (null or "captura" or "registro") ||
            (form.OrigenFechaCaptura == "captura" && (form.FechaCaptura is null || form.FechaCaptura.Value == default)))
            return this.ValidationError("Indica una fecha válida si el origen corresponde a una captura.", nameof(form.OrigenFechaCaptura));

        var existing = await VisibleMedia(userId.Value).AsNoTracking()
            .FirstOrDefaultAsync(m => m.IdArchivo == mediaId && m.IdRancho == resolvedRanchId, ct);
        if (existing is not null)
            return MatchesUpload(existing, resolvedAnimalId, entityType, relatedId, tipoNormalizado, form.ChecksumSha256, form)
                ? Ok(ToDto(existing))
                : this.IdentifierUnavailable();

        if (form.IdArchivo.HasValue &&
            await db.ArchivosMultimedia.AsNoTracking().AnyAsync(m => m.IdArchivo == mediaId, ct))
            return this.IdentifierUnavailable();

        // Validación de seguridad de archivo (tamaño, MIME real, extensión, ejecutables, path traversal)
        var validation = await fileValidator.ValidateAsync(form.Archivo, form.NombreArchivo, ct);
        if (!validation.IsValid)
        {
            if (validation.IsTooLarge)
            {
                return Problem(
                    statusCode: StatusCodes.Status413PayloadTooLarge,
                    title: "Archivo demasiado grande.",
                    detail: validation.Error);
            }

            return this.ValidationError(validation.Error ?? "El archivo fotográfico no es válido.", nameof(form.Archivo));
        }

        // Almacenamiento físico desacoplado mediante IMediaStorageProvider
        var category = LocalFileMediaStorageProvider.ResolveCategory(tipoNormalizado);
        MediaStoreResult stored;
        await using (var uploadStream = form.Archivo!.OpenReadStream())
        {
            stored = await mediaStorage.SaveAsync(
                new MediaStoreRequest(
                    IdArchivo: mediaId,
                    IdRancho: resolvedRanchId,
                    IdAnimal: resolvedAnimalId,
                    Categoria: category,
                    CanonicalExtension: validation.CanonicalExtension!,
                    RealMimeType: validation.RealMimeType!,
                    MaxAllowedBytes: fileValidator.MaxFileSizeBytes,
                    ContentStream: uploadStream),
                ct);
        }

        if (!stored.Ok || string.IsNullOrWhiteSpace(stored.StorageLocation))
        {
            if (stored.IsTooLarge)
            {
                return Problem(
                    statusCode: StatusCodes.Status413PayloadTooLarge,
                    title: "Archivo demasiado grande.",
                    detail: stored.Error);
            }

            return this.ValidationError(stored.Error ?? "No se pudo almacenar la fotografía.", nameof(form.Archivo));
        }

        // Verificar integridad SHA-256 si el cliente envió un checksum declarado
        if (!string.IsNullOrWhiteSpace(form.ChecksumSha256))
        {
            var clientSha = form.ChecksumSha256.Trim().ToLowerInvariant();
            if (!string.Equals(clientSha, stored.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                await mediaStorage.DeleteAsync(stored.StorageLocation, CancellationToken.None);
                return this.ValidationError(
                    "El checksum SHA-256 proporcionado no coincide con el contenido real del archivo.",
                    nameof(form.ChecksumSha256));
            }
        }

        var now = DateTime.UtcNow;
        var fechaCapturaUtc = form.FechaCaptura is { } fc && fc != default
            ? ApiProblemResults.EnsureUtc(fc)
            : now;

        var entity = new ArchivoMultimedia
        {
            IdArchivo = mediaId,
            IdRancho = resolvedRanchId,
            IdAnimal = resolvedAnimalId,
            EntidadRelacionada = entityType,
            IdEntidadRelacionada = relatedId,
            Tipo = tipoNormalizado,
            NombreArchivo = validation.SanitizedDisplayFileName!,
            MimeType = validation.RealMimeType!,
            Extension = validation.CanonicalExtension!,
            TamanoBytes = stored.BytesWritten,
            ChecksumSha256 = stored.Sha256,
            ProveedorAlmacenamiento = stored.ProviderName,
            RutaArchivo = stored.StorageLocation,
            Estado = EstadosArchivoMultimedia.Disponible,
            FechaCaptura = fechaCapturaUtc,
            FechaSeleccionPerfil = form.FechaSeleccionPerfil?.UtcDateTime,
            OrigenFechaCaptura = form.OrigenFechaCaptura,
            VistaCaptura = form.VistaCaptura,
            CondicionesCaptura = form.CondicionesCaptura,
            FechaCarga = now,
            IdAutor = userId.Value,
            CreadoEn = now,
            VersionRegistro = 1,
            EliminadoEn = null
        };

        db.ArchivosMultimedia.Add(entity);
        try
        {
            // Una vez persistido el binario, terminar el alta o compensarla aunque se cierre el cliente.
            await db.SaveChangesAsync(CancellationToken.None);
        }
        catch (DbUpdateException)
        {
            // Compensación: evitar archivos huérfanos en el almacenamiento físico
            await mediaStorage.DeleteAsync(stored.StorageLocation, CancellationToken.None);

            var concurrent = await VisibleMedia(userId.Value).AsNoTracking()
                .FirstOrDefaultAsync(m => m.IdArchivo == mediaId && m.IdRancho == resolvedRanchId, ct);
            return concurrent is not null &&
                   MatchesUpload(concurrent, resolvedAnimalId, entityType, relatedId, tipoNormalizado, stored.Sha256, form)
                ? Ok(ToDto(concurrent))
                : this.IdentifierUnavailable();
        }

        return CreatedAtAction(nameof(GetArchivo), new { id = entity.IdArchivo }, ToDto(entity));
    }

    private async Task<ActionResult<ArchivoMultimediaDto>> ConfirmPendingDeletionAsync(
        UploadArchivoMultimediaForm form, Guid userId, Guid mediaId, Guid ranchId,
        Guid? animalId, string entityType, Guid? relatedId, string type, CancellationToken ct)
    {
        var checksum = form.ChecksumSha256?.Trim().ToLowerInvariant();
        if (!string.IsNullOrEmpty(checksum) && (checksum.Length != 64 || !checksum.All(Uri.IsHexDigit)))
            return this.ValidationError("El checksum debe ser un SHA-256 hexadecimal.", nameof(form.ChecksumSha256));

        var visible = VisibleMedia(userId).AsTracking().Where(m => m.IdArchivo == mediaId && m.IdRancho == ranchId);
        var existing = await visible.FirstOrDefaultAsync(ct);
        if (existing is null)
        {
            var now = DateTime.UtcNow;
            var tombstone = new ArchivoMultimedia
            {
                IdArchivo = mediaId, IdRancho = ranchId, IdAnimal = animalId,
                EntidadRelacionada = entityType, IdEntidadRelacionada = relatedId, Tipo = type,
                IdAutor = userId, Estado = EstadosArchivoMultimedia.Eliminado, EliminadoEn = now,
                CreadoEn = now, FechaCaptura = now, FechaCarga = now, ChecksumSha256 = checksum
            };
            db.ArchivosMultimedia.Add(tombstone);
            try
            {
                await db.SaveChangesAsync(ct);
                return Ok(ToDto(tombstone));
            }
            catch (DbUpdateException ex) when (ex.InnerException is MySqlException { Number: 1062 })
            {
                db.Entry(tombstone).State = EntityState.Detached;
                existing = await visible.FirstOrDefaultAsync(ct);
                if (existing is null) return this.IdentifierUnavailable();
            }
        }

        if (!MatchesUploadTarget(existing, animalId, entityType, relatedId, type, checksum))
            return this.IdentifierUnavailable();

        await MarkMediaDeletedAsync(existing, ct);
        return Ok(ToDto(existing));
    }

    /// <summary>
    /// Eliminación autorizada: marca el registro en estado Eliminado (soft-delete con auditoría)
    /// y elimina el objeto binario del proveedor físico de almacenamiento.
    /// </summary>
    [HttpDelete("archivos/{id:guid}")]
    [EnableRateLimiting(ApiRateLimits.Media)]
    [Authorize]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> DeleteArchivo(Guid id, CancellationToken ct = default)
    {
        var userId = RanchAccessService.GetUserId(User);
        if (userId is null) return this.UnauthorizedProblem();

        var item = await VisibleMedia(userId.Value).AsTracking().FirstOrDefaultAsync(m => m.IdArchivo == id, ct);
        if (item is null)
            return this.ResourceUnavailable();

        if (!await access.CanWriteAsync(userId.Value, item.IdRancho, ct))
            return this.ForbiddenProblem("Tu rol en el rancho no tiene permisos para eliminar archivos.");

        await MarkMediaDeletedAsync(item, ct);
        return NoContent();
    }

    private async Task MarkMediaDeletedAsync(ArchivoMultimedia item, CancellationToken ct)
    {
        if (item.EliminadoEn is null ||
            !string.Equals(item.Estado, EstadosArchivoMultimedia.Eliminado, StringComparison.OrdinalIgnoreCase))
        {
            item.EliminadoEn ??= DateTime.UtcNow;
            item.Estado = EstadosArchivoMultimedia.Eliminado;
            item.VersionRegistro++;
            await db.SaveChangesAsync(ct);
        }

        if (!string.IsNullOrEmpty(item.RutaArchivo))
        {
            await mediaStorage.DeleteAsync(item.RutaArchivo, CancellationToken.None);
            if (await mediaStorage.ExistsAsync(item.RutaArchivo, CancellationToken.None))
                throw new IOException("No se pudo retirar el archivo multimedia del almacenamiento privado.");
        }
    }

    /// <summary>
    /// Sirve ÚNICAMENTE avatares públicos de perfil de usuario (<c>public/imagenes/perfil-usuario/...</c>
    /// y legado <c>uploads/usuarios/...</c>). Las fotografías privadas de animales y ranchos jamás se exponen aquí;
    /// deben consultarse mediante <c>GET /api/media/archivos/{id}/contenido</c> con autorización.
    /// </summary>
    [HttpGet("{**ruta}")]
    [AllowAnonymous]
    [ProducesResponseType(StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public IActionResult GetMediaFile(string ruta)
    {
        var resolved = profileStorage.ResolvePublicUserProfileFile(ruta);
        if (resolved is null)
            return this.NotFoundProblem("Archivo de imagen no encontrado.");

        Response.Headers.CacheControl = "public, max-age=86400";
        Response.Headers["X-Content-Type-Options"] = "nosniff";
        return PhysicalFile(resolved.Value.FullPath, resolved.Value.ContentType);
    }

    private IQueryable<ArchivoMultimedia> VisibleMedia(Guid userId)
    {
        var ranches = access.ActiveRanchIds(userId);
        return db.ArchivosMultimedia.Where(m => ranches.Contains(m.IdRancho) &&
            (!m.IdAnimal.HasValue || db.Animales.Any(a => a.IdAnimal == m.IdAnimal && a.IdRancho == m.IdRancho)) &&
            (!m.IdEntidadRelacionada.HasValue ||
             (m.EntidadRelacionada == "cattle" && m.IdEntidadRelacionada == m.IdAnimal) ||
             (m.EntidadRelacionada == "weighings" && db.Pesajes.Any(p =>
                 p.IdPesaje == m.IdEntidadRelacionada && p.IdAnimal == m.IdAnimal)) ||
             (m.EntidadRelacionada == "healthRecords" && db.EventosSanitarios.Any(e =>
                 e.IdEventoSanitario == m.IdEntidadRelacionada && e.IdAnimal == m.IdAnimal))));
    }

    private static bool MatchesUpload(
        ArchivoMultimedia existing, Guid? animalId, string entityType, Guid? relatedId, string type, string? checksum,
        UploadArchivoMultimediaForm form) =>
        existing.EliminadoEn is null && existing.Estado == EstadosArchivoMultimedia.Disponible &&
        MatchesUploadTarget(existing, animalId, entityType, relatedId, type, checksum) &&
        (form.OrigenFechaCaptura is null || existing.OrigenFechaCaptura == form.OrigenFechaCaptura) &&
        (form.VistaCaptura is null || existing.VistaCaptura == form.VistaCaptura) &&
        (form.CondicionesCaptura is null || existing.CondicionesCaptura == form.CondicionesCaptura);

    private static string? OptionalText(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private static bool MatchesUploadTarget(
        ArchivoMultimedia existing, Guid? animalId, string entityType, Guid? relatedId, string type, string? checksum) =>
        existing.IdAnimal == animalId && existing.IdEntidadRelacionada == relatedId &&
        ApiProblemResults.SameText(existing.EntidadRelacionada, entityType) &&
        ApiProblemResults.SameText(existing.Tipo, type) &&
        (string.IsNullOrWhiteSpace(checksum) || ApiProblemResults.SameText(existing.ChecksumSha256, checksum));

    private static ArchivoMultimediaDto ToDto(ArchivoMultimedia m)
    {
        var contentUrl = $"/api/media/archivos/{m.IdArchivo}/contenido";
        return new ArchivoMultimediaDto(
            IdArchivo: m.IdArchivo,
            IdRancho: m.IdRancho,
            IdAnimal: m.IdAnimal,
            EntidadRelacionada: m.EntidadRelacionada,
            IdEntidadRelacionada: m.IdEntidadRelacionada,
            Tipo: m.Tipo,
            NombreArchivo: m.NombreArchivo,
            MimeType: m.MimeType,
            Extension: m.Extension,
            TamanoBytes: m.TamanoBytes,
            ChecksumSha256: m.ChecksumSha256,
            ProveedorAlmacenamiento: m.ProveedorAlmacenamiento,
            RutaArchivo: m.RutaArchivo,
            Estado: m.Estado,
            UrlContenido: contentUrl,
            UrlPublica: contentUrl,
            FechaCaptura: m.FechaCaptura,
            FechaCarga: m.FechaCarga,
            CreadoEn: m.CreadoEn,
            VersionRegistro: m.VersionRegistro,
            EliminadoEn: m.EliminadoEn,
            OrigenFechaCaptura: m.OrigenFechaCaptura,
            VistaCaptura: m.VistaCaptura,
            CondicionesCaptura: m.CondicionesCaptura,
            FechaSeleccionPerfil: m.FechaSeleccionPerfil is { } selected ? DateTime.SpecifyKind(selected, DateTimeKind.Utc) : null);
    }

    private static string NormalizeTipo(string raw) =>
        raw.Trim().ToLowerInvariant() switch
        {
            "boviscalevision" => "BoviScaleVision",
            "documento" => "Documento",
            _ => "FotoPerfil"
        };

    private static string SanitizeHeaderFileName(string? name, string fallbackExtension)
    {
        var raw = string.IsNullOrWhiteSpace(name) ? $"foto{fallbackExtension}" : name;
        var chars = new List<char>(Math.Min(raw.Length, 120));
        foreach (var ch in raw)
        {
            if (char.IsAsciiLetterOrDigit(ch) || ch is '.' or '_' or '-')
                chars.Add(ch);
            else if (ch == ' ')
                chars.Add('_');
            if (chars.Count >= 120) break;
        }
        return chars.Count > 0 ? new string(chars.ToArray()) : $"foto{fallbackExtension}";
    }
}

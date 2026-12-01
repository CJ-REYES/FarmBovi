using System.Reflection;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Infrastructure;

namespace FarmBovi.Api.Services;

public enum RanchResource
{
    Rancho,
    Lote,
    Potrero,
    Animal,
    EventoSanitario,
    EventoReproductivo,
    Tratamiento,
    Recordatorio,
    Alimentacion,
    MovimientoAnimal,
    UsuarioRancho,
    Pesaje,
    ArchivoMultimedia,
    GenealogiaAnimal
}

/// <summary>
/// Aplica la autorización por rancho a un controlador CRUD:
/// <list type="bullet">
/// <item>Rutas con <c>{id}</c>: un registro ajeno y uno inexistente producen la misma respuesta.</item>
/// <item>Cuerpos de solicitud: toda referencia (IdRancho, IdRanchoDestino, IdLote, IdAnimal, IdEventoSanitario,
/// IdTratamiento, IdRecordatorio, IdAlimentacion, IdMovimiento, IdUsuarioRancho...) que exista debe pertenecer
/// a un rancho del usuario.</item>
/// <item>Opcionalmente exige rol administrador para crear, actualizar o eliminar.</item>
/// </list>
/// Las referencias a otro recurso se autorizan antes de que el controlador consulte sus datos.
/// </summary>
[AttributeUsage(AttributeTargets.Class)]
public sealed class RanchScopeAttribute(RanchResource resource) : Attribute, IFilterFactory, IOrderedFilter
{
    public RanchResource Resource { get; } = resource;
    public bool AdminForCreate { get; init; }
    public bool AdminForUpdateDelete { get; init; }
    public bool IsReusable => false;

    // Debe declararse en el IFilterFactory para que ASP.NET Core ordene el filtro antes de ModelStateValidationFilter (-50).
    public int Order => -100;

    public IFilterMetadata CreateInstance(IServiceProvider serviceProvider) =>
        new RanchScopeFilter(this, serviceProvider.GetRequiredService<RanchAccessService>());
}

public sealed class RanchScopeFilter(RanchScopeAttribute options, RanchAccessService access) : IAsyncActionFilter, IOrderedFilter
{
    private static readonly string[] RanchoProperties = ["IdRancho", "IdRanchoDestino"];
    private static readonly string[] LoteProperties = ["IdLote", "IdLoteOrigen", "IdLoteDestino"];
    private static readonly IReadOnlyDictionary<RanchResource, string> PrimaryKeys = new Dictionary<RanchResource, string>
    {
        [RanchResource.Rancho] = "IdRancho", [RanchResource.Lote] = "IdLote", [RanchResource.Animal] = "IdAnimal",
        [RanchResource.EventoSanitario] = "IdEventoSanitario", [RanchResource.EventoReproductivo] = "IdEventoReproductivo",
        [RanchResource.Tratamiento] = "IdTratamiento", [RanchResource.Recordatorio] = "IdRecordatorio",
        [RanchResource.Alimentacion] = "IdAlimentacion", [RanchResource.MovimientoAnimal] = "IdMovimiento",
        [RanchResource.UsuarioRancho] = "IdUsuarioRancho", [RanchResource.Pesaje] = "IdPesaje",
        [RanchResource.ArchivoMultimedia] = "IdArchivo"
    };

    // Se ejecuta antes de ModelStateValidationFilter (-50) para priorizar 401/403 sobre 400.
    public int Order => -100;

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var ct = context.HttpContext.RequestAborted;
        if (RanchAccessService.GetUserId(context.HttpContext.User) is not { } userId)
        {
            context.Result = CreateProblemResult(
                context,
                StatusCodes.Status401Unauthorized,
                "No autorizado.",
                "Se requiere un token de autenticación válido.");
            return;
        }

        var method = context.HttpContext.Request.Method;
        var isMutation = HttpMethods.IsPost(method) ||
                         HttpMethods.IsPut(method) ||
                         HttpMethods.IsPatch(method) ||
                         HttpMethods.IsDelete(method);
        var needsAdmin = (HttpMethods.IsPost(method) && options.AdminForCreate) ||
                         ((HttpMethods.IsPut(method) || HttpMethods.IsDelete(method) || HttpMethods.IsPatch(method)) &&
                          options.AdminForUpdateDelete);

        var ranchIds = new HashSet<Guid>();
        if (context.ActionArguments.TryGetValue("id", out var idValue) && idValue is Guid id && id != Guid.Empty)
        {
            if (await access.ResolveResourceRanchAsync(options.Resource, id, ct) is not { } ownerRanch ||
                !await access.CanAccessAsync(userId, ownerRanch, ct))
            {
                context.Result = CreateProblemResult(context, StatusCodes.Status404NotFound,
                    "Recurso no encontrado.", "El recurso solicitado no está disponible.");
                return;
            }
            ranchIds.Add(ownerRanch);
        }

        if (context.ActionArguments.TryGetValue("idRancho", out var queryRanchValue) &&
            queryRanchValue is Guid queryRanchId && queryRanchId != Guid.Empty)
            ranchIds.Add(queryRanchId);

        foreach (var argument in context.ActionArguments.Values)
        {
            if (argument is null || argument is Guid || argument is string || argument.GetType().IsPrimitive ||
                argument is CancellationToken || argument is RanchAccessService)
                continue;
            await CollectBodyReferencesAsync(argument, ranchIds, ct);
        }

        foreach (var ranchId in ranchIds)
        {
            bool allowed;
            if (ranchId == Guid.Empty)
            {
                allowed = false;
            }
            else if (needsAdmin)
            {
                allowed = await access.IsAdminAsync(userId, ranchId, ct);
            }
            else if (isMutation)
            {
                allowed = await access.CanWriteAsync(userId, ranchId, ct);
            }
            else
            {
                allowed = await access.CanAccessAsync(userId, ranchId, ct);
            }

            if (!allowed)
            {
                context.Result = CreateProblemResult(
                    context,
                    StatusCodes.Status403Forbidden,
                    "Acceso denegado.",
                    needsAdmin
                        ? "Esta operación requiere privilegios de administrador en el rancho."
                        : isMutation
                            ? "Tu rol en el rancho no tiene permisos de escritura sobre este recurso."
                            : "No tienes permisos sobre el rancho de este registro.");
                return;
            }
        }

        await next();
    }

    private static ObjectResult CreateProblemResult(ActionExecutingContext context, int statusCode, string title, string detail)
    {
        var factory = context.HttpContext.RequestServices.GetService<ProblemDetailsFactory>();
        var problem = factory is not null
            ? factory.CreateProblemDetails(context.HttpContext, statusCode: statusCode, title: title, detail: detail)
            : new ProblemDetails
            {
                Status = statusCode,
                Title = title,
                Detail = detail
            };
        problem.Extensions["errorCode"] = statusCode switch
        {
            StatusCodes.Status401Unauthorized => "AUTH_REQUIRED",
            StatusCodes.Status404NotFound => "RESOURCE_NOT_FOUND",
            _ => "AUTH_FORBIDDEN"
        };

        return new ObjectResult(problem)
        {
            StatusCode = statusCode,
            ContentTypes = { "application/problem+json" }
        };
    }

    private async Task CollectBodyReferencesAsync(object body, HashSet<Guid> ranchIds, CancellationToken ct)
    {
        var type = body.GetType();

        async Task AddAsync(string propertyName, Func<Guid, CancellationToken, Task<Guid?>> resolver)
        {
            var property = type.GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
            if (PrimaryKeys.GetValueOrDefault(options.Resource) != propertyName &&
                property?.GetValue(body) is Guid value && value != Guid.Empty)
                ranchIds.Add(await resolver(value, ct) ?? Guid.Empty);
        }

        foreach (var name in RanchoProperties)
            await AddAsync(name, access.RanchOfRanchAsync);
        foreach (var name in LoteProperties)
            await AddAsync(name, access.RanchOfLoteAsync);
        await AddAsync("IdAnimal", access.RanchOfAnimalAsync);
        await AddAsync("IdSemental", access.RanchOfAnimalAsync);
        await AddAsync("IdEventoSanitario", access.RanchOfEventoSanitarioAsync);
        await AddAsync("IdEventoReproductivo", access.RanchOfEventoReproductivoAsync);
        await AddAsync("IdTratamiento", access.RanchOfTratamientoAsync);
        await AddAsync("IdRecordatorio", access.RanchOfRecordatorioAsync);
        await AddAsync("IdAlimentacion", access.RanchOfAlimentacionAsync);
        await AddAsync("IdMovimiento", access.RanchOfMovimientoAsync);
        await AddAsync("IdUsuarioRancho", access.RanchOfUsuarioRanchoAsync);
        await AddAsync("IdPesaje", access.RanchOfPesajeAsync);
        await AddAsync("IdArchivo", access.RanchOfArchivoMultimediaAsync);
    }
}

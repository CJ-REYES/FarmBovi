using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;

namespace FarmBovi.Api.Controllers;

/// <summary>
/// Helpers para garantizar que las respuestas de error y validación de los controladores
/// devuelvan ValidationProblemDetails (400) o ProblemDetails (401/403/404/409/422) en formato
/// RFC 7807 (<c>application/problem+json</c>) tanto en el pipeline HTTP como en pruebas unitarias.
/// </summary>
internal static class ApiProblemResults
{
    public static ActionResult ValidationError(
        this ControllerBase controller,
        string detail,
        string field = "",
        string? errorCode = null)
    {
        ValidationProblemDetails problem;
        if (controller.ProblemDetailsFactory is not null)
        {
            var modelState = new ModelStateDictionary();
            modelState.AddModelError(field, detail);
            problem = controller.ProblemDetailsFactory.CreateValidationProblemDetails(
                controller.HttpContext,
                modelState,
                statusCode: StatusCodes.Status400BadRequest,
                title: "Error de validación.",
                detail: detail);
        }
        else
        {
            problem = new ValidationProblemDetails(new Dictionary<string, string[]>
            {
                [field] = [detail]
            })
            {
                Status = StatusCodes.Status400BadRequest,
                Title = "Error de validación.",
                Detail = detail
            };
        }

        if (!string.IsNullOrWhiteSpace(errorCode))
            problem.Extensions["errorCode"] = errorCode;

        return new BadRequestObjectResult(problem)
        {
            ContentTypes = { "application/problem+json" }
        };
    }

    public static ObjectResult UnauthorizedProblem(
        this ControllerBase controller,
        string detail = "Se requiere un token de autenticación válido.",
        string? errorCode = null) =>
        CreateProblem(controller, StatusCodes.Status401Unauthorized, "No autorizado.", detail, errorCode);

    public static ObjectResult ForbiddenProblem(
        this ControllerBase controller,
        string detail = "No tienes permisos sobre el rancho de este registro.",
        string? errorCode = null) =>
        CreateProblem(controller, StatusCodes.Status403Forbidden, "Acceso denegado.", detail, errorCode);

    public static ObjectResult NotFoundProblem(
        this ControllerBase controller,
        string detail = "El recurso solicitado no existe.",
        string? errorCode = null) =>
        CreateProblem(controller, StatusCodes.Status404NotFound, "Recurso no encontrado.", detail, errorCode);

    public static ObjectResult ConflictProblem(
        this ControllerBase controller,
        string detail,
        string? errorCode = null) =>
        CreateProblem(controller, StatusCodes.Status409Conflict, "Conflicto de recurso.", detail, errorCode);

    public static ObjectResult ResourceUnavailable(this ControllerBase controller) =>
        controller.NotFoundProblem("El recurso solicitado no está disponible.", "RESOURCE_NOT_FOUND");

    public static ObjectResult IdentifierUnavailable(this ControllerBase controller) =>
        controller.ConflictProblem("No se pudo usar el identificador solicitado.", "IDENTIFIER_UNAVAILABLE");

    public static ObjectResult EarTagUnavailable(this ControllerBase controller) =>
        controller.ConflictProblem(AnimalEarTag.ConflictDetail, AnimalEarTag.ConflictCode);

    public static ObjectResult UnprocessableProblem(
        this ControllerBase controller,
        string detail,
        string? errorCode = null) =>
        CreateProblem(controller, StatusCodes.Status422UnprocessableEntity, "Entidad no procesable.", detail, errorCode);

    private static ObjectResult CreateProblem(
        ControllerBase controller,
        int statusCode,
        string title,
        string detail,
        string? errorCode = null)
    {
        var problem = controller.ProblemDetailsFactory is not null
            ? controller.ProblemDetailsFactory.CreateProblemDetails(
                controller.HttpContext,
                statusCode: statusCode,
                title: title,
                detail: detail)
            : new ProblemDetails
            {
                Status = statusCode,
                Title = title,
                Detail = detail
            };

        if (!string.IsNullOrWhiteSpace(errorCode))
            problem.Extensions["errorCode"] = errorCode;

        ObjectResult result = statusCode switch
        {
            StatusCodes.Status401Unauthorized => new UnauthorizedObjectResult(problem),
            StatusCodes.Status404NotFound => new NotFoundObjectResult(problem),
            StatusCodes.Status409Conflict => new ConflictObjectResult(problem),
            StatusCodes.Status422UnprocessableEntity => new UnprocessableEntityObjectResult(problem),
            _ => new ObjectResult(problem) { StatusCode = statusCode }
        };
        result.ContentTypes.Add("application/problem+json");
        return result;
    }

    public static DateTime EnsureUtc(DateTime value) => value.Kind switch
    {
        DateTimeKind.Utc => value,
        DateTimeKind.Local => value.ToUniversalTime(),
        _ => DateTime.SpecifyKind(value, DateTimeKind.Utc)
    };

    public static DateTime? EnsureUtc(DateTime? value) =>
        value.HasValue ? EnsureUtc(value.Value) : null;

    public static DateTime EnsureUtcDate(DateTime value)
    {
        var utc = EnsureUtc(value);
        return DateTime.SpecifyKind(utc.Date, DateTimeKind.Utc);
    }

    public static DateTime? EnsureUtcDate(DateTime? value) =>
        value.HasValue ? EnsureUtcDate(value.Value) : null;

    public static bool SameUtcInstant(DateTime a, DateTime b) =>
        EnsureUtc(a) == EnsureUtc(b);

    public static bool SameUtcInstant(DateTime? a, DateTime? b) =>
        a.HasValue == b.HasValue && (!a.HasValue || EnsureUtc(a.Value) == EnsureUtc(b!.Value));

    public static bool SameUtcDate(DateTime a, DateTime b) =>
        EnsureUtcDate(a) == EnsureUtcDate(b);

    public static bool SameUtcDate(DateTime? a, DateTime? b) =>
        a.HasValue == b.HasValue && (!a.HasValue || EnsureUtcDate(a.Value) == EnsureUtcDate(b!.Value));

    public static bool SameText(string? a, string? b) =>
        string.Equals(a?.Trim(), b?.Trim(), StringComparison.Ordinal);
}

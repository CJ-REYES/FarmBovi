using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using MySql.Data.MySqlClient;

namespace FarmBovi.Api.Controllers;

[AttributeUsage(AttributeTargets.Method | AttributeTargets.Class)]
internal sealed class RanchAdministrationContentionAttribute : ExceptionFilterAttribute
{
    internal static bool IsLockContention(Exception exception)
    {
        for (Exception? cause = exception; cause is not null; cause = cause.InnerException)
        {
            if (cause is MySqlException { Number: 1205 or 1213 })
                return true;
        }

        return false;
    }

    public override void OnException(ExceptionContext context)
    {
        if (!IsLockContention(context.Exception))
            return;

        // El controlador ya salió de su transacción. El cliente puede reintentar la solicitud completa.
        context.HttpContext.Response.Headers.RetryAfter = "1";
        context.Result = new ObjectResult(new ProblemDetails
        {
            Status = StatusCodes.Status503ServiceUnavailable,
            Title = "Operación temporalmente no disponible.",
            Detail = "Otra transacción bloquea el cambio. Reintenta la solicitud completa.",
            Extensions = { ["errorCode"] = "RANCH_ADMIN_LOCK_CONTENTION" }
        })
        {
            StatusCode = StatusCodes.Status503ServiceUnavailable,
            ContentTypes = { "application/problem+json" }
        };
        context.ExceptionHandled = true;
    }
}

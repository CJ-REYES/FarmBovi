using System.Globalization;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;

namespace FarmBovi.Api.Services;

internal static class ApiRateLimits
{
    public const string Login = "auth-login";
    public const string Register = "auth-register";
    public const string Refresh = "auth-refresh";
    public const string LocalStorageKey = "auth-local-storage-key";
    public const string Sync = "sync";
    public const string Media = "media";
    public const string BoviScale = "boviscale";
    public const string RanchPersonnel = "ranch-personnel";

    private static readonly TimeSpan PolicyWindow = TimeSpan.FromMinutes(1);

    public static IServiceCollection AddFarmBoviRateLimits(this IServiceCollection services) =>
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.OnRejected = async (context, ct) =>
            {
                var http = context.HttpContext;
                http.Response.Headers.CacheControl = "no-store";
                // La ventana móvil puede rechazar sin indicar cuándo libera el próximo cupo.
                var retryAfter = context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var estimate) ? estimate : PolicyWindow;
                var seconds = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
                http.Response.Headers.RetryAfter = seconds.ToString(CultureInfo.InvariantCulture);

                var problem = FarmBoviAuthSetup.CreateAuthProblemDetails(
                    http,
                    StatusCodes.Status429TooManyRequests,
                    "Límite de solicitudes alcanzado.",
                    "Espera el intervalo indicado antes de volver a intentarlo.",
                    "RATE_LIMIT_EXCEEDED");
                await http.Response.WriteAsJsonAsync(problem, options: null, contentType: "application/problem+json", cancellationToken: ct);
            };

            AddWindow(options, Login, 20, SourceAddress);
            AddWindow(options, Register, 12, SourceAddress);
            AddWindow(options, Refresh, 40, SourceAddress);
            AddWindow(options, LocalStorageKey, 40, AccountOrSourceAddress);
            AddWindow(options, Sync, 300, AccountOrSourceAddress);
            AddWindow(options, Media, 120, AccountOrSourceAddress);
            AddWindow(options, BoviScale, 60, AccountOrSourceAddress);
            AddWindow(options, RanchPersonnel, 40, AccountOrSourceAddress);
        });

    private static void AddWindow(
        RateLimiterOptions options, string policy, int permits, Func<HttpContext, string> partition)
    {
        options.AddPolicy(policy, context => RateLimitPartition.GetSlidingWindowLimiter(
            partition(context),
            _ => new SlidingWindowRateLimiterOptions
            {
                PermitLimit = permits,
                Window = PolicyWindow,
                SegmentsPerWindow = 6,
                QueueLimit = 0
            }));
    }

    private static string SourceAddress(HttpContext context)
    {
        var address = context.Connection.RemoteIpAddress;
        if (address?.IsIPv4MappedToIPv6 == true)
            address = address.MapToIPv4();
        return address?.ToString() ?? "unknown";
    }

    private static string AccountOrSourceAddress(HttpContext context) =>
        RanchAccessService.GetUserId(context.User) is { } userId ? userId.ToString("D") : SourceAddress(context);
}

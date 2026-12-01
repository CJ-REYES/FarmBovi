using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Sockets;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using FarmBovi.Api.Controllers;
using FarmBovi.Api.Models;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.IdentityModel.Tokens;

namespace FarmBovi.Api.Services;

public sealed class JwtAuthOptions
{
    public const string SectionName = "Jwt";
    public const int DefaultTokenMinutes = 240;
    public const int MinTokenMinutes = 5;
    public const int MaxTokenMinutes = 1440;
    private const string DevelopmentSigningKey = "FarmBovi-local-development-key-only-2026-change-before-deploy";

    public string SigningKey { get; init; } = string.Empty;
    public string Issuer { get; init; } = "FarmBovi.Api";
    public string Audience { get; init; } = "FarmBovi.Clients";
    public int TokenMinutes { get; init; } = DefaultTokenMinutes;
    public SameSiteMode CookieSameSite { get; init; } = SameSiteMode.Lax;
    public bool RequireSecureCookie { get; init; }
    public string CookiePath { get; init; } = "/api";

    public static JwtAuthOptions FromConfiguration(IConfiguration configuration, bool secureDeployment = false)
    {
        var signingKey = configuration["Jwt:SigningKey"] ?? configuration["Authentication:SigningKey"];
        var issuer = configuration["Jwt:Issuer"] ?? "FarmBovi.Api";
        var audience = configuration["Jwt:Audience"] ?? "FarmBovi.Clients";
        if (string.IsNullOrWhiteSpace(signingKey) ||
            Encoding.UTF8.GetByteCount(signingKey) < 32 ||
            string.IsNullOrWhiteSpace(issuer) ||
            string.IsNullOrWhiteSpace(audience))
        {
            throw new InvalidOperationException(
                "Configura Jwt:SigningKey (mínimo 32 bytes), Jwt:Issuer y Jwt:Audience.");
        }
        if (secureDeployment && string.Equals(signingKey.Trim(), DevelopmentSigningKey, StringComparison.Ordinal))
            throw new InvalidOperationException("Configura una clave JWT privada para el despliegue. La clave pública de desarrollo no es válida.");

        var rawSameSite = configuration["Jwt:CookieSameSite"] ?? configuration["Auth:CookieSameSite"];
        var sameSite = rawSameSite?.Trim().ToLowerInvariant() switch
        {
            "strict" => SameSiteMode.Strict,
            "none" => SameSiteMode.None,
            _ => SameSiteMode.Lax
        };

        var requireSecure = secureDeployment || configuration.GetValue("Jwt:RequireSecureCookie", false) ||
                            configuration.GetValue("Auth:RequireSecureCookie", false) ||
                            sameSite == SameSiteMode.None;

        var rawPath = configuration["Jwt:CookiePath"] ?? configuration["Auth:CookiePath"];
        var cookiePath = !string.IsNullOrWhiteSpace(rawPath) && rawPath.StartsWith('/')
            ? rawPath.Trim()
            : "/api";

        return new JwtAuthOptions
        {
            SigningKey = signingKey,
            Issuer = issuer.Trim(),
            Audience = audience.Trim(),
            TokenMinutes = Math.Clamp(configuration.GetValue("Jwt:TokenMinutes", DefaultTokenMinutes), MinTokenMinutes, MaxTokenMinutes),
            CookieSameSite = sameSite,
            RequireSecureCookie = requireSecure,
            CookiePath = cookiePath
        };
    }

    public SymmetricSecurityKey CreateSymmetricSecurityKey() =>
        new(Encoding.UTF8.GetBytes(SigningKey));

    public TokenValidationParameters CreateTokenValidationParameters() => new()
    {
        ValidateIssuer = true,
        ValidIssuer = Issuer,
        ValidateAudience = true,
        ValidAudience = Audience,
        ValidateIssuerSigningKey = true,
        IssuerSigningKey = CreateSymmetricSecurityKey(),
        ValidateLifetime = true,
        ClockSkew = TimeSpan.FromSeconds(30),
        NameClaimType = ClaimTypes.Name
    };
}

public sealed record IssuedJwtToken(string Token, DateTime ExpiresAtUtc, string TokenId);

public interface IJwtTokenService
{
    IssuedJwtToken IssueToken(
        Usuario usuario,
        Guid? sessionId = null,
        string? deviceId = null,
        DateTime? nowUtc = null);
    CookieOptions BuildAuthCookieOptions(HttpRequest? request, DateTimeOffset? expires = null);
    DateTime ResolveFallbackExpiration(DateTime? nowUtc = null);
}

public sealed class JwtTokenService(JwtAuthOptions options) : IJwtTokenService
{
    private readonly SigningCredentials _signingCredentials = new(
        options.CreateSymmetricSecurityKey(),
        SecurityAlgorithms.HmacSha256);

    public IssuedJwtToken IssueToken(
        Usuario usuario,
        Guid? sessionId = null,
        string? deviceId = null,
        DateTime? nowUtc = null)
    {
        var now = nowUtc ?? DateTime.UtcNow;
        var expiration = now.AddMinutes(options.TokenMinutes);
        var jti = Guid.NewGuid().ToString();
        var issuedAtUnix = new DateTimeOffset(DateTime.SpecifyKind(now, DateTimeKind.Utc)).ToUnixTimeSeconds();

        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, usuario.IdUsuario.ToString()),
            new(ClaimTypes.NameIdentifier, usuario.IdUsuario.ToString()),
            new(ClaimTypes.Name, usuario.Nombre),
            new(JwtRegisteredClaimNames.Email, usuario.Correo),
            new(JwtRegisteredClaimNames.Jti, jti),
            new(JwtRegisteredClaimNames.Iat, issuedAtUnix.ToString(), ClaimValueTypes.Integer64)
        };

        if (sessionId.HasValue && sessionId.Value != Guid.Empty)
        {
            claims.Add(new Claim(DeviceSessionService.SessionIdClaimType, sessionId.Value.ToString()));
        }

        if (!string.IsNullOrWhiteSpace(deviceId))
        {
            claims.Add(new Claim(DeviceSessionService.DeviceIdClaimType, deviceId.Trim()));
        }

        var jwt = new JwtSecurityToken(
            issuer: options.Issuer,
            audience: options.Audience,
            claims: claims,
            notBefore: now,
            expires: expiration,
            signingCredentials: _signingCredentials);

        return new IssuedJwtToken(new JwtSecurityTokenHandler().WriteToken(jwt), expiration, jti);
    }

    public CookieOptions BuildAuthCookieOptions(HttpRequest? request, DateTimeOffset? expires = null)
    {
        var isHttps = request?.IsHttps ?? false;
        var sameSite = options.CookieSameSite;
        // Los navegadores rechazan SameSite=None sin Secure=true; degradar a Lax si la petición local es HTTP.
        if (sameSite == SameSiteMode.None && !isHttps && !options.RequireSecureCookie)
        {
            sameSite = SameSiteMode.Lax;
        }

        return new CookieOptions
        {
            HttpOnly = true,
            Secure = options.RequireSecureCookie || isHttps,
            SameSite = sameSite,
            Path = options.CookiePath,
            IsEssential = true,
            Expires = expires
        };
    }

    public DateTime ResolveFallbackExpiration(DateTime? nowUtc = null) =>
        (nowUtc ?? DateTime.UtcNow).AddMinutes(options.TokenMinutes);
}

public sealed class CorsOriginEvaluator
{
    private readonly HashSet<string> _explicitOrigins;
    private readonly bool _allowLocalNetworkOrigins;

    public CorsOriginEvaluator(
        IEnumerable<string> explicitOrigins,
        bool allowLocalNetworkOrigins)
    {
        _explicitOrigins = new HashSet<string>(
            explicitOrigins
                .Where(o => !string.IsNullOrWhiteSpace(o))
                .Select(o => o.Trim().TrimEnd('/')),
            StringComparer.OrdinalIgnoreCase);
        _allowLocalNetworkOrigins = allowLocalNetworkOrigins;
    }

    public bool HasAnyRule =>
        _explicitOrigins.Count > 0 || _allowLocalNetworkOrigins;

    public bool IsOriginAllowed(string? origin)
    {
        if (string.IsNullOrWhiteSpace(origin)) return false;
        var normalized = origin.Trim().TrimEnd('/');

        if (!Uri.TryCreate(normalized, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
            uri.UserInfo.Length != 0 || uri.PathAndQuery != "/" || uri.Fragment.Length != 0)
            return false;

        if (_explicitOrigins.Contains(normalized))
            return true;

        if (!_allowLocalNetworkOrigins)
            return false;

        if (uri.IsLoopback)
            return true;

        if (IPAddress.TryParse(uri.Host, out var ip) && ip.AddressFamily == AddressFamily.InterNetwork)
        {
            var bytes = ip.GetAddressBytes();
            return bytes[0] == 10 ||
                   (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
                   (bytes[0] == 192 && bytes[1] == 168);
        }

        return false;
    }
}

public static class FarmBoviAuthSetup
{
    public const string AuthenticatedViaCookieItemKey = "FarmBovi.AuthViaCookie";
    public const string AuthFailureCodeItemKey = "FarmBovi.AuthFailureCode";
    public const string AuthFailureDetailItemKey = "FarmBovi.AuthFailureDetail";

    private static readonly JsonSerializerOptions ProblemJsonOptions = new(JsonSerializerDefaults.Web);

    public static JwtAuthOptions AddFarmBoviAuthenticationAndAuthorization(
        this IServiceCollection services,
        IConfiguration configuration,
        bool secureDeployment)
    {
        var jwtOptions = JwtAuthOptions.FromConfiguration(configuration, secureDeployment);
        services.AddSingleton(jwtOptions);
        services.AddSingleton(SessionSecurityOptions.FromConfiguration(configuration));
        services.AddSingleton<IJwtTokenService, JwtTokenService>();
        services.AddScoped<IDeviceSessionService, DeviceSessionService>();

        services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
            .AddJwtBearer(options =>
            {
                options.TokenValidationParameters = jwtOptions.CreateTokenValidationParameters();
                options.Events = new JwtBearerEvents
                {
                    OnMessageReceived = context =>
                    {
                        // Prioridad 1: Header Authorization: Bearer (navegador, PWA y móvil).
                        var authHeader = context.Request.Headers.Authorization.ToString();
                        if (!string.IsNullOrWhiteSpace(authHeader) &&
                            authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
                        {
                            return Task.CompletedTask;
                        }

                        // Prioridad 2: Cookie HttpOnly farmbovi_auth para continuidad web/PWA mismo origen.
                        if (string.IsNullOrEmpty(context.Token) &&
                            context.Request.Cookies.TryGetValue(AuthController.AuthCookieName, out var cookieToken) &&
                            !string.IsNullOrWhiteSpace(cookieToken))
                        {
                            context.Token = cookieToken;
                            context.HttpContext.Items[AuthenticatedViaCookieItemKey] = true;
                        }

                        return Task.CompletedTask;
                    },
                    OnTokenValidated = async context =>
                    {
                        var principal = context.Principal ?? new ClaimsPrincipal();
                        var userId = RanchAccessService.GetUserId(principal);
                        if (userId is null)
                        {
                            context.HttpContext.Items[AuthFailureCodeItemKey] = "AUTH_TOKEN_INVALID";
                            context.HttpContext.Items[AuthFailureDetailItemKey] =
                                "El token JWT no contiene un identificador de usuario válido.";
                            context.Fail("Token JWT sin identificador de usuario válido.");
                            return;
                        }

                        var requestServices = context.HttpContext.RequestServices;
                        var ct = context.HttpContext.RequestAborted;
                        var sessionId = DeviceSessionService.GetSessionId(principal);
                        if (sessionId is null)
                        {
                            if (!await requestServices.GetRequiredService<RanchAccessService>().IsActiveAccountAsync(userId.Value, ct))
                            {
                                const string detail = "La cuenta ya no se encuentra activa.";
                                context.HttpContext.Items[AuthFailureCodeItemKey] = "AUTH_ACCOUNT_INACTIVE";
                                context.HttpContext.Items[AuthFailureDetailItemKey] = detail;
                                context.Fail(detail);
                            }
                            return;
                        }

                        var validation = await requestServices.GetRequiredService<IDeviceSessionService>()
                            .ValidateActiveSessionAsync(userId.Value, sessionId.Value, ct);
                        if (!validation.IsValid)
                        {
                            context.HttpContext.Items[AuthFailureCodeItemKey] =
                                validation.ErrorCode ?? "AUTH_SESSION_REVOKED";
                            context.HttpContext.Items[AuthFailureDetailItemKey] =
                                validation.Detail ?? "La sesión fue revocada o expiró.";
                            context.Fail(validation.Detail ?? "Sesión revocada.");
                        }
                    },
                    OnChallenge = async context =>
                    {
                        context.HandleResponse();
                        if (context.Response.HasStarted)
                            return;

                        var (errorCode, detail) = ResolveChallengeError(context);
                        context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                        context.Response.ContentType = "application/problem+json; charset=utf-8";
                        context.Response.Headers.WWWAuthenticate =
                            errorCode == "AUTH_TOKEN_EXPIRED"
                                ? "Bearer error=\"invalid_token\", error_description=\"The token expired\""
                                : "Bearer";

                        var problem = CreateAuthProblemDetails(
                            context.HttpContext,
                            StatusCodes.Status401Unauthorized,
                            title: "No autorizado.",
                            detail: detail,
                            errorCode: errorCode);

                        await context.Response.WriteAsync(
                            JsonSerializer.Serialize(problem, ProblemJsonOptions),
                            context.HttpContext.RequestAborted);
                    },
                    OnForbidden = async context =>
                    {
                        if (context.Response.HasStarted)
                            return;

                        context.Response.StatusCode = StatusCodes.Status403Forbidden;
                        context.Response.ContentType = "application/problem+json; charset=utf-8";

                        var problem = CreateAuthProblemDetails(
                            context.HttpContext,
                            StatusCodes.Status403Forbidden,
                            title: "Acceso denegado.",
                            detail: "No tienes permisos suficientes para realizar esta operación.",
                            errorCode: "AUTH_FORBIDDEN");

                        await context.Response.WriteAsync(
                            JsonSerializer.Serialize(problem, ProblemJsonOptions),
                            context.HttpContext.RequestAborted);
                    }
                };
            });

        // Política global: todo endpoint exige JWT salvo los marcados explícitamente con [AllowAnonymous].
        services.AddAuthorization(options =>
        {
            options.FallbackPolicy = new AuthorizationPolicyBuilder(JwtBearerDefaults.AuthenticationScheme)
                .RequireAuthenticatedUser()
                .Build();
        });

        return jwtOptions;
    }

    public static IApplicationBuilder UseExpectedAccount(this IApplicationBuilder app) =>
        app.Use(async (context, next) =>
        {
            if (context.User.Identity?.IsAuthenticated == true &&
                context.Request.Headers.TryGetValue("X-Expected-User-Id", out var expected) &&
                (expected.Count != 1 || !Guid.TryParse(expected[0], out var userId) ||
                 RanchAccessService.GetUserId(context.User) != userId))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                context.Response.Headers.CacheControl = "no-store";
                var problem = CreateAuthProblemDetails(context, StatusCodes.Status401Unauthorized,
                    "Cambió la cuenta de la sesión.", "Vuelve a autenticarte para continuar.", "AUTH_ACCOUNT_CHANGED");
                await context.Response.WriteAsJsonAsync(problem, options: ProblemJsonOptions,
                    contentType: "application/problem+json", cancellationToken: context.RequestAborted);
                return;
            }

            await next();
        });

    public static IApplicationBuilder UseCookieCsrfOriginProtection(this IApplicationBuilder app) =>
        app.Use(async (context, next) =>
        {
            var isCookieAuth = context.Items.TryGetValue(AuthenticatedViaCookieItemKey, out var flag) &&
                               flag is true;
            var method = context.Request.Method;
            var isStateChanging = HttpMethods.IsPost(method) ||
                                  HttpMethods.IsPut(method) ||
                                  HttpMethods.IsPatch(method) ||
                                  HttpMethods.IsDelete(method);

            if (isCookieAuth && isStateChanging && context.User.Identity?.IsAuthenticated == true)
            {
                var origins = context.Request.Headers.Origin;
                var expectedSameOrigin = $"{context.Request.Scheme}://{context.Request.Host}";
                var evaluator = context.RequestServices.GetService<CorsOriginEvaluator>();
                var origin = origins.Count == 1 ? origins[0] : null;
                var isAllowed = origin is not null && !origin.Contains(',') &&
                                (string.Equals(origin, expectedSameOrigin, StringComparison.OrdinalIgnoreCase) ||
                                 (evaluator?.IsOriginAllowed(origin) ?? false));

                if (!isAllowed)
                {
                    context.Response.StatusCode = StatusCodes.Status403Forbidden;
                    context.Response.ContentType = "application/problem+json; charset=utf-8";
                    var problem = CreateAuthProblemDetails(
                        context,
                        StatusCodes.Status403Forbidden,
                        title: "Origen no permitido.",
                        detail: "La solicitud autenticada por cookie requiere un origen autorizado.",
                        errorCode: "AUTH_CSRF_ORIGIN_MISMATCH");
                    await context.Response.WriteAsync(
                        JsonSerializer.Serialize(problem, ProblemJsonOptions),
                        context.RequestAborted);
                    return;
                }
            }

            await next();
        });

    private static (string ErrorCode, string Detail) ResolveChallengeError(JwtBearerChallengeContext context)
    {
        if (context.HttpContext.Items.TryGetValue(AuthFailureCodeItemKey, out var customCodeObj) &&
            customCodeObj is string customCode &&
            context.HttpContext.Items.TryGetValue(AuthFailureDetailItemKey, out var customDetailObj) &&
            customDetailObj is string customDetail)
        {
            return (customCode, customDetail);
        }

        if (context.AuthenticateFailure is SecurityTokenExpiredException)
        {
            return ("AUTH_TOKEN_EXPIRED", "Tu sesión ha expirado. Inicia sesión nuevamente para continuar.");
        }

        if (context.AuthenticateFailure is not null)
        {
            return ("AUTH_TOKEN_INVALID", "El token de autenticación no es válido o fue alterado.");
        }

        return ("AUTH_REQUIRED", "Se requiere un token de autenticación válido para acceder a este recurso.");
    }

    public static ProblemDetails CreateAuthProblemDetails(
        HttpContext httpContext,
        int statusCode,
        string title,
        string detail,
        string errorCode)
    {
        var problem = new ProblemDetails
        {
            Status = statusCode,
            Title = title,
            Detail = detail,
            Instance = httpContext.Request.Path.Value
        };
        problem.Extensions["errorCode"] = errorCode;
        problem.Extensions["traceId"] = httpContext.TraceIdentifier;
        return problem;
    }
}

using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using FarmBovi.Api.Data;
using FarmBovi.Api.Services;
using FarmBovi.Api.Services.BoviScale;
using FarmBovi.Api.Services.Storage;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http.Metadata;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.OpenApi.Models;
using Swashbuckle.AspNetCore.SwaggerGen;

var migrationCommand = DatabaseMigrationCommand.IsRequested(args);
var builder = WebApplication.CreateBuilder(migrationCommand ? [] : args);
var railway = builder.Configuration["Railway:Ingress"] is not null && !migrationCommand
    ? new RailwayHosting(builder.Configuration)
    : null;
if (railway is not null)
{
    builder.WebHost.UseUrls($"http://0.0.0.0:{railway.Port}");
    builder.Services.AddHsts(options => options.MaxAge = TimeSpan.FromDays(365));
}
var connectionString = railway?.RuntimeConnection ?? builder.Configuration.GetConnectionString("GanaBivi")
    ?? builder.Configuration.GetConnectionString("FarmBovi");
if (string.IsNullOrWhiteSpace(connectionString))
{
    const string configurationError = "Configura ConnectionStrings:GanaBivi (o el alias legado ConnectionStrings:FarmBovi) usando User Secrets o variables de entorno.";
    if (!migrationCommand)
        throw new InvalidOperationException(configurationError);

    await Console.Error.WriteLineAsync(configurationError);
    Environment.ExitCode = 1;
    return;
}

void ConfigureDatabase(DbContextOptionsBuilder options) => options.UseMySQL(connectionString)
    .ReplaceService<IHistoryRepository, MariaDbCompatibleHistoryRepository>();

if (migrationCommand)
{
    var options = new DbContextOptionsBuilder<FarmDbContext>();
    ConfigureDatabase(options);
    await using var db = new FarmDbContext(options.Options);
    Environment.ExitCode = await DatabaseMigrationCommand.RunAsync(db, args, Console.Out, Console.Error);
    return;
}

builder.Services.AddControllers(options =>
    {
        options.Filters.Add<ModelStateValidationFilter>();
    })
    .AddJsonOptions(options =>
    {
        options.JsonSerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
        options.JsonSerializerOptions.DictionaryKeyPolicy = JsonNamingPolicy.CamelCase;
        options.JsonSerializerOptions.Converters.Add(new UtcDateTimeJsonConverter());
        options.JsonSerializerOptions.Converters.Add(new NullableUtcDateTimeJsonConverter());
    })
    .ConfigureApiBehaviorOptions(options =>
    {
        // Se delega la validación de ModelState a ModelStateValidationFilter (Order = -50)
        // para ejecutarse después de RanchScopeFilter (Order = -100) en todos los controladores.
        options.SuppressModelStateInvalidFilter = true;
    });
builder.Services.AddEndpointsApiExplorer();
builder.Services.AddSwaggerGen(options =>
{
    options.SwaggerDoc("v1", new OpenApiInfo
    {
        Title = "FarmBovi API",
        Version = "v1",
        Description = "Contrato oficial unificado v1 de FarmBovi para gestión ganadera offline-first: autenticación JWT, sesiones por dispositivo, CRUD multi-rancho, Media, BoviScale y sincronización transaccional (Push, Reconciliación, Pull y Auditoría con cursorOpaco)."
    });

    var xmlFile = $"{Assembly.GetExecutingAssembly().GetName().Name}.xml";
    var xmlPath = Path.Combine(AppContext.BaseDirectory, xmlFile);
    if (File.Exists(xmlPath))
    {
        options.IncludeXmlComments(xmlPath, includeControllerXmlComments: true);
    }

    options.AddSecurityDefinition("Bearer", new OpenApiSecurityScheme
    {
        Name = "Authorization",
        Description = "Pega solo el token JWT obtenido en POST /api/auth/login.",
        In = ParameterLocation.Header,
        Type = SecuritySchemeType.Http,
        Scheme = "bearer",
        BearerFormat = "JWT"
    });

    options.OperationFilter<SwaggerBearerOperationFilter>();
});
builder.Services.AddProblemDetails();
builder.Services.AddHttpContextAccessor();

var secureDeployment = !builder.Environment.IsDevelopment() && !builder.Environment.IsEnvironment("Testing");
builder.Services.AddFarmBoviAuthenticationAndAuthorization(builder.Configuration, secureDeployment);
builder.Services.AddFarmBoviRateLimits();
builder.Services.AddGanaBiviDataProtection(builder.Configuration, secureDeployment);
var trustedProxyAddresses = builder.Configuration.GetSection("ForwardedHeaders:KnownProxies").Get<string[]>() ?? [];
builder.Services.PostConfigure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    options.ForwardLimit = 1;
    options.KnownIPNetworks.Clear();
    options.KnownProxies.Clear();
    options.KnownProxies.Add(IPAddress.Loopback);
    options.KnownProxies.Add(IPAddress.IPv6Loopback);
    foreach (var configuredAddress in trustedProxyAddresses)
    {
        if (!IPAddress.TryParse(configuredAddress, out var address))
            throw new InvalidOperationException("ForwardedHeaders:KnownProxies requiere direcciones IP de proxies.");
        options.KnownProxies.Add(address);
    }
});

builder.Services.AddScoped<FarmDomainValidationService>();
builder.Services.AddScoped<RanchAccessService>();
builder.Services.AddScoped<GenealogiaService>();
builder.Services.Configure<MediaStorageOptions>(builder.Configuration.GetSection(MediaStorageOptions.SectionName));
builder.Services.AddSingleton<MediaFileValidationService>();
builder.Services.AddSingleton<IMediaStorageProvider, LocalFileMediaStorageProvider>();
builder.Services.AddSingleton<ProfilePhotoStorageService>();
builder.Services.Configure<BoviScalePythonOptions>(builder.Configuration.GetSection(BoviScalePythonOptions.SectionName));
builder.Services.AddSingleton<BoviScaleIdempotencyCoordinator>();
builder.Services.AddHttpClient<IBoviScalePythonClient, BoviScalePythonClient>(client =>
{
    // El timeout efectivo se controla por solicitud con CancellationTokenSource vinculado;
    // InfiniteTimeSpan evita colisiones con cambios dinámicos de BoviScalePythonOptions.
    client.Timeout = Timeout.InfiniteTimeSpan;
    client.MaxResponseContentBufferSize = 64 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddScoped<BoviScaleEstimationService>();

builder.Services.AddDbContext<FarmDbContext>(ConfigureDatabase);
builder.Services.AddHealthChecks().AddCheck<DatabaseHealthCheck>("database");

var allowedOrigins = builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>() ?? [];
var allowLocalNetworkOrigins = builder.Environment.IsDevelopment() &&
    builder.Configuration.GetValue("Cors:AllowLocalNetworkOrigins", true);

var corsOriginEvaluator = new CorsOriginEvaluator(
    allowedOrigins,
    allowLocalNetworkOrigins);
builder.Services.AddSingleton(corsOriginEvaluator);

builder.Services.AddCors(options => options.AddPolicy("Frontend", policy =>
{
    if (corsOriginEvaluator.HasAnyRule)
    {
        policy.SetIsOriginAllowed(corsOriginEvaluator.IsOriginAllowed)
            .WithHeaders(
                "Accept", "Authorization", "Content-Type", "If-Match", "X-Device-Id",
                "X-Idempotency-Key", "X-Batch-Idempotency-Keys", "X-Expected-User-Id")
            .WithMethods(HttpMethods.Get, HttpMethods.Head, HttpMethods.Post, HttpMethods.Put, HttpMethods.Patch, HttpMethods.Delete)
            .AllowCredentials()
            .WithExposedHeaders("WWW-Authenticate", "Retry-After", "X-Api-Contract-Version");
    }
}));

var app = builder.Build();

if (railway is null)
{
    app.UseForwardedHeaders();
}
else
{
    app.Use(async (context, next) =>
    {
        if (!railway.IsProbe(context.Request) && !railway.TryApplyIngress(context))
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }
        await next();
    });
}

if (app.Environment.IsDevelopment())
{
    app.UseDeveloperExceptionPage();

    await using var scope = app.Services.CreateAsyncScope();
    await scope.ServiceProvider.GetRequiredService<FarmDbContext>().Database.MigrateAsync();

    app.UseSwagger();
    app.UseSwaggerUI();
}
else
{
    app.UseExceptionHandler();
    if (app.Environment.IsEnvironment("Testing"))
    {
        app.UseSwagger();
    }
    else
    {
        app.UseHsts();
        if (railway is null)
            app.UseHttpsRedirection();
    }
}

app.Use(async (context, next) =>
{
    context.Response.OnStarting(() =>
    {
        if (railway is not null)
        {
            context.Response.Headers.TryAdd("Content-Security-Policy", RailwayHosting.ContentSecurityPolicy);
            context.Response.Headers.TryAdd("Cache-Control", "no-store");
        }
        context.Response.Headers.TryAdd("X-Content-Type-Options", "nosniff");
        context.Response.Headers.TryAdd("X-Frame-Options", "DENY");
        context.Response.Headers.TryAdd("Referrer-Policy", "strict-origin-when-cross-origin");
        context.Response.Headers.TryAdd("Permissions-Policy", "camera=(self), geolocation=(), microphone=()");
        context.Response.Headers.TryAdd("X-Api-Contract-Version", "1.0");
        return Task.CompletedTask;
    });
    await next();
});

var wwwrootPath = Path.Combine(app.Environment.ContentRootPath, "wwwroot");
if (Directory.Exists(wwwrootPath))
{
    var contentTypeProvider = new FileExtensionContentTypeProvider();
    contentTypeProvider.Mappings[".webmanifest"] = "application/manifest+json; charset=utf-8";
    contentTypeProvider.Mappings[".svg"] = "image/svg+xml";
    contentTypeProvider.Mappings[".woff2"] = "font/woff2";

    app.UseDefaultFiles();
    app.UseStaticFiles(new StaticFileOptions
    {
        ContentTypeProvider = contentTypeProvider,
        OnPrepareResponse = context =>
        {
            var reqPath = context.Context.Request.Path.Value ?? string.Empty;
            if (context.File.Name is "sw.js" or "index.html" or "manifest.webmanifest")
            {
                context.Context.Response.Headers.CacheControl = "no-cache, no-store, must-revalidate";
                if (context.File.Name == "sw.js")
                {
                    context.Context.Response.Headers["Service-Worker-Allowed"] = "/";
                }
            }
            else if (reqPath.StartsWith("/assets/", StringComparison.OrdinalIgnoreCase))
            {
                context.Context.Response.Headers.CacheControl = "public, max-age=31536000, immutable";
            }
        }
    });
}

app.UseRouting();
app.UseCors("Frontend");
app.UseAuthentication();
app.UseExpectedAccount();
app.UseCookieCsrfOriginProtection();
app.UseAuthorization();
app.UseRateLimiter();
if (railway is not null)
{
    app.Use(async (context, next) =>
    {
        var maxBodyBytes = context.GetEndpoint()?.Metadata.GetMetadata<IRequestSizeLimitMetadata>()?.MaxRequestBodySize;
        if (context.Request.ContentLength is long length && maxBodyBytes is long limit && length > limit)
        {
            await Results.Problem(statusCode: StatusCodes.Status413PayloadTooLarge,
                title: "La solicitud supera el tamaño permitido.").ExecuteAsync(context);
            return;
        }
        await next();
    });
}
app.MapControllers().RequireAuthorization();
// Excepción pública: sonda de salud para despliegue/monitoreo (no expone datos de negocio).
app.MapHealthChecks("/health").AllowAnonymous();
app.MapHealthChecks("/api/health").AllowAnonymous();

if (File.Exists(Path.Combine(wwwrootPath, "index.html")))
{
    if (railway is not null)
    {
        foreach (var prefix in new[] { "api", "uploads", "private", "app_data", "datasets", "admin", "provisioning" })
            app.MapFallback($"/{prefix}/{{**path}}", () => Results.NotFound()).AllowAnonymous();
    }
    app.MapFallbackToFile("index.html").AllowAnonymous();
}

app.Run();

/// <summary>Expuesto para pruebas de integración con WebApplicationFactory.</summary>
public partial class Program;

public sealed class SwaggerBearerOperationFilter : IOperationFilter
{
    public void Apply(OpenApiOperation operation, OperationFilterContext context)
    {
        var allowsAnonymous = context.ApiDescription.ActionDescriptor.EndpointMetadata?
            .OfType<IAllowAnonymous>().Any() == true;
        if (allowsAnonymous) return;

        operation.Security.Add(new OpenApiSecurityRequirement
        {
            [new OpenApiSecurityScheme
            {
                Reference = new OpenApiReference
                {
                    Type = ReferenceType.SecurityScheme,
                    Id = "Bearer"
                }
            }] = Array.Empty<string>()
        });
    }
}

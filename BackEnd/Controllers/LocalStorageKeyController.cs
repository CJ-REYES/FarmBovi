using System.ComponentModel.DataAnnotations;
using System.Security.Cryptography;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace FarmBovi.Api.Controllers;

public sealed record LocalStorageKeyRequest(
    [StringLength(512, MinimumLength = 1)] string? Envelope,
    [StringLength(44, MinimumLength = 44)] string? DataKey);

public sealed record LocalStorageKeyResponse(string Envelope, string DataKey);

[ApiController]
[Authorize]
[Route("api/auth/local-storage-key")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class LocalStorageKeyController(IDataProtectionProvider protection) : ControllerBase
{
    /// <summary>Protects or opens an IndexedDB key envelope for the authenticated account and device.</summary>
    [HttpPost]
    [EnableRateLimiting(ApiRateLimits.LocalStorageKey)]
    [RequestSizeLimit(2048)]
    [ProducesResponseType(typeof(LocalStorageKeyResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status401Unauthorized)]
    public ActionResult<LocalStorageKeyResponse> Open(LocalStorageKeyRequest request)
    {
        var userId = RanchAccessService.GetUserId(User);
        var deviceId = DeviceSessionService.GetDeviceIdClaim(User);
        if (userId is null || deviceId is null || DeviceSessionService.GetSessionId(User) is null)
            return this.UnauthorizedProblem("Se requiere una sesión autenticada de este dispositivo.");

        if (request.Envelope is not null && request.DataKey is not null)
            return Problem(statusCode: StatusCodes.Status400BadRequest, detail: "Indica el sobre o la clave local.");

        var protector = protection.CreateProtector("BrowserIndexedDbKey.v1", userId.Value.ToString("D"), deviceId);
        byte[]? key = null;
        try
        {
            key = request.Envelope is not null
                ? Convert.FromBase64String(protector.Unprotect(request.Envelope))
                : request.DataKey is not null ? Convert.FromBase64String(request.DataKey) : RandomNumberGenerator.GetBytes(32);
            if (key.Length != 32)
                return Problem(statusCode: StatusCodes.Status400BadRequest, detail: "La longitud de la clave local no es válida.");

            var encoded = Convert.ToBase64String(key);
            return Ok(new LocalStorageKeyResponse(request.Envelope ?? protector.Protect(encoded), encoded));
        }
        catch (Exception error) when (error is FormatException or CryptographicException)
        {
            return Problem(statusCode: StatusCodes.Status400BadRequest, detail: "El sobre de la clave local no se puede abrir.");
        }
        finally
        {
            if (key is not null) CryptographicOperations.ZeroMemory(key);
        }
    }
}

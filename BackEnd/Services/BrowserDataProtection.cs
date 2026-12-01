using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.DataProtection;

namespace FarmBovi.Api.Services;

internal static class BrowserDataProtection
{
    public static IDataProtectionBuilder AddGanaBiviDataProtection(
        this IServiceCollection services, IConfiguration configuration, bool requireProtectedKeyRing)
    {
        var ringPath = configuration["LocalStorage:KeyRingPath"];
        var certificatePath = configuration["LocalStorage:KeyEncryptionCertificatePath"];
        if (requireProtectedKeyRing && (string.IsNullOrWhiteSpace(ringPath) || string.IsNullOrWhiteSpace(certificatePath)))
        {
            throw new InvalidOperationException(
                "Configura LocalStorage:KeyRingPath y LocalStorage:KeyEncryptionCertificatePath antes de iniciar GanaBivi.");
        }

        var protection = services.AddDataProtection().SetApplicationName("GanaBivi.LocalStorage");
        if (!string.IsNullOrWhiteSpace(ringPath))
        {
            if (requireProtectedKeyRing && !Path.IsPathFullyQualified(ringPath))
                throw new InvalidOperationException("LocalStorage:KeyRingPath debe ser una ruta absoluta en un volumen persistente.");

            var directory = OperatingSystem.IsWindows()
                ? Directory.CreateDirectory(ringPath)
                : Directory.CreateDirectory(ringPath, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            if (requireProtectedKeyRing && !OperatingSystem.IsWindows() &&
                (File.GetUnixFileMode(directory.FullName) &
                    (UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute |
                     UnixFileMode.OtherRead | UnixFileMode.OtherWrite | UnixFileMode.OtherExecute)) != 0)
            {
                throw new InvalidOperationException("Restringe el directorio del anillo al usuario del servicio.");
            }
            protection.PersistKeysToFileSystem(directory);
        }

        if (!string.IsNullOrWhiteSpace(certificatePath))
        {
            if (!Path.IsPathFullyQualified(certificatePath))
                throw new InvalidOperationException("LocalStorage:KeyEncryptionCertificatePath debe ser una ruta absoluta.");

            if (!OperatingSystem.IsWindows() && (File.GetUnixFileMode(certificatePath) &
                (UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.OtherRead | UnixFileMode.OtherWrite)) != 0)
            {
                throw new InvalidOperationException("Restringe el acceso al certificado del anillo al usuario del servicio.");
            }

            var certificate = X509CertificateLoader.LoadPkcs12FromFile(
                certificatePath, configuration["LocalStorage:KeyEncryptionCertificatePassword"], X509KeyStorageFlags.EphemeralKeySet);
            using var rsa = certificate.GetRSAPrivateKey();
            if (rsa is null || rsa.KeySize < 2048)
            {
                certificate.Dispose();
                throw new CryptographicException("El certificado del anillo requiere una clave privada RSA de al menos 2048 bits.");
            }
            protection.ProtectKeysWithCertificate(certificate);
        }

        return protection;
    }
}

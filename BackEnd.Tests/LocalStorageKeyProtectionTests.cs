using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using FarmBovi.Api.Services;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace FarmBovi.Tests;

public sealed class LocalStorageKeyProtectionTests
{
    [Fact]
    public void DespliegueSeguro_NoArrancaSinAnilloPersistenteOCertificadoProtector()
    {
        var configuration = new ConfigurationManager();
        Assert.Throws<InvalidOperationException>(() =>
            new ServiceCollection().AddGanaBiviDataProtection(configuration, requireProtectedKeyRing: true));

        configuration["LocalStorage:KeyRingPath"] = Path.Combine(Path.GetTempPath(), "custodia-sin-certificado");
        Assert.Throws<InvalidOperationException>(() =>
            new ServiceCollection().AddGanaBiviDataProtection(configuration, requireProtectedKeyRing: true));
    }

    [Fact]
    public async Task AnilloCifrado_RestauraSobresAntiguosYRechazaAnilloSustituto()
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var original = root.CreateSubdirectory("original");
            var replacement = root.CreateSubdirectory("replacement");
            var restored = root.CreateSubdirectory("restored");
            if (!OperatingSystem.IsWindows())
            {
                foreach (var directory in new[] { original, replacement, restored })
                    File.SetUnixFileMode(directory.FullName, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }

            using var rsa = RSA.Create(2048);
            var request = new CertificateRequest("CN=GanaBivi Synthetic Protection", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
            var certificatePath = Path.Combine(root.FullName, "fixture.pfx");
            await File.WriteAllBytesAsync(certificatePath, certificate.Export(X509ContentType.Pkcs12, "synthetic-test-only"));
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(certificatePath, UnixFileMode.UserRead | UnixFileMode.UserWrite);

            ServiceProvider Configure(DirectoryInfo directory)
            {
                var configuration = new ConfigurationManager
                {
                    ["LocalStorage:KeyRingPath"] = directory.FullName,
                    ["LocalStorage:KeyEncryptionCertificatePath"] = certificatePath,
                    ["LocalStorage:KeyEncryptionCertificatePassword"] = "synthetic-test-only"
                };
                var services = new ServiceCollection();
                services.AddLogging();
                services.AddGanaBiviDataProtection(configuration, requireProtectedKeyRing: true);
                return services.BuildServiceProvider();
            }

            const string purpose = "BrowserIndexedDbKey.v1";
            const string payload = "material-de-clave-sintetico";
            string envelope;
            using (var provider = Configure(original))
            {
                var protector = provider.GetRequiredService<IDataProtectionProvider>().CreateProtector(purpose, "usuario-a", "dispositivo-a");
                envelope = protector.Protect(payload);
            }

            using (var provider = Configure(replacement))
            {
                var protector = provider.GetRequiredService<IDataProtectionProvider>().CreateProtector(purpose, "usuario-a", "dispositivo-a");
                Assert.Throws<CryptographicException>(() => protector.Unprotect(envelope));
            }

            var key = Assert.Single(original.GetFiles("key-*.xml"));
            var xml = await File.ReadAllTextAsync(key.FullName);
            Assert.Contains("encryptedSecret", xml, StringComparison.Ordinal);
            Assert.DoesNotContain("<masterKey", xml, StringComparison.Ordinal);
            key.CopyTo(Path.Combine(restored.FullName, key.Name));

            using var restoredProvider = Configure(restored);
            var service = restoredProvider.GetRequiredService<IDataProtectionProvider>();
            Assert.Equal(payload, service.CreateProtector(purpose, "usuario-a", "dispositivo-a").Unprotect(envelope));
            Assert.Throws<CryptographicException>(() => service.CreateProtector(purpose, "usuario-b", "dispositivo-a").Unprotect(envelope));
            Assert.Throws<CryptographicException>(() => service.CreateProtector(purpose, "usuario-a", "dispositivo-b").Unprotect(envelope));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }
}

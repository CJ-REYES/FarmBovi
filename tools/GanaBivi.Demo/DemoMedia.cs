using System.Security.Cryptography;
using FarmBovi.Api.Services.Storage;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;

internal sealed class DemoMedia
{
    private const string Mime = "image/png";
    private const string Category = "perfil-ganado";
    private const string Name = "ilustracion-demostracion.png";
    private readonly string root;
    private readonly string staging;
    private readonly LocalFileMediaStorageProvider storage;
    private readonly LocalFileMediaStorageProvider stagingStorage;
    private readonly byte[] fixture = ReadFixture();
    internal string Checksum { get; }

    internal DemoMedia(string workspace, string? mediaRoot = null)
    {
        root = mediaRoot ?? Path.Combine(workspace, "media");
        staging = Path.Combine(workspace, "media-staging");
        storage = new LocalFileMediaStorageProvider(workspace, new MediaStorageOptions { PrivateRootPath = root });
        stagingStorage = new LocalFileMediaStorageProvider(workspace, new MediaStorageOptions { PrivateRootPath = staging });
        Checksum = Convert.ToHexString(SHA256.HashData(fixture)).ToLowerInvariant();
    }

    internal void CheckLayout(DemoPlan plan)
    {
        CheckDirectory(root);
        CheckDirectory(staging);
        if (!Directory.Exists(root)) return;
        var expected = Enumerable.Range(0, DemoPlan.Users * DemoPlan.RanchesPerUser * DemoPlan.CattlePerRanch)
            .Select(index => Key(plan.Id("ranch", index / DemoPlan.CattlePerRanch), plan.Id("animal", index),
                plan.Id("media", index))).ToHashSet(StringComparer.Ordinal);
        foreach (var path in EnumeratePhysicalFiles(root))
            DemoConfig.Require(expected.Contains(Path.GetRelativePath(root, path)),
                "El almacén contiene un archivo ajeno a la configuración de demostración.");
    }

    internal void PrepareStaging()
    {
        if (!Directory.Exists(staging)) return;
        // El directorio pertenece solo al generador. Ningún registro apunta al área de preparación.
        foreach (var _ in EnumeratePhysicalFiles(staging)) { }
        Directory.Delete(staging, recursive: true);
    }

    internal async Task<StoredDemoImage> Write(Guid ranch, Guid animal, Guid photo, CancellationToken ct)
    {
        var key = Key(ranch, animal, photo);
        if (await storage.ExistsAsync(key, ct))
        {
            await Verify(key, ct);
            return new(key, Name, Mime, fixture.Length, Checksum);
        }

        await using var source = new MemoryStream(fixture, writable: false);
        var file = new FormFile(source, 0, fixture.Length, "archivo", Name)
        {
            Headers = new HeaderDictionary(),
            ContentType = Mime
        };
        var validator = new MediaFileValidationService(Options.Create(new MediaStorageOptions()));
        var valid = await validator.ValidateAsync(file, Name, ct);
        DemoConfig.Require(valid.IsValid, "La imagen incluida no cumple la validación multimedia.");
        source.Position = 0;
        var saved = await stagingStorage.SaveAsync(new MediaStoreRequest(photo, ranch, animal, Category,
            valid.CanonicalExtension!, valid.RealMimeType!, validator.MaxFileSizeBytes, source), ct);
        DemoConfig.Require(saved.Ok && saved.StorageLocation is not null && saved.Sha256 == Checksum,
            "El proveedor no pudo preparar la imagen de demostración.");
        var final = Path.Combine(root, key);
        Directory.CreateDirectory(Path.GetDirectoryName(final)!);
        File.Move(Path.Combine(staging, saved.StorageLocation!), final);
        return new(key, Name, Mime, fixture.Length, Checksum);
    }

    internal async Task VerifyAll(DemoPlan plan, CancellationToken ct)
    {
        CheckLayout(plan);
        for (var i = 0; i < DemoPlan.Users * DemoPlan.RanchesPerUser * DemoPlan.CattlePerRanch; i++)
            await Verify(Key(plan.Id("ranch", i / DemoPlan.CattlePerRanch), plan.Id("animal", i),
                plan.Id("media", i)), ct);
        Console.WriteLine($"Multimedia verificada: 6,750 archivos, {6_750L * fixture.Length} bytes.");
    }

    private async Task Verify(string key, CancellationToken ct)
    {
        var result = await storage.OpenReadAsync(key, Mime, ct);
        DemoConfig.Require(result is not null, "Falta una imagen en el almacén privado de demostración.");
        await using var stream = result!.Content;
        var checksum = Convert.ToHexString(await SHA256.HashDataAsync(stream, ct)).ToLowerInvariant();
        DemoConfig.Require(result.Length == fixture.Length && checksum == Checksum,
            "Una imagen de demostración fue modificada. Se conservó el archivo.");
    }

    internal static string Key(Guid ranch, Guid animal, Guid photo) => $"{ranch:N}/{Category}/{animal:N}/{photo:N}.png";

    private static void CheckDirectory(string path)
    {
        DemoConfig.Require(new DirectoryInfo(path).LinkTarget is null &&
            (!File.Exists(path) || Directory.Exists(path)),
            "El directorio multimedia debe ser físico y estar dedicado a esta demostración.");
    }

    private static IEnumerable<string> EnumeratePhysicalFiles(string path)
    {
        foreach (var entry in new DirectoryInfo(path).EnumerateFileSystemInfos())
        {
            DemoConfig.Require(entry.LinkTarget is null,
                "El almacén de demostración no admite enlaces simbólicos.");
            if (entry is DirectoryInfo directory)
            {
                foreach (var nested in EnumeratePhysicalFiles(directory.FullName))
                    yield return nested;
            }
            else yield return entry.FullName;
        }
    }

    internal static byte[] ReadFixture()
    {
        using var stream = typeof(DemoMedia).Assembly.GetManifestResourceStream("GanaBivi.Demo.fixture-demo.png")!;
        using var buffer = new MemoryStream();
        stream.CopyTo(buffer);
        return buffer.ToArray();
    }
}

internal sealed record StoredDemoImage(string Key, string Name, string Mime, long Length, string Checksum);

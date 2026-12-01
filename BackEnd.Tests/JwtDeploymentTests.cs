using FarmBovi.Api.Services;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace FarmBovi.Tests;

public sealed class JwtDeploymentTests
{
    [Fact]
    public void DespliegueSeguro_RechazaClaveDeDesarrolloYAseguraCookie()
    {
        const string developmentKey = "FarmBovi-local-development-key-only-2026-change-before-deploy";
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Jwt:SigningKey"] = developmentKey,
            ["Jwt:RequireSecureCookie"] = "false"
        }).Build();
        Assert.NotNull(JwtAuthOptions.FromConfiguration(configuration));
        Assert.Throws<InvalidOperationException>(() => JwtAuthOptions.FromConfiguration(configuration, secureDeployment: true));

        configuration["Jwt:SigningKey"] = FarmBoviApiFactory.SigningKey;
        var jwt = new JwtTokenService(JwtAuthOptions.FromConfiguration(configuration, secureDeployment: true));
        var cookie = jwt.BuildAuthCookieOptions(request: null);
        Assert.True(cookie.HttpOnly);
        Assert.True(cookie.Secure);
    }
}

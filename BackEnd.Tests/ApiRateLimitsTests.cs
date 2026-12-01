using System.Net;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace FarmBovi.Tests;

public sealed class ApiRateLimitsTests
{
    [Theory]
    [InlineData("/api/auth/login", 20)]
    [InlineData("/api/auth/register", 12)]
    [InlineData("/api/auth/refresh", 40)]
    public async Task Autenticacion_LimitaPorIpYConservaLaValidacionDeEntrada(string path, int allowance)
    {
        using var api = new FarmBoviApiFactory();
        var peer = IPAddress.Parse("192.0.2.10");
        for (var index = 0; index < allowance; index++)
        {
            var allowed = await PostEmptyAuthRequestAsync(api, path, peer);
            Assert.Equal(StatusCodes.Status400BadRequest, allowed.Response.StatusCode);
        }

        var excess = await PostEmptyAuthRequestAsync(api, path, peer);
        Assert.Equal(StatusCodes.Status429TooManyRequests, excess.Response.StatusCode);
        Assert.True(int.TryParse(excess.Response.Headers.RetryAfter, out var retryAfter));
        Assert.InRange(retryAfter, 1, 60);
        Assert.Equal("no-store", excess.Response.Headers.CacheControl);
        Assert.Equal("application/problem+json", excess.Response.ContentType);

        var otherPeer = await PostEmptyAuthRequestAsync(api, path, IPAddress.Parse("192.0.2.11"));
        Assert.Equal(StatusCodes.Status400BadRequest, otherPeer.Response.StatusCode);
    }

    [Fact]
    public async Task Proxy_UsaCabecerasReenviadasSoloDesdeElProxyConfiable()
    {
        using var api = new FarmBoviApiFactory();
        const string forwarded = "198.51.100.7";
        const string login = "/api/auth/login";
        var directAddress = IPAddress.Parse("192.0.2.20");

        var direct = await PostEmptyAuthRequestAsync(api, login, directAddress, forwarded);
        Assert.Equal(directAddress, direct.Connection.RemoteIpAddress);
        Assert.Equal("http", direct.Request.Scheme);

        var proxied = await PostEmptyAuthRequestAsync(api, login, IPAddress.Loopback, forwarded);
        Assert.Equal(IPAddress.Parse(forwarded), proxied.Connection.RemoteIpAddress);
        Assert.Equal("https", proxied.Request.Scheme);
    }

    private static Task<HttpContext> PostEmptyAuthRequestAsync(
        FarmBoviApiFactory api, string path, IPAddress remoteAddress, string? forwardedAddress = null) =>
        api.Server.SendAsync(context =>
        {
            context.Connection.RemoteIpAddress = remoteAddress;
            context.Request.Method = HttpMethods.Post;
            context.Request.Host = new HostString("localhost");
            context.Request.Scheme = "http";
            context.Request.Path = path;
            context.Request.ContentType = "application/json";
            context.Request.Body = new MemoryStream("{}"u8.ToArray());
            context.Request.ContentLength = 2;
            if (forwardedAddress is not null)
            {
                context.Request.Headers["X-Forwarded-For"] = forwardedAddress;
                context.Request.Headers["X-Forwarded-Proto"] = "https";
            }
        });
}

using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Xunit;

namespace FarmBovi.Tests;

internal static class RanchPersonnelRequests
{
    public static async Task<HttpResponseMessage> ConditionalAsync(
        this HttpClient client, HttpMethod method, string path, long version, object? body = null)
    {
        using var request = new HttpRequestMessage(method, path);
        request.Headers.IfMatch.Add(new EntityTagHeaderValue(FormattableString.Invariant($"\"{version}\"")));
        if (body is not null) request.Content = JsonContent.Create(body);
        return await client.SendAsync(request);
    }

    public static async Task<string> IssueInvitationAsync(this HttpClient administrator, Guid ranch, Guid recipient, string role)
    {
        using var invite = await administrator.PostAsJsonAsync($"/api/personal-rancho/{ranch}/invitaciones",
            new { IdDestinatario = recipient, Rol = role });
        Assert.Equal(HttpStatusCode.Created, invite.StatusCode);
        var created = await invite.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(recipient, created.GetProperty("invitacion").GetProperty("idDestinatario").GetGuid());
        return Assert.IsType<string>(created.GetProperty("codigo").GetString());
    }

    public static Task<HttpResponseMessage> AcceptInvitationAsync(this HttpClient recipient, string code) =>
        recipient.PostAsJsonAsync("/api/personal-rancho/invitaciones/aceptar", new { Codigo = code });
}

using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using FileSync.Api.Auth;
using FileSync.Api.Tests.Infrastructure;

namespace FileSync.Api.Tests;

public class AuthTests : IDisposable
{
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    [Fact]
    public async Task Health_is_public()
    {
        var response = await _app.CreateClient().GetAsync("/api/health");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Theory]
    [InlineData("/api/devices")]
    [InlineData("/api/dashboard/summary")]
    [InlineData("/api/uploads")]
    [InlineData("/api/auth/me")]
    public async Task Protected_endpoints_require_auth(string url)
    {
        var response = await _app.CreateClient().GetAsync(url);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Dashboard_login_with_wrong_password_fails()
    {
        var client = _app.CreateClient();
        var response = await client.PostAsJsonAsync("/api/auth/login", new { password = "wrong" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/devices")).StatusCode);
    }

    [Fact]
    public async Task Dashboard_login_sets_httponly_cookie_and_logout_clears_it()
    {
        var client = _app.CreateClient();
        var login = await client.PostAsJsonAsync("/api/auth/login", new { password = TestApp.Password });
        Assert.Equal(HttpStatusCode.NoContent, login.StatusCode);
        var cookie = Assert.Single(login.Headers.GetValues("Set-Cookie"));
        Assert.Contains(AuthSetup.CookieName, cookie);
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/devices")).StatusCode);
        var me = await client.GetFromJsonAsync<MeResponse>("/api/auth/me");
        Assert.Equal("dashboard", me!.Role);

        await client.PostAsync("/api/auth/logout", null);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/devices")).StatusCode);
    }

    [Fact]
    public async Task Device_login_with_wrong_password_fails()
    {
        var response = await _app.CreateClient().PostAsJsonAsync("/api/auth/device-login",
            new { password = "wrong", deviceId = "d1", deviceName = "x", platform = "ios" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Device_login_validates_input()
    {
        var client = _app.CreateClient();
        var badId = await client.PostAsJsonAsync("/api/auth/device-login",
            new { password = TestApp.Password, deviceId = "../bad", platform = "ios" });
        var badPlatform = await client.PostAsJsonAsync("/api/auth/device-login",
            new { password = TestApp.Password, deviceId = "d1", platform = "windows" });
        Assert.Equal(HttpStatusCode.BadRequest, badId.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, badPlatform.StatusCode);
    }

    [Fact]
    public async Task Repeated_device_login_updates_rather_than_duplicates()
    {
        await _app.DeviceClientAsync("device-1");
        await _app.DeviceClientAsync("device-1");
        var dashboard = await _app.DashboardClientAsync();
        var devices = await dashboard.GetFromJsonAsync<List<Devices.DeviceSummaryDto>>("/api/devices");
        Assert.Single(devices!);
    }

    [Fact]
    public async Task Device_token_refresh_issues_new_access_token()
    {
        var (_, login) = await _app.DeviceClientAsync();
        var client = _app.CreateClient();
        var response = await client.PostAsJsonAsync("/api/auth/refresh", new { deviceId = login.DeviceId, deviceToken = login.DeviceToken });
        response.EnsureSuccessStatusCode();
        var refreshed = await response.Content.ReadFromJsonAsync<AccessTokenResponse>();

        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", refreshed!.AccessToken);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync($"/api/devices/{login.DeviceId}")).StatusCode);
    }

    [Fact]
    public async Task Refresh_with_wrong_token_fails()
    {
        var (_, login) = await _app.DeviceClientAsync();
        var response = await _app.CreateClient().PostAsJsonAsync("/api/auth/refresh", new { deviceId = login.DeviceId, deviceToken = "nope" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Revoked_device_is_rejected_immediately_and_cannot_refresh()
    {
        var (device, login) = await _app.DeviceClientAsync();
        var dashboard = await _app.DashboardClientAsync();
        Assert.Equal(HttpStatusCode.NoContent, (await dashboard.PostAsync($"/api/devices/{login.DeviceId}/revoke", null)).StatusCode);

        Assert.Equal(HttpStatusCode.Unauthorized, (await device.GetAsync($"/api/devices/{login.DeviceId}")).StatusCode);
        var refresh = await _app.CreateClient().PostAsJsonAsync("/api/auth/refresh", new { deviceId = login.DeviceId, deviceToken = login.DeviceToken });
        Assert.Equal(HttpStatusCode.Unauthorized, refresh.StatusCode);
    }

    [Fact]
    public async Task Device_logout_revokes_its_token()
    {
        var (device, login) = await _app.DeviceClientAsync();
        Assert.Equal(HttpStatusCode.NoContent, (await device.PostAsync("/api/auth/device-logout", null)).StatusCode);
        var refresh = await _app.CreateClient().PostAsJsonAsync("/api/auth/refresh", new { deviceId = login.DeviceId, deviceToken = login.DeviceToken });
        Assert.Equal(HttpStatusCode.Unauthorized, refresh.StatusCode);
    }

    [Fact]
    public async Task Device_cannot_access_dashboard_or_other_devices()
    {
        await _app.DeviceClientAsync("device-2");
        var (device, _) = await _app.DeviceClientAsync("device-1");
        Assert.Equal(HttpStatusCode.Forbidden, (await device.GetAsync("/api/devices")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await device.GetAsync("/api/devices/device-2/files")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await device.GetAsync("/api/dashboard/summary")).StatusCode);
    }

    [Fact]
    public async Task Dashboard_cannot_submit_device_manifests()
    {
        await _app.DeviceClientAsync("device-1");
        var dashboard = await _app.DashboardClientAsync();
        var response = await dashboard.PutAsJsonAsync("/api/devices/device-1/manifest", new { scanId = "s1", isFinalBatch = true, files = Array.Empty<object>() });
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }
}

public class RateLimitTests : IDisposable
{
    private readonly TestApp _app = new(new() { ["LOGIN_RATE_LIMIT_PER_MINUTE"] = "3" });

    public void Dispose() => _app.Dispose();

    [Fact]
    public async Task Login_is_rate_limited()
    {
        var client = _app.CreateClient();
        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < 5; i++)
            statuses.Add((await client.PostAsJsonAsync("/api/auth/login", new { password = "wrong" })).StatusCode);

        Assert.Equal([HttpStatusCode.Unauthorized, HttpStatusCode.Unauthorized, HttpStatusCode.Unauthorized,
            HttpStatusCode.TooManyRequests, HttpStatusCode.TooManyRequests], statuses);
    }
}

public class TokenGenerationTests
{
    [Fact]
    public async Task Bumping_token_generation_invalidates_existing_device_tokens()
    {
        var dbDir = Path.Combine(Path.GetTempPath(), "filesync-gen-" + Guid.NewGuid().ToString("N"));
        var dbPath = Path.Combine(dbDir, "sync.db");
        DeviceLoginResponse login;

        using (var app1 = new TestApp(new() { ["DATABASE_PATH"] = dbPath, ["TOKEN_GENERATION"] = "1" }))
            (_, login) = await app1.DeviceClientAsync();

        using var app2 = new TestApp(new() { ["DATABASE_PATH"] = dbPath, ["TOKEN_GENERATION"] = "2" });
        var refresh = await app2.CreateClient().PostAsJsonAsync("/api/auth/refresh", new { deviceId = login.DeviceId, deviceToken = login.DeviceToken });
        Assert.Equal(HttpStatusCode.Unauthorized, refresh.StatusCode);
        Directory.Delete(dbDir, true);
    }
}

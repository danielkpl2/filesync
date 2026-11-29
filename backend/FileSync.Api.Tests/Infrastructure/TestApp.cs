using System.Net.Http.Headers;
using System.Net.Http.Json;
using FileSync.Api.Auth;
using FileSync.Api.Devices;
using FileSync.Api.Storage;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace FileSync.Api.Tests.Infrastructure;

/// <summary>Runs the real API against a temporary SQLite database and an in-memory S3.</summary>
public sealed class TestApp : WebApplicationFactory<Program>
{
    public const string Password = "test-password-123";

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "filesync-tests-" + Guid.NewGuid().ToString("N"));
    private readonly Dictionary<string, string?> _settings;

    public InMemoryObjectStorage Storage { get; } = new();

    public TestApp(Dictionary<string, string?>? overrides = null)
    {
        _settings = new()
        {
            ["APP_PASSWORD"] = Password,
            ["JWT_SIGNING_KEY"] = "test-signing-key-that-is-long-enough-0123456789",
            ["AWS_REGION"] = "us-east-1",
            ["S3_BUCKET"] = "test-bucket",
            ["S3_PREFIX"] = "device-sync/",
            ["DATABASE_PATH"] = Path.Combine(_dir, "sync.db"),
            ["LOGIN_RATE_LIMIT_PER_MINUTE"] = "1000",
            ["RECONCILE_INTERVAL_SECONDS"] = "0",
            ["CLOUD_INVENTORY_INTERVAL_MINUTES"] = "0",
        };
        foreach (var (k, v) in overrides ?? []) _settings[k] = v;
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.ConfigureAppConfiguration(c => c.AddInMemoryCollection(_settings));
        builder.ConfigureServices(s =>
        {
            s.RemoveAll<IObjectStorage>();
            s.AddSingleton<IObjectStorage>(Storage);
        });
    }

    public async Task<HttpClient> DashboardClientAsync()
    {
        var client = CreateClient();
        (await client.PostAsJsonAsync("/api/auth/login", new { password = Password })).EnsureSuccessStatusCode();
        return client;
    }

    public async Task<(HttpClient Client, DeviceLoginResponse Login)> DeviceClientAsync(string deviceId = "device-1", string platform = "android")
    {
        var client = CreateClient();
        var response = await client.PostAsJsonAsync("/api/auth/device-login", new
        {
            password = Password, deviceId, deviceName = $"Test {deviceId}", platform, appVersion = "1.0.0",
        });
        response.EnsureSuccessStatusCode();
        var login = (await response.Content.ReadFromJsonAsync<DeviceLoginResponse>())!;
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.AccessToken);
        return (client, login);
    }

    public static object File(string id, long size, string status = "queued", bool present = true) => new
    {
        id, filename = $"{id}.bin", relativePath = $"test-files/{id}.bin", sizeBytes = size,
        mimeType = "application/octet-stream", status, isPresentLocally = present,
    };

    public static async Task<ManifestResponse> PutManifestAsync(HttpClient client, string deviceId, string scanId, bool isFinal, params object[] files)
    {
        var response = await client.PutAsJsonAsync($"/api/devices/{deviceId}/manifest",
            new { scanId, isFinalBatch = isFinal, syncMode = "auto", connectivityPolicy = "wifi-only", files });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<ManifestResponse>())!;
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }
}

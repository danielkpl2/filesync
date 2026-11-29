using System.Net;
using System.Net.Http.Json;
using FileSync.Api.Devices;
using FileSync.Api.Tests.Infrastructure;

namespace FileSync.Api.Tests;

public class ManifestTests : IDisposable
{
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<List<DeviceFileDto>> FilesAsync(HttpClient client, string deviceId = "device-1") =>
        (await client.GetFromJsonAsync<List<DeviceFileDto>>($"/api/devices/{deviceId}/files"))!;

    [Fact]
    public async Task Manifest_files_appear_in_dashboard_as_waiting()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("a", 100), TestApp.File("b", 200, status: "completed"));

        var dashboard = await _app.DashboardClientAsync();
        var files = await FilesAsync(dashboard);
        Assert.Equal(["a", "b"], files.Select(f => f.Id));
        // Device-reported "completed" is not trusted without S3 verification.
        Assert.All(files, f => Assert.Equal("waiting", f.SyncStatus));

        var devices = await dashboard.GetFromJsonAsync<List<DeviceSummaryDto>>("/api/devices");
        var d = Assert.Single(devices!);
        Assert.Equal(2, d.Files.Waiting);
        Assert.Equal("auto", d.SyncMode);
        Assert.NotNull(d.LastManifestAt);
        Assert.False(d.IsStale);
    }

    [Fact]
    public async Task Manifest_is_idempotent()
    {
        var (device, _) = await _app.DeviceClientAsync();
        for (var i = 0; i < 3; i++)
            await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("a", 100));
        Assert.Single(await FilesAsync(device));
    }

    [Fact]
    public async Task Partial_batch_never_marks_files_absent()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("a", 1), TestApp.File("b", 1));

        var result = await TestApp.PutManifestAsync(device, "device-1", "scan-2", false, TestApp.File("a", 1));
        Assert.Equal(0, result.MarkedAbsent);
        Assert.All(await FilesAsync(device), f => Assert.True(f.IsPresentOnDevice));
    }

    [Fact]
    public async Task Final_batch_marks_unreported_files_absent()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("a", 1), TestApp.File("b", 1), TestApp.File("c", 1));

        await TestApp.PutManifestAsync(device, "device-1", "scan-2", false, TestApp.File("a", 1));
        var result = await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("b", 1));

        Assert.Equal(1, result.MarkedAbsent);
        var files = (await FilesAsync(device)).ToDictionary(f => f.Id);
        Assert.True(files["a"].IsPresentOnDevice);
        Assert.True(files["b"].IsPresentOnDevice);
        Assert.False(files["c"].IsPresentOnDevice);
    }

    [Fact]
    public async Task Manifest_rejects_invalid_input()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var badId = await device.PutAsJsonAsync("/api/devices/device-1/manifest",
            new { scanId = "s", isFinalBatch = true, files = new[] { TestApp.File("../x", 1) } });
        var dup = await device.PutAsJsonAsync("/api/devices/device-1/manifest",
            new { scanId = "s", isFinalBatch = true, files = new[] { TestApp.File("a", 1), TestApp.File("a", 1) } });
        var badMode = await device.PutAsJsonAsync("/api/devices/device-1/manifest",
            new { scanId = "s", isFinalBatch = true, syncMode = "sometimes", files = Array.Empty<object>() });
        Assert.Equal(HttpStatusCode.BadRequest, badId.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, dup.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, badMode.StatusCode);
    }

    [Fact]
    public async Task Heartbeat_updates_settings()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var response = await device.PostAsJsonAsync("/api/devices/device-1/heartbeat", new { syncMode = "manual", connectivityPolicy = "wifi-and-cellular" });
        response.EnsureSuccessStatusCode();
        var d = await device.GetFromJsonAsync<DeviceSummaryDto>("/api/devices/device-1");
        Assert.Equal("manual", d!.SyncMode);
        Assert.Equal("wifi-and-cellular", d.ConnectivityPolicy);
    }

    [Fact]
    public async Task Dashboard_summary_aggregates_devices()
    {
        var (d1, _) = await _app.DeviceClientAsync("device-1");
        var (d2, _) = await _app.DeviceClientAsync("device-2", "ios");
        await TestApp.PutManifestAsync(d1, "device-1", "s", true, TestApp.File("a", 1), TestApp.File("b", 1));
        await TestApp.PutManifestAsync(d2, "device-2", "s", true, TestApp.File("a", 1));

        var dashboard = await _app.DashboardClientAsync();
        var summary = await dashboard.GetFromJsonAsync<DashboardSummaryDto>("/api/dashboard/summary");
        Assert.Equal(2, summary!.DeviceCount);
        Assert.Equal(3, summary.Files.Total);
        Assert.Equal(3, summary.Files.Waiting);
    }
}

using System.Net.Http.Json;
using System.Text.Json;
using FileSync.Api.Devices;
using FileSync.Api.Tests.Infrastructure;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class CloudInventoryTests : IDisposable
{
    private const int MiB = 1024 * 1024;
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<(HttpClient Device, UploadJobDto Job)> SyncedFileAsync()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 10 * MiB), TestApp.File("file-2", 1));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 10 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        var start = await (await device.PostAsync($"/api/uploads/{job.JobId}/start", null)).Content.ReadFromJsonAsync<JsonElement>();
        var uploadId = start.GetProperty("uploadId").GetString()!;
        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        _app.Storage.PutPart(uploadId, 2, 2 * MiB);
        (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).EnsureSuccessStatusCode();
        return (device, job);
    }

    private static async Task<List<DeviceFileDto>> FilesAsync(HttpClient client) =>
        (await client.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!;

    [Fact]
    public async Task Each_file_has_a_location()
    {
        var (device, _) = await SyncedFileAsync();
        var files = await FilesAsync(device);
        Assert.Equal("both", files.Single(f => f.Id == "file-1").Location);
        Assert.Equal("device", files.Single(f => f.Id == "file-2").Location);

        (await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).EnsureSuccessStatusCode();
        Assert.Equal("cloud", (await FilesAsync(device)).Single(f => f.Id == "file-1").Location);
    }

    [Fact]
    public async Task Objects_the_device_does_not_know_are_listed_as_cloud_only_after_a_refresh()
    {
        var (device, _) = await SyncedFileAsync();
        _app.Storage.Objects["device-sync/device-1/dash-1/notes.pdf"] = 1234;
        _app.Storage.Objects["device-sync/_test/smoke.bin"] = 1;          // not a device area
        _app.Storage.Objects["device-sync/other-device/x/y.bin"] = 1;     // another device's area
        var dashboard = await _app.DashboardClientAsync();

        var refresh = await (await dashboard.PostAsync("/api/storage/inventory/refresh", null)).Content.ReadFromJsonAsync<JsonElement>();
        Assert.True(refresh.GetProperty("upserted").GetInt32() >= 1);

        var notes = (await FilesAsync(device)).Single(f => f.Id == "dash-1");
        Assert.Equal("cloud", notes.Location);
        Assert.Equal("notes.pdf", notes.Filename);
        Assert.Equal(1234, notes.SizeBytes);
        Assert.Equal("application/pdf", notes.MimeType);
        Assert.False(notes.IsPresentOnDevice);
        Assert.DoesNotContain(await FilesAsync(device), f => f.Filename is "smoke.bin" or "y.bin");
    }

    [Fact]
    public async Task Refresh_drops_objects_that_no_longer_exist()
    {
        var (device, job) = await SyncedFileAsync();
        _app.Storage.Objects["device-sync/device-1/dash-1/notes.pdf"] = 10;
        var dashboard = await _app.DashboardClientAsync();
        await dashboard.PostAsync("/api/storage/inventory/refresh", null);
        Assert.Contains(await FilesAsync(device), f => f.Id == "dash-1");

        _app.Storage.Objects.TryRemove("device-sync/device-1/dash-1/notes.pdf", out _);
        var refresh = await (await dashboard.PostAsync("/api/storage/inventory/refresh", null)).Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(1, refresh.GetProperty("removed").GetInt32());
        Assert.DoesNotContain(await FilesAsync(device), f => f.Id == "dash-1");
        Assert.True(_app.Storage.Objects.ContainsKey(job.ObjectKey));
    }

    [Fact]
    public async Task Cloud_delete_removes_the_inventory_entry()
    {
        var (device, _) = await SyncedFileAsync();
        (await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).EnsureSuccessStatusCode();
        (await device.DeleteAsync("/api/devices/device-1/files/file-1/cloud")).EnsureSuccessStatusCode();
        Assert.DoesNotContain(await FilesAsync(device), f => f.Id == "file-1");
    }

    [Fact]
    public async Task Sync_direction_is_reported_by_the_device()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var dashboard = await _app.DashboardClientAsync();
        Assert.Equal("upload-only", (await dashboard.GetFromJsonAsync<DeviceSummaryDto>("/api/devices/device-1"))!.SyncDirection);

        (await device.PostAsJsonAsync("/api/devices/device-1/heartbeat", new { syncDirection = "two-way" })).EnsureSuccessStatusCode();
        Assert.Equal("two-way", (await dashboard.GetFromJsonAsync<DeviceSummaryDto>("/api/devices/device-1"))!.SyncDirection);

        var bad = await device.PostAsJsonAsync("/api/devices/device-1/heartbeat", new { syncDirection = "sideways" });
        Assert.Equal(System.Net.HttpStatusCode.BadRequest, bad.StatusCode);
    }
}

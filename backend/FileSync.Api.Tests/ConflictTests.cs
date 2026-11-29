using System.Net.Http.Json;
using FileSync.Api.Devices;
using FileSync.Api.Storage;
using FileSync.Api.Tests.Infrastructure;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class ConflictTests : IDisposable
{
    private const int MiB = 1024 * 1024;
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<HttpClient> SyncedDeviceFileAsync()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 10 * MiB));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 10 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        await device.PostAsync($"/api/uploads/{job.JobId}/start", null);
        var uploadId = _app.Storage.ActiveUploadIds.Single();
        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        _app.Storage.PutPart(uploadId, 2, 2 * MiB);
        (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).EnsureSuccessStatusCode();
        return device;
    }

    /// <summary>Dashboard replaces file-1's cloud copy with a new version (same key).</summary>
    private async Task ReplaceFromDashboardAsync(long size = 10 * MiB)
    {
        var dashboard = await _app.DashboardClientAsync();
        var created = (await (await dashboard.PostAsJsonAsync("/api/devices/device-1/cloud-uploads", new { fileId = "file-1", sizeBytes = size }))
            .Content.ReadFromJsonAsync<CloudUploadDto>())!;
        Assert.Equal("file-1", created.FileId);
        var uploadId = _app.Storage.ActiveUploadIds.Last();
        for (var n = 1; n <= created.PartCount; n++)
            _app.Storage.PutPart(uploadId, n, (int)Math.Min(created.PartSizeBytes, size - (long)(n - 1) * created.PartSizeBytes));
        (await dashboard.PostAsync($"/api/cloud-uploads/{created.Id}/complete", null)).EnsureSuccessStatusCode();
    }

    private static async Task<DeviceFileDto> FileAsync(HttpClient client, string id = "file-1") =>
        (await client.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.Single(f => f.Id == id);

    [Fact]
    public async Task A_freshly_synced_file_has_no_changes()
    {
        var device = await SyncedDeviceFileAsync();
        var f = await FileAsync(device);
        Assert.False(f.CloudChanged);
        Assert.False(f.LocalChanged);
        Assert.False(f.Conflict);
    }

    [Fact]
    public async Task Replacing_from_the_dashboard_marks_the_cloud_copy_changed()
    {
        var device = await SyncedDeviceFileAsync();
        await ReplaceFromDashboardAsync();
        var f = await FileAsync(device);
        Assert.True(f.CloudChanged);
        Assert.False(f.Conflict);
    }

    [Fact]
    public async Task Changed_on_both_sides_is_a_conflict()
    {
        var device = await SyncedDeviceFileAsync();
        await ReplaceFromDashboardAsync();
        // Edited on the device (size changed; the app reports it as queued for upload).
        await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("file-1", 11 * MiB));
        var f = await FileAsync(device);
        Assert.True(f.LocalChanged);
        Assert.True(f.CloudChanged);
        Assert.True(f.Conflict);
    }

    [Fact]
    public async Task Downloading_the_new_cloud_version_brings_the_file_back_in_sync()
    {
        var device = await SyncedDeviceFileAsync();
        await ReplaceFromDashboardAsync(12 * MiB);
        // After downloading, the device reports the new content as synced ("completed").
        await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("file-1", 12 * MiB, status: "completed"));
        var f = await FileAsync(device);
        Assert.False(f.CloudChanged);
        Assert.False(f.LocalChanged);
        Assert.Equal("synced", f.SyncStatus);
    }

    [Fact]
    public async Task Keep_both_copies_the_cloud_version_to_a_new_file()
    {
        var device = await SyncedDeviceFileAsync();
        await ReplaceFromDashboardAsync();
        var copy = (await (await device.PostAsync("/api/devices/device-1/files/file-1/keep-both", null)).Content.ReadFromJsonAsync<KeepBothResponse>())!;
        Assert.Equal("file-1 (cloud copy).bin", copy.CopyFilename);

        var copyFile = await FileAsync(device, copy.CopyFileId);
        Assert.Equal("cloud", copyFile.Location);
        Assert.Equal(10 * MiB, copyFile.SizeBytes);
    }
}

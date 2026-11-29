using System.Net;
using System.Net.Http.Json;
using FileSync.Api.Devices;
using FileSync.Api.Storage;
using FileSync.Api.Tests.Infrastructure;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class CloudTransferTests : IDisposable
{
    private const int MiB = 1024 * 1024;
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<CloudUploadDto> UploadFromDashboardAsync(HttpClient dashboard, string filename = "notes.pdf", long size = 10 * MiB)
    {
        var created = (await (await dashboard.PostAsJsonAsync("/api/devices/device-1/cloud-uploads", new { filename, sizeBytes = size }))
            .Content.ReadFromJsonAsync<CloudUploadDto>())!;
        // The browser PUTs each part to its presigned URL (simulated).
        var uploadId = _app.Storage.ActiveUploadIds.Last();
        for (var n = 1; n <= created.PartCount; n++)
            _app.Storage.PutPart(uploadId, n, (int)Math.Min(created.PartSizeBytes, size - (long)(n - 1) * created.PartSizeBytes));
        return created;
    }

    [Fact]
    public async Task Dashboard_upload_lands_in_the_device_area_as_a_cloud_only_file()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var dashboard = await _app.DashboardClientAsync();

        var created = await UploadFromDashboardAsync(dashboard);
        Assert.Equal(2, created.PartCount);
        Assert.Equal(2, created.Parts!.Count);
        Assert.StartsWith("device-sync/device-1/web-", created.ObjectKey);
        Assert.EndsWith("/notes.pdf", created.ObjectKey);

        var done = (await (await dashboard.PostAsync($"/api/cloud-uploads/{created.Id}/complete", null)).Content.ReadFromJsonAsync<CloudUploadDto>())!;
        Assert.Equal("completed", done.Status);
        Assert.True(_app.Storage.Objects.ContainsKey(created.ObjectKey));

        var file = (await device.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.Single(f => f.Id == created.FileId);
        Assert.Equal("cloud", file.Location);
        Assert.Equal("cloud/notes.pdf", file.RelativePath);
    }

    [Fact]
    public async Task Completion_requires_all_parts_and_only_the_dashboard_can_upload()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var dashboard = await _app.DashboardClientAsync();
        Assert.Equal(HttpStatusCode.Forbidden,
            (await device.PostAsJsonAsync("/api/devices/device-1/cloud-uploads", new { filename = "x.bin", sizeBytes = 10 })).StatusCode);

        var created = (await (await dashboard.PostAsJsonAsync("/api/devices/device-1/cloud-uploads", new { filename = "x.bin", sizeBytes = 10 * MiB }))
            .Content.ReadFromJsonAsync<CloudUploadDto>())!;
        Assert.Equal(HttpStatusCode.Conflict, (await dashboard.PostAsync($"/api/cloud-uploads/{created.Id}/complete", null)).StatusCode);

        (await dashboard.PostAsync($"/api/cloud-uploads/{created.Id}/abort", null)).EnsureSuccessStatusCode();
        Assert.Empty(_app.Storage.ActiveUploadIds);
    }

    [Fact]
    public async Task Device_downloads_a_dashboard_upload_and_its_manifest_marks_it_synced()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var dashboard = await _app.DashboardClientAsync();
        var created = await UploadFromDashboardAsync(dashboard);
        (await dashboard.PostAsync($"/api/cloud-uploads/{created.Id}/complete", null)).EnsureSuccessStatusCode();

        var dl = (await (await device.PostAsync($"/api/devices/device-1/files/{created.FileId}/download", null))
            .Content.ReadFromJsonAsync<DownloadUrlResponse>())!;
        Assert.Contains(created.ObjectKey, dl.Url);
        Assert.Equal(10 * MiB, dl.SizeBytes);
        Assert.Equal("cloud/notes.pdf", dl.RelativePath);

        // After downloading, the device reports the file under the same ID: it is synced, not queued for upload.
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true,
            new { id = created.FileId, filename = "notes.pdf", relativePath = "cloud/notes.pdf", sizeBytes = 10 * MiB, mimeType = "application/pdf", status = "completed", isPresentLocally = true });
        var file = (await device.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.Single(f => f.Id == created.FileId);
        Assert.Equal("both", file.Location);
        Assert.Equal("synced", file.SyncStatus);
    }

    [Fact]
    public async Task Downloading_a_file_deleted_on_the_device_restores_it()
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
        (await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).EnsureSuccessStatusCode();

        var dl = (await (await device.PostAsync("/api/devices/device-1/files/file-1/download", null)).Content.ReadFromJsonAsync<DownloadUrlResponse>())!;
        Assert.Equal("test-files/file-1.bin", dl.RelativePath);

        // The next manifest is accepted again (the tombstone was lifted by the explicit restore).
        await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("file-1", 10 * MiB));
        var file = (await device.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.Single(f => f.Id == "file-1");
        Assert.Equal("both", file.Location);
    }

    [Fact]
    public async Task Devices_can_only_download_from_their_own_area()
    {
        var (device, _) = await _app.DeviceClientAsync();
        Assert.Equal(HttpStatusCode.NotFound, (await device.PostAsync("/api/devices/device-1/files/nope/download", null)).StatusCode);
        var dashboard = await _app.DashboardClientAsync();
        Assert.Equal(HttpStatusCode.Forbidden, (await dashboard.PostAsync("/api/devices/device-1/files/nope/download", null)).StatusCode);
    }
}

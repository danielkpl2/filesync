using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FileSync.Api.Storage;
using FileSync.Api.Tests.Infrastructure;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class StorageTests : IDisposable
{
    private const int MiB = 1024 * 1024;
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<(HttpClient Device, UploadJobDto Job, string UploadId)> StartedUploadAsync()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 10 * MiB));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 10 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        var start = await (await device.PostAsync($"/api/uploads/{job.JobId}/start", null)).Content.ReadFromJsonAsync<JsonElement>();
        return (device, job, start.GetProperty("uploadId").GetString()!);
    }

    [Fact]
    public async Task Storage_view_lists_tracked_and_orphan_uploads_and_lifecycle()
    {
        var (_, job, uploadId) = await StartedUploadAsync();
        var orphan = _app.Storage.AddOrphanUpload("device-sync/old-device/x/lost.bin");
        _app.Storage.Lifecycle = new LifecycleStatus(true, 2);
        var dashboard = await _app.DashboardClientAsync();

        var status = (await dashboard.GetFromJsonAsync<StorageStatusDto>("/api/storage"))!;

        Assert.Equal(2, status.Lifecycle.AbortIncompleteMultipartAfterDays);
        var tracked = status.MultipartUploads.Single(u => u.UploadId == uploadId);
        Assert.Equal(job.JobId, tracked.JobId);
        Assert.Equal("file-1.bin", tracked.Filename);
        Assert.Null(status.MultipartUploads.Single(u => u.UploadId == orphan).JobId);
    }

    [Fact]
    public async Task Only_orphan_uploads_can_be_aborted_from_the_storage_view()
    {
        var (device, _, uploadId) = await StartedUploadAsync();
        var orphan = _app.Storage.AddOrphanUpload("device-sync/old-device/x/lost.bin");
        var dashboard = await _app.DashboardClientAsync();
        var trackedKey = (await dashboard.GetFromJsonAsync<StorageStatusDto>("/api/storage"))!.MultipartUploads.Single(u => u.UploadId == uploadId).Key;

        Assert.Equal(HttpStatusCode.Forbidden, (await device.GetAsync("/api/storage")).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict,
            (await dashboard.PostAsJsonAsync("/api/storage/multipart-uploads/abort", new { key = trackedKey, uploadId })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await dashboard.PostAsJsonAsync("/api/storage/multipart-uploads/abort", new { key = "elsewhere/lost.bin", uploadId = orphan })).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent,
            (await dashboard.PostAsJsonAsync("/api/storage/multipart-uploads/abort", new { key = "device-sync/old-device/x/lost.bin", uploadId = orphan })).StatusCode);

        var remaining = (await dashboard.GetFromJsonAsync<StorageStatusDto>("/api/storage"))!.MultipartUploads;
        Assert.Equal([uploadId], remaining.Select(u => u.UploadId));
    }

    [Fact]
    public async Task Verify_rechecks_S3_and_unverifies_a_missing_object()
    {
        var (device, job, uploadId) = await StartedUploadAsync();
        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        _app.Storage.PutPart(uploadId, 2, 2 * MiB);
        (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).EnsureSuccessStatusCode();
        var dashboard = await _app.DashboardClientAsync();

        var ok = await (await dashboard.PostAsync("/api/devices/device-1/files/file-1/verify", null)).Content.ReadFromJsonAsync<JsonElement>();
        Assert.True(ok.GetProperty("sizeMatches").GetBoolean());

        _app.Storage.Objects.TryRemove(job.ObjectKey, out _);
        var missing = await (await dashboard.PostAsync("/api/devices/device-1/files/file-1/verify", null)).Content.ReadFromJsonAsync<JsonElement>();
        Assert.False(missing.GetProperty("exists").GetBoolean());

        var file = (await dashboard.GetFromJsonAsync<List<FileSync.Api.Devices.DeviceFileDto>>("/api/devices/device-1/files"))!.Single();
        Assert.Equal("waiting", file.SyncStatus);
        Assert.Equal("Cloud copy is missing from S3", file.LastError);
    }
}

using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FileSync.Api.Devices;
using FileSync.Api.Tests.Infrastructure;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class DeletionTests : IDisposable
{
    private const int MiB = 1024 * 1024;
    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<(HttpClient Device, UploadJobDto Job)> SyncedFileAsync(string fileId = "file-1", long size = 10 * MiB)
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File(fileId, size));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId, sizeBytes = size }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        var start = await (await device.PostAsync($"/api/uploads/{job.JobId}/start", null)).Content.ReadFromJsonAsync<JsonElement>();
        var uploadId = start.GetProperty("uploadId").GetString()!;
        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        _app.Storage.PutPart(uploadId, 2, size - 8 * MiB);
        (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).EnsureSuccessStatusCode();
        return (device, job);
    }

    private static async Task<DeviceFileDto?> FileAsync(HttpClient client, string fileId = "file-1") =>
        (await client.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.FirstOrDefault(f => f.Id == fileId);

    [Fact]
    public async Task Cloud_delete_removes_the_object_and_marks_the_file()
    {
        var (device, job) = await SyncedFileAsync();
        Assert.True(_app.Storage.Objects.ContainsKey(job.ObjectKey));

        var response = await device.DeleteAsync("/api/devices/device-1/files/file-1/cloud");
        response.EnsureSuccessStatusCode();

        Assert.False(_app.Storage.Objects.ContainsKey(job.ObjectKey));
        var file = (await FileAsync(device))!;
        Assert.Equal("waiting", file.SyncStatus);
        Assert.NotNull(file.CloudDeletedAt);
        Assert.Null(file.CloudObjectKey);
        Assert.True(file.IsPresentOnDevice);
    }

    [Fact]
    public async Task Dashboard_device_deletion_is_a_pending_request_until_the_device_reports_it()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 10 * MiB));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 10 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        (await device.PostAsync($"/api/uploads/{job.JobId}/start", null)).EnsureSuccessStatusCode();
        var dashboard = await _app.DashboardClientAsync();

        // Devices can't issue device commands; the dashboard can, repeatedly (idempotent).
        Assert.Equal(HttpStatusCode.Forbidden, (await device.PostAsync("/api/devices/device-1/files/file-1/delete-on-device", null)).StatusCode);
        (await dashboard.PostAsync("/api/devices/device-1/files/file-1/delete-on-device", null)).EnsureSuccessStatusCode();
        (await dashboard.PostAsync("/api/devices/device-1/files/file-1/delete-on-device", null)).EnsureSuccessStatusCode();

        // The device sees the request in sync-state; the active upload was aborted.
        var state = await device.GetFromJsonAsync<JsonElement>("/api/devices/device-1/sync-state");
        var remote = state.GetProperty("files").EnumerateArray().Single(f => f.GetProperty("id").GetString() == "file-1");
        Assert.NotEqual(JsonValueKind.Null, remote.GetProperty("deleteOnDeviceRequestedAt").ValueKind);
        Assert.Equal("aborted", (await device.GetFromJsonAsync<UploadJobDto>($"/api/uploads/{job.JobId}"))!.Status);

        // A manifest still listing the file (sent before the device acted) doesn't cancel the request.
        await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("file-1", 10 * MiB));
        Assert.NotNull((await FileAsync(dashboard))!.DeleteOnDeviceRequestedAt);

        // Once the device reports the deletion, the file leaves the inventory.
        (await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).EnsureSuccessStatusCode();
        Assert.Null(await FileAsync(dashboard));
    }

    [Fact]
    public async Task Cloud_delete_is_idempotent_and_allowed_from_dashboard()
    {
        await SyncedFileAsync();
        var dashboard = await _app.DashboardClientAsync();
        Assert.Equal(HttpStatusCode.OK, (await dashboard.DeleteAsync("/api/devices/device-1/files/file-1/cloud")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await dashboard.DeleteAsync("/api/devices/device-1/files/file-1/cloud")).StatusCode);
    }

    [Fact]
    public async Task Cloud_delete_aborts_an_in_progress_upload()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 20 * MiB));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 20 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        await device.PostAsync($"/api/uploads/{job.JobId}/start", null);

        (await device.DeleteAsync("/api/devices/device-1/files/file-1/cloud")).EnsureSuccessStatusCode();

        Assert.Empty(_app.Storage.ActiveUploadIds);
        Assert.Equal("aborted", (await device.GetFromJsonAsync<UploadJobDto>($"/api/uploads/{job.JobId}"))!.Status);
    }

    [Fact]
    public async Task Reuploading_after_cloud_delete_marks_the_file_synced_again()
    {
        var (device, _) = await SyncedFileAsync();
        await device.DeleteAsync("/api/devices/device-1/files/file-1/cloud");

        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 10 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        var uploadId = (await (await device.PostAsync($"/api/uploads/{job.JobId}/start", null)).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("uploadId").GetString()!;
        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        _app.Storage.PutPart(uploadId, 2, 2 * MiB);
        (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).EnsureSuccessStatusCode();

        var file = (await FileAsync(device))!;
        Assert.Equal("synced", file.SyncStatus);
        Assert.Null(file.CloudDeletedAt);
    }

    [Fact]
    public async Task Local_delete_hides_the_file_and_aborts_uploads()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 20 * MiB), TestApp.File("file-2", 1));
        var job = (await (await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "file-1", sizeBytes = 20 * MiB }))
            .Content.ReadFromJsonAsync<UploadJobDto>())!;
        await device.PostAsync($"/api/uploads/{job.JobId}/start", null);

        var response = await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null);
        response.EnsureSuccessStatusCode();
        // Idempotent.
        (await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).EnsureSuccessStatusCode();

        Assert.Null(await FileAsync(device));
        Assert.NotNull(await FileAsync(device, "file-2"));
        Assert.Empty(_app.Storage.ActiveUploadIds);
    }

    [Fact]
    public async Task Local_delete_keeps_the_cloud_copy()
    {
        var (device, job) = await SyncedFileAsync();
        (await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).EnsureSuccessStatusCode();
        Assert.True(_app.Storage.Objects.ContainsKey(job.ObjectKey));

        // Still listed as a cloud-only file, so it can be deleted from the cloud later; gone once that happens.
        var file = (await FileAsync(device))!;
        Assert.False(file.IsPresentOnDevice);
        Assert.Equal("synced", file.SyncStatus);
        (await device.DeleteAsync("/api/devices/device-1/files/file-1/cloud")).EnsureSuccessStatusCode();
        Assert.Null(await FileAsync(device));
    }

    [Fact]
    public async Task Stale_manifest_does_not_resurrect_a_deleted_file()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 1));
        await device.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null);

        await TestApp.PutManifestAsync(device, "device-1", "scan-old", true, TestApp.File("file-1", 1));

        Assert.Null(await FileAsync(device));
    }

    [Fact]
    public async Task Only_the_owning_device_can_report_local_deletion()
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File("file-1", 1));
        var (other, _) = await _app.DeviceClientAsync("device-2");
        var dashboard = await _app.DashboardClientAsync();

        Assert.Equal(HttpStatusCode.Forbidden, (await other.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await dashboard.PostAsync("/api/devices/device-1/files/file-1/deleted-locally", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await other.DeleteAsync("/api/devices/device-1/files/file-1/cloud")).StatusCode);
    }

    [Fact]
    public async Task Changed_content_makes_the_cloud_copy_outdated()
    {
        var (device, _) = await SyncedFileAsync();
        Assert.Equal("synced", (await FileAsync(device))!.SyncStatus);

        await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("file-1", 11 * MiB));

        Assert.Equal("waiting", (await FileAsync(device))!.SyncStatus);
    }

    [Fact]
    public async Task Deleting_unknown_file_returns_404()
    {
        var (device, _) = await _app.DeviceClientAsync();
        Assert.Equal(HttpStatusCode.NotFound, (await device.DeleteAsync("/api/devices/device-1/files/nope/cloud")).StatusCode);
    }
}

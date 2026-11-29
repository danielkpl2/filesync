using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FileSync.Api.Devices;
using FileSync.Api.Tests.Infrastructure;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class UploadTests : IDisposable
{
    private const int MiB = 1024 * 1024;
    private const long Size = 20L * MiB; // 3 parts of 8 MiB (last 4 MiB)

    private readonly TestApp _app = new();

    public void Dispose() => _app.Dispose();

    private async Task<HttpClient> DeviceWithFileAsync(string fileId = "file-1", long size = Size)
    {
        var (device, _) = await _app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "scan-1", true, TestApp.File(fileId, size));
        return device;
    }

    private static async Task<UploadJobDto> CreateJobAsync(HttpClient device, string fileId = "file-1", long size = Size)
    {
        var response = await device.PostAsJsonAsync("/api/uploads",
            new { deviceId = "device-1", fileId, filename = $"{fileId}.bin", sizeBytes = size, mimeType = "application/octet-stream" });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<UploadJobDto>())!;
    }

    private static async Task<JsonElement> StartAsync(HttpClient device, string jobId)
    {
        var response = await device.PostAsync($"/api/uploads/{jobId}/start", null);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private void PutAllParts(string uploadId, long size = Size, int partSize = 8 * MiB)
    {
        var count = (int)((size + partSize - 1) / partSize);
        for (var n = 1; n <= count; n++)
            _app.Storage.PutPart(uploadId, n, n < count ? partSize : size - (long)partSize * (count - 1));
    }

    [Fact]
    public async Task Upload_requires_file_reported_in_manifest()
    {
        var (device, _) = await _app.DeviceClientAsync();
        var response = await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "unknown", sizeBytes = 10 });
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Device_cannot_create_uploads_for_another_device()
    {
        var device = await DeviceWithFileAsync();
        var response = await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-2", fileId = "file-1", sizeBytes = 10 });
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public async Task Upload_rejects_files_over_max_size()
    {
        using var app = new TestApp(new() { ["MAX_FILE_SIZE_BYTES"] = "1000" });
        var (device, _) = await app.DeviceClientAsync();
        await TestApp.PutManifestAsync(device, "device-1", "s", true, TestApp.File("big", 2000));
        var response = await device.PostAsJsonAsync("/api/uploads", new { deviceId = "device-1", fileId = "big", sizeBytes = 2000 });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Creating_a_job_twice_returns_the_same_job()
    {
        var device = await DeviceWithFileAsync();
        var first = await CreateJobAsync(device);
        var second = await CreateJobAsync(device);
        Assert.Equal(first.JobId, second.JobId);
        Assert.Equal("device-sync/device-1/file-1/file-1.bin", first.ObjectKey);
    }

    [Fact]
    public async Task Concurrent_job_creation_yields_one_job()
    {
        var device = await DeviceWithFileAsync();
        var jobs = await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => CreateJobAsync(device)));
        Assert.Single(jobs.Select(j => j.JobId).Distinct());
    }

    [Fact]
    public async Task Start_is_idempotent_and_creates_one_multipart_upload()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var a = await StartAsync(device, job.JobId);
        var b = await StartAsync(device, job.JobId);

        Assert.Equal(a.GetProperty("uploadId").GetString(), b.GetProperty("uploadId").GetString());
        Assert.Equal(1, _app.Storage.CreateCalls);
        Assert.Equal(8 * MiB, a.GetProperty("partSizeBytes").GetInt32());
        Assert.Equal(3, a.GetProperty("partCount").GetInt32());
    }

    [Fact]
    public async Task Part_urls_default_to_all_parts_and_validate_numbers()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);

        var notStarted = await device.PostAsJsonAsync($"/api/uploads/{job.JobId}/parts/urls", new { });
        Assert.Equal(HttpStatusCode.Conflict, notStarted.StatusCode);

        await StartAsync(device, job.JobId);
        var all = await device.PostAsJsonAsync($"/api/uploads/{job.JobId}/parts/urls", new { });
        var urls = (await all.Content.ReadFromJsonAsync<PartUrlsResponse>())!;
        Assert.Equal([1, 2, 3], urls.Parts.Select(p => p.PartNumber));
        Assert.All(urls.Parts, p => Assert.True(p.ExpiresAt > DateTime.UtcNow.AddHours(23)));

        var invalid = await device.PostAsJsonAsync($"/api/uploads/{job.JobId}/parts/urls", new { partNumbers = new[] { 0, 4 } });
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
    }

    [Fact]
    public async Task Full_upload_flow_marks_file_synced()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var uploadId = (await StartAsync(device, job.JobId)).GetProperty("uploadId").GetString()!;

        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        var ack = await device.PostAsJsonAsync($"/api/uploads/{job.JobId}/parts/1/ack", new { etag = "\"etag-1\"" });
        var reconcile = (await ack.Content.ReadFromJsonAsync<ReconcileResponse>())!;
        Assert.Equal(8L * MiB, reconcile.Job.UploadedBytes);
        Assert.Equal([2, 3], reconcile.MissingPartNumbers);

        var dashboard = await _app.DashboardClientAsync();
        var uploading = (await dashboard.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.Single();
        Assert.Equal("uploading", uploading.SyncStatus);
        Assert.Equal(0.4, uploading.Progress, 2);

        PutAllParts(uploadId);
        var complete = await device.PostAsync($"/api/uploads/{job.JobId}/complete", null);
        complete.EnsureSuccessStatusCode();
        Assert.Equal("completed", (await complete.Content.ReadFromJsonAsync<UploadJobDto>())!.Status);
        Assert.Equal(Size, _app.Storage.Objects[job.ObjectKey]);

        var synced = (await dashboard.GetFromJsonAsync<List<DeviceFileDto>>("/api/devices/device-1/files"))!.Single();
        Assert.Equal("synced", synced.SyncStatus);
        Assert.Equal(job.ObjectKey, synced.CloudObjectKey);
        Assert.NotNull(synced.CloudVerifiedAt);

        // Completing again is idempotent.
        Assert.Equal(HttpStatusCode.OK, (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).StatusCode);
    }

    [Fact]
    public async Task Complete_with_missing_parts_is_rejected()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var uploadId = (await StartAsync(device, job.JobId)).GetProperty("uploadId").GetString()!;
        _app.Storage.PutPart(uploadId, 1, 8 * MiB);
        _app.Storage.PutPart(uploadId, 3, 4 * MiB);

        var response = await device.PostAsync($"/api/uploads/{job.JobId}/complete", null);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("Missing parts: 2", await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Lost_completion_response_is_recovered_via_head_object()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var uploadId = (await StartAsync(device, job.JobId)).GetProperty("uploadId").GetString()!;
        PutAllParts(uploadId);
        _app.Storage.CompleteBehindTheScenes(uploadId);

        var response = await device.PostAsync($"/api/uploads/{job.JobId}/complete", null);
        response.EnsureSuccessStatusCode();
        Assert.Equal("completed", (await response.Content.ReadFromJsonAsync<UploadJobDto>())!.Status);
    }

    [Fact]
    public async Task Expired_multipart_upload_marks_job_failed_and_allows_new_job()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var uploadId = (await StartAsync(device, job.JobId)).GetProperty("uploadId").GetString()!;
        _app.Storage.ExpireUpload(uploadId);

        var reconcile = await device.PostAsync($"/api/uploads/{job.JobId}/reconcile", null);
        Assert.Equal("failed", (await reconcile.Content.ReadFromJsonAsync<ReconcileResponse>())!.Job.Status);

        var next = await CreateJobAsync(device);
        Assert.NotEqual(job.JobId, next.JobId);
    }

    [Fact]
    public async Task Abort_cancels_the_multipart_upload()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var uploadId = (await StartAsync(device, job.JobId)).GetProperty("uploadId").GetString()!;

        var response = await device.PostAsync($"/api/uploads/{job.JobId}/abort", null);
        Assert.Equal("aborted", (await response.Content.ReadFromJsonAsync<UploadJobDto>())!.Status);
        Assert.DoesNotContain(uploadId, _app.Storage.ActiveUploadIds);
        Assert.Equal(HttpStatusCode.Conflict, (await device.PostAsync($"/api/uploads/{job.JobId}/start", null)).StatusCode);
    }

    [Fact]
    public async Task Changed_file_size_supersedes_active_job()
    {
        var device = await DeviceWithFileAsync();
        var first = await CreateJobAsync(device);
        await StartAsync(device, first.JobId);

        await TestApp.PutManifestAsync(device, "device-1", "scan-2", true, TestApp.File("file-1", Size + 1));
        var second = await CreateJobAsync(device, size: Size + 1);

        Assert.NotEqual(first.JobId, second.JobId);
        Assert.Equal(1, _app.Storage.AbortCalls);
        var old = await device.GetFromJsonAsync<UploadJobDto>($"/api/uploads/{first.JobId}");
        Assert.Equal("aborted", old!.Status);
    }

    [Fact]
    public async Task Zero_byte_file_uploads_as_single_part()
    {
        var device = await DeviceWithFileAsync("empty", 0);
        var job = await CreateJobAsync(device, "empty", 0);
        var started = await StartAsync(device, job.JobId);
        Assert.Equal(1, started.GetProperty("partCount").GetInt32());
        _app.Storage.PutPart(started.GetProperty("uploadId").GetString()!, 1, 0);
        (await device.PostAsync($"/api/uploads/{job.JobId}/complete", null)).EnsureSuccessStatusCode();
    }

    [Fact]
    public async Task Completion_token_allows_only_completing_its_own_job()
    {
        var device = await DeviceWithFileAsync();
        var job = await CreateJobAsync(device);
        var uploadId = (await StartAsync(device, job.JobId)).GetProperty("uploadId").GetString()!;
        var urls = (await (await device.PostAsJsonAsync($"/api/uploads/{job.JobId}/parts/urls", new { })).Content.ReadFromJsonAsync<PartUrlsResponse>())!;
        Assert.False(string.IsNullOrEmpty(urls.CompletionToken));
        PutAllParts(uploadId);

        var anonymous = _app.CreateClient();
        HttpRequestMessage Complete(string jobId, string? token)
        {
            var msg = new HttpRequestMessage(HttpMethod.Post, $"/api/uploads/{jobId}/complete-with-token");
            if (token is not null) msg.Headers.Add("X-Completion-Token", token);
            return msg;
        }

        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.SendAsync(Complete(job.JobId, null))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.SendAsync(Complete(job.JobId, urls.CompletionToken + "x"))).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.SendAsync(Complete("job_other", urls.CompletionToken))).StatusCode);

        var ok = await anonymous.SendAsync(Complete(job.JobId, urls.CompletionToken));
        ok.EnsureSuccessStatusCode();
        Assert.Equal("completed", (await ok.Content.ReadFromJsonAsync<UploadJobDto>())!.Status);
    }

    [Fact]
    public async Task Uploads_list_is_scoped_to_the_calling_device()
    {
        var device = await DeviceWithFileAsync();
        await CreateJobAsync(device);
        var (other, _) = await _app.DeviceClientAsync("device-2");

        Assert.Single((await device.GetFromJsonAsync<List<UploadJobDto>>("/api/uploads"))!);
        Assert.Empty((await other.GetFromJsonAsync<List<UploadJobDto>>("/api/uploads?deviceId=device-1"))!);
    }
}

using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using FileSync.Api.Storage;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Uploads;

/// <summary>
/// Manages the S3 multipart upload lifecycle. S3 stays authoritative for accepted parts; the database
/// only caches aggregate progress and job state.
/// </summary>
public sealed class UploadService(
    AppDbContext db,
    IObjectStorage storage,
    AppOptions options,
    TimeProvider time,
    KeyedLock locks,
    CloudInventory inventory,
    ILogger<UploadService> logger)
{
    private DateTime Now => time.GetUtcNow().UtcDateTime;

    /// <summary>Creates a job, or returns the existing active job for the same (device, file).</summary>
    public async Task<UploadJob> CreateAsync(CreateUploadRequest req, CancellationToken ct)
    {
        var deviceId = Ids.Require(req.DeviceId, "deviceId");
        var fileId = Ids.Require(req.FileId, "fileId");
        if (req.SizeBytes < 0) throw ApiException.BadRequest("sizeBytes must not be negative");
        if (req.SizeBytes > options.MaxFileSizeBytes) throw ApiException.BadRequest($"File exceeds the maximum size of {options.MaxFileSizeBytes} bytes");

        using var _ = await locks.AcquireAsync($"file:{deviceId}/{fileId}", ct);

        var file = await db.DeviceFiles.FirstOrDefaultAsync(f => f.DeviceId == deviceId && f.Id == fileId, ct)
                   ?? throw ApiException.NotFound("File has not been reported in a manifest");

        var active = await db.UploadJobs.FirstOrDefaultAsync(j => j.DeviceId == deviceId && j.DeviceFileId == fileId &&
            (j.Status == JobStatuses.Queued || j.Status == JobStatuses.Uploading), ct);
        if (active is not null)
        {
            if (active.SizeBytes == req.SizeBytes) return active;
            // The file changed since the job was created; the old upload can never complete correctly.
            await AbortInternalAsync(active, "Superseded by a new upload request with a different size", ct);
        }

        var job = new UploadJob
        {
            Id = "job_" + Guid.NewGuid().ToString("N"),
            DeviceId = deviceId,
            DeviceFileId = fileId,
            Bucket = storage.Bucket,
            ObjectKey = UploadPlanning.ObjectKey(options.S3Prefix, deviceId, fileId, req.Filename ?? file.Filename),
            SizeBytes = req.SizeBytes,
            MimeType = string.IsNullOrWhiteSpace(req.MimeType) ? file.MimeType : req.MimeType.Trim(),
            ChecksumSha256 = req.ChecksumSha256,
            Status = JobStatuses.Queued,
            CreatedAt = Now,
            UpdatedAt = Now,
        };
        if (string.IsNullOrWhiteSpace(job.MimeType)) job.MimeType = "application/octet-stream";
        db.UploadJobs.Add(job);
        await db.SaveChangesAsync(ct);
        return job;
    }

    public async Task<UploadJob> GetAsync(string jobId, CancellationToken ct) =>
        await db.UploadJobs.FirstOrDefaultAsync(j => j.Id == jobId, ct) ?? throw ApiException.NotFound("Upload job not found");

    public Task<List<UploadJob>> ListAsync(string? deviceId, string? status, CancellationToken ct) =>
        db.UploadJobs.AsNoTracking()
            .Where(j => (deviceId == null || j.DeviceId == deviceId) && (status == null || j.Status == status))
            .OrderByDescending(j => j.CreatedAt)
            .Take(500)
            .ToListAsync(ct);

    /// <summary>Starts the S3 multipart upload. Repeated calls return the same upload.</summary>
    public async Task<UploadJob> StartAsync(UploadJob job, CancellationToken ct)
    {
        using var _ = await locks.AcquireAsync($"job:{job.Id}", ct);
        await db.Entry(job).ReloadAsync(ct);

        if (job.Status == JobStatuses.Uploading && job.S3UploadId is not null) return job;
        if (job.Status != JobStatuses.Queued) throw ApiException.Conflict($"Upload job is {job.Status}");

        var (partSize, partCount) = UploadPlanning.PlanParts(job.SizeBytes, options.PartSizeBytes);
        job.S3UploadId = await storage.CreateMultipartUploadAsync(job.ObjectKey, job.MimeType, ct);
        job.PartSizeBytes = partSize;
        job.PartCount = partCount;
        job.Status = JobStatuses.Uploading;
        job.UpdatedAt = Now;
        // Persist the upload ID before returning it so retries never create a second multipart upload.
        await db.SaveChangesAsync(ct);
        return job;
    }

    public PartUrlsResponse GetPartUrls(UploadJob job, IReadOnlyCollection<int>? partNumbers)
    {
        if (job.Status != JobStatuses.Uploading || job.S3UploadId is null || job.PartCount is not { } count)
            throw ApiException.Conflict("Upload has not been started");

        var numbers = partNumbers is { Count: > 0 } ? partNumbers.Distinct().Order().ToList() : Enumerable.Range(1, count).ToList();
        if (numbers.Any(n => n < 1 || n > count)) throw ApiException.BadRequest($"Part numbers must be between 1 and {count}");

        var expires = Now.AddHours(options.PresignedUrlLifetimeHours);
        return new PartUrlsResponse(numbers
            .Select(n => new PartUrl(n, storage.GetUploadPartUrl(job.ObjectKey, job.S3UploadId, n, expires), expires))
            .ToList());
    }

    /// <summary>Refreshes durable progress from S3 ListParts.</summary>
    public async Task<ReconcileResponse> ReconcileAsync(UploadJob job, CancellationToken ct)
    {
        if (job.S3UploadId is null || job.PartCount is not { } count)
            return new ReconcileResponse(ToDto(job), [], []);
        if (job.Status != JobStatuses.Uploading)
            return new ReconcileResponse(ToDto(job), job.Status == JobStatuses.Completed ? Enumerable.Range(1, count).ToList() : [], []);

        IReadOnlyList<UploadedPart> parts;
        try
        {
            parts = await storage.ListPartsAsync(job.ObjectKey, job.S3UploadId, ct);
        }
        catch (MultipartUploadNotFoundException)
        {
            // Either it completed (and the response was lost) or it was aborted/expired.
            await ResolveMissingUploadAsync(job, ct);
            return await ReconcileAsync(job, ct);
        }

        job.UploadedBytes = parts.Sum(p => p.Size);
        job.LastProgressAt = Now;
        job.UpdatedAt = Now;
        await db.SaveChangesAsync(ct);

        var uploaded = parts.Select(p => p.PartNumber).ToList();
        var missing = Enumerable.Range(1, count).Except(uploaded).ToList();
        return new ReconcileResponse(ToDto(job), uploaded, missing);
    }

    /// <summary>Completes the upload after verifying all parts against S3, then verifies the object.</summary>
    public async Task<UploadJob> CompleteAsync(UploadJob job, CancellationToken ct)
    {
        using var _ = await locks.AcquireAsync($"job:{job.Id}", ct);
        await db.Entry(job).ReloadAsync(ct);

        if (job.Status == JobStatuses.Completed) return job;
        if (job.Status != JobStatuses.Uploading || job.S3UploadId is null || job.PartCount is not { } count)
            throw ApiException.Conflict($"Upload job is {job.Status}");

        IReadOnlyList<UploadedPart> parts;
        try
        {
            parts = await storage.ListPartsAsync(job.ObjectKey, job.S3UploadId, ct);
        }
        catch (MultipartUploadNotFoundException)
        {
            await ResolveMissingUploadAsync(job, ct);
            return job.Status == JobStatuses.Completed ? job : throw ApiException.Conflict(job.LastError ?? "Upload no longer exists");
        }

        var numbers = parts.Select(p => p.PartNumber).ToList();
        var total = parts.Sum(p => p.Size);
        if (!numbers.SequenceEqual(Enumerable.Range(1, count)) || total != job.SizeBytes)
        {
            job.UploadedBytes = total;
            job.UpdatedAt = Now;
            await db.SaveChangesAsync(ct);
            var missing = Enumerable.Range(1, count).Except(numbers).ToList();
            throw ApiException.Conflict(missing.Count > 0
                ? $"Missing parts: {string.Join(",", missing.Take(20))}{(missing.Count > 20 ? ",..." : "")}"
                : $"Uploaded size {total} does not match expected size {job.SizeBytes}");
        }

        string? versionId;
        try
        {
            versionId = await storage.CompleteMultipartUploadAsync(job.ObjectKey, job.S3UploadId, parts, ct);
        }
        catch (MultipartUploadNotFoundException)
        {
            await ResolveMissingUploadAsync(job, ct);
            return job.Status == JobStatuses.Completed ? job : throw ApiException.Conflict(job.LastError ?? "Upload no longer exists");
        }

        await MarkCompletedIfVerifiedAsync(job, versionId, ct);
        return job.Status == JobStatuses.Completed ? job : throw ApiException.Conflict(job.LastError ?? "Object verification failed");
    }

    public async Task<UploadJob> AbortAsync(UploadJob job, CancellationToken ct)
    {
        using var _ = await locks.AcquireAsync($"job:{job.Id}", ct);
        await db.Entry(job).ReloadAsync(ct);

        if (job.Status == JobStatuses.Completed) throw ApiException.Conflict("Upload already completed");
        if (job.Status is JobStatuses.Aborted) return job;
        await AbortInternalAsync(job, null, ct);
        return job;
    }

    /// <summary>Aborts any active (queued/uploading) job for the file. Used before deleting a file.</summary>
    public async Task AbortActiveForFileAsync(string deviceId, string fileId, string reason, CancellationToken ct)
    {
        using var _ = await locks.AcquireAsync($"file:{deviceId}/{fileId}", ct);
        var active = await db.UploadJobs.Where(j => j.DeviceId == deviceId && j.DeviceFileId == fileId &&
            (j.Status == JobStatuses.Queued || j.Status == JobStatuses.Uploading)).ToListAsync(ct);
        foreach (var job in active) await AbortInternalAsync(job, reason, ct);
    }

    private async Task AbortInternalAsync(UploadJob job, string? reason, CancellationToken ct)
    {
        if (job.S3UploadId is not null) await storage.AbortMultipartUploadAsync(job.ObjectKey, job.S3UploadId, ct);
        job.Status = JobStatuses.Aborted;
        job.LastError = reason;
        job.UpdatedAt = Now;
        await db.SaveChangesAsync(ct);
    }

    private async Task ResolveMissingUploadAsync(UploadJob job, CancellationToken ct)
    {
        await MarkCompletedIfVerifiedAsync(job, null, ct);
        if (job.Status == JobStatuses.Completed) return;

        logger.LogWarning("Multipart upload for job {JobId} no longer exists and no matching object was found", job.Id);
        job.Status = JobStatuses.Failed;
        job.LastError = "Multipart upload no longer exists in S3 (aborted or expired); start a new upload";
        job.UpdatedAt = Now;
        await db.SaveChangesAsync(ct);
    }

    private async Task MarkCompletedIfVerifiedAsync(UploadJob job, string? versionId, CancellationToken ct)
    {
        var head = await storage.HeadObjectAsync(job.ObjectKey, ct);
        if (head is null || head.ContentLength != job.SizeBytes)
        {
            job.LastError = head is null ? "Object not found after completion" : $"Object size {head.ContentLength} does not match expected {job.SizeBytes}";
            job.UpdatedAt = Now;
            await db.SaveChangesAsync(ct);
            return;
        }

        job.Status = JobStatuses.Completed;
        job.UploadedBytes = job.SizeBytes;
        job.CompletedAt = job.LastProgressAt = job.UpdatedAt = Now;
        job.LastError = null;

        var file = await db.DeviceFiles.FirstOrDefaultAsync(f => f.DeviceId == job.DeviceId && f.Id == job.DeviceFileId, ct);
        if (file is not null)
        {
            file.CloudObjectKey = job.ObjectKey;
            file.CloudObjectVersionId = versionId ?? head.VersionId;
            file.CloudVerifiedAt = Now;
            file.CloudETag = head.ETag;
            file.CloudDeletedAt = null;
            file.LastError = null;
        }
        await inventory.RecordAsync(job.ObjectKey, head.ContentLength, head.ETag, versionId ?? head.VersionId, ct);
        await db.SaveChangesAsync(ct);
    }

    public static UploadJobDto ToDto(UploadJob j) => new(
        j.Id, j.DeviceId, j.DeviceFileId, j.ObjectKey, j.Status, j.SizeBytes, j.S3UploadId, j.PartSizeBytes, j.PartCount,
        j.UploadedBytes, UploadPlanning.Progress(j.UploadedBytes, j.SizeBytes), j.CreatedAt, j.UpdatedAt, j.CompletedAt,
        j.LastProgressAt, j.LastError);
}

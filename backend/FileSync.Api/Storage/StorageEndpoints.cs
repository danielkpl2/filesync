using FileSync.Api.Auth;
using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Storage;

public sealed record MultipartUploadDto(
    string Key,
    string UploadId,
    DateTime InitiatedAt,
    /// <summary>The upload job tracking it, if any. Untracked ("orphan") uploads only cost storage until aborted.</summary>
    string? JobId,
    string? JobStatus,
    string? DeviceId,
    string? Filename);

public sealed record StorageStatusDto(string Bucket, string Prefix, LifecycleStatus Lifecycle, List<MultipartUploadDto> MultipartUploads);

public sealed record AbortOrphanRequest(string Key, string UploadId);

/// <summary>Dashboard view of S3 state (design spec sections 10 and 11): incomplete uploads and lifecycle cleanup.</summary>
public static class StorageEndpoints
{
    public static void MapStorageEndpoints(this IEndpointRouteBuilder app)
    {
        var storage = app.MapGroup("/api/storage").RequireAuthorization(AuthSetup.DashboardPolicy);

        storage.MapGet("/", async (IObjectStorage s3, AppOptions options, AppDbContext db, CancellationToken ct) =>
        {
            var uploads = await s3.ListMultipartUploadsAsync(options.S3Prefix, ct);
            var ids = uploads.Select(u => u.UploadId).ToList();
            var jobs = await db.UploadJobs.Where(j => j.S3UploadId != null && ids.Contains(j.S3UploadId)).ToListAsync(ct);
            var files = await db.DeviceFiles
                .Where(f => jobs.Select(j => j.DeviceFileId).Contains(f.Id))
                .ToDictionaryAsync(f => (f.DeviceId, f.Id), f => f.Filename, ct);
            var dtos = uploads
                .Select(u =>
                {
                    var job = jobs.FirstOrDefault(j => j.S3UploadId == u.UploadId);
                    var filename = job is null ? null : files.GetValueOrDefault((job.DeviceId, job.DeviceFileId));
                    return new MultipartUploadDto(u.Key, u.UploadId, u.InitiatedAt, job?.Id, job?.Status, job?.DeviceId, filename);
                })
                .OrderBy(u => u.InitiatedAt)
                .ToList();
            return new StorageStatusDto(s3.Bucket, options.S3Prefix, await s3.GetLifecycleStatusAsync(options.S3Prefix, ct), dtos);
        });

        // Re-lists the sync prefix now instead of waiting for the periodic refresh.
        storage.MapPost("/inventory/refresh", async (CloudInventory inventory, CancellationToken ct) =>
        {
            var (upserted, removed) = await inventory.RefreshAsync(ct);
            return new { upserted, removed };
        });

        // Aborts an incomplete upload no active job is using. Tracked uploads are cancelled via their job instead.
        storage.MapPost("/multipart-uploads/abort", async (AbortOrphanRequest req, IObjectStorage s3, AppOptions options, AppDbContext db, CancellationToken ct) =>
        {
            if (!req.Key.StartsWith(options.S3Prefix, StringComparison.Ordinal)) throw ApiException.BadRequest("Key is outside the sync prefix");
            var active = await db.UploadJobs.AnyAsync(j => j.S3UploadId == req.UploadId &&
                (j.Status == JobStatuses.Uploading || j.Status == JobStatuses.Queued), ct);
            if (active) throw ApiException.Conflict("This upload belongs to an active job; cancel the job instead");
            await s3.AbortMultipartUploadAsync(req.Key, req.UploadId, ct);
            return Results.NoContent();
        });
    }
}

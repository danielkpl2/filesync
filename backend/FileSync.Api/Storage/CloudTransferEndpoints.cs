using System.Security.Claims;
using FileSync.Api.Auth;
using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using FileSync.Api.Uploads;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Storage;

/// <param name="FileId">Set to replace an existing file in the device's area with a new version (same key).</param>
public sealed record CreateCloudUploadRequest(string? Filename, long SizeBytes, string? MimeType, string? FileId = null);

public sealed record KeepBothResponse(string CopyFileId, string CopyFilename);

public sealed record CloudUploadPart(int PartNumber, string Url);

public sealed record CloudUploadDto(
    string Id,
    string DeviceId,
    string FileId,
    string ObjectKey,
    string Filename,
    long SizeBytes,
    int PartSizeBytes,
    int PartCount,
    string Status,
    List<CloudUploadPart>? Parts = null);

public sealed record DownloadUrlResponse(
    string FileId,
    string Url,
    DateTime ExpiresAt,
    long SizeBytes,
    string? ETag,
    string Filename,
    /// <summary>Where to store the file on the device, relative to the sync folder.</summary>
    string RelativePath);

/// <summary>
/// Transfers between the cloud and a device's area that don't originate from the device's own uploads
/// (design spec 20.0, phase 2b): dashboard uploads into a device's area, and device downloads.
/// File bytes always go directly between the client and S3 via presigned URLs.
/// </summary>
public static class CloudTransferEndpoints
{
    public static void MapCloudTransferEndpoints(this IEndpointRouteBuilder app)
    {
        var dashboard = app.MapGroup("/api").RequireAuthorization(AuthSetup.DashboardPolicy);

        dashboard.MapPost("/devices/{deviceId}/cloud-uploads", async (string deviceId, CreateCloudUploadRequest req, AppDbContext db,
            IObjectStorage s3, AppOptions options, TimeProvider time, CancellationToken ct) =>
        {
            if (!await db.Devices.AnyAsync(d => d.Id == deviceId, ct)) throw ApiException.NotFound("Device not found");
            if (req.SizeBytes <= 0 || req.SizeBytes > options.MaxFileSizeBytes) throw ApiException.BadRequest("Invalid file size");
            string fileId, key, filename;
            if (req.FileId is { Length: > 0 } existingId)
            {
                // Replace: upload a new version to the existing object key, so the device sees the cloud copy changed.
                var existing = await db.CloudObjects.FirstOrDefaultAsync(o => o.DeviceId == deviceId && o.FileId == existingId, ct)
                    ?? throw ApiException.NotFound("File is not in this device's cloud area");
                (fileId, key, filename) = (existing.FileId, existing.Key, existing.Filename);
            }
            else
            {
                filename = UploadPlanning.SafeFilename(req.Filename);
                fileId = $"web-{Guid.NewGuid():N}";
                key = UploadPlanning.ObjectKey(options.S3Prefix, deviceId, fileId, filename);
            }
            var mime = string.IsNullOrWhiteSpace(req.MimeType) ? MimeTypes.Guess(filename) : req.MimeType.Trim();
            var (partSize, partCount) = UploadPlanning.PlanParts(req.SizeBytes, options.PartSizeBytes);
            var upload = new CloudUpload
            {
                Id = $"cu_{Guid.NewGuid():N}",
                DeviceId = deviceId,
                FileId = fileId,
                ObjectKey = key,
                Filename = filename,
                SizeBytes = req.SizeBytes,
                MimeType = mime,
                S3UploadId = await s3.CreateMultipartUploadAsync(key, mime, ct),
                PartSizeBytes = partSize,
                PartCount = partCount,
                CreatedAt = time.GetUtcNow().UtcDateTime,
            };
            db.CloudUploads.Add(upload);
            await db.SaveChangesAsync(ct);
            var expires = time.GetUtcNow().UtcDateTime.AddHours(options.PresignedUrlLifetimeHours);
            var parts = Enumerable.Range(1, partCount)
                .Select(n => new CloudUploadPart(n, s3.GetUploadPartUrl(key, upload.S3UploadId, n, expires)))
                .ToList();
            return ToDto(upload) with { Parts = parts };
        });

        // Completes after the browser has PUT every part: S3 is checked with ListParts, then the object with HeadObject.
        dashboard.MapPost("/cloud-uploads/{id}/complete", async (string id, AppDbContext db, IObjectStorage s3, CloudInventory inventory,
            TimeProvider time, CancellationToken ct) =>
        {
            var upload = await db.CloudUploads.FindAsync([id], ct) ?? throw ApiException.NotFound("Upload not found");
            if (upload.Status == JobStatuses.Completed) return ToDto(upload);
            if (upload.Status != JobStatuses.Uploading) throw ApiException.Conflict($"Upload is {upload.Status}");

            var parts = await s3.ListPartsAsync(upload.ObjectKey, upload.S3UploadId, ct);
            var missing = Enumerable.Range(1, upload.PartCount).Except(parts.Select(p => p.PartNumber)).ToList();
            if (missing.Count > 0) throw ApiException.Conflict($"Missing parts: {string.Join(",", missing)}");
            var versionId = await s3.CompleteMultipartUploadAsync(upload.ObjectKey, upload.S3UploadId, parts.OrderBy(p => p.PartNumber).ToList(), ct);
            var head = await s3.HeadObjectAsync(upload.ObjectKey, ct);
            if (head is null || head.ContentLength != upload.SizeBytes) throw ApiException.Conflict("Uploaded object failed verification");

            await inventory.RecordAsync(upload.ObjectKey, head.ContentLength, head.ETag, versionId ?? head.VersionId, ct);
            upload.Status = JobStatuses.Completed;
            upload.CompletedAt = time.GetUtcNow().UtcDateTime;
            await db.SaveChangesAsync(ct);
            return ToDto(upload);
        });

        dashboard.MapPost("/cloud-uploads/{id}/abort", async (string id, AppDbContext db, IObjectStorage s3, CancellationToken ct) =>
        {
            var upload = await db.CloudUploads.FindAsync([id], ct) ?? throw ApiException.NotFound("Upload not found");
            if (upload.Status != JobStatuses.Uploading) return ToDto(upload);
            await s3.AbortMultipartUploadAsync(upload.ObjectKey, upload.S3UploadId, ct);
            upload.Status = JobStatuses.Aborted;
            await db.SaveChangesAsync(ct);
            return ToDto(upload);
        });

        // Conflict resolution "keep both": copy the current cloud version to a new file in the device's area,
        // named "name (cloud copy).ext". The device then downloads the copy and uploads its own version over the
        // original. Server-side copy, so the bytes don't go through the backend or the phone's upload.
        app.MapPost("/api/devices/{deviceId}/files/{fileId}/keep-both", async (string deviceId, string fileId, ClaimsPrincipal user,
            AppDbContext db, IObjectStorage s3, CloudInventory inventory, AppOptions options, CancellationToken ct) =>
        {
            user.EnsureCanAccessDevice(deviceId);
            var source = await db.CloudObjects.FirstOrDefaultAsync(o => o.DeviceId == deviceId && o.FileId == fileId, ct)
                ?? throw ApiException.NotFound("File is not in this device's cloud area");
            var ext = Path.GetExtension(source.Filename);
            var copyName = UploadPlanning.SafeFilename($"{Path.GetFileNameWithoutExtension(source.Filename)} (cloud copy){ext}");
            var copyId = $"web-{Guid.NewGuid():N}";
            var copyKey = UploadPlanning.ObjectKey(options.S3Prefix, deviceId, copyId, copyName);
            var etag = await s3.CopyObjectAsync(source.Key, copyKey, ct);
            await inventory.RecordAsync(copyKey, source.SizeBytes, etag, null, ct);
            await db.SaveChangesAsync(ct);
            return new KeepBothResponse(copyId, copyName);
        });

        // A device asks to download a file from its own cloud area. Requesting a download of a file the user deleted
        // on the device is an explicit restore, so its tombstone is lifted and the next manifest is accepted again.
        app.MapPost("/api/devices/{deviceId}/files/{fileId}/download", async (string deviceId, string fileId, ClaimsPrincipal user,
            AppDbContext db, IObjectStorage s3, AppOptions options, TimeProvider time, CancellationToken ct) =>
        {
            user.EnsureIsDevice(deviceId);
            var obj = await db.CloudObjects.FirstOrDefaultAsync(o => o.DeviceId == deviceId && o.FileId == fileId, ct)
                ?? throw ApiException.NotFound("File is not in this device's cloud area");
            var file = await db.DeviceFiles.FirstOrDefaultAsync(f => f.DeviceId == deviceId && f.Id == fileId, ct);
            if (file?.DeletedOnDeviceAt is not null)
            {
                file.DeletedOnDeviceAt = null;
                file.DeleteOnDeviceRequestedAt = null;
                await db.SaveChangesAsync(ct);
            }
            var expires = time.GetUtcNow().UtcDateTime.AddHours(options.PresignedUrlLifetimeHours);
            return new DownloadUrlResponse(fileId, s3.GetDownloadUrl(obj.Key, expires), expires, obj.SizeBytes, obj.ETag, obj.Filename,
                file?.RelativePath ?? $"cloud/{obj.Filename}");
        }).RequireAuthorization(AuthSetup.DevicePolicy);
    }

    private static CloudUploadDto ToDto(CloudUpload u) =>
        new(u.Id, u.DeviceId, u.FileId, u.ObjectKey, u.Filename, u.SizeBytes, u.PartSizeBytes, u.PartCount, u.Status);
}

using FileSync.Api.Common;
using FileSync.Api.Data;
using FileSync.Api.Storage;
using FileSync.Api.Uploads;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Devices;

/// <summary>Explicit, user-initiated deletions (design spec section 17). Never inferred from manifests.</summary>
public sealed class FileDeletionService(
    AppDbContext db,
    IObjectStorage storage,
    UploadService uploads,
    TimeProvider time,
    CloudInventory inventory,
    ILogger<FileDeletionService> logger)
{
    /// <summary>Records that the device deleted its local copy. Idempotent; aborts any active upload.</summary>
    public async Task<DeviceFile> MarkDeletedLocallyAsync(string deviceId, string fileId, CancellationToken ct)
    {
        var file = await FindAsync(deviceId, fileId, ct);
        await uploads.AbortActiveForFileAsync(deviceId, fileId, "File deleted on device", ct);
        file.IsPresentOnDevice = false;
        file.DeletedOnDeviceAt ??= time.GetUtcNow().UtcDateTime;
        file.LastReportedAt = time.GetUtcNow().UtcDateTime;
        await db.SaveChangesAsync(ct);
        return file;
    }

    /// <summary>
    /// Dashboard-initiated device deletion: records a pending request that the device picks up from sync-state.
    /// Any active upload is aborted (uploading a file that is about to be deleted is pointless). Idempotent.
    /// </summary>
    public async Task<DeviceFile> RequestDeviceDeletionAsync(string deviceId, string fileId, CancellationToken ct)
    {
        var file = await FindAsync(deviceId, fileId, ct);
        if (file.DeletedOnDeviceAt is not null) return file;
        await uploads.AbortActiveForFileAsync(deviceId, fileId, "Deletion requested from dashboard", ct);
        file.DeleteOnDeviceRequestedAt ??= time.GetUtcNow().UtcDateTime;
        await db.SaveChangesAsync(ct);
        return file;
    }

    /// <summary>
    /// Deletes the file's S3 object (aborting any active upload first) and verifies it is gone. Idempotent:
    /// deleting a file that is not in the cloud succeeds.
    /// </summary>
    public async Task<DeviceFile> DeleteFromCloudAsync(string deviceId, string fileId, CancellationToken ct)
    {
        var file = await FindAsync(deviceId, fileId, ct);
        await uploads.AbortActiveForFileAsync(deviceId, fileId, "File deleted from cloud", ct);

        // The verified object key, plus keys of completed jobs (covers a completion whose verification was lost).
        var keys = await db.UploadJobs
            .Where(j => j.DeviceId == deviceId && j.DeviceFileId == fileId && j.Status == JobStatuses.Completed)
            .Select(j => j.ObjectKey)
            .ToListAsync(ct);
        if (file.CloudObjectKey is not null) keys.Add(file.CloudObjectKey);

        foreach (var key in keys.Distinct())
        {
            await storage.DeleteObjectAsync(key, ct);
            if (await storage.HeadObjectAsync(key, ct) is not null)
                throw new ApiException(StatusCodes.Status502BadGateway, "Object still exists after deletion");
            logger.LogInformation("Deleted cloud object for device {DeviceId} file {FileId}", deviceId, fileId);
        }

        await inventory.RemoveAsync(keys, ct);
        file.CloudObjectKey = null;
        file.CloudObjectVersionId = null;
        file.CloudVerifiedAt = null;
        file.CloudDeletedAt = time.GetUtcNow().UtcDateTime;
        await db.SaveChangesAsync(ct);
        return file;
    }

    private async Task<DeviceFile> FindAsync(string deviceId, string fileId, CancellationToken ct) =>
        await db.DeviceFiles.FirstOrDefaultAsync(f => f.DeviceId == deviceId && f.Id == fileId, ct)
        ?? throw ApiException.NotFound("File not found");
}

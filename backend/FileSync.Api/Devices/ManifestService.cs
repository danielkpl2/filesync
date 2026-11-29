using FileSync.Api.Common;
using FileSync.Api.Data;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Devices;

public sealed class ManifestService(AppDbContext db, TimeProvider time)
{
    public const int MaxFilesPerBatch = 1000;

    /// <summary>
    /// Idempotently upserts reported files. Files not seen in a scan are only marked absent when the final
    /// batch of that scan arrives; partial manifests never imply deletion.
    /// </summary>
    public async Task<ManifestResponse> ApplyAsync(string deviceId, ManifestRequest req, CancellationToken ct)
    {
        var scanId = Ids.Require(req.ScanId, "scanId");
        var files = req.Files ?? [];
        if (files.Count > MaxFilesPerBatch) throw ApiException.BadRequest($"At most {MaxFilesPerBatch} files per batch");
        foreach (var f in files) Validate(f);
        if (files.Select(f => f.Id).Distinct().Count() != files.Count) throw ApiException.BadRequest("Duplicate file ids in batch");

        var device = await db.Devices.FirstOrDefaultAsync(d => d.Id == deviceId, ct)
                     ?? throw ApiException.NotFound("Device not found");
        var now = time.GetUtcNow().UtcDateTime;

        var ids = files.Select(f => f.Id!).ToList();
        var existing = await db.DeviceFiles.Where(f => f.DeviceId == deviceId && ids.Contains(f.Id)).ToDictionaryAsync(f => f.Id, ct);

        foreach (var m in files)
        {
            // Tombstoned files stay deleted: a late or replayed manifest must not resurrect them.
            if (existing.TryGetValue(m.Id!, out var tombstoned) && tombstoned.DeletedOnDeviceAt is not null) continue;
            if (!existing.TryGetValue(m.Id!, out var file))
            {
                file = new DeviceFile { DeviceId = deviceId, Id = m.Id! };
                db.DeviceFiles.Add(file);
                // A file the device just downloaded from its cloud area (e.g. a dashboard upload) is already in sync.
                var cloud = await db.CloudObjects.FirstOrDefaultAsync(o => o.DeviceId == deviceId && o.FileId == m.Id, ct);
                if (cloud is not null && cloud.SizeBytes == m.SizeBytes)
                {
                    file.CloudObjectKey = cloud.Key;
                    file.CloudObjectVersionId = cloud.VersionId;
                    file.CloudVerifiedAt = time.GetUtcNow().UtcDateTime;
                    file.CloudETag = cloud.ETag;
                    file.SizeBytes = m.SizeBytes;
                }
            }
            var modifiedAt = m.ModifiedAt?.ToUniversalTime();
            var contentChanged = file.SizeBytes != m.SizeBytes || (modifiedAt is not null && file.ModifiedAt is not null && file.ModifiedAt != modifiedAt);
            if (contentChanged && file.CloudObjectKey is not null)
            {
                var cloud = await db.CloudObjects.FirstOrDefaultAsync(o => o.DeviceId == deviceId && o.FileId == m.Id, ct);
                if (string.Equals(m.Status, "completed", StringComparison.OrdinalIgnoreCase) && cloud is not null && cloud.SizeBytes == m.SizeBytes)
                {
                    // The device downloaded the current cloud version (it reports it as synced): adopt that version.
                    file.CloudVerifiedAt = time.GetUtcNow().UtcDateTime;
                    file.CloudETag = cloud.ETag;
                }
                else if (file.CloudVerifiedAt is not null)
                {
                    // Edited on the device since the last sync: the cloud copy is outdated until re-uploaded.
                    file.CloudVerifiedAt = null;
                }
            }
            file.Filename = m.Filename!.Trim();
            file.RelativePath = (m.RelativePath ?? m.Filename!).Trim();
            file.SizeBytes = m.SizeBytes;
            file.MimeType = string.IsNullOrWhiteSpace(m.MimeType) ? "application/octet-stream" : m.MimeType.Trim();
            file.ModifiedAt = m.ModifiedAt?.ToUniversalTime();
            file.ChecksumSha256 = string.IsNullOrWhiteSpace(m.ChecksumSha256) ? null : m.ChecksumSha256.Trim().ToLowerInvariant();
            file.IsPresentOnDevice = m.IsPresentLocally;
            file.DeviceStatus = (m.Status ?? "").Trim().ToLowerInvariant();
            file.LastReportedAt = now;
            file.LastSeenScanId = scanId;
        }

        if (req.SyncMode is not null) device.SyncMode = Validated(req.SyncMode, SyncModes.All, "syncMode");
        if (req.ConnectivityPolicy is not null)
            device.ConnectivityPolicy = Validated(req.ConnectivityPolicy, ConnectivityPolicies.All, "connectivityPolicy");
        if (req.SyncDirection is not null)
            device.SyncDirection = Validated(req.SyncDirection, SyncDirections.All, "syncDirection");
        device.LastSeenAt = now;
        await db.SaveChangesAsync(ct);

        var markedAbsent = 0;
        if (req.IsFinalBatch)
        {
            markedAbsent = await db.DeviceFiles
                .Where(f => f.DeviceId == deviceId && f.IsPresentOnDevice && f.LastSeenScanId != scanId && f.DeletedOnDeviceAt == null)
                .ExecuteUpdateAsync(s => s.SetProperty(f => f.IsPresentOnDevice, false).SetProperty(f => f.LastReportedAt, now), ct);
            device.LastManifestAt = now;
            device.LastManifestScanId = scanId;
            await db.SaveChangesAsync(ct);
        }

        return new ManifestResponse(files.Count, markedAbsent, now);
    }

    public static string Validated(string value, string[] allowed, string field)
    {
        var v = value.Trim().ToLowerInvariant();
        return allowed.Contains(v) ? v : throw ApiException.BadRequest($"{field} must be one of: {string.Join(", ", allowed)}");
    }

    private static void Validate(ManifestFile f)
    {
        Ids.Require(f.Id, "files[].id");
        if (string.IsNullOrWhiteSpace(f.Filename) || f.Filename.Length > 255) throw ApiException.BadRequest("files[].filename is required (max 255 chars)");
        if (f.RelativePath is { Length: > 1024 }) throw ApiException.BadRequest("files[].relativePath is too long");
        if (f.SizeBytes < 0) throw ApiException.BadRequest("files[].sizeBytes must not be negative");
        if (f.MimeType is { Length: > 255 }) throw ApiException.BadRequest("files[].mimeType is too long");
        if (f.Status is { Length: > 32 }) throw ApiException.BadRequest("files[].status is too long");
        if (f.ChecksumSha256 is { Length: > 64 }) throw ApiException.BadRequest("files[].checksumSha256 is too long");
    }
}

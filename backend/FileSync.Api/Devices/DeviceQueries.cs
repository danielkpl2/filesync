using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using FileSync.Api.Uploads;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Devices;

/// <summary>Read-side queries combining device-reported state with backend-verified cloud state.</summary>
public sealed class DeviceQueries(AppDbContext db, AppOptions options, TimeProvider time)
{
    public static string DeriveSyncStatus(DeviceFile file, UploadJob? latestJob)
    {
        if (file.CloudVerifiedAt is not null && file.CloudDeletedAt is null) return SyncStatuses.Synced;
        if (latestJob is not null && JobStatuses.IsActive(latestJob.Status)) return SyncStatuses.Uploading;
        if (latestJob?.Status == JobStatuses.Failed || file.DeviceStatus == "failed") return SyncStatuses.Failed;
        return SyncStatuses.Waiting;
    }

    public bool IsStale(Device d) =>
        d.LastSeenAt < time.GetUtcNow().UtcDateTime.AddMinutes(-options.StaleDeviceMinutes);

    public async Task<List<DeviceFileDto>> GetFilesAsync(string deviceId, CancellationToken ct)
    {
        var files = await db.DeviceFiles.AsNoTracking()
            // Files deleted on the device stay listed while their cloud copy exists (cloud-only), so the dashboard
            // shows them and can delete them from the cloud.
            .Where(f => f.DeviceId == deviceId && (f.DeletedOnDeviceAt == null || (f.CloudVerifiedAt != null && f.CloudDeletedAt == null)))
            .OrderBy(f => f.RelativePath)
            .ToListAsync(ct);
        var jobs = await LatestJobsAsync(deviceId, ct);
        var cloudObjects = await db.CloudObjects.AsNoTracking().Where(o => o.DeviceId == deviceId).ToListAsync(ct);
        var cloudById = cloudObjects.GroupBy(o => o.FileId).ToDictionary(g => g.Key, g => g.First());
        var result = files.Select(f => WithVersionState(ToDto(f, jobs.GetValueOrDefault(f.Id)), f, cloudById.GetValueOrDefault(f.Id))).ToList();

        // Objects in the device's cloud area that the device doesn't know about (e.g. uploaded from the dashboard,
        // or left over after the device deleted its copy): listed as cloud-only.
        var known = files.Select(f => f.Id).ToHashSet();
        var tombstoned = await db.DeviceFiles.AsNoTracking()
            .Where(f => f.DeviceId == deviceId && f.DeletedOnDeviceAt != null)
            .ToDictionaryAsync(f => f.Id, f => f.RelativePath, ct);
        result.AddRange(cloudObjects
            .Where(o => !known.Contains(o.FileId))
            .Select(o => CloudOnlyDto(o, tombstoned.GetValueOrDefault(o.FileId))));
        return result.OrderBy(f => f.RelativePath, StringComparer.Ordinal).ToList();
    }

    /// <param name="previousPath">Relative path the file had on the device before it was deleted there, if any.</param>
    private static DeviceFileDto CloudOnlyDto(CloudObject o, string? previousPath) => new(
        o.FileId, o.Filename, previousPath ?? $"cloud/{o.Filename}", o.SizeBytes, MimeTypes.Guess(o.Filename), o.LastModifiedAt,
        false, "cloud-only", SyncStatuses.Synced, null, o.SizeBytes, 1, o.Key, o.LastSeenAt, null, o.LastSeenAt, null,
        null, FileLocations.Cloud);

    /// <summary>Change and conflict flags relative to the version this device last synced (spec 20.0, phase 2d).</summary>
    private static DeviceFileDto WithVersionState(DeviceFileDto dto, DeviceFile f, CloudObject? cloud)
    {
        var onDevice = f.IsPresentOnDevice && f.DeletedOnDeviceAt is null;
        var cloudChanged = cloud is not null && f.CloudETag is not null && cloud.ETag is not null && cloud.ETag != f.CloudETag;
        var localChanged = onDevice && f.CloudObjectKey is not null && f.CloudVerifiedAt is null && f.CloudDeletedAt is null;
        return dto with
        {
            CloudChanged = cloudChanged,
            LocalChanged = localChanged,
            Conflict = cloudChanged && localChanged,
            CloudModifiedAt = cloud?.LastModifiedAt,
            // A cloud copy exists even if it isn't the version this device synced.
            Location = onDevice && cloud is not null ? FileLocations.Both : dto.Location,
        };
    }

    public static string LocationOf(DeviceFile f)
    {
        var onDevice = f.IsPresentOnDevice && f.DeletedOnDeviceAt is null;
        var inCloud = f.CloudVerifiedAt is not null && f.CloudDeletedAt is null;
        return onDevice && inCloud ? FileLocations.Both : !onDevice && inCloud ? FileLocations.Cloud : FileLocations.Device;
    }

    public async Task<List<DeviceSummaryDto>> GetDevicesAsync(string? deviceId, CancellationToken ct)
    {
        var devices = await db.Devices.AsNoTracking()
            .Where(d => deviceId == null || d.Id == deviceId)
            .OrderBy(d => d.Name)
            .ToListAsync(ct);

        var result = new List<DeviceSummaryDto>();
        foreach (var d in devices)
        {
            var counts = Count(await GetFilesAsync(d.Id, ct));
            result.Add(new DeviceSummaryDto(d.Id, d.Name, d.Platform, d.AppVersion, d.SyncMode, d.ConnectivityPolicy,
                d.CreatedAt, d.LastSeenAt, d.LastManifestAt, IsStale(d), d.RevokedAt is not null, counts, d.SyncDirection));
        }
        return result;
    }

    public async Task<DashboardSummaryDto> GetSummaryAsync(CancellationToken ct)
    {
        var devices = await GetDevicesAsync(null, ct);
        var activeUploads = await db.UploadJobs.CountAsync(j => j.Status == JobStatuses.Queued || j.Status == JobStatuses.Uploading, ct);
        var files = new FileCounts(
            devices.Sum(d => d.Files.Waiting), devices.Sum(d => d.Files.Uploading),
            devices.Sum(d => d.Files.Synced), devices.Sum(d => d.Files.Failed), devices.Sum(d => d.Files.Total));
        return new DashboardSummaryDto(devices.Count, devices.Count(d => d.IsStale), files, activeUploads, time.GetUtcNow().UtcDateTime);
    }

    private async Task<Dictionary<string, UploadJob>> LatestJobsAsync(string deviceId, CancellationToken ct)
    {
        var jobs = await db.UploadJobs.AsNoTracking().Where(j => j.DeviceId == deviceId).ToListAsync(ct);
        return jobs.GroupBy(j => j.DeviceFileId)
            .ToDictionary(g => g.Key, g => g.OrderByDescending(j => j.CreatedAt).First());
    }

    private static DeviceFileDto ToDto(DeviceFile f, UploadJob? job)
    {
        var status = DeriveSyncStatus(f, job);
        var uploaded = status == SyncStatuses.Synced ? f.SizeBytes : job?.UploadedBytes ?? 0;
        return new DeviceFileDto(f.Id, f.Filename, f.RelativePath, f.SizeBytes, f.MimeType, f.ModifiedAt,
            f.IsPresentOnDevice, f.DeviceStatus, status, job?.Id, uploaded, UploadPlanning.Progress(uploaded, f.SizeBytes),
            f.CloudObjectKey, f.CloudVerifiedAt, f.CloudDeletedAt, f.LastReportedAt, job?.LastError ?? f.LastError,
            f.DeleteOnDeviceRequestedAt, LocationOf(f));
    }

    private static FileCounts Count(List<DeviceFileDto> files) => new(
        files.Count(f => f.SyncStatus == SyncStatuses.Waiting),
        files.Count(f => f.SyncStatus == SyncStatuses.Uploading),
        files.Count(f => f.SyncStatus == SyncStatuses.Synced),
        files.Count(f => f.SyncStatus == SyncStatuses.Failed),
        files.Count);
}

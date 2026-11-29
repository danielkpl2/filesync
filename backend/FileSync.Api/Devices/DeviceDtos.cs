using FileSync.Api.Common;
namespace FileSync.Api.Devices;

public sealed record HeartbeatRequest(string? SyncMode, string? ConnectivityPolicy, string? AppVersion, string? SyncDirection = null);

public sealed record ManifestFile(
    string? Id,
    string? Filename,
    string? RelativePath,
    long SizeBytes,
    string? MimeType,
    DateTime? ModifiedAt,
    string? ChecksumSha256,
    string? Status,
    bool IsPresentLocally = true);

/// <summary>
/// A full inventory may be split into batches sharing a <see cref="ScanId"/>. Only the final batch of a
/// complete scan may mark unreported files as absent; send it last.
/// </summary>
public sealed record ManifestRequest(
    string? ScanId,
    bool IsFinalBatch,
    string? SyncMode,
    string? ConnectivityPolicy,
    List<ManifestFile>? Files,
    string? SyncDirection = null);

public sealed record ManifestResponse(int Received, int MarkedAbsent, DateTime ServerTime);

public sealed record FileCounts(int Waiting, int Uploading, int Synced, int Failed, int Total);

public sealed record DeviceSummaryDto(
    string Id,
    string Name,
    string Platform,
    string AppVersion,
    string SyncMode,
    string ConnectivityPolicy,
    DateTime CreatedAt,
    DateTime LastSeenAt,
    DateTime? LastManifestAt,
    bool IsStale,
    bool IsRevoked,
    FileCounts Files,
    string SyncDirection = SyncDirections.UploadOnly);

public sealed record DeviceFileDto(
    string Id,
    string Filename,
    string RelativePath,
    long SizeBytes,
    string MimeType,
    DateTime? ModifiedAt,
    bool IsPresentOnDevice,
    string DeviceStatus,
    string SyncStatus,
    string? JobId,
    long UploadedBytes,
    double Progress,
    string? CloudObjectKey,
    DateTime? CloudVerifiedAt,
    DateTime? CloudDeletedAt,
    DateTime LastReportedAt,
    string? LastError,
    DateTime? DeleteOnDeviceRequestedAt = null,
    /// <summary>"device", "cloud" or "both" (see <see cref="FileLocations"/>).</summary>
    string Location = FileLocations.Device,
    /// <summary>The cloud object changed since this device last synced the file (e.g. replaced from the dashboard).</summary>
    bool CloudChanged = false,
    /// <summary>The device's copy changed since the last sync (not yet uploaded).</summary>
    bool LocalChanged = false,
    /// <summary>Both changed since the last sync: never transferred automatically; resolved by the user or policy.</summary>
    bool Conflict = false,
    DateTime? CloudModifiedAt = null);

public sealed record DashboardSummaryDto(
    int DeviceCount,
    int StaleDeviceCount,
    FileCounts Files,
    int ActiveUploads,
    DateTime ServerTime);

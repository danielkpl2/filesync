namespace FileSync.Api.Data;

public class Device
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Platform { get; set; } = "";
    public string AppVersion { get; set; } = "";
    public string SyncMode { get; set; } = Common.SyncModes.Manual;
    public string ConnectivityPolicy { get; set; } = Common.ConnectivityPolicies.WifiOnly;
    public string SyncDirection { get; set; } = Common.SyncDirections.UploadOnly;

    public DateTime CreatedAt { get; set; }
    public DateTime LastSeenAt { get; set; }
    public DateTime? LastManifestAt { get; set; }
    public string? LastManifestScanId { get; set; }

    public string DeviceTokenHash { get; set; } = "";
    public DateTime TokenIssuedAt { get; set; }
    public int TokenGeneration { get; set; }
    public DateTime? RevokedAt { get; set; }

    public List<DeviceFile> Files { get; set; } = [];
}

/// <summary>A file reported by a device. File IDs are device-scoped, so the key is (DeviceId, Id).</summary>
public class DeviceFile
{
    public string DeviceId { get; set; } = "";
    public string Id { get; set; } = "";
    public string RelativePath { get; set; } = "";
    public string Filename { get; set; } = "";
    public long SizeBytes { get; set; }
    public string MimeType { get; set; } = "";
    public DateTime? ModifiedAt { get; set; }
    public string? ChecksumSha256 { get; set; }

    /// <summary>Last state reported by the device, not a live assertion.</summary>
    public bool IsPresentOnDevice { get; set; }
    public string DeviceStatus { get; set; } = "";
    public DateTime LastReportedAt { get; set; }
    public string? LastSeenScanId { get; set; }
    public string? LastError { get; set; }

    public string? CloudObjectKey { get; set; }
    public string? CloudObjectVersionId { get; set; }
    /// <summary>Set only after the backend verified the object in S3.</summary>
    public DateTime? CloudVerifiedAt { get; set; }
    /// <summary>
    /// ETag of the cloud object when this device last synced the file (upload completed or download adopted).
    /// If the object's current ETag differs, the cloud copy changed since (design spec 20.0, phase 2d).
    /// </summary>
    public string? CloudETag { get; set; }

    public DateTime? DeletedOnDeviceAt { get; set; }
    public DateTime? CloudDeletedAt { get; set; }
    /// <summary>
    /// Dashboard asked the device to delete its local copy (a device command). Pending until the device reports
    /// the deletion via deleted-locally; the device learns about it from sync-state, so offline devices catch up.
    /// </summary>
    public DateTime? DeleteOnDeviceRequestedAt { get; set; }

    public Device? Device { get; set; }
}

public class UploadJob
{
    public string Id { get; set; } = "";
    public string DeviceId { get; set; } = "";
    public string DeviceFileId { get; set; } = "";

    public string Bucket { get; set; } = "";
    public string ObjectKey { get; set; } = "";

    public long SizeBytes { get; set; }
    public string MimeType { get; set; } = "";
    public string? ChecksumSha256 { get; set; }

    public string Status { get; set; } = Common.JobStatuses.Queued;
    public string? S3UploadId { get; set; }

    public int? PartSizeBytes { get; set; }
    public int? PartCount { get; set; }
    public long UploadedBytes { get; set; }

    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
    public DateTime? CompletedAt { get; set; }
    public DateTime? LastProgressAt { get; set; }
    public string? LastError { get; set; }
}

/// <summary>
/// An object in a device's cloud area (design spec 20.0/20.8), independent of what the device reports. Recorded when
/// uploads complete and refreshed by periodically listing each device's prefix, so objects added another way (e.g.
/// dashboard uploads) or removed outside the app are reflected.
/// </summary>
public class CloudObject
{
    public string Key { get; set; } = "";
    public string DeviceId { get; set; } = "";
    /// <summary>File ID from the key ({prefix}{deviceId}/{fileId}/{filename}); matches DeviceFile.Id when the device uploaded it.</summary>
    public string FileId { get; set; } = "";
    public string Filename { get; set; } = "";
    public long SizeBytes { get; set; }
    public string? ETag { get; set; }
    public string? VersionId { get; set; }
    public DateTime LastModifiedAt { get; set; }
    /// <summary>Last time a listing (or an upload completion) confirmed the object exists.</summary>
    public DateTime LastSeenAt { get; set; }
}

/// <summary>A multipart upload started from the dashboard into a device's cloud area (design spec 20.0, phase 2b).</summary>
public class CloudUpload
{
    public string Id { get; set; } = "";
    public string DeviceId { get; set; } = "";
    public string FileId { get; set; } = "";
    public string ObjectKey { get; set; } = "";
    public string Filename { get; set; } = "";
    public long SizeBytes { get; set; }
    public string MimeType { get; set; } = "";
    public string S3UploadId { get; set; } = "";
    public int PartSizeBytes { get; set; }
    public int PartCount { get; set; }
    public string Status { get; set; } = Common.JobStatuses.Uploading;
    public DateTime CreatedAt { get; set; }
    public DateTime? CompletedAt { get; set; }
}

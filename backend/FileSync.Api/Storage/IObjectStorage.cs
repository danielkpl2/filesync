namespace FileSync.Api.Storage;

public sealed record UploadedPart(int PartNumber, long Size, string ETag);

public sealed record ObjectInfo(long ContentLength, string? ETag, string? VersionId);

public sealed record StoredObject(string Key, long Size, string? ETag, DateTime LastModifiedAt);

public sealed record MultipartUploadInfo(string Key, string UploadId, DateTime InitiatedAt);

/// <param name="Readable">False when the bucket's lifecycle configuration can't be read (e.g. IAM doesn't allow it).</param>
/// <param name="AbortIncompleteMultipartAfterDays">Days after which S3 aborts incomplete uploads, if a rule covers the prefix.</param>
public sealed record LifecycleStatus(bool Readable, int? AbortIncompleteMultipartAfterDays);

/// <summary>Thrown when an S3 multipart upload ID no longer exists (completed, aborted or expired).</summary>
public sealed class MultipartUploadNotFoundException(string uploadId)
    : Exception($"Multipart upload {uploadId} does not exist");

/// <summary>Abstraction over S3 so the API can be tested without AWS.</summary>
public interface IObjectStorage
{
    string Bucket { get; }

    Task<string> CreateMultipartUploadAsync(string key, string contentType, CancellationToken ct);

    string GetUploadPartUrl(string key, string uploadId, int partNumber, DateTime expiresAtUtc);

    /// <summary>Presigned GET URL for downloading an object (supports Range requests).</summary>
    string GetDownloadUrl(string key, DateTime expiresAtUtc);

    /// <exception cref="MultipartUploadNotFoundException" />
    Task<IReadOnlyList<UploadedPart>> ListPartsAsync(string key, string uploadId, CancellationToken ct);

    /// <returns>The object version ID, if versioning is enabled.</returns>
    /// <exception cref="MultipartUploadNotFoundException" />
    Task<string?> CompleteMultipartUploadAsync(string key, string uploadId, IReadOnlyList<UploadedPart> parts, CancellationToken ct);

    /// <summary>Aborts the upload. Succeeds if it no longer exists.</summary>
    Task AbortMultipartUploadAsync(string key, string uploadId, CancellationToken ct);

    Task<ObjectInfo?> HeadObjectAsync(string key, CancellationToken ct);

    Task DeleteObjectAsync(string key, CancellationToken ct);

    /// <summary>Server-side copy within the bucket; returns the new object's ETag.</summary>
    Task<string?> CopyObjectAsync(string sourceKey, string destinationKey, CancellationToken ct);

    /// <summary>All objects whose key starts with <paramref name="prefix"/> (paginated internally).</summary>
    Task<IReadOnlyList<StoredObject>> ListObjectsAsync(string prefix, CancellationToken ct);

    /// <summary>Incomplete multipart uploads whose key starts with <paramref name="prefix"/>.</summary>
    Task<IReadOnlyList<MultipartUploadInfo>> ListMultipartUploadsAsync(string prefix, CancellationToken ct);

    /// <summary>Whether a lifecycle rule aborts incomplete multipart uploads under <paramref name="prefix"/>.</summary>
    Task<LifecycleStatus> GetLifecycleStatusAsync(string prefix, CancellationToken ct);
}

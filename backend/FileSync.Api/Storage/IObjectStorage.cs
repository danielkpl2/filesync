namespace FileSync.Api.Storage;

public sealed record UploadedPart(int PartNumber, long Size, string ETag);

public sealed record ObjectInfo(long ContentLength, string? ETag, string? VersionId);

/// <summary>Thrown when an S3 multipart upload ID no longer exists (completed, aborted or expired).</summary>
public sealed class MultipartUploadNotFoundException(string uploadId)
    : Exception($"Multipart upload {uploadId} does not exist");

/// <summary>Abstraction over S3 so the API can be tested without AWS.</summary>
public interface IObjectStorage
{
    string Bucket { get; }

    Task<string> CreateMultipartUploadAsync(string key, string contentType, CancellationToken ct);

    string GetUploadPartUrl(string key, string uploadId, int partNumber, DateTime expiresAtUtc);

    /// <exception cref="MultipartUploadNotFoundException" />
    Task<IReadOnlyList<UploadedPart>> ListPartsAsync(string key, string uploadId, CancellationToken ct);

    /// <returns>The object version ID, if versioning is enabled.</returns>
    /// <exception cref="MultipartUploadNotFoundException" />
    Task<string?> CompleteMultipartUploadAsync(string key, string uploadId, IReadOnlyList<UploadedPart> parts, CancellationToken ct);

    /// <summary>Aborts the upload. Succeeds if it no longer exists.</summary>
    Task AbortMultipartUploadAsync(string key, string uploadId, CancellationToken ct);

    Task<ObjectInfo?> HeadObjectAsync(string key, CancellationToken ct);

    Task DeleteObjectAsync(string key, CancellationToken ct);
}

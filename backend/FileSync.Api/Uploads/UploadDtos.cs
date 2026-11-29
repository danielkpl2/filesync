namespace FileSync.Api.Uploads;

public sealed record CreateUploadRequest(string? DeviceId, string? FileId, string? Filename, long SizeBytes, string? MimeType, string? ChecksumSha256);

public sealed record PartUrlsRequest(List<int>? PartNumbers);

public sealed record PartUrl(int PartNumber, string Url, DateTime ExpiresAt);

public sealed record PartUrlsResponse(List<PartUrl> Parts);

public sealed record PartAckRequest(string? ETag, long? SizeBytes);

public sealed record UploadJobDto(
    string JobId,
    string DeviceId,
    string FileId,
    string ObjectKey,
    string Status,
    long SizeBytes,
    string? UploadId,
    int? PartSizeBytes,
    int? PartCount,
    long UploadedBytes,
    double Progress,
    DateTime CreatedAt,
    DateTime UpdatedAt,
    DateTime? CompletedAt,
    DateTime? LastProgressAt,
    string? LastError);

public sealed record ReconcileResponse(UploadJobDto Job, List<int> UploadedPartNumbers, List<int> MissingPartNumbers);

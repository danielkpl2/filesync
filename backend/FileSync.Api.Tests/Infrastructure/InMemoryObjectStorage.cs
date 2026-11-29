using System.Collections.Concurrent;
using FileSync.Api.Storage;

namespace FileSync.Api.Tests.Infrastructure;

/// <summary>Fake S3 that tracks multipart uploads and objects in memory.</summary>
public sealed class InMemoryObjectStorage : IObjectStorage
{
    private sealed class Upload(string key)
    {
        public string Key { get; } = key;
        public ConcurrentDictionary<int, UploadedPart> Parts { get; } = new();
    }

    private readonly ConcurrentDictionary<string, Upload> _uploads = new();
    public ConcurrentDictionary<string, long> Objects { get; } = new();
    /// <summary>Per-object ETags; every write gets a new one, like S3.</summary>
    public ConcurrentDictionary<string, string> ETags { get; } = new();
    private int _version;
    private void Wrote(string key) => ETags[key] = $"\"v{Interlocked.Increment(ref _version)}\"";
    public string ETagOf(string key) => ETags.GetValueOrDefault(key) ?? $"\"etag-{key.GetHashCode():x}\"";
    public int CreateCalls;
    public int AbortCalls;

    public string Bucket => "test-bucket";

    public IReadOnlyCollection<string> ActiveUploadIds => _uploads.Keys.ToList();

    public Task<string> CreateMultipartUploadAsync(string key, string contentType, CancellationToken ct)
    {
        Interlocked.Increment(ref CreateCalls);
        var id = "upload-" + Guid.NewGuid().ToString("N");
        _uploads[id] = new Upload(key);
        return Task.FromResult(id);
    }

    public string GetUploadPartUrl(string key, string uploadId, int partNumber, DateTime expiresAtUtc) =>
        $"https://fake-s3.local/{Bucket}/{key}?uploadId={uploadId}&partNumber={partNumber}&X-Amz-Signature=fake";

    /// <summary>Simulates the device PUTting a part to a presigned URL.</summary>
    public void PutPart(string uploadId, int partNumber, long size) =>
        _uploads[uploadId].Parts[partNumber] = new UploadedPart(partNumber, size, $"\"etag-{partNumber}\"");

    public Task<IReadOnlyList<UploadedPart>> ListPartsAsync(string key, string uploadId, CancellationToken ct) =>
        _uploads.TryGetValue(uploadId, out var u)
            ? Task.FromResult<IReadOnlyList<UploadedPart>>(u.Parts.Values.OrderBy(p => p.PartNumber).ToList())
            : throw new MultipartUploadNotFoundException(uploadId);

    public Task<string?> CompleteMultipartUploadAsync(string key, string uploadId, IReadOnlyList<UploadedPart> parts, CancellationToken ct)
    {
        if (!_uploads.TryRemove(uploadId, out var u)) throw new MultipartUploadNotFoundException(uploadId);
        Objects[u.Key] = parts.Sum(p => p.Size);
        Wrote(u.Key);
        return Task.FromResult<string?>(null);
    }

    /// <summary>Simulates S3 completing the upload but the response being lost.</summary>
    public void CompleteBehindTheScenes(string uploadId)
    {
        _uploads.TryRemove(uploadId, out var u);
        Objects[u!.Key] = u.Parts.Values.Sum(p => p.Size);
        Wrote(u.Key);
    }

    public void ExpireUpload(string uploadId) => _uploads.TryRemove(uploadId, out _);

    public Task AbortMultipartUploadAsync(string key, string uploadId, CancellationToken ct)
    {
        Interlocked.Increment(ref AbortCalls);
        _uploads.TryRemove(uploadId, out _);
        return Task.CompletedTask;
    }

    public Task<ObjectInfo?> HeadObjectAsync(string key, CancellationToken ct) =>
        Task.FromResult(Objects.TryGetValue(key, out var size) ? new ObjectInfo(size, ETagOf(key), null) : null);

    public Task DeleteObjectAsync(string key, CancellationToken ct)
    {
        Objects.TryRemove(key, out _);
        return Task.CompletedTask;
    }

    public LifecycleStatus Lifecycle { get; set; } = new(true, null);
    private readonly ConcurrentDictionary<string, DateTime> _initiated = new();

    /// <summary>Simulates an upload S3 knows about but no job tracks (e.g. the database was reset).</summary>
    public string AddOrphanUpload(string key)
    {
        var id = $"orphan-{Guid.NewGuid():N}";
        _uploads[id] = new Upload(key);
        return id;
    }

    public Task<IReadOnlyList<MultipartUploadInfo>> ListMultipartUploadsAsync(string prefix, CancellationToken ct) =>
        Task.FromResult<IReadOnlyList<MultipartUploadInfo>>(_uploads
            .Where(u => u.Value.Key.StartsWith(prefix, StringComparison.Ordinal))
            .Select(u => new MultipartUploadInfo(u.Value.Key, u.Key, _initiated.GetOrAdd(u.Key, _ => DateTime.UtcNow)))
            .ToList());

    public Task<LifecycleStatus> GetLifecycleStatusAsync(string prefix, CancellationToken ct) => Task.FromResult(Lifecycle);

    public Task<IReadOnlyList<StoredObject>> ListObjectsAsync(string prefix, CancellationToken ct) =>
        Task.FromResult<IReadOnlyList<StoredObject>>(Objects
            .Where(o => o.Key.StartsWith(prefix, StringComparison.Ordinal))
            .Select(o => new StoredObject(o.Key, o.Value, ETagOf(o.Key), DateTime.UtcNow))
            .ToList());

    public string GetDownloadUrl(string key, DateTime expiresAtUtc) => $"https://s3.test/{key}?download&expires={expiresAtUtc:O}";

    public Task<string?> CopyObjectAsync(string sourceKey, string destinationKey, CancellationToken ct)
    {
        Objects[destinationKey] = Objects[sourceKey];
        Wrote(destinationKey);
        return Task.FromResult<string?>(ETagOf(destinationKey));
    }
}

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
        return Task.FromResult<string?>(null);
    }

    /// <summary>Simulates S3 completing the upload but the response being lost.</summary>
    public void CompleteBehindTheScenes(string uploadId)
    {
        _uploads.TryRemove(uploadId, out var u);
        Objects[u!.Key] = u.Parts.Values.Sum(p => p.Size);
    }

    public void ExpireUpload(string uploadId) => _uploads.TryRemove(uploadId, out _);

    public Task AbortMultipartUploadAsync(string key, string uploadId, CancellationToken ct)
    {
        Interlocked.Increment(ref AbortCalls);
        _uploads.TryRemove(uploadId, out _);
        return Task.CompletedTask;
    }

    public Task<ObjectInfo?> HeadObjectAsync(string key, CancellationToken ct) =>
        Task.FromResult(Objects.TryGetValue(key, out var size) ? new ObjectInfo(size, "\"etag\"", null) : null);

    public Task DeleteObjectAsync(string key, CancellationToken ct)
    {
        Objects.TryRemove(key, out _);
        return Task.CompletedTask;
    }
}

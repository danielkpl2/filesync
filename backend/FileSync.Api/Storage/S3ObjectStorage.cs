using System.Net;
using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using FileSync.Api.Config;

namespace FileSync.Api.Storage;

public sealed class S3ObjectStorage : IObjectStorage, IDisposable
{
    private readonly IAmazonS3 _s3;

    public S3ObjectStorage(AppOptions options)
    {
        Bucket = options.S3Bucket;
        var config = new AmazonS3Config { RegionEndpoint = RegionEndpoint.GetBySystemName(options.AwsRegion) };
        _s3 = options is { AwsAccessKeyId: { } id, AwsSecretAccessKey: { } secret }
            ? new AmazonS3Client(new BasicAWSCredentials(id, secret), config)
            : new AmazonS3Client(config);
    }

    public string Bucket { get; }

    public async Task<string> CreateMultipartUploadAsync(string key, string contentType, CancellationToken ct)
    {
        var response = await _s3.InitiateMultipartUploadAsync(new InitiateMultipartUploadRequest
        {
            BucketName = Bucket,
            Key = key,
            ContentType = contentType,
            ServerSideEncryptionMethod = ServerSideEncryptionMethod.AES256,
        }, ct);
        return response.UploadId;
    }

    public string GetUploadPartUrl(string key, string uploadId, int partNumber, DateTime expiresAtUtc) =>
        _s3.GetPreSignedURL(new GetPreSignedUrlRequest
        {
            BucketName = Bucket,
            Key = key,
            Verb = HttpVerb.PUT,
            UploadId = uploadId,
            PartNumber = partNumber,
            Expires = expiresAtUtc,
            Protocol = Protocol.HTTPS,
        });

    public string GetDownloadUrl(string key, DateTime expiresAtUtc) =>
        _s3.GetPreSignedURL(new GetPreSignedUrlRequest
        {
            BucketName = Bucket,
            Key = key,
            Verb = HttpVerb.GET,
            Expires = expiresAtUtc,
            Protocol = Protocol.HTTPS,
        });

    public async Task<IReadOnlyList<UploadedPart>> ListPartsAsync(string key, string uploadId, CancellationToken ct)
    {
        var parts = new List<UploadedPart>();
        string? marker = null;
        try
        {
            while (true)
            {
                var response = await _s3.ListPartsAsync(new ListPartsRequest
                {
                    BucketName = Bucket,
                    Key = key,
                    UploadId = uploadId,
                    PartNumberMarker = marker,
                }, ct);

                foreach (var p in response.Parts ?? [])
                    parts.Add(new UploadedPart(p.PartNumber ?? 0, p.Size ?? 0, p.ETag));

                if (response.IsTruncated != true) break;
                marker = response.NextPartNumberMarker?.ToString();
            }
        }
        catch (AmazonS3Exception e) when (IsNoSuchUpload(e))
        {
            throw new MultipartUploadNotFoundException(uploadId);
        }
        return parts.OrderBy(p => p.PartNumber).ToList();
    }

    public async Task<string?> CompleteMultipartUploadAsync(string key, string uploadId, IReadOnlyList<UploadedPart> parts, CancellationToken ct)
    {
        try
        {
            var response = await _s3.CompleteMultipartUploadAsync(new CompleteMultipartUploadRequest
            {
                BucketName = Bucket,
                Key = key,
                UploadId = uploadId,
                PartETags = parts.Select(p => new PartETag(p.PartNumber, p.ETag)).ToList(),
            }, ct);
            return response.VersionId;
        }
        catch (AmazonS3Exception e) when (IsNoSuchUpload(e))
        {
            throw new MultipartUploadNotFoundException(uploadId);
        }
    }

    public async Task AbortMultipartUploadAsync(string key, string uploadId, CancellationToken ct)
    {
        try
        {
            await _s3.AbortMultipartUploadAsync(new AbortMultipartUploadRequest
            {
                BucketName = Bucket,
                Key = key,
                UploadId = uploadId,
            }, ct);
        }
        catch (AmazonS3Exception e) when (IsNoSuchUpload(e))
        {
        }
    }

    public async Task<ObjectInfo?> HeadObjectAsync(string key, CancellationToken ct)
    {
        try
        {
            var r = await _s3.GetObjectMetadataAsync(new GetObjectMetadataRequest { BucketName = Bucket, Key = key }, ct);
            return new ObjectInfo(r.ContentLength, r.ETag, r.VersionId);
        }
        catch (AmazonS3Exception e) when (e.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    public Task DeleteObjectAsync(string key, CancellationToken ct) =>
        _s3.DeleteObjectAsync(new DeleteObjectRequest { BucketName = Bucket, Key = key }, ct);

    public async Task<string?> CopyObjectAsync(string sourceKey, string destinationKey, CancellationToken ct)
    {
        var response = await _s3.CopyObjectAsync(new CopyObjectRequest
        {
            SourceBucket = Bucket,
            SourceKey = sourceKey,
            DestinationBucket = Bucket,
            DestinationKey = destinationKey,
            ServerSideEncryptionMethod = ServerSideEncryptionMethod.AES256,
        }, ct);
        return response.ETag;
    }

    public async Task<IReadOnlyList<StoredObject>> ListObjectsAsync(string prefix, CancellationToken ct)
    {
        var result = new List<StoredObject>();
        var request = new ListObjectsV2Request { BucketName = Bucket, Prefix = prefix };
        while (true)
        {
            var response = await _s3.ListObjectsV2Async(request, ct);
            result.AddRange((response.S3Objects ?? []).Select(o => new StoredObject(
                o.Key, o.Size ?? 0, o.ETag, DateTime.SpecifyKind(o.LastModified ?? DateTime.MinValue, DateTimeKind.Utc).ToUniversalTime())));
            if (response.IsTruncated != true) return result;
            request.ContinuationToken = response.NextContinuationToken;
        }
    }

    public async Task<IReadOnlyList<MultipartUploadInfo>> ListMultipartUploadsAsync(string prefix, CancellationToken ct)
    {
        var result = new List<MultipartUploadInfo>();
        var request = new ListMultipartUploadsRequest { BucketName = Bucket, Prefix = prefix };
        while (true)
        {
            var response = await _s3.ListMultipartUploadsAsync(request, ct);
            result.AddRange((response.MultipartUploads ?? []).Select(u =>
                new MultipartUploadInfo(u.Key, u.UploadId, DateTime.SpecifyKind(u.Initiated ?? DateTime.MinValue, DateTimeKind.Utc).ToUniversalTime())));
            if (response.IsTruncated != true) return result;
            request.KeyMarker = response.NextKeyMarker;
            request.UploadIdMarker = response.NextUploadIdMarker;
        }
    }

    public async Task<LifecycleStatus> GetLifecycleStatusAsync(string prefix, CancellationToken ct)
    {
        try
        {
            var response = await _s3.GetLifecycleConfigurationAsync(new GetLifecycleConfigurationRequest { BucketName = Bucket }, ct);
            var days = (response.Configuration?.Rules ?? [])
                .Where(r => r.Status == LifecycleRuleStatus.Enabled && r.AbortIncompleteMultipartUpload?.DaysAfterInitiation is > 0)
                .Where(r => CoversPrefix(r, prefix))
                .Select(r => r.AbortIncompleteMultipartUpload!.DaysAfterInitiation)
                .Min();
            return new LifecycleStatus(true, days);
        }
        catch (AmazonS3Exception e) when (e.StatusCode == HttpStatusCode.Forbidden)
        {
            return new LifecycleStatus(false, null);
        }
        catch (AmazonS3Exception e) when (e.ErrorCode == "NoSuchLifecycleConfiguration")
        {
            return new LifecycleStatus(true, null);
        }
    }

    /// <summary>A rule applies if it has no filter/prefix (whole bucket) or its prefix is a prefix of ours.</summary>
    private static bool CoversPrefix(LifecycleRule rule, string prefix)
    {
        var rulePrefix = rule.Filter?.LifecycleFilterPredicate is LifecyclePrefixPredicate p ? p.Prefix : rule.Prefix;
        return string.IsNullOrEmpty(rulePrefix) || prefix.StartsWith(rulePrefix, StringComparison.Ordinal);
    }

    private static bool IsNoSuchUpload(AmazonS3Exception e) =>
        e.ErrorCode == "NoSuchUpload" || (e.StatusCode == HttpStatusCode.NotFound && e.ErrorCode != "NoSuchBucket");

    public void Dispose() => _s3.Dispose();
}

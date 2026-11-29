using FileSync.Api.Config;
using FileSync.Api.Data;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Storage;

/// <summary>
/// Keeps the CloudObject table in line with S3 (design spec 20.8). Objects are recorded as uploads complete and
/// reconciled by listing the sync prefix, which also picks up objects added or removed outside the app.
/// </summary>
public sealed class CloudInventory(AppDbContext db, IObjectStorage storage, AppOptions options, TimeProvider time)
{
    /// <summary>Parses {prefix}{deviceId}/{fileId}/{filename}. Other keys (e.g. _test/ smoke-test objects) are ignored.</summary>
    public (string DeviceId, string FileId, string Filename)? ParseKey(string key)
    {
        if (!key.StartsWith(options.S3Prefix, StringComparison.Ordinal)) return null;
        var parts = key[options.S3Prefix.Length..].Split('/', 3);
        if (parts.Length != 3 || parts.Any(string.IsNullOrEmpty) || parts[0].StartsWith('_')) return null;
        return (parts[0], parts[1], parts[2]);
    }

    /// <summary>Records (or refreshes) one object, e.g. right after an upload was verified. Caller saves.</summary>
    public async Task RecordAsync(string key, long size, string? etag, string? versionId, CancellationToken ct)
    {
        if (ParseKey(key) is not var (deviceId, fileId, filename)) return;
        var now = time.GetUtcNow().UtcDateTime;
        var row = await db.CloudObjects.FindAsync([key], ct);
        if (row is null)
        {
            row = new CloudObject { Key = key, DeviceId = deviceId, FileId = fileId, Filename = filename, LastModifiedAt = now };
            db.CloudObjects.Add(row);
        }
        row.SizeBytes = size;
        row.ETag = etag;
        row.VersionId = versionId ?? row.VersionId;
        row.LastSeenAt = now;
    }

    public async Task RemoveAsync(IEnumerable<string> keys, CancellationToken ct)
    {
        var list = keys.ToList();
        await db.CloudObjects.Where(o => list.Contains(o.Key)).ExecuteDeleteAsync(ct);
    }

    /// <summary>Full reconciliation against a listing of the sync prefix. Returns (added or updated, removed).</summary>
    public async Task<(int Upserted, int Removed)> RefreshAsync(CancellationToken ct)
    {
        var listed = (await storage.ListObjectsAsync(options.S3Prefix, ct)).Where(o => ParseKey(o.Key) is not null).ToList();
        var existing = await db.CloudObjects.ToDictionaryAsync(o => o.Key, ct);
        // Files synced before version tracking existed have no CloudETag. The previously recorded object ETag is the
        // version the device synced, so backfill it before recording any change (otherwise the change would be lost).
        var untracked = await db.DeviceFiles
            .Where(f => f.CloudETag == null && f.CloudVerifiedAt != null && f.CloudObjectKey != null)
            .ToDictionaryAsync(f => f.CloudObjectKey!, ct);
        foreach (var (key, file) in untracked)
            if (existing.TryGetValue(key, out var known) && known.ETag is not null) file.CloudETag = known.ETag;
        var now = time.GetUtcNow().UtcDateTime;
        var upserted = 0;
        foreach (var o in listed)
        {
            var (deviceId, fileId, filename) = ParseKey(o.Key)!.Value;
            if (!existing.Remove(o.Key, out var row))
            {
                row = new CloudObject { Key = o.Key, DeviceId = deviceId, FileId = fileId, Filename = filename };
                db.CloudObjects.Add(row);
                upserted++;
            }
            else if (row.SizeBytes != o.Size || row.ETag != o.ETag)
            {
                upserted++;
            }
            row.SizeBytes = o.Size;
            row.ETag = o.ETag;
            row.LastModifiedAt = o.LastModifiedAt;
            row.LastSeenAt = now;
        }
        // Whatever is left was not listed: the object no longer exists.
        db.CloudObjects.RemoveRange(existing.Values);
        await db.SaveChangesAsync(ct);
        return (upserted, existing.Count);
    }
}

/// <summary>Runs <see cref="CloudInventory.RefreshAsync"/> periodically (CLOUD_INVENTORY_INTERVAL_MINUTES, default 10; 0 disables).</summary>
public sealed class CloudInventoryRefresher(IServiceScopeFactory scopes, IConfiguration config, ILogger<CloudInventoryRefresher> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var minutes = int.TryParse(config["CLOUD_INVENTORY_INTERVAL_MINUTES"], out var m) ? m : 10;
        if (minutes <= 0) return;
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(15), stoppingToken);
            using var timer = new PeriodicTimer(TimeSpan.FromMinutes(minutes));
            do
            {
                try
                {
                    await using var scope = scopes.CreateAsyncScope();
                    var (upserted, removed) = await scope.ServiceProvider.GetRequiredService<CloudInventory>().RefreshAsync(stoppingToken);
                    if (upserted + removed > 0) logger.LogInformation("Cloud inventory: {Upserted} added/changed, {Removed} removed", upserted, removed);
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    logger.LogWarning(e, "Cloud inventory refresh failed");
                }
            } while (await timer.WaitForNextTickAsync(stoppingToken));
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }
}

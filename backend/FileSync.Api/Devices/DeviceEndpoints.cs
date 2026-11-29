using System.Security.Claims;
using FileSync.Api.Auth;
using FileSync.Api.Common;
using FileSync.Api.Data;
using FileSync.Api.Storage;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Devices;

public static class DeviceEndpoints
{
    public static void MapDeviceEndpoints(this IEndpointRouteBuilder app)
    {
        var devices = app.MapGroup("/api/devices");

        devices.MapGet("/", (DeviceQueries q, CancellationToken ct) => q.GetDevicesAsync(null, ct))
            .RequireAuthorization(AuthSetup.DashboardPolicy);

        devices.MapGet("/{deviceId}", async (string deviceId, ClaimsPrincipal user, DeviceQueries q, CancellationToken ct) =>
        {
            user.EnsureCanAccessDevice(deviceId);
            return (await q.GetDevicesAsync(deviceId, ct)).FirstOrDefault() ?? throw ApiException.NotFound("Device not found");
        });

        devices.MapGet("/{deviceId}/files", async (string deviceId, ClaimsPrincipal user, DeviceQueries q, CancellationToken ct) =>
        {
            user.EnsureCanAccessDevice(deviceId);
            return await q.GetFilesAsync(deviceId, ct);
        });

        // Backend view of the device's files (cloud verification, active jobs) for the app to reconcile against.
        devices.MapGet("/{deviceId}/sync-state", async (string deviceId, ClaimsPrincipal user, DeviceQueries q, TimeProvider time, CancellationToken ct) =>
        {
            user.EnsureCanAccessDevice(deviceId);
            return new { deviceId, serverTime = time.GetUtcNow().UtcDateTime, files = await q.GetFilesAsync(deviceId, ct) };
        });

        devices.MapPost("/{deviceId}/heartbeat", async (string deviceId, HeartbeatRequest req, ClaimsPrincipal user, AppDbContext db, TimeProvider time, CancellationToken ct) =>
        {
            user.EnsureIsDevice(deviceId);
            var device = await db.Devices.FirstAsync(d => d.Id == deviceId, ct);
            if (req.SyncMode is not null) device.SyncMode = ManifestService.Validated(req.SyncMode, SyncModes.All, "syncMode");
            if (req.ConnectivityPolicy is not null)
                device.ConnectivityPolicy = ManifestService.Validated(req.ConnectivityPolicy, ConnectivityPolicies.All, "connectivityPolicy");
            if (req.SyncDirection is not null)
                device.SyncDirection = ManifestService.Validated(req.SyncDirection, SyncDirections.All, "syncDirection");
            if (!string.IsNullOrWhiteSpace(req.AppVersion)) device.AppVersion = req.AppVersion.Trim()[..Math.Min(50, req.AppVersion.Trim().Length)];
            device.LastSeenAt = time.GetUtcNow().UtcDateTime;
            await db.SaveChangesAsync(ct);
            return new { serverTime = device.LastSeenAt };
        }).RequireAuthorization(AuthSetup.DevicePolicy);

        devices.MapPut("/{deviceId}/manifest", async (string deviceId, ManifestRequest req, ClaimsPrincipal user, ManifestService manifests, CancellationToken ct) =>
        {
            user.EnsureIsDevice(deviceId);
            return await manifests.ApplyAsync(deviceId, req, ct);
        }).RequireAuthorization(AuthSetup.DevicePolicy);

        // Deletion (design spec section 17). Device-initiated local deletion; cloud deletion by the device or dashboard.
        devices.MapPost("/{deviceId}/files/{fileId}/deleted-locally", async (string deviceId, string fileId, ClaimsPrincipal user, FileDeletionService deletions, CancellationToken ct) =>
        {
            user.EnsureIsDevice(deviceId);
            var file = await deletions.MarkDeletedLocallyAsync(deviceId, fileId, ct);
            return new { fileId = file.Id, file.DeletedOnDeviceAt };
        }).RequireAuthorization(AuthSetup.DevicePolicy);

        // Re-checks a synced file's object in S3 (HeadObject). A missing or wrong-size object un-verifies the file,
        // so the dashboard stops claiming it is safely in the cloud (and Auto mode will upload it again).
        devices.MapPost("/{deviceId}/files/{fileId}/verify", async (string deviceId, string fileId, AppDbContext db, IObjectStorage s3, TimeProvider time, CancellationToken ct) =>
        {
            var file = await db.DeviceFiles.FirstOrDefaultAsync(f => f.DeviceId == deviceId && f.Id == fileId, ct)
                ?? throw ApiException.NotFound("File not found");
            if (file.CloudObjectKey is null) return new { fileId, exists = false, sizeMatches = false, file.CloudVerifiedAt };
            var head = await s3.HeadObjectAsync(file.CloudObjectKey, ct);
            var sizeMatches = head is not null && head.ContentLength == file.SizeBytes;
            if (sizeMatches)
            {
                file.CloudVerifiedAt = time.GetUtcNow().UtcDateTime;
            }
            else
            {
                file.CloudVerifiedAt = null;
                file.LastError = head is null ? "Cloud copy is missing from S3" : $"Cloud copy has the wrong size ({head.ContentLength} bytes)";
            }
            await db.SaveChangesAsync(ct);
            return new { fileId, exists = head is not null, sizeMatches, file.CloudVerifiedAt };
        }).RequireAuthorization(AuthSetup.DashboardPolicy);

        // Device command: ask the device to delete its local copy; it acts on its next sync (design spec 17.4).
        devices.MapPost("/{deviceId}/files/{fileId}/delete-on-device", async (string deviceId, string fileId, FileDeletionService deletions, CancellationToken ct) =>
        {
            var file = await deletions.RequestDeviceDeletionAsync(deviceId, fileId, ct);
            return new { fileId = file.Id, file.DeleteOnDeviceRequestedAt, file.DeletedOnDeviceAt };
        }).RequireAuthorization(AuthSetup.DashboardPolicy);

        devices.MapDelete("/{deviceId}/files/{fileId}/cloud", async (string deviceId, string fileId, ClaimsPrincipal user, FileDeletionService deletions, CancellationToken ct) =>
        {
            user.EnsureCanAccessDevice(deviceId);
            var file = await deletions.DeleteFromCloudAsync(deviceId, fileId, ct);
            return new { fileId = file.Id, file.CloudDeletedAt };
        });

        devices.MapPost("/{deviceId}/revoke", async (string deviceId, AppDbContext db, TimeProvider time, CancellationToken ct) =>
        {
            var device = await db.Devices.FirstOrDefaultAsync(d => d.Id == deviceId, ct) ?? throw ApiException.NotFound("Device not found");
            device.RevokedAt = time.GetUtcNow().UtcDateTime;
            device.DeviceTokenHash = "";
            await db.SaveChangesAsync(ct);
            return Results.NoContent();
        }).RequireAuthorization(AuthSetup.DashboardPolicy);

        app.MapGet("/api/dashboard/summary", (DeviceQueries q, CancellationToken ct) => q.GetSummaryAsync(ct))
            .RequireAuthorization(AuthSetup.DashboardPolicy);
    }
}

using System.Security.Claims;
using FileSync.Api.Auth;
using FileSync.Api.Common;
using FileSync.Api.Data;

namespace FileSync.Api.Uploads;

public static class UploadEndpoints
{
    public static void MapUploadEndpoints(this IEndpointRouteBuilder app)
    {
        var uploads = app.MapGroup("/api/uploads");

        uploads.MapPost("/", async (CreateUploadRequest req, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
        {
            user.EnsureIsDevice(req.DeviceId ?? "");
            return UploadService.ToDto(await svc.CreateAsync(req, ct));
        }).RequireAuthorization(AuthSetup.DevicePolicy);

        uploads.MapGet("/", async (string? deviceId, string? status, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
        {
            if (!user.IsDashboard()) deviceId = user.DeviceId();
            return (await svc.ListAsync(deviceId, status, ct)).Select(UploadService.ToDto);
        });

        uploads.MapGet("/{jobId}", async (string jobId, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
            UploadService.ToDto(await Load(jobId, user, svc, ct)));

        uploads.MapPost("/{jobId}/start", async (string jobId, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
        {
            var job = await svc.StartAsync(await Load(jobId, user, svc, ct, deviceOnly: true), ct);
            return new { jobId = job.Id, uploadId = job.S3UploadId, partSizeBytes = job.PartSizeBytes, partCount = job.PartCount, objectKey = job.ObjectKey };
        });

        uploads.MapPost("/{jobId}/parts/urls", async (string jobId, PartUrlsRequest? req, ClaimsPrincipal user, UploadService svc, TokenService tokens, CancellationToken ct) =>
        {
            var urls = svc.GetPartUrls(await Load(jobId, user, svc, ct, deviceOnly: true), req?.PartNumbers);
            return urls with { CompletionToken = tokens.CreateCompletionToken(jobId, urls.Parts.Max(p => p.ExpiresAt)) };
        });

        // The client reports a part success; progress is re-derived from S3 rather than trusting the client.
        uploads.MapPost("/{jobId}/parts/{partNumber:int}/ack", async (string jobId, int partNumber, PartAckRequest? _, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
        {
            var job = await Load(jobId, user, svc, ct, deviceOnly: true);
            if (partNumber < 1 || partNumber > (job.PartCount ?? 0)) throw ApiException.BadRequest("Invalid part number");
            return await svc.ReconcileAsync(job, ct);
        });

        uploads.MapPost("/{jobId}/reconcile", async (string jobId, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
            await svc.ReconcileAsync(await Load(jobId, user, svc, ct), ct));

        uploads.MapPost("/{jobId}/complete", async (string jobId, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
            UploadService.ToDto(await svc.CompleteAsync(await Load(jobId, user, svc, ct, deviceOnly: true), ct)));

        // Used by native background uploaders right after the last part finishes, while the app itself may be frozen.
        // Authorised by a job-scoped completion token instead of device credentials; S3 is still verified as usual.
        uploads.MapPost("/{jobId}/complete-with-token", async (string jobId, HttpRequest request, UploadService svc, TokenService tokens, CancellationToken ct) =>
        {
            if (!tokens.ValidateCompletionToken(jobId, request.Headers["X-Completion-Token"])) throw ApiException.Unauthorized("Invalid or expired completion token");
            return UploadService.ToDto(await svc.CompleteAsync(await svc.GetAsync(jobId, ct), ct));
        }).AllowAnonymous().RequireRateLimiting(AuthSetup.RefreshRateLimit);

        uploads.MapPost("/{jobId}/abort", async (string jobId, ClaimsPrincipal user, UploadService svc, CancellationToken ct) =>
            UploadService.ToDto(await svc.AbortAsync(await Load(jobId, user, svc, ct), ct)));
    }

    private static async Task<UploadJob> Load(string jobId, ClaimsPrincipal user, UploadService svc, CancellationToken ct, bool deviceOnly = false)
    {
        var job = await svc.GetAsync(jobId, ct);
        if (deviceOnly) user.EnsureIsDevice(job.DeviceId);
        else user.EnsureCanAccessDevice(job.DeviceId);
        return job;
    }
}

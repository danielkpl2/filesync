using FileSync.Api.Common;
using FileSync.Api.Data;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Uploads;

/// <summary>
/// Refreshes in-progress uploads from S3 (ListParts) every few seconds (design spec section 12), so progress shown in
/// the dashboard is accurate even while the device's app is frozen and its native uploader keeps sending parts.
/// </summary>
public sealed class UploadReconciler(IServiceScopeFactory scopes, IConfiguration config, ILogger<UploadReconciler> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var seconds = int.TryParse(config["RECONCILE_INTERVAL_SECONDS"], out var s) ? s : 10;
        if (seconds <= 0) return;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(seconds));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                var uploads = scope.ServiceProvider.GetRequiredService<UploadService>();
                var active = await db.UploadJobs
                    .Where(j => j.Status == JobStatuses.Uploading && j.S3UploadId != null)
                    .ToListAsync(stoppingToken);
                foreach (var job in active) await uploads.ReconcileAsync(job, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception e)
            {
                logger.LogWarning(e, "Upload reconciliation failed");
            }
        }
    }
}

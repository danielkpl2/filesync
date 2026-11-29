using FileSync.Api.Common;
using FileSync.Api.Data;
using FileSync.Api.Devices;

namespace FileSync.Api.Tests;

public class SyncStatusTests
{
    private static DeviceFile File(string deviceStatus = "queued", DateTime? verified = null, DateTime? cloudDeleted = null) =>
        new() { Id = "f", DeviceId = "d", DeviceStatus = deviceStatus, CloudVerifiedAt = verified, CloudDeletedAt = cloudDeleted };

    private static UploadJob Job(string status) => new() { Status = status };

    [Fact]
    public void Device_reported_completed_is_not_synced_without_backend_verification() =>
        Assert.Equal(SyncStatuses.Waiting, DeviceQueries.DeriveSyncStatus(File("completed"), null));

    [Fact]
    public void Verified_file_is_synced() =>
        Assert.Equal(SyncStatuses.Synced, DeviceQueries.DeriveSyncStatus(File(verified: DateTime.UtcNow), Job(JobStatuses.Completed)));

    [Fact]
    public void Cloud_deleted_file_is_not_synced() =>
        Assert.Equal(SyncStatuses.Waiting, DeviceQueries.DeriveSyncStatus(File(verified: DateTime.UtcNow, cloudDeleted: DateTime.UtcNow), null));

    [Theory]
    [InlineData(JobStatuses.Queued, SyncStatuses.Uploading)]
    [InlineData(JobStatuses.Uploading, SyncStatuses.Uploading)]
    [InlineData(JobStatuses.Failed, SyncStatuses.Failed)]
    [InlineData(JobStatuses.Aborted, SyncStatuses.Waiting)]
    public void Job_state_drives_status(string jobStatus, string expected) =>
        Assert.Equal(expected, DeviceQueries.DeriveSyncStatus(File(), Job(jobStatus)));

    [Fact]
    public void Device_reported_failure_is_failed() =>
        Assert.Equal(SyncStatuses.Failed, DeviceQueries.DeriveSyncStatus(File("failed"), null));
}

using FileSync.Api.Common;
using FileSync.Api.Uploads;

namespace FileSync.Api.Tests;

public class UploadPlanningTests
{
    private const int MiB = 1024 * 1024;

    [Theory]
    [InlineData(0, 8 * MiB, 1)]
    [InlineData(1, 8 * MiB, 1)]
    [InlineData(8L * MiB, 8 * MiB, 1)]
    [InlineData(8L * MiB + 1, 8 * MiB, 2)]
    [InlineData(200L * MiB, 8 * MiB, 25)]
    public void PlanParts_uses_preferred_part_size(long size, int expectedPartSize, int expectedCount)
    {
        var (partSize, count) = UploadPlanning.PlanParts(size, 8 * MiB);
        Assert.Equal(expectedPartSize, partSize);
        Assert.Equal(expectedCount, count);
    }

    [Fact]
    public void PlanParts_enforces_5MiB_minimum()
    {
        var (partSize, _) = UploadPlanning.PlanParts(100L * MiB, 1 * MiB);
        Assert.Equal(5 * MiB, partSize);
    }

    [Fact]
    public void PlanParts_grows_part_size_to_stay_within_10000_parts()
    {
        var size = 100L * 1024 * MiB; // 100 GiB
        var (partSize, count) = UploadPlanning.PlanParts(size, 8 * MiB);
        Assert.True(count <= UploadPlanning.MaxParts);
        Assert.Equal(0, partSize % MiB);
        Assert.True((long)partSize * count >= size);
    }

    [Theory]
    [InlineData(0, 100, 0)]
    [InlineData(50, 100, 0.5)]
    [InlineData(150, 100, 1)]
    [InlineData(0, 0, 0)]
    public void Progress_is_bounded(long uploaded, long size, double expected) =>
        Assert.Equal(expected, UploadPlanning.Progress(uploaded, size));

    [Theory]
    [InlineData("holiday.jpg", "holiday.jpg")]
    [InlineData("../../etc/passwd", "passwd")]
    [InlineData("..\\..\\windows\\evil.exe", "evil.exe")]
    [InlineData("we!rd*name?.mp4", "we_rd_name_.mp4")]
    [InlineData("..", "file")]
    [InlineData("", "file")]
    [InlineData(null, "file")]
    [InlineData("  spaced  .txt ", "spaced  .txt")]
    public void SafeFilename_produces_single_safe_segment(string? input, string expected) =>
        Assert.Equal(expected, UploadPlanning.SafeFilename(input));

    [Fact]
    public void ObjectKey_is_server_controlled_and_under_prefix()
    {
        var key = UploadPlanning.ObjectKey("device-sync/", "device-1", "file-1", "../secret/holiday.jpg");
        Assert.Equal("device-sync/device-1/file-1/holiday.jpg", key);
    }

    [Theory]
    [InlineData("../x")]
    [InlineData("a/b")]
    [InlineData("")]
    public void ObjectKey_rejects_invalid_ids(string id)
    {
        var ex = Assert.Throws<ApiException>(() => UploadPlanning.ObjectKey("p/", id, "file-1", "f"));
        Assert.Equal(400, ex.StatusCode);
    }
}

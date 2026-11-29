using System.Text;
using FileSync.Api.Common;

namespace FileSync.Api.Uploads;

public static class UploadPlanning
{
    public const long MinPartSize = 5L * 1024 * 1024;
    public const long MaxPartSize = 5L * 1024 * 1024 * 1024;
    public const int MaxParts = 10_000;
    private const long MiB = 1024 * 1024;

    /// <summary>
    /// Chooses the part size and count. Uses the preferred size unless that would exceed the S3 part limit,
    /// in which case the size grows (rounded up to whole MiB). A zero-byte file is a single empty part.
    /// </summary>
    public static (int PartSizeBytes, int PartCount) PlanParts(long sizeBytes, int preferredPartSize)
    {
        if (sizeBytes < 0) throw new ArgumentOutOfRangeException(nameof(sizeBytes));

        long partSize = Math.Max(preferredPartSize, MinPartSize);
        if (CeilDiv(sizeBytes, partSize) > MaxParts)
            partSize = CeilDiv(CeilDiv(sizeBytes, MaxParts), MiB) * MiB;
        if (partSize > MaxPartSize || partSize > int.MaxValue)
            throw ApiException.BadRequest("File is too large for a multipart upload");

        var count = sizeBytes == 0 ? 1 : (int)CeilDiv(sizeBytes, partSize);
        return ((int)partSize, count);
    }

    public static double Progress(long uploadedBytes, long sizeBytes) =>
        sizeBytes <= 0 ? (uploadedBytes > 0 ? 1 : 0) : Math.Min(1.0, (double)uploadedBytes / sizeBytes);

    /// <summary>Server-controlled object key: {prefix}{deviceId}/{fileId}/{safeFilename}.</summary>
    public static string ObjectKey(string prefix, string deviceId, string fileId, string filename) =>
        $"{prefix}{Ids.Require(deviceId, "deviceId")}/{Ids.Require(fileId, "fileId")}/{SafeFilename(filename)}";

    /// <summary>
    /// Reduces a client-supplied filename to a safe single path segment. Path components, control
    /// characters and anything outside a conservative character set are removed or replaced.
    /// </summary>
    public static string SafeFilename(string? filename)
    {
        var name = (filename ?? "").Replace('\\', '/');
        name = name[(name.LastIndexOf('/') + 1)..].Trim();

        var sb = new StringBuilder(name.Length);
        foreach (var c in name)
            sb.Append(char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_' or ' ' or '(' or ')' ? c : '_');
        var safe = sb.ToString().Trim(' ', '.');

        if (safe.Length > 200) safe = safe[^200..];
        return safe.Length == 0 ? "file" : safe;
    }

    private static long CeilDiv(long a, long b) => (a + b - 1) / b;
}

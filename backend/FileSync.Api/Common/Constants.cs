using System.Text.RegularExpressions;

namespace FileSync.Api.Common;

public static class SyncModes
{
    public const string Auto = "auto";
    public const string Manual = "manual";
    public static readonly string[] All = [Auto, Manual];
}

public static class ConnectivityPolicies
{
    public const string WifiOnly = "wifi-only";
    public const string WifiAndCellular = "wifi-and-cellular";
    public static readonly string[] All = [WifiOnly, WifiAndCellular];
}

public static class Platforms
{
    public static readonly string[] All = ["android", "ios"];
}

public static class JobStatuses
{
    public const string Queued = "queued";
    public const string Uploading = "uploading";
    public const string Completed = "completed";
    public const string Aborted = "aborted";
    public const string Failed = "failed";

    public static bool IsActive(string status) => status is Queued or Uploading;
}

/// <summary>Backend-derived sync status shown in the dashboard.</summary>
public static class SyncStatuses
{
    public const string Waiting = "waiting";
    public const string Uploading = "uploading";
    public const string Synced = "synced";
    public const string Failed = "failed";
}

public static class Roles
{
    public const string Dashboard = "dashboard";
    public const string Device = "device";
}

public static class Claims
{
    public const string DeviceId = "device_id";
    public const string TokenGeneration = "gen";
}

public static partial class Ids
{
    public const int MaxLength = 64;

    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex Pattern();

    public static bool IsValid(string? id) => id is not null && Pattern().IsMatch(id);

    public static string Require(string? id, string field) =>
        IsValid(id) ? id! : throw ApiException.BadRequest($"{field} must be 1-64 characters of letters, digits, '-' or '_'");
}

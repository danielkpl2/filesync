namespace FileSync.Api.Config;

public sealed class AppOptions
{
    public required string AppPassword { get; init; }
    public required string JwtSigningKey { get; init; }
    public int TokenGeneration { get; init; } = 1;

    public required string AwsRegion { get; init; }
    public required string S3Bucket { get; init; }
    public required string S3Prefix { get; init; }
    public string? AwsAccessKeyId { get; init; }
    public string? AwsSecretAccessKey { get; init; }

    public required string DatabasePath { get; init; }

    public int AccessTokenLifetimeMinutes { get; init; } = 15;
    public int WebSessionLifetimeHours { get; init; } = 12;
    public int PresignedUrlLifetimeHours { get; init; } = 24;

    public int PartSizeBytes { get; init; } = 8 * 1024 * 1024;
    public long MaxFileSizeBytes { get; init; } = 5L * 1024 * 1024 * 1024;
    public int StaleDeviceMinutes { get; init; } = 15;
    public int LoginRateLimitPerMinute { get; init; } = 10;

    public string ConnectionString => $"Data Source={DatabasePath}";

    public static AppOptions FromConfiguration(IConfiguration config, string baseDirectory)
    {
        var errors = new List<string>();

        string Required(string key)
        {
            var value = config[key];
            if (string.IsNullOrWhiteSpace(value)) errors.Add($"{key} is not set");
            return value ?? "";
        }

        int Int(string key, int fallback, int min, int max)
        {
            var raw = config[key];
            if (string.IsNullOrWhiteSpace(raw)) return fallback;
            if (int.TryParse(raw, out var v) && v >= min && v <= max) return v;
            errors.Add($"{key} must be an integer between {min} and {max}");
            return fallback;
        }

        long Long(string key, long fallback, long min, long max)
        {
            var raw = config[key];
            if (string.IsNullOrWhiteSpace(raw)) return fallback;
            if (long.TryParse(raw, out var v) && v >= min && v <= max) return v;
            errors.Add($"{key} must be an integer between {min} and {max}");
            return fallback;
        }

        var jwtKey = Required("JWT_SIGNING_KEY");
        if (jwtKey.Length is > 0 and < 32) errors.Add("JWT_SIGNING_KEY must be at least 32 characters");

        var prefix = config["S3_PREFIX"] ?? "device-sync/";
        if (prefix.Length > 0 && !prefix.EndsWith('/')) prefix += "/";

        var dbPath = config["DATABASE_PATH"];
        dbPath = string.IsNullOrWhiteSpace(dbPath) ? "./data/sync.db" : dbPath;
        if (!Path.IsPathRooted(dbPath)) dbPath = Path.GetFullPath(Path.Combine(baseDirectory, dbPath));

        var options = new AppOptions
        {
            AppPassword = Required("APP_PASSWORD"),
            JwtSigningKey = jwtKey,
            TokenGeneration = Int("TOKEN_GENERATION", 1, 1, int.MaxValue),
            AwsRegion = Required("AWS_REGION"),
            S3Bucket = Required("S3_BUCKET"),
            S3Prefix = prefix,
            AwsAccessKeyId = NullIfEmpty(config["AWS_ACCESS_KEY_ID"]),
            AwsSecretAccessKey = NullIfEmpty(config["AWS_SECRET_ACCESS_KEY"]),
            DatabasePath = dbPath,
            AccessTokenLifetimeMinutes = Int("ACCESS_TOKEN_LIFETIME_MINUTES", 15, 1, 24 * 60),
            WebSessionLifetimeHours = Int("WEB_SESSION_LIFETIME_HOURS", 12, 1, 24 * 30),
            // SigV4 presigned URLs are limited to 7 days.
            PresignedUrlLifetimeHours = Int("PRESIGNED_URL_LIFETIME_HOURS", 24, 1, 7 * 24),
            // S3 requires non-final parts to be at least 5 MiB and at most 5 GiB.
            PartSizeBytes = Int("PART_SIZE_BYTES", 8 * 1024 * 1024, 5 * 1024 * 1024, int.MaxValue),
            MaxFileSizeBytes = Long("MAX_FILE_SIZE_BYTES", 5L * 1024 * 1024 * 1024, 1, 5L * 1024 * 1024 * 1024 * 1024),
            StaleDeviceMinutes = Int("STALE_DEVICE_MINUTES", 15, 1, 60 * 24 * 30),
            LoginRateLimitPerMinute = Int("LOGIN_RATE_LIMIT_PER_MINUTE", 10, 1, 100_000),
        };

        if (errors.Count > 0)
            throw new InvalidOperationException("Invalid configuration: " + string.Join("; ", errors));
        return options;
    }

    private static string? NullIfEmpty(string? s) => string.IsNullOrWhiteSpace(s) ? null : s;
}

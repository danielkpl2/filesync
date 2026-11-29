namespace FileSync.Api.Config;

/// <summary>
/// Loads a local <c>.env</c> file into environment variables. Real environment variables take precedence.
/// Looked up in FILESYNC_ENV_FILE, then the current directory and its parent (so it works when run from
/// either <c>backend/</c> or <c>backend/FileSync.Api/</c>).
/// </summary>
public static class EnvFile
{
    public static string? Load()
    {
        var explicitPath = Environment.GetEnvironmentVariable("FILESYNC_ENV_FILE");
        var cwd = Directory.GetCurrentDirectory();
        var candidates = explicitPath is { Length: > 0 }
            ? [explicitPath]
            : new[] { Path.Combine(cwd, ".env"), Path.Combine(cwd, "..", ".env") };

        var path = candidates.Select(Path.GetFullPath).FirstOrDefault(File.Exists);
        if (path is null) return null;

        DotNetEnv.Env.NoClobber().Load(path);
        return path;
    }
}

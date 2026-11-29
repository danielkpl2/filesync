using Microsoft.AspNetCore.StaticFiles;

namespace FileSync.Api.Common;

public static class MimeTypes
{
    private static readonly FileExtensionContentTypeProvider Provider = new();

    public static string Guess(string filename) =>
        Provider.TryGetContentType(filename, out var type) ? type : "application/octet-stream";
}

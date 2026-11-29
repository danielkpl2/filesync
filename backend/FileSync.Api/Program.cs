using FileSync.Api.Auth;
using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using FileSync.Api.Devices;
using FileSync.Api.Storage;
using FileSync.Api.Uploads;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.EntityFrameworkCore;

var envFile = EnvFile.Load();

var builder = WebApplication.CreateBuilder(args);
var baseDirectory = envFile is not null ? Path.GetDirectoryName(envFile)! : builder.Environment.ContentRootPath;

builder.Services.AddSingleton(sp => AppOptions.FromConfiguration(sp.GetRequiredService<IConfiguration>(), baseDirectory));
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<KeyedLock>();
builder.Services.AddSingleton<IObjectStorage, S3ObjectStorage>();
builder.Services.AddDbContext<AppDbContext>((sp, o) => o.UseSqlite(sp.GetRequiredService<AppOptions>().ConnectionString));
builder.Services.AddScoped<TokenService>();
builder.Services.AddScoped<ManifestService>();
builder.Services.AddScoped<DeviceQueries>();
builder.Services.AddScoped<UploadService>();
builder.Services.AddScoped<FileDeletionService>();
builder.Services.AddHostedService<UploadReconciler>();
builder.Services.AddScoped<CloudInventory>();
builder.Services.AddHostedService<CloudInventoryRefresher>();

builder.Services.AddFileSyncAuth();
builder.Services.AddProblemDetails();
builder.Services.AddExceptionHandler<ApiExceptionHandler>();
builder.Services.AddOpenApi();
builder.Services.Configure<ForwardedHeadersOptions>(o =>
    // Caddy runs on the same host; only loopback proxies are trusted (the default).
    o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto);

var app = builder.Build();

var options = app.Services.GetRequiredService<AppOptions>();
using (var scope = app.Services.CreateScope())
{
    Directory.CreateDirectory(Path.GetDirectoryName(options.DatabasePath)!);
    var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
    db.Database.Migrate();
    db.Database.ExecuteSqlRaw("PRAGMA journal_mode=WAL;");
}
app.Logger.LogInformation("Database: {Path}; bucket: {Bucket}/{Prefix}", options.DatabasePath, options.S3Bucket, options.S3Prefix);

app.UseForwardedHeaders();
app.UseExceptionHandler();
app.UseStatusCodePages();
app.UseDefaultFiles();
app.UseStaticFiles();
app.UseRouting();
app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();

if (app.Environment.IsDevelopment()) app.MapOpenApi().AllowAnonymous();

app.MapGet("/api/health", () => new { status = "ok" }).AllowAnonymous();
app.MapAuthEndpoints();
app.MapDeviceEndpoints();
app.MapUploadEndpoints();
app.MapStorageEndpoints();
app.MapCloudTransferEndpoints();
app.Map("/api/{**rest}", () => Results.NotFound());
// Dashboard SPA (built into wwwroot from backend/web).
app.MapFallbackToFile("index.html").AllowAnonymous();

app.Run();

public partial class Program;

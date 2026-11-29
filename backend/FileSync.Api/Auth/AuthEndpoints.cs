using System.Security.Claims;
using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Auth;

public sealed record LoginRequest(string? Password);

public sealed record DeviceLoginRequest(string? Password, string? DeviceId, string? DeviceName, string? Platform, string? AppVersion);

public sealed record DeviceLoginResponse(string DeviceId, string DeviceToken, string AccessToken, DateTime AccessTokenExpiresAt);

public sealed record RefreshRequest(string? DeviceId, string? DeviceToken);

public sealed record AccessTokenResponse(string AccessToken, DateTime AccessTokenExpiresAt);

public sealed record MeResponse(string Role, string? DeviceId);

public static class AuthEndpoints
{
    public static void MapAuthEndpoints(this IEndpointRouteBuilder app)
    {
        var auth = app.MapGroup("/api/auth");

        auth.MapPost("/login", async (LoginRequest req, HttpContext http, TokenService tokens, AppOptions options) =>
        {
            if (!tokens.VerifyPassword(req.Password)) throw ApiException.Unauthorized("Invalid password");
            await http.SignInAsync(CookieAuthenticationDefaults.AuthenticationScheme, AuthSetup.DashboardPrincipal(options));
            return Results.NoContent();
        }).AllowAnonymous().RequireRateLimiting(AuthSetup.LoginRateLimit);

        auth.MapPost("/logout", async (HttpContext http) =>
        {
            await http.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
            return Results.NoContent();
        }).AllowAnonymous();

        auth.MapGet("/me", (ClaimsPrincipal user) =>
            new MeResponse(user.IsDashboard() ? Roles.Dashboard : Roles.Device, user.DeviceId()));

        auth.MapPost("/device-login", async (DeviceLoginRequest req, TokenService tokens, AppDbContext db, TimeProvider time, AppOptions options, CancellationToken ct) =>
        {
            if (!tokens.VerifyPassword(req.Password)) throw ApiException.Unauthorized("Invalid password");

            var deviceId = Ids.Require(req.DeviceId, "deviceId");
            var platform = req.Platform?.ToLowerInvariant();
            if (platform is null || !Platforms.All.Contains(platform))
                throw ApiException.BadRequest("platform must be 'android' or 'ios'");

            var now = time.GetUtcNow().UtcDateTime;
            var device = await db.Devices.FirstOrDefaultAsync(d => d.Id == deviceId, ct);
            if (device is null)
            {
                device = new Device { Id = deviceId, CreatedAt = now };
                db.Devices.Add(device);
            }

            var deviceToken = TokenService.NewDeviceToken();
            device.Name = Truncate(req.DeviceName, 100) ?? deviceId;
            device.Platform = platform;
            device.AppVersion = Truncate(req.AppVersion, 50) ?? "";
            device.LastSeenAt = now;
            // Logging in with the password issues a fresh token and lifts any previous revocation.
            device.DeviceTokenHash = TokenService.HashDeviceToken(deviceToken);
            device.TokenIssuedAt = now;
            device.TokenGeneration = options.TokenGeneration;
            device.RevokedAt = null;
            await db.SaveChangesAsync(ct);

            var (access, expires) = tokens.CreateAccessToken(deviceId);
            return new DeviceLoginResponse(deviceId, deviceToken, access, expires);
        }).AllowAnonymous().RequireRateLimiting(AuthSetup.LoginRateLimit);

        auth.MapPost("/refresh", async (RefreshRequest req, TokenService tokens, AppDbContext db, TimeProvider time, AppOptions options, CancellationToken ct) =>
        {
            var device = Ids.IsValid(req.DeviceId)
                ? await db.Devices.FirstOrDefaultAsync(d => d.Id == req.DeviceId, ct)
                : null;
            if (device is null || device.RevokedAt is not null || device.TokenGeneration != options.TokenGeneration ||
                !TokenService.DeviceTokenMatches(req.DeviceToken, device.DeviceTokenHash))
                throw ApiException.Unauthorized("Invalid or revoked device token");

            device.LastSeenAt = time.GetUtcNow().UtcDateTime;
            await db.SaveChangesAsync(ct);
            var (access, expires) = tokens.CreateAccessToken(device.Id);
            return new AccessTokenResponse(access, expires);
        }).AllowAnonymous().RequireRateLimiting(AuthSetup.RefreshRateLimit);

        auth.MapPost("/device-logout", async (ClaimsPrincipal user, AppDbContext db, TimeProvider time, CancellationToken ct) =>
        {
            var device = await db.Devices.FirstAsync(d => d.Id == user.DeviceId(), ct);
            device.RevokedAt = time.GetUtcNow().UtcDateTime;
            device.DeviceTokenHash = "";
            await db.SaveChangesAsync(ct);
            return Results.NoContent();
        }).RequireAuthorization(AuthSetup.DevicePolicy);
    }

    private static string? Truncate(string? s, int max) =>
        string.IsNullOrWhiteSpace(s) ? null : s.Trim().Length <= max ? s.Trim() : s.Trim()[..max];
}

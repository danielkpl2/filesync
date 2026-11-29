using System.Security.Claims;
using System.Threading.RateLimiting;
using FileSync.Api.Common;
using FileSync.Api.Config;
using FileSync.Api.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.EntityFrameworkCore;
using Microsoft.IdentityModel.Tokens;

namespace FileSync.Api.Auth;

public static class AuthSetup
{
    public const string SmartScheme = "smart";
    public const string DashboardPolicy = "dashboard";
    public const string DevicePolicy = "device";
    public const string LoginRateLimit = "login";
    public const string RefreshRateLimit = "refresh";
    public const string CookieName = "filesync_session";

    public static IServiceCollection AddFileSyncAuth(this IServiceCollection services)
    {
        services.AddAuthentication(SmartScheme)
            // Bearer token => mobile JWT, otherwise => dashboard cookie.
            .AddPolicyScheme(SmartScheme, SmartScheme, o => o.ForwardDefaultSelector = ctx =>
                ctx.Request.Headers.Authorization.ToString().StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
                    ? JwtBearerDefaults.AuthenticationScheme
                    : CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(o =>
            {
                o.Cookie.Name = CookieName;
                o.Cookie.HttpOnly = true;
                o.Cookie.SameSite = SameSiteMode.Strict;
                // Secure whenever the request is HTTPS (directly or via forwarded headers from Caddy).
                o.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
                o.SlidingExpiration = false;
                o.Events.OnRedirectToLogin = ctx => { ctx.Response.StatusCode = 401; return Task.CompletedTask; };
                o.Events.OnRedirectToAccessDenied = ctx => { ctx.Response.StatusCode = 403; return Task.CompletedTask; };
                o.Events.OnValidatePrincipal = ctx =>
                {
                    var app = ctx.HttpContext.RequestServices.GetRequiredService<AppOptions>();
                    if (ctx.Principal?.FindFirstValue(Claims.TokenGeneration) != app.TokenGeneration.ToString())
                        ctx.RejectPrincipal();
                    return Task.CompletedTask;
                };
            })
            .AddJwtBearer(o =>
            {
                o.MapInboundClaims = false;
                o.Events = new JwtBearerEvents
                {
                    // Reject tokens of revoked devices immediately, not only at refresh.
                    OnTokenValidated = async ctx =>
                    {
                        var app = ctx.HttpContext.RequestServices.GetRequiredService<AppOptions>();
                        var db = ctx.HttpContext.RequestServices.GetRequiredService<AppDbContext>();
                        var deviceId = ctx.Principal?.FindFirstValue(Claims.DeviceId);
                        var device = deviceId is null ? null : await db.Devices.AsNoTracking()
                            .FirstOrDefaultAsync(d => d.Id == deviceId, ctx.HttpContext.RequestAborted);
                        if (device is null || device.RevokedAt is not null ||
                            ctx.Principal?.FindFirstValue(Claims.TokenGeneration) != app.TokenGeneration.ToString())
                            ctx.Fail("Device is revoked or token is outdated");
                    },
                };
            });

        // JWT and cookie settings depend on AppOptions, which is resolved lazily so tests can override configuration.
        services.AddOptions<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme).Configure<AppOptions>((o, app) =>
            o.TokenValidationParameters = new TokenValidationParameters
            {
                ValidIssuer = TokenService.Issuer,
                ValidAudience = TokenService.Audience,
                IssuerSigningKey = TokenService.SigningKey(app),
                RoleClaimType = ClaimTypes.Role,
                NameClaimType = Claims.DeviceId,
                ClockSkew = TimeSpan.FromSeconds(30),
            });
        services.AddOptions<CookieAuthenticationOptions>(CookieAuthenticationDefaults.AuthenticationScheme)
            .Configure<AppOptions>((o, app) => o.ExpireTimeSpan = TimeSpan.FromHours(app.WebSessionLifetimeHours));

        services.AddAuthorizationBuilder()
            .SetFallbackPolicy(new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build())
            .AddPolicy(DashboardPolicy, p => p.RequireRole(Roles.Dashboard))
            .AddPolicy(DevicePolicy, p => p.RequireRole(Roles.Device));

        services.AddRateLimiter(o =>
        {
            o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            o.AddPolicy(LoginRateLimit, ctx => FixedWindowPerIp(ctx, ctx.RequestServices.GetRequiredService<AppOptions>().LoginRateLimitPerMinute));
            o.AddPolicy(RefreshRateLimit, ctx => FixedWindowPerIp(ctx, 60));
        });

        return services;
    }

    private static RateLimitPartition<string> FixedWindowPerIp(HttpContext ctx, int permitsPerMinute) =>
        RateLimitPartition.GetFixedWindowLimiter(ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown",
            _ => new FixedWindowRateLimiterOptions { PermitLimit = permitsPerMinute, Window = TimeSpan.FromMinutes(1) });

    public static ClaimsPrincipal DashboardPrincipal(AppOptions app) =>
        new(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.Name, "dashboard"),
            new Claim(ClaimTypes.Role, Roles.Dashboard),
            new Claim(Claims.TokenGeneration, app.TokenGeneration.ToString()),
        ], CookieAuthenticationDefaults.AuthenticationScheme));
}

public static class PrincipalExtensions
{
    public static bool IsDashboard(this ClaimsPrincipal user) => user.IsInRole(Roles.Dashboard);

    public static string? DeviceId(this ClaimsPrincipal user) =>
        user.IsInRole(Roles.Device) ? user.FindFirstValue(Claims.DeviceId) : null;

    /// <summary>The dashboard may access any device; a device may only access itself.</summary>
    public static void EnsureCanAccessDevice(this ClaimsPrincipal user, string deviceId)
    {
        if (!user.IsDashboard() && user.DeviceId() != deviceId) throw ApiException.Forbidden();
    }

    public static void EnsureIsDevice(this ClaimsPrincipal user, string deviceId)
    {
        if (user.DeviceId() != deviceId) throw ApiException.Forbidden();
    }
}

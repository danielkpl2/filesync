using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using FileSync.Api.Common;
using FileSync.Api.Config;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace FileSync.Api.Auth;

public sealed class TokenService(AppOptions options, TimeProvider time)
{
    public const string Issuer = "filesync";
    public const string Audience = "filesync-mobile";

    public static SymmetricSecurityKey SigningKey(AppOptions options) =>
        new(Encoding.UTF8.GetBytes(options.JwtSigningKey));

    public bool VerifyPassword(string? password)
    {
        if (string.IsNullOrEmpty(password)) return false;
        var a = SHA256.HashData(Encoding.UTF8.GetBytes(password));
        var b = SHA256.HashData(Encoding.UTF8.GetBytes(options.AppPassword));
        return CryptographicOperations.FixedTimeEquals(a, b);
    }

    public (string Token, DateTime ExpiresAt) CreateAccessToken(string deviceId)
    {
        var now = time.GetUtcNow().UtcDateTime;
        var expires = now.AddMinutes(options.AccessTokenLifetimeMinutes);
        var token = new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = Issuer,
            Audience = Audience,
            IssuedAt = now,
            NotBefore = now,
            Expires = expires,
            Subject = new ClaimsIdentity(
            [
                new Claim(ClaimTypes.Role, Roles.Device),
                new Claim(Claims.DeviceId, deviceId),
                new Claim(Claims.TokenGeneration, options.TokenGeneration.ToString()),
            ]),
            SigningCredentials = new SigningCredentials(SigningKey(options), SecurityAlgorithms.HmacSha256),
        });
        return (token, expires);
    }

    /// <summary>
    /// Capability token allowing only "complete upload job X" until <paramref name="expiresAt"/>. Given to native
    /// background uploaders (like presigned URLs) so they can finish an upload without holding device credentials.
    /// </summary>
    public string CreateCompletionToken(string jobId, DateTime expiresAt)
    {
        var expiry = new DateTimeOffset(expiresAt, TimeSpan.Zero).ToUnixTimeSeconds();
        return $"{expiry}.{CompletionSignature(jobId, expiry)}";
    }

    public bool ValidateCompletionToken(string jobId, string? token)
    {
        var parts = token?.Split('.');
        if (parts is not { Length: 2 } || !long.TryParse(parts[0], out var expiry)) return false;
        if (DateTimeOffset.FromUnixTimeSeconds(expiry) < time.GetUtcNow()) return false;
        return CryptographicOperations.FixedTimeEquals(
            Encoding.ASCII.GetBytes(parts[1]), Encoding.ASCII.GetBytes(CompletionSignature(jobId, expiry)));
    }

    private string CompletionSignature(string jobId, long expiry) =>
        Base64UrlEncoder.Encode(HMACSHA256.HashData(Encoding.UTF8.GetBytes(options.JwtSigningKey), Encoding.UTF8.GetBytes($"complete|{jobId}|{expiry}")));

    public static string NewDeviceToken() => Base64UrlEncoder.Encode(RandomNumberGenerator.GetBytes(32));

    public static string HashDeviceToken(string token) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    public static bool DeviceTokenMatches(string? presented, string storedHash)
    {
        if (string.IsNullOrEmpty(presented) || string.IsNullOrEmpty(storedHash)) return false;
        return CryptographicOperations.FixedTimeEquals(
            Encoding.ASCII.GetBytes(HashDeviceToken(presented)), Encoding.ASCII.GetBytes(storedHash));
    }
}

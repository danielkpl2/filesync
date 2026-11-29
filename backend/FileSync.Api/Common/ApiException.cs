using Microsoft.AspNetCore.Diagnostics;

namespace FileSync.Api.Common;

public sealed class ApiException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;

    public static ApiException BadRequest(string message) => new(StatusCodes.Status400BadRequest, message);
    public static ApiException NotFound(string message) => new(StatusCodes.Status404NotFound, message);
    public static ApiException Conflict(string message) => new(StatusCodes.Status409Conflict, message);
    public static ApiException Forbidden(string message = "Access denied") => new(StatusCodes.Status403Forbidden, message);
    public static ApiException Unauthorized(string message = "Unauthorized") => new(StatusCodes.Status401Unauthorized, message);
}

public sealed class ApiExceptionHandler(IProblemDetailsService problemDetails) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(HttpContext context, Exception exception, CancellationToken ct)
    {
        if (exception is not ApiException api) return false;

        context.Response.StatusCode = api.StatusCode;
        return await problemDetails.TryWriteAsync(new ProblemDetailsContext
        {
            HttpContext = context,
            Exception = exception,
            ProblemDetails = { Status = api.StatusCode, Title = api.Message },
        });
    }
}

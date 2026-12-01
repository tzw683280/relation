using System.Text.Json;

namespace Relation.Launcher;

/// <summary>
/// Launcher 配置。
///
/// 本地优先模式下不再要求云端前端与云端 API 地址：
/// - 前端由本机 Hono API 直接提供（http://127.0.0.1:&lt;apiPort&gt;/）；
/// - 本机 API 与微信引擎端口可在 launcher.json 中调整，默认 47654 / 47653。
///
/// 保留可选的前端/API 覆盖项，仅供开发者调试；普通安装包不写入这些字段。
/// </summary>
public sealed class LauncherConfig
{
    public required int ApiPort { get; init; }
    public required int EnginePort { get; init; }
    public Uri? FrontendOverride { get; init; }
    public Uri? CloudApiOverride { get; init; }

    public static LauncherConfig Load(string baseDirectory)
    {
        var file = Path.Combine(baseDirectory, "launcher.json");
        ConfigFile? stored = null;
        if (File.Exists(file))
        {
            stored = JsonSerializer.Deserialize<ConfigFile>(
                File.ReadAllText(file),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        }

        var apiPortValue =
            Environment.GetEnvironmentVariable("RELATION_API_PORT")
            ?? stored?.ApiPort?.ToString()
            ?? "47654";
        var enginePortValue =
            Environment.GetEnvironmentVariable("RELATION_ENGINE_PORT")
            ?? stored?.EnginePort?.ToString()
            ?? "47653";

        if (!int.TryParse(apiPortValue, out var apiPort) || apiPort is < 1 or > 65535)
        {
            throw new InvalidOperationException("apiPort 必须是 1-65535 的整数。");
        }

        if (!int.TryParse(enginePortValue, out var enginePort) || enginePort is < 1 or > 65535)
        {
            throw new InvalidOperationException("enginePort 必须是 1-65535 的整数。");
        }

        var frontendValue =
            Environment.GetEnvironmentVariable("RELATION_FRONTEND_URL") ?? stored?.FrontendUrl;
        var cloudApiValue =
            Environment.GetEnvironmentVariable("RELATION_CLOUD_API_URL") ?? stored?.CloudApiUrl;

        return new LauncherConfig
        {
            ApiPort = apiPort,
            EnginePort = enginePort,
            FrontendOverride = ParseOptionalHttpUri(frontendValue, "frontendUrl"),
            CloudApiOverride = ParseOptionalHttpUri(cloudApiValue, "cloudApiUrl"),
        };
    }

    private static Uri? ParseOptionalHttpUri(string? value, string name)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            throw new InvalidOperationException($"launcher.json 的 {name} 必须是 http/https 绝对地址。");
        }
        return uri;
    }

    private sealed class ConfigFile
    {
        public int? ApiPort { get; set; }
        public int? EnginePort { get; set; }
        public string? FrontendUrl { get; set; }
        public string? CloudApiUrl { get; set; }
    }
}

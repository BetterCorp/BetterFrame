using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using System.Security.Cryptography;
using OneOf;
using Shared.Models;
using Shared.Models.Events;
using Microsoft.Extensions.Logging;

namespace BetterCorp.BetterFrame;

public sealed partial class BetterFramePlugin : IPlugin, IPluginSettings, IPluginCameraSettings, IPluginPairing
{
  private PluginContext _context = null!;
  private CatalogOutbox _outbox = null!;
  private ReaderAccessCache _access = null!;
  private readonly Channel<bool> _changes = Channel.CreateBounded<bool>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropOldest });
  private CancellationTokenSource? _stop;
  private Task[] _tasks = [];
  private NativeRtspServer? _rtsp;
  private sealed record ListenerSettings(string Bind, int Port, string Certificate, string Key, string Http);
  private ListenerSettings? _listeners;
  private ListenerSettings ListenerConfiguration() => new(RtspBindAddress(Config("listenAddress", "127.0.0.1")), int.Parse(Config("rtspPort", "8554")), Config("tlsCertificate"), Config("tlsKey"), Config("httpListenUrl", "http://127.0.0.1:8555"));
  private readonly HttpClient _http = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(15) };
  private readonly object _gate = new();
  private ConcurrentDictionary<(ConnectionCredentials Connection, string Scope), Lazy<Task>> _readerRefreshes = new();
  private static readonly TimeSpan ReaderRefreshDelay = TimeSpan.FromSeconds(5);
  private bool _force;
  public PluginMetadata Metadata { get; } = new() { Id = "bettercorp-betterframe", Name = "BetterFrame", Version = "1.1.0", Description = "Browser pairing, event-driven NVR and display-group synchronization with native RTSP output" };
  public OneOf<Success, Error> Initialize(PluginContext context)
  {
    if (context.CameraRegistry == null || context.EventBus == null || context.StreamTap == null) throw new InvalidOperationException("BetterFrame requires native camera registry, events and stream taps");
    _context = context;
    var directory = Path.Combine(context.Environment.DataPath, "betterframe");
    Directory.CreateDirectory(directory);
    if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    _outbox = new CatalogOutbox(directory); _access = new ReaderAccessCache(directory);
    _pairedConnectionPath = Path.Combine(directory, "connection.json");
    _pairingAdministrationPath = Path.Combine(directory, "proxy-admin.json");
    if (File.Exists(_pairedConnectionPath)) _pairedConnection = JsonSerializer.Deserialize<PairedConnection>(File.ReadAllText(_pairedConnectionPath), CatalogBuilder.Json);
    _stagedConnectionPath = Path.Combine(directory, "pending-connection.json");
    if (File.Exists(_stagedConnectionPath)) _stagedConnection = JsonSerializer.Deserialize<PairedConnection>(File.ReadAllText(_stagedConnectionPath), CatalogBuilder.Json);
    _recoveryConnectionPath = Path.Combine(directory, "recovery-connections.json"); LoadRecoveryConnections();
    return new Success();
  }
  private string Config(string key, string fallback = "") => PairedValue(key) ?? _context.Config.Get(key, fallback);
  private sealed record ConnectionCredentials(string CallbackUrl, string IntegrationToken, string ViewerUsername, string ViewerPassword);
  private ConnectionCredentials CaptureConnection()
  {
    var paired = Volatile.Read(ref _pairedConnection);
    return paired is { } p ? new(p.CallbackUrl, p.IntegrationToken, p.ViewerUsername, p.ViewerPassword)
      : new(_context.Config.Get("callbackUrl", ""), _context.Config.Get("integrationToken", ""),
        _context.Config.Get("viewerUsername", "betterframe"), _context.Config.Get("viewerPassword", ""));
  }
  private (string, string) ViewerCredentials()
  {
    var connection = CaptureConnection(); return (connection.ViewerUsername, connection.ViewerPassword);
  }
  private static Uri Authority(string value)
  {
    var uri = new Uri(value, UriKind.Absolute);
    if (uri.Scheme != "https" && !(uri.Scheme == "http" && uri.IsLoopback)) throw new ArgumentException("Use an HTTPS authority URL; HTTP is permitted only for loopback");
    return uri;
  }
  private DisplayGroup[] Groups() => CatalogBuilder.ParseGroups(Config("groups", "[]"));
  private void Changed(bool force = false, bool revoke = true)
  {
    lock (_gate) _force |= force;
    if (revoke) _rtsp?.Invalidate();
    _changes.Writer.TryWrite(true);
  }
  public async Task<OneOf<Success, Error>> StartAsync(CancellationToken ct)
  {
    _stop = CancellationTokenSource.CreateLinkedTokenSource(ct); var token = _stop.Token;
    _readerRefreshes = new();
    _rtsp = new NativeRtspServer(_context.StreamTap!, CanViewAsync, ViewerCredentials, ValidateViewerAsync, ViewerCameraMatches, RevalidateViewerAsync);
    var http = new NativeHttpServer(_context, CanViewAsync, ValidateViewerAsync, ViewerCameraMatches, RevalidateViewerAsync);
    var listeners = _listeners = ListenerConfiguration();
    var rtspRun = _rtsp.RunAsync(listeners.Bind, listeners.Port, listeners.Certificate, listeners.Key, token);
    var httpRun = http.RunAsync(listeners.Http, token);
    _tasks = [Watch<CameraAdded>(token), Watch<CameraUpdated>(token), Watch<CameraRemoved>(token), Watch<CameraConfigChanged>(token),
      Watch<StreamStarted>(token, false), Watch<CameraRecordingChanged>(token, false),
      SynchronizeAsync(token), RecoverPairingAsync(token), rtspRun, httpRun];
    try {
      var ready = Task.WhenAll(_rtsp.ListeningPort, http.Ready);
      var first = await Task.WhenAny(ready, rtspRun, httpRun).WaitAsync(token);
      await first;
      if (first != ready) throw new InvalidOperationException("Native media stopped during startup");
      if (_stagedConnection != null || _recoveryConnections.Connections.Length > 0) _pairingRecovery.Writer.TryWrite(true);
      Changed(true); return new Success();
    } catch {
      _stop.Cancel(); try { await Task.WhenAll(_tasks); } catch { }
      return Error.Create(0x10bf, 1, Result.BadRequest, "BetterFrame media listeners could not start; check bind addresses, ports and certificates");
    }
  }
  private async Task Watch<T>(CancellationToken ct, bool revoke = true) where T : ISystemEvent
  { await foreach (var unused in _context.EventBus!.SubscribeAsync<T>(ct)) Changed(revoke: revoke); }
  private async Task SynchronizeAsync(CancellationToken ct)
  {
    // Retry delivery from disk; do not periodically query the camera catalog.
    var retry = false;
    while (!ct.IsCancellationRequested) {
      if (!retry) {
        await _changes.Reader.ReadAsync(ct); await Task.Delay(100, ct);
        while (_changes.Reader.TryRead(out _)) { }
        try {
          if (_context.RecordingControl is { IsReady: false }) throw new InvalidOperationException("Native recorder is starting");
          var cameras = await _context.CameraRegistry!.GetCamerasAsync(ct);
          if (cameras.IsT1) throw new InvalidOperationException("Native camera registry unavailable");
          var allowed = await FilterPolicyAsync(cameras.AsT0, ct);
          bool force; lock (_gate) { force = _force; _force = false; }
          var catalog = CatalogBuilder.Build(_outbox.InstanceId, 0, Config("name", "SimpleVMS"), allowed, Groups());
          if (catalog.Cameras.Length < allowed.Count) _context.LoggerFactory.CreateLogger("BetterFrame")
            .LogWarning("Exporting {Exported} of {Available} cameras: unsupported profiles or the 4096-camera/4-MiB catalog limit excluded cameras", catalog.Cameras.Length, allowed.Count);
          try { _outbox.Enqueue(catalog, force); }
          catch { lock (_gate) _force |= force; throw; }
        } catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch { await Task.Delay(TimeSpan.FromSeconds(5), ct); _changes.Writer.TryWrite(true); continue; }
      }
      retry = false; var pending = _outbox.Pending; var connection = CaptureConnection();
      if (pending == null || string.IsNullOrWhiteSpace(connection.CallbackUrl)) continue;
      try {
        var destination = Authority(connection.CallbackUrl);
        var secret = connection.IntegrationToken; if (secret.Length < 32) throw new InvalidOperationException("Configure an integration token");
        using var request = new HttpRequestMessage(HttpMethod.Post, destination);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", secret);
        request.Content = new StringContent(JsonSerializer.Serialize(pending, CatalogBuilder.Json), Encoding.UTF8, "application/json");
        using var response = await _http.SendAsync(request, ct); response.EnsureSuccessStatusCode();
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
        var acknowledged = body.RootElement.GetProperty("revision").GetInt64();
        if (acknowledged < pending.Revision) throw new InvalidOperationException("Snapshot not acknowledged");
        if (body.RootElement.TryGetProperty("grants", out var grants)) {
          _access.Replace(destination.AbsoluteUri, grants.EnumerateArray().SelectMany(g => g.GetProperty("cameraIds").EnumerateArray()
            .Select(camera => g.GetProperty("kioskId").GetString() + "/" + camera.GetString())).ToArray());
        }
        _outbox.Acknowledge(acknowledged);
        if (acknowledged > pending.Revision) Changed(true, false); // Recorder state restored from an older backup.
      } catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
      catch (Exception error) {
        _context.LoggerFactory.CreateLogger("BetterFrame").LogWarning(error, "Catalog delivery or grant persistence failed; retaining pending delivery for retry");
        await Task.Delay(TimeSpan.FromSeconds(5), ct); retry = !_changes.Reader.TryPeek(out _);
      }
    }
  }
  private async Task<IReadOnlyList<CameraInfo>> FilterPolicyAsync(IReadOnlyList<CameraInfo> cameras, CancellationToken ct)
  {
    // An optional ControlRoom authority excludes incident-only cameras from ordinary viewer exports.
    if (string.IsNullOrEmpty(Config("controlRoomUrl"))) {
      if (File.Exists(Path.Combine(_context.Environment.DataPath, "controlroom", "policy.sqlite")))
        throw new InvalidOperationException("Configure the ControlRoom policy authority before exporting this recorder");
      return cameras;
    }
    var root = Authority(Config("controlRoomUrl")).AbsoluteUri.TrimEnd('/');
    async Task<JsonDocument> Read(string path) {
      using var request = new HttpRequestMessage(HttpMethod.Get, root + path);
      request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Config("controlRoomKey"));
      using var response = await _http.SendAsync(request, ct); response.EnsureSuccessStatusCode();
      return JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
    }
    using var groups = await Read("/groups"); using var bindings = await Read("/cameras");
    var allowedGroups = groups.RootElement.EnumerateArray().Where(g => g.GetProperty("purpose").GetString() != "alarm_review").Select(g => g.GetProperty("id").GetGuid()).ToHashSet();
    var allowed = bindings.RootElement.EnumerateArray().Where(c => c.GetProperty("enabled").GetBoolean() && allowedGroups.Contains(c.GetProperty("groupId").GetGuid())).Select(c => c.GetProperty("cameraId").GetGuid()).ToHashSet();
    return cameras.Where(c => allowed.Contains(c.Id)).ToArray();
  }
  private async Task<bool> CanViewAsync(Guid cameraId, string profile, CancellationToken ct)
  {
    var camera = await _context.CameraRegistry!.GetCameraAsync(cameraId, ct);
    if (camera.IsT1 || !camera.AsT0.Streams.Any(s => s.Profile == profile && s.IsRootStream)) return false;
    return (await FilterPolicyAsync([camera.AsT0], ct)).Count == 1;
  }
  private Task<bool> ValidateViewerAsync(string authorization, CancellationToken ct) =>
    CheckViewerAsync(authorization, false, ct);
  private Task<bool> RevalidateViewerAsync(string authorization, CancellationToken ct) =>
    CheckViewerAsync(authorization, true, ct);
  private async Task<bool> CheckViewerAsync(string authorization, bool playing, CancellationToken ct)
  {
    try {
      var connection = CaptureConnection();
      if (!authorization.StartsWith("Basic ", StringComparison.OrdinalIgnoreCase) || authorization.Length > 2048) return false;
      var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(authorization[6..]));
      var split = decoded.IndexOf(':'); if (split < 0) return false;
      var username = decoded[..split]; var password = decoded[(split + 1)..];
      var prefix = connection.ViewerUsername + "/";
      if (!username.StartsWith(prefix, StringComparison.Ordinal) || connection.ViewerPassword.Length < 16
        || connection.IntegrationToken.Length < 32) return false;
      var scope = username[prefix.Length..]; var parts = scope.Split('/');
      if (parts.Length != 2 || !Guid.TryParse(parts[0], out _) || !Guid.TryParse(parts[1], out _)) return false;
      var kioskId = parts[0]; var cameraId = parts[1];
      var digest = HMACSHA256.HashData(Encoding.UTF8.GetBytes(connection.ViewerPassword), Encoding.UTF8.GetBytes(scope));
      var expected = Convert.ToBase64String(digest).TrimEnd('=').Replace('+', '-').Replace('/', '_');
      if (!NativeRtspServer.ConstantEquals(password, expected)) return false;
      var destination = Authority(connection.CallbackUrl);
      if (!destination.AbsolutePath.EndsWith("/events", StringComparison.Ordinal)) return false;
      var stop = _stop?.Token ?? ct;
      var refreshes = _readerRefreshes;
      var refresh = refreshes.GetOrAdd((connection, scope), key => new Lazy<Task>(() => {
        var task = Task.Run(() => RefreshViewerAsync(connection, destination, scope, kioskId, cameraId, stop));
        _ = RetireReaderRefreshAsync(refreshes, key, task, stop);
        return task;
      })).Value;
      var cached = _access.Decision(destination.AbsoluteUri, scope);
      // A known reader uses the durable decision. Only a first-time reader needs a live positive reply.
      if (cached.HasValue || playing) return cached == true;
      await refresh.WaitAsync(ct);
      return CaptureConnection() == connection && _access.Allows(destination.AbsoluteUri, scope);
    } catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
    catch { return false; }
  }
  private static async Task RetireReaderRefreshAsync(
    ConcurrentDictionary<(ConnectionCredentials Connection, string Scope), Lazy<Task>> refreshes,
    (ConnectionCredentials Connection, string Scope) key, Task refresh, CancellationToken stop)
  {
    try {
      await refresh;
      await Task.Delay(ReaderRefreshDelay, stop);
    } catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
    finally { refreshes.TryRemove(key, out _); }
  }
  private async Task RefreshViewerAsync(ConnectionCredentials connection, Uri destination, string scope, string kioskId, string cameraId, CancellationToken stop)
  {
    try {
      stop.ThrowIfCancellationRequested();
      var address = new UriBuilder(destination) { Path = destination.AbsolutePath[..^6] + "access", Query = "kioskId=" + Uri.EscapeDataString(kioskId) + "&cameraId=" + Uri.EscapeDataString(cameraId) };
      using var request = new HttpRequestMessage(HttpMethod.Get, address.Uri);
      request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", connection.IntegrationToken);
      var generation = _access.Generation;
      using var response = await _http.SendAsync(request, stop);
      bool allowed;
      if ((int)response.StatusCode is 401 or 403 or 404) allowed = false;
      else {
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(stop));
        allowed = json.RootElement.GetProperty("allowed").GetBoolean();
      }
      stop.ThrowIfCancellationRequested();
      if (CaptureConnection() == connection) _access.Record(destination.AbsoluteUri, scope, allowed, generation);
    } catch (Exception error) when (error is HttpRequestException or OperationCanceledException or JsonException or InvalidOperationException or KeyNotFoundException) {
      // An unavailable authority or invalid reply does not change the last verified decision.
    } catch (Exception error) {
      _context.LoggerFactory.CreateLogger("BetterFrame").LogWarning(error, "Unable to persist the recorder reader decision");
    }
  }
  private static bool ViewerCameraMatches(string authorization, Guid cameraId)
  {
    try {
      var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(authorization[6..]));
      var user = decoded.Split(':', 2)[0];
      return Guid.TryParse(user.Split('/').Last(), out var scoped) && scoped == cameraId;
    } catch { return false; }
  }
  public async Task<OneOf<Success, Error>> StopAsync(CancellationToken ct)
  {
    _stop?.Cancel();
    try { await Task.WhenAll(_tasks).WaitAsync(ct); } catch (OperationCanceledException) { }
    var refreshes = _readerRefreshes.Values.Where(refresh => refresh.IsValueCreated).Select(refresh => refresh.Value);
    try { await Task.WhenAll(refreshes).WaitAsync(ct); } catch (OperationCanceledException) { }
    _stop?.Dispose(); _stop = null; return new Success();
  }
  private static readonly (string Key, string Label, string Type, string Default)[] Fields = [
    ("name", "NVR name", "string", "SimpleVMS"), ("betterFrameUrl", "BetterFrame URL", "string", ""),
    ("listenAddress", "RTSP bind address (restart required)", "string", "127.0.0.1"), ("rtspPort", "RTSP port (restart required)", "int", "8554"),
    ("tlsCertificate", "TLS certificate PEM (restart required)", "string", ""), ("tlsKey", "TLS key PEM (restart required)", "string", ""),
    ("httpListenUrl", "Browser media listener (restart required)", "string", "http://127.0.0.1:8555"),
    ("controlRoomUrl", "ControlRoom policy URL", "string", ""), ("controlRoomKey", "ControlRoom service key", "password", "")
  ];
  public IReadOnlyList<SettingGroup> GetSchema() => [new() { Key = "betterframe", Order = 0, Label = "BetterFrame",
    Description = _stagedConnection != null || _recoveryConnections.Connections.Length > 0 ? "An earlier pairing is unfinished. You can pair again; existing connection credentials will be preserved." : _pairedConnection == null ? "Enter your BetterFrame URL and pair. Credentials are generated automatically." : "Paired with BetterFrame. Pair again to reconnect; existing BF cameras and layouts are preserved.",
    Fields = Fields.Where(f => f.Key is "name" or "betterFrameUrl").Select((f, i) => new SettingField { Key = f.Key, Label = f.Label, Type = f.Type, Order = i, DefaultValue = f.Default })
      .Append(new SettingField { Key = "pair", Label = _stagedConnection != null ? "Restart pairing" : "Pair with BetterFrame", Type = "pairing", Order = 2 }).ToArray() },
    new() { Key = "advanced", Order = 1, Label = "Advanced media and policy", Description = "Listener addresses, certificates and optional recorder policy. Pairing credentials are managed automatically.",
      Fields = Fields.Where(f => f.Key is not ("name" or "betterFrameUrl")).Select((f, i) => new SettingField { Key = f.Key, Label = f.Label, Type = f.Type, Order = i, DefaultValue = f.Default }).ToArray() },
    new() { Key = "displayGroups", Order = 2, Label = "Display groups", Description = "Groups create read-only layouts in BetterFrame. Assign cameras through each camera's BetterFrame settings. Recording policies are independent.",
      Fields = new[] { new SettingField { Key = "newGroupName", Label = "New group name", Type = "string", Order = 0 } }
        .Concat(Groups().SelectMany((g, i) => new[] {
          new SettingField { Key = "groupName_" + g.Id, Label = g.Name, Type = "string", Order = i * 2 + 1 },
          new SettingField { Key = "deleteGroup_" + g.Id, Label = "Delete " + g.Name, Type = "bool", Order = i * 2 + 2, DefaultValue = "false" }
        })).ToArray() }];
  public IReadOnlyDictionary<string, string> GetValues()
  {
    var values = Fields.ToDictionary(f => f.Key, f => Config(f.Key, f.Default)); values["newGroupName"] = "";
    foreach (var group in Groups()) { values["groupName_" + group.Id] = group.Name; values["deleteGroup_" + group.Id] = "false"; }
    return values;
  }
  public OneOf<Success, Error> ValidateValue(string key, string value)
  {
    try {
    if (key == "newGroupName" || key.StartsWith("groupName_")) {
      if (value.Length > 255 || (key != "newGroupName" && string.IsNullOrWhiteSpace(value))) throw new ArgumentException("Use a group name of 1–255 characters");
      return new Success();
    }
    if (key.StartsWith("deleteGroup_")) { if (value is not ("true" or "false")) throw new ArgumentException("Invalid deletion flag"); return new Success(); }
    if (!Fields.Any(f => f.Key == key) && key is not ("integrationToken" or "viewerPassword" or "viewerUsername" or "callbackUrl")) throw new ArgumentException("Unknown setting");
    if (key == "integrationToken" && value.Length != 0 && value.Length is < 32 or > 256) throw new ArgumentException("Use an integration token of 32–256 characters");
    if (key == "viewerPassword" && value.Length != 0 && value.Length is < 16 or > 512) throw new ArgumentException("Use a viewer password of 16–512 characters");
    if (key == "viewerUsername" && !System.Text.RegularExpressions.Regex.IsMatch(value, "^[a-zA-Z0-9_.-]{1,128}$")) throw new ArgumentException("Use a viewer username containing letters, digits, dots, underscores or hyphens");
    if (key == "name" && (string.IsNullOrWhiteSpace(value) || value.Length > 255)) throw new ArgumentException("Use an NVR name of 1–255 characters");
    if (key == "rtspPort" && (!int.TryParse(value, out var port) || port is < 1 or > 65535)) throw new ArgumentException("Invalid RTSP port");
    if (key is "callbackUrl" or "controlRoomUrl" or "betterFrameUrl" && value != "") Authority(value);
    return new Success();
    } catch (Exception error) when (error is ArgumentException or FormatException) {
      return Error.Create(0x10bf, 2, Result.BadRequest, error.Message);
    }
  }
  public OneOf<Success, Error> ApplyValues(IReadOnlyDictionary<string, string> values)
  {
    foreach (var item in values) {
      var validation = ValidateValue(item.Key, item.Value);
      if (validation.IsT1) return validation.AsT1;
    }
    lock (_gate) {
      var groups = Groups().Where(g => values.GetValueOrDefault("deleteGroup_" + g.Id) != "true")
        .Select(g => g with { Name = values.GetValueOrDefault("groupName_" + g.Id, g.Name).Trim() }).ToList();
      if (!string.IsNullOrWhiteSpace(values.GetValueOrDefault("newGroupName"))) groups.Add(new(Guid.NewGuid(), values["newGroupName"].Trim(), []));
      try { SaveGroups(groups.ToArray()); }
      catch (ArgumentException error) { return Error.Create(0x10bf, 2, Result.BadRequest, error.Message); }
      foreach (var item in values.Where(v => Fields.Any(f => f.Key == v.Key) || v.Key is "integrationToken" or "viewerPassword" or "viewerUsername" or "callbackUrl")) _context.Config.Set(item.Key, item.Value);
    }
    Changed(true); return new Success();
  }
  private void SaveGroups(DisplayGroup[] groups)
  {
    var encoded = JsonSerializer.Serialize(groups, CatalogBuilder.Json); CatalogBuilder.ParseGroups(encoded); _context.Config.Set("groups", encoded);
  }
  public IReadOnlyList<SettingGroup> GetSchema(Guid cameraId) => [new() { Key = "betterframe-groups", Label = "BetterFrame display groups", Order = 0,
    Description = "Choose which generated camera walls include this camera.", Fields = Groups().Select((g, i) => new SettingField {
      Key = "member_" + g.Id, Label = g.Name, Type = "bool", Order = i, DefaultValue = "false"
    }).ToArray() }];
  public IReadOnlyDictionary<string, string> GetValues(Guid cameraId) => Groups().ToDictionary(g => "member_" + g.Id, g => g.CameraIds.Contains(cameraId) ? "true" : "false");
  public OneOf<Success, Error> ValidateValue(Guid cameraId, string key, string value)
  {
    try {
      var group = Groups().SingleOrDefault(g => key == "member_" + g.Id);
      if (group == null || value is not ("true" or "false")) throw new ArgumentException("Unknown display group");
      if (value == "true" && !group.CameraIds.Contains(cameraId) && group.CameraIds.Length >= 32) throw new ArgumentException("A display group supports at most 32 cameras; remove a camera before adding another");
      return new Success();
    } catch (ArgumentException error) { return Error.Create(0x10bf, 2, Result.BadRequest, error.Message); }
  }
  public OneOf<Success, Error> ApplyValues(Guid cameraId, IReadOnlyDictionary<string, string> values)
  {
    lock (_gate) {
      foreach (var item in values) {
        var validation = ValidateValue(cameraId, item.Key, item.Value);
        if (validation.IsT1) return validation.AsT1;
      }
      try {
        SaveGroups(Groups().Select(g => values.TryGetValue("member_" + g.Id, out var included)
          ? g with { CameraIds = included == "true" ? g.CameraIds.Append(cameraId).Distinct().ToArray() : g.CameraIds.Where(id => id != cameraId).ToArray() } : g).ToArray());
      } catch (ArgumentException error) { return Error.Create(0x10bf, 2, Result.BadRequest, error.Message); }
    }
    Changed(); return new Success();
  }
  public Task<OneOf<Success, Error>> OnRemovedAsync(Guid cameraId, CancellationToken ct)
  {
    lock (_gate) SaveGroups(Groups().Select(g => g with { CameraIds = g.CameraIds.Where(id => id != cameraId).ToArray() }).ToArray());
    Changed(); return Task.FromResult<OneOf<Success, Error>>(new Success());
  }
}

using System.Buffers.Binary;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using NUnit.Framework;
using OneOf;
using Shared.Models;
using Shared.Models.Formats;
using BetterCorp.BetterFrame;
using Microsoft.Extensions.Logging;
using System.Net;
using System.Collections.Concurrent;
using System.Threading.Channels;
using Shared.Models.Events;
using System.Security.Cryptography;
using System.Diagnostics;

namespace BetterFrame.Tests;

public sealed partial class IntegrationTests
{
  [TestCase("callbackUrl")] [TestCase("controlRoomUrl")]
  public void AuthoritySettingsRejectInsecureRemoteUrlsBeforeSaving(string key)
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var settings = new Config(); var plugin = new BetterFramePlugin();
      plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = new Logs(), CameraRegistry = new Registry(), EventBus = new Bus(), StreamTap = new Tap() });
      foreach (var address in new[] { "http://recorder.property.lan/policy", "ftp://127.0.0.1/policy", "/relative-policy" }) Assert.That(plugin.ValidateValue(key, address).IsT1, Is.True);
      foreach (var address in new[] { "https://recorder.property.lan/policy", "http://127.0.0.1/policy", "http://[::1]/policy" }) Assert.That(plugin.ValidateValue(key, address).IsT0, Is.True);
      Assert.That(plugin.ApplyValues(new Dictionary<string, string> { ["name"] = "Must not persist", [key] = "http://recorder.property.lan/policy" }).IsT1, Is.True);
      Assert.That(settings.Values, Is.Empty);
    } finally { Directory.Delete(directory, true); }
  }
  [TestCase("integrationToken", 31, 32)]
  [TestCase("viewerPassword", 15, 16)]
  public void InvalidCredentialsAreRejectedBeforeAnySettingsAreWritten(string key, int tooShort, int minimum)
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var settings = new Config(); var plugin = new BetterFramePlugin();
      plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = new Logs(), CameraRegistry = new Registry(), EventBus = new Bus(), StreamTap = new Tap() });
      Assert.That(plugin.ValidateValue(key, new string('x', tooShort)).IsT1, Is.True);
      var failed = plugin.ApplyValues(new Dictionary<string, string> { ["name"] = "Must not persist", [key] = new string('x', tooShort) });
      Assert.That(failed.IsT1, Is.True); Assert.That(settings.Values, Is.Empty);
      Assert.That(plugin.ValidateValue(key, new string('x', minimum)).IsT0, Is.True);
      Assert.That(plugin.ApplyValues(new Dictionary<string, string> { [key] = new string('x', minimum) }).IsT0, Is.True);
      Assert.That(settings.Get(key, ""), Has.Length.EqualTo(minimum));
      Assert.That(plugin.ValidateValue("name", new string('n', 256)).IsT1, Is.True);
      Assert.That(plugin.ValidateValue("name", new string('n', 255)).IsT0, Is.True);
    } finally { Directory.Delete(directory, true); }
  }
  [Test] public void OlderAccessResponsesCannotRestoreGrantsRemovedByANewerSnapshot()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var cache = new ReaderAccessCache(directory); cache.Record("authority", "kiosk/camera", true);
      var requestGeneration = cache.Generation;
      cache.Replace("authority", []);
      Assert.That(cache.Record("authority", "kiosk/camera", true, requestGeneration), Is.False);
      Assert.That(new ReaderAccessCache(directory).Allows("authority", "kiosk/camera"), Is.False);
      Assert.That(cache.Record("authority", "kiosk/camera", true, cache.Generation), Is.True);
      var concurrent = cache.Generation;
      Assert.That(cache.Record("authority", "other/camera", true, concurrent), Is.True);
      Assert.That(cache.Record("authority", "another/camera", true, concurrent), Is.True);
      cache.Replace("authority", ["kiosk/camera"]);
      Assert.That(cache.Record("authority", "kiosk/camera", false, concurrent), Is.False);
      Assert.That(new ReaderAccessCache(directory).Allows("authority", "kiosk/camera"), Is.False);
    } finally { Directory.Delete(directory, true); }
  }
  [TestCase(true)] [TestCase(false)] public void ConcurrentResponsesRetryFailedDurableRevocationWrites(bool lateAllowed)
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var cache = new ReaderAccessCache(directory); cache.Record("authority", "kiosk/camera", true);
      var concurrent = cache.Generation;
      Directory.CreateDirectory(Path.Combine(directory, "access.json.tmp"));
      Assert.Throws<UnauthorizedAccessException>(() => cache.Record("authority", "kiosk/camera", false, concurrent));
      Assert.That(cache.Allows("authority", "kiosk/camera"), Is.False);
      Directory.Delete(Path.Combine(directory, "access.json.tmp"));
      Assert.That(cache.Record("authority", "kiosk/camera", lateAllowed, concurrent), Is.False);
      Assert.That(new ReaderAccessCache(directory).Allows("authority", "kiosk/camera"), Is.False);
    } finally { Directory.Delete(directory, true); }
  }
  [Test] public void ReaderGrantsAndRevocationsSurviveRestartWhileUnknownReadersRemainDenied()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var cache = new ReaderAccessCache(directory); cache.Record("authority", "kiosk/camera", true);
      cache = new ReaderAccessCache(directory);
      Assert.That(cache.Allows("authority", "kiosk/camera"), Is.True);
      Assert.That(cache.Allows("authority", "other/camera"), Is.False);
      Assert.That(cache.Allows("other-authority", "kiosk/camera"), Is.False);
      cache.Record("authority", "kiosk/camera", false);
      cache = new ReaderAccessCache(directory); Assert.That(cache.Allows("authority", "kiosk/camera"), Is.False);
      cache.Replace("authority", ["kiosk/camera", "new/camera"]);
      Assert.That(cache.Allows("authority", "kiosk/camera"), Is.False);
      Assert.That(cache.Allows("authority", "new/camera"), Is.True);
    } finally { Directory.Delete(directory, true); }
  }
  [Test] public async Task NativeSettingsManageNamedGroupsAndCameraMembershipWithoutChangingRecording()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var settings = new Config(); var plugin = new BetterFramePlugin();
      plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = new Logs(), CameraRegistry = new Registry(), EventBus = new Bus(), StreamTap = new Tap() });
      plugin.ApplyValues(new Dictionary<string, string> { ["newGroupName"] = "Outside" });
      var group = CatalogBuilder.ParseGroups(settings.Get("groups", "[]")).Single(); var camera = Guid.NewGuid();
      plugin.ApplyValues(camera, new Dictionary<string, string> { ["member_" + group.Id] = "true" });
      Assert.That(plugin.GetValues(camera)["member_" + group.Id], Is.EqualTo("true"));
      plugin.ApplyValues(new Dictionary<string, string> { ["groupName_" + group.Id] = "Perimeter" });
      Assert.That(CatalogBuilder.ParseGroups(settings.Get("groups", "[]")).Single().Id, Is.EqualTo(group.Id));
      Assert.That(plugin.GetSchema(camera).Single().Fields.Single().Label, Is.EqualTo("Perimeter"));
      await plugin.OnRemovedAsync(camera, default);
      Assert.That(CatalogBuilder.ParseGroups(settings.Get("groups", "[]")).Single().CameraIds, Is.Empty);
      plugin.ApplyValues(new Dictionary<string, string> { ["deleteGroup_" + group.Id] = "true" });
      Assert.That(CatalogBuilder.ParseGroups(settings.Get("groups", "[]")), Is.Empty);
      Assert.That(settings.Values.Keys.Any(k => k.Contains("record", StringComparison.OrdinalIgnoreCase)), Is.False);
    } finally { Directory.Delete(directory, true); }
  }
  [Test] public void FullGroupsRejectAdditionalMembersBeforeChangingAnyGroup()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var settings = new Config(); var plugin = new BetterFramePlugin();
      plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = new Logs(), CameraRegistry = new Registry(), EventBus = new Bus(), StreamTap = new Tap() });
      var cameras = Enumerable.Range(0, 33).Select(_ => Guid.NewGuid()).ToArray();
      var full = new DisplayGroup(Guid.NewGuid(), "Full", cameras.Take(32).ToArray()); var other = new DisplayGroup(Guid.NewGuid(), "Other", []);
      settings.Set("groups", JsonSerializer.Serialize(new[] { full, other }, CatalogBuilder.Json)); var original = settings.Get("groups", "");
      Assert.That(plugin.ValidateValue(cameras[32], "member_" + full.Id, "true").IsT1, Is.True);
      Assert.That(plugin.ValidateValue(cameras[0], "member_" + full.Id, "true").IsT0, Is.True);
      Assert.That(plugin.ApplyValues(cameras[32], new Dictionary<string, string> { ["member_" + other.Id] = "true", ["member_" + full.Id] = "true" }).IsT1, Is.True);
      Assert.That(settings.Get("groups", ""), Is.EqualTo(original));
      Assert.That(plugin.ValidateValue(cameras[32], "unknown", "true").IsT1, Is.True);
      Assert.That(plugin.ApplyValues(cameras[0], new Dictionary<string, string> { ["member_" + full.Id] = "false" }).IsT0, Is.True);
      Assert.That(plugin.ApplyValues(cameras[32], new Dictionary<string, string> { ["member_" + full.Id] = "true" }).IsT0, Is.True);
      Assert.That(CatalogBuilder.ParseGroups(settings.Get("groups", "")).Single(group => group.Id == full.Id).CameraIds, Has.Length.EqualTo(32));
      settings.Set("groups", JsonSerializer.Serialize(Enumerable.Range(0, 1024).Select(index => new DisplayGroup(Guid.NewGuid(), $"Group {index}", [])), CatalogBuilder.Json));
      original = settings.Get("groups", "");
      Assert.That(plugin.ApplyValues(new Dictionary<string, string> { ["newGroupName"] = "One too many", ["name"] = "Must not persist" }).IsT1, Is.True);
      Assert.That(settings.Get("groups", ""), Is.EqualTo(original)); Assert.That(settings.Get("name", ""), Is.Empty);
    } finally { Directory.Delete(directory, true); }
  }

  [Test] public async Task PluginPushesInitialAndChangedCatalogsRetriesDeliveryAndDoesNotPoll()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
    var callbackPort = FreePort(); using var receiver = new HttpListener(); receiver.Prefixes.Add($"http://127.0.0.1:{callbackPort}/"); receiver.Start();
    var settings = new Config(); settings.Set("callbackUrl", $"http://127.0.0.1:{callbackPort}/events"); settings.Set("integrationToken", new string('x', 40));
    var cacheDirectory = Path.Combine(directory, "betterframe");
    new ReaderAccessCache(cacheDirectory).Record(settings.Get("callbackUrl", ""), "kiosk/camera", true);
    settings.Set("rtspPort", FreePort().ToString()); settings.Set("httpListenUrl", $"http://127.0.0.1:{FreePort()}");
    var registry = new Registry(); var bus = new Bus(); var plugin = new BetterFramePlugin(); var logs = new Logs();
    plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = logs, CameraRegistry = registry, EventBus = bus, StreamTap = new Tap() });
    await plugin.StartAsync(timeout.Token);
    try {
      var first = await receiver.GetContextAsync().WaitAsync(timeout.Token);
      var initial = await JsonSerializer.DeserializeAsync<Catalog>(first.Request.InputStream, CatalogBuilder.Json, timeout.Token);
      first.Response.StatusCode = 503; first.Response.Close();
      Assert.That(initial!.Revision, Is.EqualTo(1)); Assert.That(registry.Calls, Is.EqualTo(1));
      await Task.Delay(200, timeout.Token); Assert.That(registry.Calls, Is.EqualTo(1));
      var id = Guid.NewGuid(); registry.Cameras = [Camera(id, "New camera")];
      await bus.PublishAsync(new CameraAdded { CameraId = id, Timestamp = 1 }, timeout.Token);
      var changed = await receiver.GetContextAsync().WaitAsync(timeout.Token);
      var catalog = await JsonSerializer.DeserializeAsync<Catalog>(changed.Request.InputStream, CatalogBuilder.Json, timeout.Token);
      Assert.That(catalog!.Revision, Is.GreaterThan(initial.Revision)); Assert.That(catalog.Cameras.Single().Name, Is.EqualTo("New camera"));
      // Storage can recover without any reader request or catalog change. Keep delivery pending until grants persist.
      var blocked = Path.Combine(cacheDirectory, "access.json.tmp"); Directory.CreateDirectory(blocked);
      var response = Encoding.UTF8.GetBytes($"{{\"revision\":{catalog.Revision},\"grants\":[]}}"); changed.Response.ContentType = "application/json";
      await changed.Response.OutputStream.WriteAsync(response, timeout.Token); changed.Response.Close();
      await logs.StorageFailure.Task.WaitAsync(timeout.Token);
      using (var state = JsonDocument.Parse(File.ReadAllText(Path.Combine(cacheDirectory, "outbox.json"))))
        Assert.That(state.RootElement.GetProperty("pending").ValueKind, Is.EqualTo(JsonValueKind.Object));
      Directory.Delete(blocked);
      var retried = await receiver.GetContextAsync().WaitAsync(timeout.Token);
      var retry = await JsonSerializer.DeserializeAsync<Catalog>(retried.Request.InputStream, CatalogBuilder.Json, timeout.Token);
      Assert.That(retry!.Revision, Is.EqualTo(catalog.Revision));
      await retried.Response.OutputStream.WriteAsync(response, timeout.Token); retried.Response.Close();
      var acknowledged = false;
      for (var attempt = 0; attempt < 100; attempt++) {
        using var state = JsonDocument.Parse(File.ReadAllText(Path.Combine(cacheDirectory, "outbox.json")));
        acknowledged = state.RootElement.GetProperty("pending").ValueKind == JsonValueKind.Null;
        if (acknowledged) break;
        await Task.Delay(10, timeout.Token);
      }
      Assert.That(acknowledged, Is.True);
      Assert.That(new ReaderAccessCache(cacheDirectory).Allows(settings.Get("callbackUrl", ""), "kiosk/camera"), Is.False);
      var calls = registry.Calls; await Task.Delay(200, timeout.Token); Assert.That(registry.Calls, Is.EqualTo(calls));
      await plugin.StopAsync(default);
      Assert.That((await plugin.StartAsync(timeout.Token)).IsT0, Is.True);
      var restarted = await receiver.GetContextAsync().WaitAsync(timeout.Token);
      var replay = await JsonSerializer.DeserializeAsync<Catalog>(restarted.Request.InputStream, CatalogBuilder.Json, timeout.Token);
      Assert.That(replay!.Revision, Is.GreaterThan(catalog.Revision));
      var acknowledgement = Encoding.UTF8.GetBytes($"{{\"revision\":{replay.Revision}}}");
      await restarted.Response.OutputStream.WriteAsync(acknowledgement, timeout.Token); restarted.Response.Close();
    } finally { await plugin.StopAsync(default); receiver.Stop(); Directory.Delete(directory, true); }
  }
  [Test] public void CatalogExportsUngroupedCamerasWithoutUpstreamSecretsAndPreservesGroupOrder()
  {
    var a = Guid.NewGuid(); var b = Guid.NewGuid();
    var cameras = new[] { Camera(a, "A"), Camera(b, "B") };
    var catalog = CatalogBuilder.Build("instance", 1, "NVR", cameras, [new DisplayGroup(Guid.NewGuid(), "Wall", [a])]);
    Assert.That(catalog.Cameras, Has.Length.EqualTo(2));
    Assert.That(catalog.Groups[0].CameraIds, Is.EqualTo(new[] { a.ToString() }));
    Assert.That(JsonSerializer.Serialize(catalog), Does.Not.Contain("secret"));
    Assert.That(catalog.Cameras[0].Profiles.Select(p => p.Role), Is.EqualTo(new[] { "main", "sub" }));
  }
  [Test] public void UnsupportedCamerasAreExcludedFromCatalogAndGroupMembership()
  {
    var playable = Camera(Guid.NewGuid(), "Playable");
    var unsupported = new CameraInfo { Id = Guid.NewGuid(), Name = "Unsupported", Address = "unused", ProviderId = "onvif", Capabilities = [], Streams = [
      new() { Id = Guid.NewGuid(), Profile = "JPEG", Kind = StreamKind.Quality, FormatId = "mjpeg", Codec = "mjpeg", IsRootStream = true, Uri = "unused" },
      new() { Id = Guid.NewGuid(), Profile = "Derived", Kind = StreamKind.Quality, FormatId = "h264", Codec = "h264", IsRootStream = false, Uri = "unused" }
    ] };
    var catalog = CatalogBuilder.Build("instance", 1, "NVR", [playable, unsupported], [new DisplayGroup(Guid.NewGuid(), "Mixed", [unsupported.Id, playable.Id])]);
    Assert.That(catalog.Cameras.Select(camera => camera.Id), Is.EqualTo(new[] { playable.Id.ToString() }));
    Assert.That(catalog.Groups.Single().CameraIds, Is.EqualTo(new[] { playable.Id.ToString() }));
    catalog = CatalogBuilder.Build("instance", 2, "NVR", [unsupported], [new DisplayGroup(Guid.NewGuid(), "Unsupported only", [unsupported.Id])]);
    Assert.That(catalog.Cameras, Is.Empty); Assert.That(catalog.Groups.Single().CameraIds, Is.Empty);
  }
  [Test] public void ProfileExportHonorsTheWireLimitInStableResolutionOrder()
  {
    var camera = new CameraInfo { Id = Guid.NewGuid(), Name = "Many profiles", Address = "unused", ProviderId = "onvif", Capabilities = [],
      Streams = Enumerable.Range(0, 40).Select(index => new StreamProfile { Id = Guid.NewGuid(), Profile = $"p-{index:D2}", Kind = StreamKind.Quality,
        FormatId = "h264", Codec = "h264", Resolution = $"{(index + 1) * 16}x16", IsRootStream = true, Uri = "unused" }).ToArray() };
    var profiles = CatalogBuilder.Build("instance", 1, "NVR", [camera], []).Cameras.Single().Profiles;
    Assert.That(profiles, Has.Length.EqualTo(32));
    Assert.That(profiles.First().Id, Is.EqualTo("p-39")); Assert.That(profiles.First().Role, Is.EqualTo("main"));
    Assert.That(profiles.Last().Id, Is.EqualTo("p-08")); Assert.That(profiles.Last().Role, Is.EqualTo("sub"));
  }
  [Test] public void CatalogCameraLimitPreservesOnlyExportedGroupReferences()
  {
    var cameras = Enumerable.Range(1, 4097).Select(index => Camera(Guid.Parse($"00000000-0000-0000-0000-{index:D12}"), $"Camera {index}")).ToArray();
    var group = new DisplayGroup(Guid.NewGuid(), "Boundary", cameras.Take(16).Concat(cameras.TakeLast(16)).Select(camera => camera.Id).ToArray());
    var catalog = CatalogBuilder.Build("instance", 0, "NVR", cameras, [group]);
    Assert.That(catalog.Cameras, Has.Length.EqualTo(CatalogBuilder.MaxCameras));
    Assert.That(catalog.Groups.Single().CameraIds, Does.Not.Contain(cameras.Last().Id.ToString()));
    Assert.That(catalog.Groups.Single().CameraIds, Does.Contain(cameras.First().Id.ToString()));
  }
  [Test] public void CatalogByteLimitIncludesUnicodeProfilesGroupsAndDurableRevision()
  {
    var streams = Enumerable.Range(0, 32).Select(index => new StreamProfile { Id = Guid.NewGuid(), Profile = $"{index:D3}" + new string('界', 125), Kind = StreamKind.Quality,
      FormatId = "h264", Codec = "h264", Resolution = "1920x1080", IsRootStream = true, Uri = "unused" }).ToArray();
    var cameras = Enumerable.Range(1, 100).Select(index => new CameraInfo { Id = Guid.Parse($"00000000-0000-0000-0000-{index:D12}"),
      Name = new string('界', 255), Address = "unused", ProviderId = "onvif", Capabilities = [], Streams = streams }).ToArray();
    var groups = new[] { new DisplayGroup(Guid.NewGuid(), new string('界', 255), cameras.Take(16).Concat(cameras.TakeLast(16)).Select(camera => camera.Id).ToArray()) };
    var catalog = CatalogBuilder.Build("instance", 0, "NVR", cameras, groups);
    Assert.That(catalog.Cameras.Length, Is.InRange(1, 99));
    var bytes = JsonSerializer.SerializeToUtf8Bytes(catalog with { Revision = 9007199254740991 }, CatalogBuilder.Json);
    Assert.That(bytes.Length, Is.LessThanOrEqualTo(4 * 1024 * 1024));
    var included = catalog.Cameras.Select(camera => camera.Id).ToHashSet();
    Assert.That(catalog.Groups.SelectMany(group => group.CameraIds).All(included.Contains), Is.True);
    Assert.That(CatalogBuilder.Build("instance", 0, "NVR", cameras, groups).Cameras.Select(camera => camera.Id), Is.EqualTo(catalog.Cameras.Select(camera => camera.Id)));
  }
  [Test] public void CatalogFieldsMatchIngressLimitsWithoutChangingProfileIdentity()
  {
    var token = new string('p', 128);
    StreamProfile Profile(string id, string resolution, decimal fps) => new() { Id = Guid.NewGuid(), Profile = id, Kind = StreamKind.Quality,
      FormatId = "h264", Codec = "h264", Resolution = resolution, Fps = fps, IsRootStream = true, Uri = "unused" };
    var camera = new CameraInfo { Id = Guid.NewGuid(), Name = new string('n', 256), Address = "unused", ProviderId = "onvif", Capabilities = [],
      Streams = [Profile(new string('p', 129), "1920x1080", 25), Profile("", "1920x1080", 25), Profile(token, "99999x99999", 2000), Profile(token, "640x360", 25), Profile("negative", "-1x-1", -1)] };
    var unnamed = new CameraInfo { Id = Guid.NewGuid(), Name = "", Address = "unused", ProviderId = "onvif", Capabilities = [], Streams = [Profile("valid", "640x360", 25)] };
    var catalog = CatalogBuilder.Build("instance", 1, new string('r', 256), [camera, unnamed], [new DisplayGroup(Guid.NewGuid(), new string('g', 256), [camera.Id])]);
    Assert.That(catalog.Name, Has.Length.EqualTo(255)); Assert.That(catalog.Groups.Single().Name, Has.Length.EqualTo(255));
    var exported = catalog.Cameras.Single(item => item.Id == camera.Id.ToString());
    Assert.That(exported.Name, Has.Length.EqualTo(255)); Assert.That(exported.Profiles, Has.Length.EqualTo(2));
    var main = exported.Profiles.Single(profile => profile.Id == token);
    Assert.That(main.Name, Is.EqualTo(token)); Assert.That(main.Width, Is.EqualTo(32768)); Assert.That(main.Height, Is.EqualTo(32768)); Assert.That(main.Fps, Is.EqualTo(1000));
    var negative = exported.Profiles.Single(profile => profile.Id == "negative");
    Assert.That(negative.Width, Is.Zero); Assert.That(negative.Height, Is.Zero); Assert.That(negative.Fps, Is.Zero);
    Assert.That(catalog.Cameras.Single(item => item.Id == unnamed.Id.ToString()).Name, Is.EqualTo(unnamed.Id.ToString()));
  }
  [Test] public void OutboxSurvivesRestartAndLostAcknowledgements()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var box = new CatalogOutbox(directory); var identity = box.InstanceId;
      var catalog = new Catalog(1, identity, 0, "NVR", [], []);
      Assert.That(box.Enqueue(catalog), Is.True); Assert.That(box.Revision, Is.EqualTo(1));
      box = new CatalogOutbox(directory); Assert.That(box.InstanceId, Is.EqualTo(identity));
      Assert.That(box.Pending!.Revision, Is.EqualTo(1));
      Assert.That(box.Enqueue(catalog), Is.False);
      box.Enqueue(catalog with { Name = "Renamed" }); box.Acknowledge(1);
      Assert.That(box.Pending!.Revision, Is.EqualTo(2)); box.Acknowledge(2);
      Assert.That(new CatalogOutbox(directory).Pending, Is.Null);
      box.Acknowledge(100); box.Enqueue(catalog with { Name = "Recovered" });
      Assert.That(box.Pending!.Revision, Is.EqualTo(101));
    } finally { Directory.Delete(directory, true); }
  }
  [Test] public void FailedOutboxWritesRestoreRevisionContentAndPendingAcknowledgements()
  {
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    try {
      var box = new CatalogOutbox(directory); var original = new Catalog(1, box.InstanceId, 0, "Original", [], []);
      box.Enqueue(original); box.Acknowledge(1); var changed = original with { Name = "Changed" };
      var blocked = Path.Combine(directory, "outbox.json.tmp"); Directory.CreateDirectory(blocked);
      Assert.Throws<UnauthorizedAccessException>(() => box.Enqueue(changed));
      Assert.Throws<UnauthorizedAccessException>(() => box.Enqueue(changed));
      Assert.That(box.Revision, Is.EqualTo(1)); Assert.That(box.Pending, Is.Null);
      Directory.Delete(blocked); Assert.That(box.Enqueue(changed), Is.True); Assert.That(box.Pending!.Revision, Is.EqualTo(2));
      Directory.CreateDirectory(blocked);
      Assert.Throws<UnauthorizedAccessException>(() => box.Acknowledge(100));
      Assert.That(box.Revision, Is.EqualTo(2)); Assert.That(box.Pending!.Revision, Is.EqualTo(2));
      Directory.Delete(blocked); box.Acknowledge(100); Assert.That(box.Pending, Is.Null);
      Directory.CreateDirectory(blocked);
      Assert.Throws<UnauthorizedAccessException>(() => box.Enqueue(changed, true));
      Assert.That(box.Revision, Is.EqualTo(100)); Assert.That(box.Pending, Is.Null);
      Directory.Delete(blocked); Assert.That(box.Enqueue(changed, true), Is.True);
      var reopened = new CatalogOutbox(directory);
      Assert.That(reopened.Pending!.Revision, Is.EqualTo(101)); Assert.That(reopened.Pending.Name, Is.EqualTo("Changed"));
    } finally { Directory.Delete(directory, true); }
  }
  [TestCase(false)] [TestCase(true)] public void FragmentedRtpReassemblesOriginalNal(bool hevc)
  {
    var nal = new byte[4500]; new Random(42).NextBytes(nal); nal[0] = hevc ? (byte)0x26 : (byte)0x65; nal[1] = 1;
    var packets = new RtpPacketizer(hevc).Packetize(nal, 90000, true).ToArray();
    Assert.That(packets.Length, Is.GreaterThan(1));
    var header = hevc ? 3 : 2; var reconstructed = new List<byte>(); reconstructed.Add(nal[0]); if (hevc) reconstructed.Add(nal[1]);
    for (var i = 0; i < packets.Length; i++) {
      var p = packets[i]; Assert.That(p.Length, Is.LessThanOrEqualTo(1212));
      Assert.That(BinaryPrimitives.ReadUInt32BigEndian(p.AsSpan(4)), Is.EqualTo(90000));
      Assert.That((p[1] & 0x80) != 0, Is.EqualTo(i == packets.Length - 1));
      if (i > 0) Assert.That(BinaryPrimitives.ReadUInt16BigEndian(p.AsSpan(2)), Is.EqualTo(unchecked((ushort)(BinaryPrimitives.ReadUInt16BigEndian(packets[i - 1].AsSpan(2)) + 1))));
      reconstructed.AddRange(p.AsSpan(12 + header).ToArray());
    }
    Assert.That(reconstructed, Is.EqualTo(nal));
  }
  [Test] public void DisplayGroupsRejectDuplicatesAndExcessiveWalls()
  {
    var id = Guid.NewGuid();
    Assert.Throws<ArgumentException>(() => CatalogBuilder.ParseGroups(JsonSerializer.Serialize(new[] { new DisplayGroup(id, "A", []), new DisplayGroup(id, "B", []) }, CatalogBuilder.Json)));
    Assert.Throws<ArgumentException>(() => CatalogBuilder.ParseGroups(JsonSerializer.Serialize(new[] { new DisplayGroup(id, "A", Enumerable.Range(0, 33).Select(_ => Guid.NewGuid()).ToArray()) }, CatalogBuilder.Json)));
  }
  [Test] public async Task RtspAuthenticatesStreamsAndReleasesNativeDemandOnDisconnectAndRevocation()
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
    var camera = Guid.NewGuid(); var tap = new Tap(); var allowed = true;
    var server = new NativeRtspServer(tap, (id, profile, _) => Task.FromResult(allowed && id == camera && profile == "High"), () => ("viewer", "viewer-password-at-least-16"));
    var running = server.RunAsync("127.0.0.1", 0, "", "", stop.Token);
    var port = await server.ListeningPort.WaitAsync(stop.Token);
    try {
      using (var client = new TcpClient()) {
        await client.ConnectAsync("127.0.0.1", port, stop.Token); var stream = client.GetStream();
        var uri = $"rtsp://127.0.0.1:{port}/bf/{camera}/High";
        var basic = Convert.ToBase64String(Encoding.UTF8.GetBytes("viewer:viewer-password-at-least-16"));
        async Task<string> Send(string method, string extra = "", bool auth = true) {
          await stream.WriteAsync(Encoding.ASCII.GetBytes($"{method} {uri} RTSP/1.0\r\nCSeq: 1\r\n{(auth ? "Authorization: Basic " + basic + "\r\n" : "")}{extra}\r\n"), stop.Token);
          return await ReadResponse(stream, stop.Token);
        }
        Assert.That(await Send("DESCRIBE", auth: false), Does.StartWith("RTSP/1.0 401")); Assert.That(tap.Count, Is.EqualTo(0));
        Assert.That(await Send("DESCRIBE"), Does.Contain("H264/90000")); Assert.That(tap.Count, Is.EqualTo(1));
        var setup = await Send("SETUP", "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n");
        var session = setup.Split("\r\n").Single(l => l.StartsWith("Session:")).Split(':', 2)[1].Split(';')[0].Trim();
        Assert.That(await Send("PLAY", $"Session: {session}\r\n"), Does.StartWith("RTSP/1.0 200"));
        var header = new byte[4]; await stream.ReadExactlyAsync(header, stop.Token); Assert.That(header[0], Is.EqualTo((byte)'$'));
        var payload = new byte[BinaryPrimitives.ReadUInt16BigEndian(header.AsSpan(2))]; await stream.ReadExactlyAsync(payload, stop.Token);
        Assert.That(payload[0], Is.EqualTo(0x80));
        allowed = false; server.Invalidate();
        for (var i = 0; i < 100 && tap.Count != 0; i++) await Task.Delay(10, stop.Token);
        Assert.That(tap.Count, Is.EqualTo(0), "Revocation must release demand while the playing client is still open");
      }
      for (var i = 0; i < 100 && tap.Count != 0; i++) await Task.Delay(10, stop.Token);
      Assert.That(tap.Count, Is.EqualTo(0));
    } finally { stop.Cancel(); try { await running; } catch (OperationCanceledException) { } }
    Assert.That(tap.Count, Is.EqualTo(0));
  }
  [TestCase("High")] [TestCase("High%2Fopaque")]
  public async Task BrowserMediaAuthenticatesRemuxesNativeFramesAndReleasesDemand(string profile)
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start(); var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
    var tap = new Tap();
    var context = new PluginContext { Config = new Config(), Environment = new Environment(directory), LoggerFactory = new Logs(), CameraRegistry = new Registry(), EventBus = new Bus(), StreamTap = tap };
    var server = new NativeHttpServer(context, (_, requested, _) => Task.FromResult(requested == profile), (header, _) => Task.FromResult(header == "Basic authorized"));
    var running = server.RunAsync($"http://127.0.0.1:{port}", stop.Token); await server.Ready.WaitAsync(stop.Token);
    using var client = new HttpClient(new SocketsHttpHandler { MaxResponseDrainSize = 0, ResponseDrainTimeout = TimeSpan.Zero });
    var address = $"http://127.0.0.1:{port}/bf/{Guid.NewGuid()}/{Uri.EscapeDataString(profile)}/live";
    try {
      using (var denied = await client.GetAsync(address, stop.Token)) Assert.That((int)denied.StatusCode, Is.EqualTo(401));
      Assert.That(tap.Count, Is.EqualTo(0));
      using (var request = new HttpRequestMessage(HttpMethod.Get, address)) {
        request.Headers.TryAddWithoutValidation("Authorization", "Basic authorized");
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop.Token);
        Assert.That((int)response.StatusCode, Is.EqualTo(200));
        Assert.That(response.Headers.GetValues("X-BetterFrame-Mime").Single(), Does.Contain("avc1"));
        await using var stream = await response.Content.ReadAsStreamAsync(stop.Token);
        var box = new byte[8]; await stream.ReadExactlyAsync(box, stop.Token);
        Assert.That(Encoding.ASCII.GetString(box, 4, 4), Is.EqualTo("ftyp")); Assert.That(tap.Count, Is.EqualTo(1));
      }
      for (var i = 0; i < 100 && tap.Count != 0; i++) await Task.Delay(10, stop.Token);
      Assert.That(tap.Count, Is.EqualTo(0));
    } finally { stop.Cancel(); try { await running; } catch (OperationCanceledException) { } }
  }
  [TestCase(true)] [TestCase(false)]
  public async Task BrowserMediaKeepsPumpingDuringSlowRevalidationAndReleasesDemandOnDenial(bool allowed)
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(25));
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start(); var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
    var tap = new Tap(); var calls = 0; long received = 0;
    var checking = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var verdict = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
    var context = new PluginContext { Config = new Config(), Environment = new Environment(directory), LoggerFactory = new Logs(), StreamTap = tap };
    var server = new NativeHttpServer(context, (_, _, _) => Task.FromResult(true), async (_, ct) => {
      if (Interlocked.Increment(ref calls) == 1) return true;
      checking.TrySetResult(); return await verdict.Task.WaitAsync(ct);
    });
    var running = server.RunAsync($"http://127.0.0.1:{port}", stop.Token); await server.Ready.WaitAsync(stop.Token);
    using var client = new HttpClient(new SocketsHttpHandler { MaxResponseDrainSize = 0, ResponseDrainTimeout = TimeSpan.Zero });
    try {
      using var response = await client.GetAsync($"http://127.0.0.1:{port}/bf/{Guid.NewGuid()}/High/live", HttpCompletionOption.ResponseHeadersRead, stop.Token);
      await using var stream = await response.Content.ReadAsStreamAsync(stop.Token);
      var reading = Task.Run(async () => {
        var buffer = new byte[4096]; int count;
        try { while ((count = await stream.ReadAsync(buffer, stop.Token)) != 0) Interlocked.Add(ref received, count); }
        catch (IOException) { } // A revoked chunked response is aborted.
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
      });
      await checking.Task.WaitAsync(stop.Token);
      var frames = Volatile.Read(ref tap.Frames); var bytes = Interlocked.Read(ref received);
      await Task.Delay(300, stop.Token);
      Assert.That(Volatile.Read(ref tap.Frames), Is.GreaterThan(frames), "A pending authority check must not pause native consumption");
      Assert.That(Interlocked.Read(ref received), Is.GreaterThan(bytes), "A pending authority check must not pause browser writes");
      verdict.SetResult(allowed);
      if (allowed) {
        bytes = Interlocked.Read(ref received); await Task.Delay(300, stop.Token);
        Assert.That(Interlocked.Read(ref received), Is.GreaterThan(bytes)); Assert.That(tap.Count, Is.EqualTo(1));
      } else {
        for (var i = 0; i < 100 && tap.Count != 0; i++) await Task.Delay(10, stop.Token);
        Assert.That(tap.Count, Is.Zero, "A completed denial must release demand even with the client still open");
      }
      stop.Cancel(); await reading.WaitAsync(TimeSpan.FromSeconds(3));
    } finally { stop.Cancel(); try { await running; } catch (OperationCanceledException) { } }
    Assert.That(tap.Count, Is.Zero);
  }
  [TestCase(false, false, false, 413)] [TestCase(true, false, false, 413)]
  [TestCase(false, false, true, 404)] [TestCase(true, true, false, 409)]
  public async Task RecordingExportsSelectOneAuthorizedProfileWithCompleteCoverage(bool mainGaps, bool subGaps, bool denySub, int expectedStatus)
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString()); Directory.CreateDirectory(directory);
    var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start(); var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
    var id = Guid.NewGuid(); var start = DateTimeOffset.FromUnixTimeSeconds(1700000000); var from = start.ToUnixMicroseconds(); var to = start.AddSeconds(10).ToUnixMicroseconds();
    SegmentInfo Segment(bool gap) => new() { Id = Guid.NewGuid(), StartTime = from + (gap ? 1000000UL : 0), EndTime = to,
      SegmentRef = "native-segment", SizeBytes = 257L * 1024 * 1024 };
    var recordings = new Recordings { Segments = new() { ["High"] = mainGaps ? [Segment(true)] : [], ["Low"] = [Segment(subGaps)] } };
    var tap = new Tap();
    var context = new PluginContext { Config = new Config(), Environment = new Environment(directory), LoggerFactory = new Logs(),
      CameraRegistry = new Registry { Cameras = [Camera(id, "Recorded camera")] }, RecordingAccess = recordings, StreamTap = tap };
    var server = new NativeHttpServer(context, (_, candidate, _) => Task.FromResult(candidate == "High" || candidate == "Low" && !denySub),
      (header, _) => Task.FromResult(header == "Basic authorized"), (_, camera) => camera == id);
    var running = server.RunAsync($"http://127.0.0.1:{port}", stop.Token); await server.Ready.WaitAsync(stop.Token);
    using var client = new HttpClient(); client.DefaultRequestHeaders.TryAddWithoutValidation("Authorization", "Basic authorized");
    try {
      using var response = await client.GetAsync($"http://127.0.0.1:{port}/bf/{id}/High/recordings?start={Uri.EscapeDataString(start.ToString("O"))}&duration=10", stop.Token);
      Assert.That((int)response.StatusCode, Is.EqualTo(expectedStatus));
      Assert.That(recordings.Queries, Does.Contain("High"));
      Assert.That(recordings.Queries.Contains("Low"), Is.EqualTo(!denySub));
      Assert.That(recordings.OpenCalls, Is.Zero); Assert.That(tap.Count, Is.Zero);
      using var wrongCamera = await client.GetAsync($"http://127.0.0.1:{port}/bf/{Guid.NewGuid()}/High/recordings?start={Uri.EscapeDataString(start.ToString("O"))}&duration=10", stop.Token);
      Assert.That((int)wrongCamera.StatusCode, Is.EqualTo(404));
    } finally { stop.Cancel(); try { await running; } catch (OperationCanceledException) { } Directory.Delete(directory, true); }
  }
  [Test] public async Task RecordingExportRemuxesAlternateProfileAndTrimsRequestedTimeRange()
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString()); Directory.CreateDirectory(directory);
    async Task<string> Run(string program, params string[] arguments) {
      var info = new ProcessStartInfo(program) { WorkingDirectory = directory, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
      foreach (var argument in arguments) info.ArgumentList.Add(argument);
      using var process = Process.Start(info)!;
      using var kill = stop.Token.Register(() => { try { process.Kill(true); } catch (InvalidOperationException) { } });
      var output = process.StandardOutput.ReadToEndAsync(stop.Token); var errors = process.StandardError.ReadToEndAsync(stop.Token);
      await process.WaitForExitAsync(stop.Token);
      Assert.That(process.ExitCode, Is.Zero, await errors); return await output;
    }
    Task? running = null;
    try {
      await Run("ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10", "-t", "4",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "10", "-keyint_min", "10", "-sc_threshold", "0", "low.mp4");
      var payload = await File.ReadAllBytesAsync(Path.Combine(directory, "low.mp4"), stop.Token);
      var id = Guid.NewGuid(); var origin = DateTimeOffset.FromUnixTimeSeconds(1700000000); var start = origin.AddSeconds(1);
      var recordings = new Recordings {
        Segments = new() {
          ["High"] = [new SegmentInfo { Id = Guid.NewGuid(), StartTime = origin.AddSeconds(2).ToUnixMicroseconds(), EndTime = origin.AddSeconds(4).ToUnixMicroseconds(), SegmentRef = "gapped-main", SizeBytes = 1 }],
          ["Low"] = [new SegmentInfo { Id = Guid.NewGuid(), StartTime = origin.ToUnixMicroseconds(), EndTime = origin.AddSeconds(4).ToUnixMicroseconds(), SegmentRef = "low", SizeBytes = payload.Length }]
        }, Payloads = new() { ["low"] = payload }
      };
      var tap = new Tap();
      var context = new PluginContext { Config = new Config(), Environment = new Environment(directory), LoggerFactory = new Logs(),
        CameraRegistry = new Registry { Cameras = [Camera(id, "Recorded camera")] }, RecordingAccess = recordings, StreamTap = tap };
      var server = new NativeHttpServer(context, (camera, profile, _) => Task.FromResult(camera == id && profile is "High" or "Low"), (_, _) => Task.FromResult(true));
      var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start(); var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
      running = server.RunAsync($"http://127.0.0.1:{port}", stop.Token); await server.Ready.WaitAsync(stop.Token);
      using var client = new HttpClient();
      using var response = await client.GetAsync($"http://127.0.0.1:{port}/bf/{id}/High/recordings?start={Uri.EscapeDataString(start.ToString("O"))}&duration=2", stop.Token);
      Assert.That((int)response.StatusCode, Is.EqualTo(200));
      await File.WriteAllBytesAsync(Path.Combine(directory, "export.mp4"), await response.Content.ReadAsByteArrayAsync(stop.Token), stop.Token);
      using var media = JsonDocument.Parse(await Run("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "export.mp4"));
      var video = media.RootElement.GetProperty("streams").EnumerateArray().Single(stream => stream.GetProperty("codec_type").GetString() == "video");
      Assert.That(video.GetProperty("codec_name").GetString(), Is.EqualTo("h264"));
      Assert.That(video.GetProperty("width").GetInt32(), Is.EqualTo(160)); Assert.That(video.GetProperty("height").GetInt32(), Is.EqualTo(90));
      var duration = double.Parse(media.RootElement.GetProperty("format").GetProperty("duration").GetString()!, System.Globalization.CultureInfo.InvariantCulture);
      var firstTimestamp = double.Parse(media.RootElement.GetProperty("format").GetProperty("start_time").GetString()!, System.Globalization.CultureInfo.InvariantCulture);
      Assert.That(duration - firstTimestamp, Is.EqualTo(2).Within(0.1));
      var requestedFrame = await Run("ffmpeg", "-nostdin", "-v", "error", "-i", "low.mp4", "-vf", "select=eq(n\\,10)", "-frames:v", "1", "-f", "hash", "-hash", "sha256", "pipe:1");
      var exportedFrame = await Run("ffmpeg", "-nostdin", "-v", "error", "-i", "export.mp4", "-frames:v", "1", "-f", "hash", "-hash", "sha256", "pipe:1");
      Assert.That(exportedFrame, Is.EqualTo(requestedFrame), "The export must start at the requested keyframe rather than the next GOP");
      Assert.That(recordings.Queries, Is.EqualTo(new[] { "High", "Low" })); Assert.That(recordings.Opened, Is.EqualTo(new[] { "low" }));
      Assert.That(tap.Count, Is.Zero);
    } finally {
      stop.Cancel(); if (running != null) { try { await running; } catch (OperationCanceledException) { } }
      Directory.Delete(directory, true);
    }
  }
  [Test] public async Task PluginReaderCredentialsCannotBeReusedForAnotherCamera()
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(20));
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    static int Port() { var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start(); var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop(); return port; }
    var callbackPort = Port(); var httpPort = Port();
    using var receiver = new HttpListener(); receiver.Prefixes.Add($"http://127.0.0.1:{callbackPort}/"); receiver.Start();
    var settings = new Config(); settings.Set("callbackUrl", $"http://127.0.0.1:{callbackPort}/events"); settings.Set("integrationToken", new string('x', 40));
    settings.Set("rtspPort", Port().ToString()); settings.Set("httpListenUrl", $"http://127.0.0.1:{httpPort}");
    settings.Set("viewerUsername", "reader"); settings.Set("viewerPassword", "test-root-reader-password");
    var a = Guid.NewGuid(); var b = Guid.NewGuid(); var kiosk = Guid.NewGuid(); var tap = new Tap();
    var registry = new Registry { Cameras = [Camera(a, "A"), Camera(b, "B")] }; var plugin = new BetterFramePlugin();
    plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = new Logs(), CameraRegistry = registry, EventBus = new Bus(), StreamTap = tap });
    Assert.That((await plugin.StartAsync(stop.Token)).IsT0, Is.True);
    try {
      var initial = await receiver.GetContextAsync().WaitAsync(stop.Token);
      var catalog = await JsonSerializer.DeserializeAsync<Catalog>(initial.Request.InputStream, CatalogBuilder.Json, stop.Token);
      await initial.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes($"{{\"revision\":{catalog!.Revision}}}"), stop.Token); initial.Response.Close();
      var scope = $"{kiosk}/{a}";
      var password = Convert.ToBase64String(HMACSHA256.HashData(Encoding.UTF8.GetBytes(settings.Get("viewerPassword", "")), Encoding.UTF8.GetBytes(scope))).TrimEnd('=').Replace('+', '-').Replace('/', '_');
      using var client = new HttpClient(new SocketsHttpHandler { MaxResponseDrainSize = 0, ResponseDrainTimeout = TimeSpan.Zero });
      client.DefaultRequestHeaders.TryAddWithoutValidation("Authorization", "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes($"reader/{scope}:{password}")));
      async Task Access(bool allowed) {
        var request = await receiver.GetContextAsync().WaitAsync(stop.Token);
        Assert.That(request.Request.Url!.AbsolutePath, Is.EqualTo("/access"));
        Assert.That(request.Request.QueryString["cameraId"], Is.EqualTo(a.ToString()));
        Assert.That(request.Request.QueryString["kioskId"], Is.EqualTo(kiosk.ToString()));
        await request.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(allowed ? "{\"allowed\":true}" : "{\"allowed\":false}"), stop.Token); request.Response.Close();
      }
      var mismatch = client.GetAsync($"http://127.0.0.1:{httpPort}/bf/{b}/High/live", stop.Token);
      await Access(true); using (var denied = await mismatch) Assert.That((int)denied.StatusCode, Is.EqualTo(404));
      Assert.That(tap.Count, Is.EqualTo(0));
      using var validRequest = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{httpPort}/bf/{a}/High/live");
      var live = client.SendAsync(validRequest, HttpCompletionOption.ResponseHeadersRead, stop.Token);
      using (var response = await live) {
        Assert.That((int)response.StatusCode, Is.EqualTo(200));
        await using var stream = await response.Content.ReadAsStreamAsync(stop.Token); var box = new byte[8]; await stream.ReadExactlyAsync(box, stop.Token);
        Assert.That(Encoding.ASCII.GetString(box, 4, 4), Is.EqualTo("ftyp"));
      }
    } finally { await plugin.StopAsync(default); receiver.Stop(); Directory.Delete(directory, true); }
    Assert.That(tap.Count, Is.EqualTo(0));
  }
  private static int FreePort()
  {
    var probe = new TcpListener(IPAddress.Loopback, 0);
    probe.Start();
    var port = ((IPEndPoint)probe.LocalEndpoint).Port;
    probe.Stop();
    return port;
  }
  [Test] public async Task CachedRtspReadersStartDuringAuthorityTimeoutAndCloseOnRevocationOrLocalDisable()
  {
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(55));
    var ct = stop.Token;
    var directory = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
    var settings = new Config();
    var callbackPort = FreePort();
    var rtspPort = FreePort();
    settings.Set("callbackUrl", $"http://127.0.0.1:{callbackPort}/events");
    settings.Set("integrationToken", new string('x', 40));
    settings.Set("rtspPort", rtspPort.ToString());
    settings.Set("httpListenUrl", $"http://127.0.0.1:{FreePort()}");
    settings.Set("viewerUsername", "reader");
    settings.Set("viewerPassword", "test-root-reader-password");
    var kiosk = Guid.NewGuid();
    var cameraA = Guid.NewGuid();
    var cameraB = Guid.NewGuid();
    var group = Guid.NewGuid();
    var cameraBEnabled = true;
    settings.Set("controlRoomUrl", $"http://127.0.0.1:{callbackPort}");
    settings.Set("controlRoomKey", "local-policy-key");
    var registry = new Registry { Cameras = [Camera(cameraA, "A"), Camera(cameraB, "B")] };
    var tap = new Tap();
    var bus = new Bus();
    var data = Path.Combine(directory, "betterframe");
    var initial = new ReaderAccessCache(data);
    var callback = settings.Get("callbackUrl", "");
    initial.Record(callback, $"{kiosk}/{cameraA}", true);
    initial.Record(callback, $"{kiosk}/{cameraB}", true);
    using var authority = new HttpListener();
    authority.Prefixes.Add($"http://127.0.0.1:{callbackPort}/");
    authority.Start();
    var checks = Channel.CreateUnbounded<HttpListenerContext>();
    async Task RunAuthorityAsync()
    {
      while (!ct.IsCancellationRequested) {
        var request = await authority.GetContextAsync().WaitAsync(ct);
        if (request.Request.Url!.AbsolutePath == "/access") {
          Assert.That(request.Request.Headers["Authorization"], Is.EqualTo("Bearer " + settings.Get("integrationToken", "")));
          await checks.Writer.WriteAsync(request, ct);
          continue;
        }
        if (request.Request.Url.AbsolutePath == "/groups") {
          await ReplyAsync(request, JsonSerializer.Serialize(new[] { new { id = group, purpose = "normal" } }));
          continue;
        }
        if (request.Request.Url.AbsolutePath == "/cameras") {
          await ReplyAsync(request, JsonSerializer.Serialize(new[] {
            new { cameraId = cameraA, groupId = group, enabled = true },
            new { cameraId = cameraB, groupId = group, enabled = Volatile.Read(ref cameraBEnabled) },
          }));
          continue;
        }
        var snapshot = await JsonSerializer.DeserializeAsync<Catalog>(request.Request.InputStream, CatalogBuilder.Json, ct);
        await ReplyAsync(request, $"{{\"revision\":{snapshot!.Revision}}}");
      }
    }
    async Task ReplyAsync(HttpListenerContext request, string body)
    {
      await request.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(body), ct);
      request.Response.Close();
    }
    string Credential(Guid viewer, Guid camera)
    {
      var scope = $"{viewer}/{camera}";
      var signature = HMACSHA256.HashData(Encoding.UTF8.GetBytes(settings.Get("viewerPassword", "")), Encoding.UTF8.GetBytes(scope));
      var password = Convert.ToBase64String(signature).TrimEnd('=').Replace('+', '-').Replace('/', '_');
      return "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes($"reader/{scope}:{password}"));
    }
    async Task<string> CommandAsync(TcpClient reader, Guid camera, string credential, string method, string extra, CancellationToken token)
    {
      var stream = reader.GetStream();
      var request = $"{method} rtsp://127.0.0.1:{rtspPort}/bf/{camera}/High RTSP/1.0\r\nCSeq: 1\r\nAuthorization: {credential}\r\n{extra}\r\n";
      await stream.WriteAsync(Encoding.ASCII.GetBytes(request), token);
      return await ReadResponse(stream, token);
    }
    async Task<string> OpenAsync(TcpClient reader, Guid camera)
    {
      using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
      deadline.CancelAfter(TimeSpan.FromSeconds(2));
      var elapsed = Stopwatch.StartNew();
      await reader.ConnectAsync(IPAddress.Loopback, rtspPort, deadline.Token);
      var credential = Credential(kiosk, camera);
      Assert.That(await CommandAsync(reader, camera, credential, "DESCRIBE", "", deadline.Token), Does.StartWith("RTSP/1.0 200"));
      var setup = await CommandAsync(reader, camera, credential, "SETUP", "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n", deadline.Token);
      Assert.That(setup, Does.StartWith("RTSP/1.0 200"));
      var session = setup.Split("\r\n").Single(line => line.StartsWith("Session: ")).Split(';')[0] + "\r\n";
      Assert.That(await CommandAsync(reader, camera, credential, "PLAY", session, deadline.Token), Does.StartWith("RTSP/1.0 200"));
      var frame = new byte[4];
      await reader.GetStream().ReadExactlyAsync(frame, deadline.Token);
      Assert.That(frame[0], Is.EqualTo((byte)'$'));
      await reader.GetStream().ReadExactlyAsync(new byte[BinaryPrimitives.ReadUInt16BigEndian(frame.AsSpan(2))], deadline.Token);
      TestContext.WriteLine($"Cached RTSP handshake and first RTP packet: {elapsed.ElapsedMilliseconds} ms");
      return session;
    }
    async Task WaitForAsync(Func<bool> ready)
    {
      using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
      deadline.CancelAfter(TimeSpan.FromSeconds(13));
      while (!ready()) await Task.Delay(20, deadline.Token);
    }
    async Task<BetterFramePlugin> StartAsync()
    {
      var plugin = new BetterFramePlugin();
      plugin.Initialize(new PluginContext { Config = settings, Environment = new Environment(directory), LoggerFactory = new Logs(),
        CameraRegistry = registry, EventBus = bus, StreamTap = tap });
      Assert.That((await plugin.StartAsync(ct)).IsT0, Is.True);
      return plugin;
    }
    var authorityTask = RunAuthorityAsync();
    BetterFramePlugin? plugin = null;
    try {
      plugin = await StartAsync();
      using (var first = new TcpClient())
      using (var second = new TcpClient())
      using (var unknown = new TcpClient()) {
        var session = await OpenAsync(first, cameraA);
        var stalled = await checks.Reader.ReadAsync(ct);
        Assert.That(stalled.Request.QueryString["kioskId"], Is.EqualTo(kiosk.ToString()));
        Assert.That(stalled.Request.QueryString["cameraId"], Is.EqualTo(cameraA.ToString()));
        await OpenAsync(second, cameraA);

        await unknown.ConnectAsync(IPAddress.Loopback, rtspPort, ct);
        Assert.That(await CommandAsync(unknown, cameraA, "Basic eDp5", "DESCRIBE", "", ct), Does.StartWith("RTSP/1.0 401"));
        var unpaired = Guid.NewGuid();
        var unknownResponse = CommandAsync(unknown, cameraA, Credential(unpaired, cameraA), "DESCRIBE", "", ct);
        var unknownCheck = await checks.Reader.ReadAsync(ct);
        Assert.That(unknownCheck.Request.QueryString["kioskId"], Is.EqualTo(unpaired.ToString()), "Concurrent RTSP readers must share the cached scope's check");
        Assert.That(await unknownResponse, Does.StartWith("RTSP/1.0 401"));
        unknownCheck.Response.Abort(); stalled.Response.Abort();
        using var keepaliveDeadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        keepaliveDeadline.CancelAfter(TimeSpan.FromSeconds(2));
        Assert.That(await CommandAsync(first, cameraA, Credential(kiosk, cameraA), "GET_PARAMETER", session, keepaliveDeadline.Token), Does.StartWith("RTSP/1.0 200"));
        Assert.That(tap.Count, Is.EqualTo(2));
        var framesAfterTimeout = Volatile.Read(ref tap.Frames);
        await WaitForAsync(() => Volatile.Read(ref tap.Frames) > framesAfterTimeout + 10);
        Assert.That(tap.Count, Is.EqualTo(2), "RTP must continue while the authority is stalled");
      }
      await plugin.StopAsync(default);
      Assert.That(tap.Count, Is.Zero);

      plugin = await StartAsync();
      using var revoked = new TcpClient();
      using var unaffected = new TcpClient();
      await OpenAsync(revoked, cameraA);
      var unaffectedSession = await OpenAsync(unaffected, cameraB);
      for (var i = 0; i < 2; i++) {
        var check = await checks.Reader.ReadAsync(ct);
        Assert.That(check.Request.QueryString["kioskId"], Is.EqualTo(kiosk.ToString()));
        var allowed = check.Request.QueryString["cameraId"] == cameraB.ToString();
        await ReplyAsync(check, allowed ? "{\"allowed\":true}" : "{\"allowed\":false}");
      }
      await WaitForAsync(() => tap.Count == 1);
      Assert.That(await CommandAsync(unaffected, cameraB, Credential(kiosk, cameraB), "GET_PARAMETER", unaffectedSession, ct), Does.StartWith("RTSP/1.0 200"));
      using var reconnect = new TcpClient();
      await reconnect.ConnectAsync(IPAddress.Loopback, rtspPort, ct);
      Assert.That(await CommandAsync(reconnect, cameraA, Credential(kiosk, cameraA), "DESCRIBE", "", ct), Does.StartWith("RTSP/1.0 401"));
      Assert.That(new ReaderAccessCache(data).Allows(callback, $"{kiosk}/{cameraA}"), Is.False);

      Volatile.Write(ref cameraBEnabled, false);
      await WaitForAsync(() => tap.Count == 0);
      using var disabled = new TcpClient();
      await disabled.ConnectAsync(IPAddress.Loopback, rtspPort, ct);
      Assert.That(await CommandAsync(disabled, cameraB, Credential(kiosk, cameraB), "DESCRIBE", "", ct), Does.StartWith("RTSP/1.0 404"));
    } finally {
      if (plugin != null) await plugin.StopAsync(default);
      stop.Cancel();
      try { await authorityTask; } catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
      Directory.Delete(directory, true);
    }
  }
  private static async Task<string> ReadResponse(Stream stream, CancellationToken ct)
  {
    using var buffer = new MemoryStream(); var one = new byte[1];
    await stream.ReadExactlyAsync(one, ct);
    while (one[0] == '$') {
      var frame = new byte[3];
      await stream.ReadExactlyAsync(frame, ct);
      await stream.ReadExactlyAsync(new byte[BinaryPrimitives.ReadUInt16BigEndian(frame.AsSpan(1))], ct);
      await stream.ReadExactlyAsync(one, ct);
    }
    while (true) {
      buffer.WriteByte(one[0]);
      if (buffer.Length >= 4 && buffer.GetBuffer().AsSpan((int)buffer.Length - 4, 4).SequenceEqual("\r\n\r\n"u8)) break;
      await stream.ReadExactlyAsync(one, ct);
    }
    var header = Encoding.ASCII.GetString(buffer.ToArray());
    var length = int.Parse(header.Split("\r\n").Single(l => l.StartsWith("Content-Length:")).Split(':')[1]);
    var body = new byte[length]; await stream.ReadExactlyAsync(body, ct); return header + Encoding.UTF8.GetString(body);
  }
  private static CameraInfo Camera(Guid id, string name) => new() { Id = id, Name = name, Address = "rtsp://secret:secret@camera/", ProviderId = "onvif", Capabilities = [], Streams = [
    new() { Id = Guid.NewGuid(), Profile = "High", Kind = StreamKind.Quality, FormatId = "h264", Codec = "h264", Resolution = "1920x1080", IsRootStream = true, Uri = "secret" },
    new() { Id = Guid.NewGuid(), Profile = "Low", Kind = StreamKind.Quality, FormatId = "h264", Codec = "h264", Resolution = "640x360", IsRootStream = true, Uri = "secret" }
  ] };
  private sealed class Tap : IStreamTap
  {
    public int Count; public int Frames;
    public Task<OneOf<IDataStream, Error>> TapAsync(Guid camera, string profile, CancellationToken ct) { Interlocked.Increment(ref Count); return Task.FromResult<OneOf<IDataStream, Error>>(new Stream(this)); }
    private sealed class Stream(Tap owner) : IDataStream<H264NalUnit>, IDisposable
    {
      public StreamInfo Info { get; } = new() { DataFormat = "h264", FormatParameters = new H264Parameters { Sps = new byte[] { 0x67, 0x42, 0x00, 0x2a, 0x96, 0x35, 0x40, 0xf0, 0x04, 0x4f, 0xcb, 0x37, 0x01, 0x01, 0x01, 0x40, 0x00, 0x01, 0xc2, 0x00, 0x00, 0x57, 0xe4, 0x01 }, Pps = new byte[] { 0x68, 0xce, 6, 0xe2 } } };
      public Type FrameType => typeof(H264NalUnit);
      public async IAsyncEnumerable<H264NalUnit> ReadAsync([EnumeratorCancellation] CancellationToken ct) {
        var parameters = (H264Parameters)Info.FormatParameters!;
        yield return new H264NalUnit { Data = parameters.Sps, Timestamp = 0, MediaTimestamp = 0, IsHeader = true, IsSyncPoint = true, NalType = H264NalType.Sps };
        yield return new H264NalUnit { Data = parameters.Pps, Timestamp = 0, MediaTimestamp = 0, IsHeader = true, IsSyncPoint = true, NalType = H264NalType.Pps };
        ulong timestamp = 0;
        while (!ct.IsCancellationRequested) { Interlocked.Increment(ref owner.Frames); yield return new H264NalUnit { Data = new byte[] { 0x65, 1, 2 }, Timestamp = timestamp, MediaTimestamp = timestamp, IsSyncPoint = true, IsHeader = false, NalType = H264NalType.Idr }; timestamp += 3600; await Task.Delay(10, ct); }
      }
      public void Dispose() => Interlocked.Decrement(ref owner.Count);
    }
  }
  private sealed class Environment(string path) : IServerEnvironment { public string DataPath => path; }
  private sealed class Recordings : IRecordingAccess {
    public Dictionary<string, IReadOnlyList<SegmentInfo>> Segments = [];
    public Dictionary<string, byte[]> Payloads = [];
    public List<string> Queries = []; public List<string> Opened = []; public int OpenCalls;
    public Task<OneOf<IReadOnlyList<SegmentInfo>, Error>> QueryAsync(Guid cameraId, string profile, ulong from, ulong to, CancellationToken ct) {
      Queries.Add(profile); return Task.FromResult(OneOf<IReadOnlyList<SegmentInfo>, Error>.FromT0(Segments.GetValueOrDefault(profile) ?? []));
    }
    public Task<OneOf<Stream, Error>> OpenSegmentAsync(string segmentRef, CancellationToken ct) {
      OpenCalls++; Opened.Add(segmentRef);
      return Task.FromResult<OneOf<Stream, Error>>(Payloads.TryGetValue(segmentRef, out var data) ? new MemoryStream(data, false) : Error.Create(0x10bf, 9, Result.NotFound, "No test segment opened"));
    }
  }
  private sealed class Logs : IPluginLoggerFactory, ILogger {
    public TaskCompletionSource StorageFailure { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public ILogger CreateLogger(string categoryName) => this;
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel level) => true;
    public void Log<TState>(LogLevel level, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) {
      if (exception is UnauthorizedAccessException or IOException) StorageFailure.TrySetResult();
    }
  }
  private sealed class Config : IConfig {
    public ConcurrentDictionary<string, string> Values { get; } = new();
    public Action<string>? OnGet;
    public string Get(string key, string fallback) { OnGet?.Invoke(key); return Values.GetValueOrDefault(key, fallback); }
    public void Set(string key, string value) => Values[key] = value;
  }
  private sealed class Registry : ICameraRegistry {
    public CameraInfo[] Cameras = []; public int Calls;
    public Task<OneOf<IReadOnlyList<CameraInfo>, Error>> GetCamerasAsync(CancellationToken ct) { Interlocked.Increment(ref Calls); return Task.FromResult<OneOf<IReadOnlyList<CameraInfo>, Error>>(Cameras); }
    public Task<OneOf<CameraInfo, Error>> GetCameraAsync(Guid id, CancellationToken ct) => Task.FromResult<OneOf<CameraInfo, Error>>(Cameras.Single(c => c.Id == id));
  }
  private sealed class Bus : IEventBus {
    private readonly ConcurrentDictionary<Type, Channel<object>> _channels = new();
    public Task PublishAsync<T>(T item, CancellationToken ct) where T : ISystemEvent { _channels.GetOrAdd(typeof(T), _ => Channel.CreateUnbounded<object>()).Writer.TryWrite(item); return Task.CompletedTask; }
    public async IAsyncEnumerable<T> SubscribeAsync<T>([EnumeratorCancellation] CancellationToken ct) where T : ISystemEvent {
      await foreach (var item in _channels.GetOrAdd(typeof(T), _ => Channel.CreateUnbounded<object>()).Reader.ReadAllAsync(ct)) yield return (T)item;
    }
  }
}

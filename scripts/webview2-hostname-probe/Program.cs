using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    private const string SourceHost = "betterframe-routing-fixture.invalid";
    private const string Marker = "BetterFrame profile-scoped proxy fixture";

    [STAThread]
    private static int Main()
    {
        Application.EnableVisualStyles();
        using Form form = new() { Width = 640, Height = 480 };
        using WebView2 routed = new() { Dock = DockStyle.Fill };
        using WebView2 ordinary = new() { Dock = DockStyle.Fill };
        form.Controls.AddRange([ordinary, routed]);

        int exitCode = 1;
        form.Shown += async (_, _) =>
        {
            string root = Path.Combine(Path.GetTempPath(), Path.GetRandomFileName());
            Directory.CreateDirectory(root);
            using CancellationTokenSource stop = new();
            try
            {
                TcpListener proxy = new(IPAddress.Loopback, 0);
                proxy.Start();
                using CancellationTokenRegistration stopListener = stop.Token.Register(proxy.Stop);
                Task fixture = ServeAsync(proxy, stop.Token);
                int port = ((IPEndPoint)proxy.LocalEndpoint).Port;
                string extensionFolder = WriteExtension(root, port);

                CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(
                    userDataFolder: Path.Combine(root, "webview"),
                    options: new() { AreBrowserExtensionsEnabled = true }).WaitAsync(TimeSpan.FromSeconds(30));
                await routed.EnsureCoreWebView2Async(environment,
                    environment.CreateCoreWebView2ControllerOptions()).WaitAsync(TimeSpan.FromSeconds(30));
                CoreWebView2ControllerOptions ordinaryOptions = environment.CreateCoreWebView2ControllerOptions();
                ordinaryOptions.ProfileName = "ordinary";
                await ordinary.EnsureCoreWebView2Async(environment, ordinaryOptions).WaitAsync(TimeSpan.FromSeconds(30));

                string url = "http://" + SourceHost + "/marker";
                if (await NavigateAsync(ordinary.CoreWebView2, url))
                    throw new InvalidOperationException("The private hostname unexpectedly works in the ordinary profile.");

                CoreWebView2BrowserExtension extension = await routed.CoreWebView2.Profile.AddBrowserExtensionAsync(extensionFolder);
                if (!extension.IsEnabled || !await NavigateAsync(routed.CoreWebView2, "chrome-extension://" + extension.Id + "/ready.html"))
                    throw new InvalidOperationException("Could not open the profile-local extension.");
                string state = await StatusAsync(routed.CoreWebView2);
                if (state != "ready") throw new InvalidOperationException("Extension proxy setup failed: " + state);

                if (!await NavigateAsync(routed.CoreWebView2, url))
                    throw new InvalidOperationException("The routed profile did not reach the fixture.");
                string actual = await StatusAsync(routed.CoreWebView2);
                if (actual != Marker) throw new InvalidOperationException("The routed profile loaded the wrong response.");
                if (await NavigateAsync(ordinary.CoreWebView2, url))
                    throw new InvalidOperationException("Proxy settings leaked into the ordinary profile.");

                await extension.RemoveAsync();
                if (await NavigateAsync(routed.CoreWebView2, url + "?after=remove"))
                    throw new InvalidOperationException("Removing the extension did not restore ordinary DNS.");

                Console.WriteLine("WebView2 routed only the configured profile and restored normal DNS after removal.");
                exitCode = 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
            }
            finally
            {
                stop.Cancel();
                form.Close();
            }
        };
        Application.Run(form);
        return exitCode;
    }

    private static string WriteExtension(string root, int port)
    {
        string path = Path.Combine(root, "extension");
        Directory.CreateDirectory(path);
        File.WriteAllText(Path.Combine(path, "manifest.json"),
            """{"manifest_version":3,"name":"BetterFrame proxy fixture","version":"1.0","permissions":["proxy"]}""");
        File.WriteAllText(Path.Combine(path, "ready.html"), "<!doctype html><body>loading<script src=ready.js></script></body>");
        string pac = "function FindProxyForURL(url, host) { return host === '" + SourceHost
            + "' ? 'PROXY 127.0.0.1:" + port + "' : 'DIRECT'; }";
        File.WriteAllText(Path.Combine(path, "ready.js"), """
            if (!chrome.proxy?.settings) {
                document.body.textContent = "proxy extension API unavailable";
            } else {
                chrome.proxy.settings.set(
                    {value:{mode:"pac_script",pacScript:{data: PAC_SCRIPT, mandatory:true}},scope:"regular"},
                    () => { document.body.textContent = chrome.runtime.lastError?.message ?? "ready"; }
                );
            }
            """.Replace("PAC_SCRIPT", JsonSerializer.Serialize(pac)));
        return path;
    }

    private static async Task<bool> NavigateAsync(CoreWebView2 view, string url)
    {
        TaskCompletionSource<bool> completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
        void Completed(object? sender, CoreWebView2NavigationCompletedEventArgs result) =>
            completion.TrySetResult(result.IsSuccess);
        view.NavigationCompleted += Completed;
        try
        {
            view.Navigate(url);
            return await completion.Task.WaitAsync(TimeSpan.FromSeconds(25));
        }
        finally
        {
            view.NavigationCompleted -= Completed;
        }
    }

    private static async Task<string> StatusAsync(CoreWebView2 view)
    {
        for (int attempt = 0; attempt < 30; attempt++)
        {
            string? text = JsonSerializer.Deserialize<string>(await view.ExecuteScriptAsync("document.body.innerText"));
            if (text is not (null or "loading")) return text;
            await Task.Delay(100);
        }
        throw new TimeoutException("Page did not report its status.");
    }

    private static async Task ServeAsync(TcpListener listener, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            using TcpClient client = await listener.AcceptTcpClientAsync(stop);
            using NetworkStream stream = client.GetStream();
            using StreamReader reader = new(stream, Encoding.ASCII, leaveOpen: true);
            string? request = await reader.ReadLineAsync(stop);
            while (!string.IsNullOrEmpty(await reader.ReadLineAsync(stop))) { }
            bool valid = request?.StartsWith("GET http://" + SourceHost + "/marker", StringComparison.Ordinal) == true;
            byte[] body = Encoding.UTF8.GetBytes(valid ? Marker : "unexpected request");
            byte[] headers = Encoding.ASCII.GetBytes("HTTP/1.1 " + (valid ? "200 OK" : "400 Bad Request")
                + "\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: "
                + body.Length + "\r\n\r\n");
            await stream.WriteAsync(headers, stop);
            await stream.WriteAsync(body, stop);
        }
    }
}

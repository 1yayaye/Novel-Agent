using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;

namespace NovelAgent.WinUI;

/// <summary>
/// 隐藏 WebView2 仿真层：承载酒馆运行时兼容层页面（https://tavern-shim/ 虚拟主机）。
/// 生命周期由 sidecar 状态桥的 tavern:gate 推送驱动（经 IpcBridge 转交）：激活预设含启用
/// 脚本且已确认时创建常驻实例；再次放行（会话/预设切换）即销毁重建；门禁拒绝或会话
/// 关闭时销毁。密钥永不进入该页面（状态只来自预设库）。
/// </summary>
public sealed class ShimHost
{
    private readonly Panel _container;
    private readonly DispatcherQueue _dispatcherQueue;
    private WebView2? _webView;
    private Task _pending = Task.CompletedTask;

    public bool IsRunning => _webView != null;
    public CoreWebView2? CoreWebView2 => _webView?.CoreWebView2;

    /// <summary>兼容层 webview 就绪；IpcBridge 借此订阅其消息通道。</summary>
    public event Action<CoreWebView2>? WebViewCreated;

    public ShimHost(Panel container, DispatcherQueue dispatcherQueue)
    {
        _container = container;
        _dispatcherQueue = dispatcherQueue;
    }

    /// <summary>放行：创建（或销毁重建）兼容层实例。可在任意线程调用，内部排队到 UI 线程。</summary>
    public void Start(CoreWebView2Environment environment) => Enqueue(() => StartCoreAsync(environment));

    /// <summary>销毁：门禁拒绝或会话关闭时调用。可在任意线程调用。</summary>
    public void Stop() => Enqueue(async () => { await DestroyCoreAsync(); });

    private void Enqueue(Func<Task> operation)
    {
        // 生命周期操作串行化：切换会话时启动/销毁不得交错
        _pending = _pending
            .ContinueWith(_ => operation(), TaskScheduler.Default).Unwrap()
            .ContinueWith(
                static (t) => Debug.WriteLine($"[ShimHost] lifecycle failed: {t.Exception?.GetBaseException().Message}"),
                TaskContinuationOptions.OnlyOnFaulted);
    }

    private async Task StartCoreAsync(CoreWebView2Environment environment)
    {
        // 会话/预设切换语义：每次 Start 都销毁重建，兼容层始终拿到全新引导状态
        await DestroyCoreAsync();

        var webView = new WebView2 { IsTabStop = false };
        // 隐藏承载：不参与布局与绘制；脚本执行发生在浏览器进程，与控件可见性无关
        webView.Visibility = Visibility.Collapsed;
        _container.Children.Add(webView);

        try
        {
            await webView.EnsureCoreWebView2Async(environment);
            string distFolder = ResolveShimFolder();
            if (!string.IsNullOrEmpty(distFolder) && Directory.Exists(distFolder))
            {
                webView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                    "tavern-shim",
                    distFolder,
                    CoreWebView2HostResourceAccessKind.Allow
                );
            }
            webView.CoreWebView2.Navigate("https://tavern-shim/index.html");
            _webView = webView;
            WebViewCreated?.Invoke(webView.CoreWebView2);
        }
        catch
        {
            _container.Children.Remove(webView);
            throw;
        }
    }

    private Task DestroyCoreAsync()
    {
        var webView = _webView;
        _webView = null;
        if (webView == null) return Task.CompletedTask;
        _container.Children.Remove(webView);
        webView.Close();
        return Task.CompletedTask;
    }

    private static string ResolveShimFolder()
    {
        string baseShim = Path.Combine(AppContext.BaseDirectory, "shim");
        if (Directory.Exists(baseShim)) return baseShim;

        string? repoRoot = AppContext.BaseDirectory;
        while (!string.IsNullOrEmpty(repoRoot))
        {
            if (File.Exists(Path.Combine(repoRoot, "package.json")))
            {
                string outShim = Path.Combine(repoRoot, "out", "shim");
                if (Directory.Exists(outShim)) return outShim;
                break;
            }
            repoRoot = Path.GetDirectoryName(repoRoot);
        }
        return baseShim;
    }
}

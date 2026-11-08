using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;
using Windows.Storage;
using Windows.Storage.Pickers;

namespace NovelAgent.WinUI;

/// <summary>
/// Bridges IPC messages between WebView2, the WinUI 3 native host, and the Node.js Sidecar.
/// Handles window controls and file pickers natively, translating between the WebView2 wire protocol
/// and JSON-RPC 2.0 for the Node.js Sidecar.
/// 两个消息来源 webview：渲染层（novel-agent）与隐藏的兼容层仿真层（tavern-shim）。
/// 请求按来源 webview 标记路由，响应回传给发起方；sidecar 推送里 tavern:* 前缀
/// 属兼容层状态桥，只投递给兼容层 webview，其余仍回渲染层。
/// </summary>
public sealed class IpcBridge
{
    private enum MessageSource { Renderer, Shim }

    private readonly Window _window;
    private readonly CoreWebView2 _coreWebView2;
    private readonly SidecarSupervisor _sidecar;
    private readonly ShimHost _shimHost;
    private readonly CoreWebView2Environment _environment;
    private readonly DispatcherQueue _dispatcherQueue;
    private readonly IntPtr _hwnd;
    private bool? _lastIsMaximized;
    // 请求 id → 发起 webview：sidecar 响应异步返回，须按来源回传
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, CoreWebView2> _responseTargets = new();

    public IpcBridge(Window window, CoreWebView2 coreWebView2, SidecarSupervisor sidecar, ShimHost shimHost, CoreWebView2Environment environment)
    {
        _window = window;
        _coreWebView2 = coreWebView2;
        _sidecar = sidecar;
        _shimHost = shimHost;
        _environment = environment;
        _dispatcherQueue = window.DispatcherQueue;
        _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(window);

        _coreWebView2.WebMessageReceived += (_, e) => OnWebMessageReceived(MessageSource.Renderer, coreWebView2, e);
        _shimHost.WebViewCreated += AttachShimWebView;
        _sidecar.MessageReceived += OnSidecarMessageReceived;

        _window.AppWindow.Changed += OnAppWindowChanged;
    }

    private void AttachShimWebView(CoreWebView2 shimWebView)
    {
        shimWebView.WebMessageReceived += (_, e) => OnWebMessageReceived(MessageSource.Shim, shimWebView, e);
    }

    private void OnAppWindowChanged(AppWindow sender, AppWindowChangedEventArgs args)
    {
        var presenter = sender.Presenter as OverlappedPresenter;
        if (presenter != null)
        {
            bool isMaximized = presenter.State == OverlappedPresenterState.Maximized;
            if (_lastIsMaximized != isMaximized)
            {
                _lastIsMaximized = isMaximized;
                PostPushEvent("window:maximized", JsonValue.Create(isMaximized));
            }
        }
    }

    private void OnSidecarMessageReceived(string jsonLine)
    {
        try
        {
            var parsedNode = JsonNode.Parse(jsonLine);
            if (parsedNode is not JsonObject node) return;

            // Push event notification from Sidecar: {"jsonrpc":"2.0","method":"event","params":{"channel":"...","payload":...}}
            if (node["method"]?.ToString() == "event")
            {
                string channel = node["params"]?["channel"]?.ToString() ?? "";
                var payload = node["params"]?["payload"]?.DeepClone();
                RoutePushEvent(channel, payload);
                return;
            }

            // RPC response with correlation ID
            if (node.ContainsKey("id"))
            {
                string id = node["id"]?.ToString() ?? "";

                // Error response
                if (node.ContainsKey("error") && node["error"] != null)
                {
                    var errObj = node["error"];
                    string domainCode = errObj?["data"]?["domainCode"]?.ToString() ?? "INTERNAL_ERROR";
                    string message = errObj?["message"]?.ToString() ?? "Internal error";

                    SendRpcErrorResponse(id, domainCode, message);
                    return;
                }

                // Success response
                var resultNode = node["result"]?.DeepClone();
                SendRpcSuccessResponse(id, resultNode);
            }
        }
        catch (Exception ex)
        {
            Debug.WriteLine($"[IpcBridge] Error translating message from Sidecar: {ex.Message}");
        }
    }

    /// <summary>sidecar 推送路由：tavern:* 属兼容层状态桥，其余回渲染层；tavern:gate 同时驱动仿真层生命周期。</summary>
    private void RoutePushEvent(string channel, JsonNode? payload)
    {
        if (channel.StartsWith("tavern:", StringComparison.Ordinal))
        {
            if (channel == "tavern:gate")
            {
                bool allowed = payload?["allowed"]?.GetValue<bool>() ?? false;
                if (allowed) _shimHost.Start(_environment);
                else _shimHost.Stop();
            }

            var shimWebView = _shimHost.CoreWebView2;
            if (shimWebView != null) PostPushEvent(shimWebView, channel, payload);
            return;
        }

        PostPushEvent(_coreWebView2, channel, payload);
    }

    private async void OnWebMessageReceived(MessageSource source, CoreWebView2 senderWebView, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string rawJson = e.WebMessageAsJson;
        string requestId = TryGetRequestId(rawJson);
        try
        {
            var node = JsonNode.Parse(rawJson)?.AsObject();
            if (node == null)
            {
                SendRpcErrorResponse(senderWebView, requestId, "INVALID_REQUEST", "RPC request must be a JSON object.");
                return;
            }

            string id = node["id"]?.ToString() ?? requestId;
            string channel = node["channel"]?.ToString() ?? "";
            var payload = node["payload"];

            // Normalize channel if using domain/method notation
            if (string.IsNullOrEmpty(channel) && node["domain"] != null && node["method"] != null)
            {
                channel = $"{node["domain"]}.{node["method"]}";
            }

            if (string.IsNullOrEmpty(channel))
            {
                SendRpcErrorResponse(senderWebView, id, "INVALID_REQUEST", "Missing channel in RPC request.");
                return;
            }

            // 按来源限制通道面：兼容层页承载预设引导脚本与远程注入脚本（不受信代码），只放行
            // tavern.* 状态桥协议（通道域由 sidecar 的 tavern-runtime 唯一拥有）；window/dialog
            // 本机通道与其余 sidecar 域（prompt/chapter/diagnostics/connection 等）仅渲染层可调用，
            // 防止页内脚本改写门禁状态、读取创作内容或触达本机文件对话框。
            if (source == MessageSource.Shim && !channel.StartsWith("tavern.", StringComparison.Ordinal))
            {
                Debug.WriteLine($"[IpcBridge] Shim webview attempted forbidden channel: {channel}");
                SendRpcErrorResponse(senderWebView, id, "CHANNEL_FORBIDDEN", $"Shim webview may only invoke tavern.* channels.");
                return;
            }

            // 按来源标记请求：sidecar 响应据此回传到发起 webview
            _responseTargets[id] = senderWebView;

            // Native window controls
            if (channel.StartsWith("window.", StringComparison.OrdinalIgnoreCase))
            {
                await HandleWindowChannelAsync(id, channel);
                return;
            }

            // Native dialogs & project file operations
            if (channel.StartsWith("dialog.", StringComparison.OrdinalIgnoreCase) ||
                channel.Equals("project.chooseAndOpen", StringComparison.OrdinalIgnoreCase) ||
                channel.Equals("project.previewImport", StringComparison.OrdinalIgnoreCase) ||
                channel.Equals("project.export", StringComparison.OrdinalIgnoreCase) ||
                channel.Equals("analysis.exportSummary", StringComparison.OrdinalIgnoreCase))
            {
                await HandleDialogChannelAsync(id, channel, payload);
                return;
            }

            // Forward domain request to Node.js Sidecar as JSON-RPC 2.0
            if (_sidecar.IsRunning)
            {
                var rpcReq = new JsonObject
                {
                    ["jsonrpc"] = "2.0",
                    ["id"] = id,
                    ["method"] = channel
                };
                if (payload != null)
                {
                    rpcReq["params"] = payload.DeepClone();
                }
                await _sidecar.SendMessageAsync(rpcReq.ToJsonString());
            }
            else
            {
                SendRpcErrorResponse(id, "SIDECAR_NOT_RUNNING", "Sidecar is not running.");
            }
        }
        catch (InvalidOperationException ex)
        {
            // sidecar 未就绪/已退出等可预期的生命周期问题：把原因直接告诉界面，而不是笼统的转发失败
            Debug.WriteLine($"[IpcBridge] Sidecar unavailable: {ex.Message}");
            SendRpcErrorResponse(senderWebView, requestId, "SIDECAR_NOT_READY", ex.Message);
        }
        catch (Exception ex)
        {
            Debug.WriteLine($"[IpcBridge] Exception handling web message: {ex}");
            SendRpcErrorResponse(senderWebView, requestId, "IPC_ERROR", "Unable to process RPC request.");
        }
    }

    private static string TryGetRequestId(string rawJson)
    {
        try
        {
            return JsonNode.Parse(rawJson)?["id"]?.ToString() ?? "";
        }
        catch
        {
            return "";
        }
    }

    private Task HandleWindowChannelAsync(string id, string channel)
    {
        var appWindow = _window.AppWindow;
        var presenter = appWindow.Presenter as OverlappedPresenter;

        switch (channel.ToLowerInvariant())
        {
            case "window.minimize":
                presenter?.Minimize();
                SendRpcSuccessResponse(id, JsonValue.Create(true));
                break;

            case "window.maximize":
                presenter?.Maximize();
                SendRpcSuccessResponse(id, JsonValue.Create(true));
                break;

            case "window.restore":
                presenter?.Restore();
                SendRpcSuccessResponse(id, JsonValue.Create(true));
                break;

            case "window.togglemaximize":
                if (presenter != null)
                {
                    if (presenter.State == OverlappedPresenterState.Maximized)
                    {
                        presenter.Restore();
                    }
                    else
                    {
                        presenter.Maximize();
                    }
                }
                SendRpcSuccessResponse(id, JsonValue.Create(true));
                break;

            case "window.ismaximized":
                bool isMaximized = presenter?.State == OverlappedPresenterState.Maximized;
                SendRpcSuccessResponse(id, JsonValue.Create(isMaximized));
                break;

            case "window.close":
                _window.Close();
                SendRpcSuccessResponse(id, JsonValue.Create(true));
                break;

            default:
                SendRpcErrorResponse(id, "WINDOW_ERROR", $"Unknown window command: {channel}");
                break;
        }

        return Task.CompletedTask;
    }

    private async Task HandleDialogChannelAsync(string id, string channel, JsonNode? payload)
    {
        try
        {
            if (channel.Equals("project.chooseAndOpen", StringComparison.OrdinalIgnoreCase))
            {
                var filePicker = new FileOpenPicker();
                WinRT.Interop.InitializeWithWindow.Initialize(filePicker, _hwnd);
                filePicker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
                filePicker.FileTypeFilter.Add(".novelproj");

                StorageFile? file = await filePicker.PickSingleFileAsync();
                if (file == null)
                {
                    // User canceled: return null
                    SendRpcSuccessResponse(id, null);
                    return;
                }

                // Selected file: forward to Sidecar as project.open with { path: file.Path }
                if (_sidecar.IsRunning)
                {
                    var rpcReq = new JsonObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = id,
                        ["method"] = "project.open",
                        ["params"] = new JsonObject
                        {
                            ["path"] = file.Path
                        }
                    };
                    await _sidecar.SendMessageAsync(rpcReq.ToJsonString());
                }
                else
                {
                    SendRpcErrorResponse(id, "SIDECAR_NOT_RUNNING", "Sidecar is not running.");
                }
            }
            else if (channel.Equals("dialog.openDirectory", StringComparison.OrdinalIgnoreCase))
            {
                var folderPicker = new FolderPicker();
                WinRT.Interop.InitializeWithWindow.Initialize(folderPicker, _hwnd);
                folderPicker.FileTypeFilter.Add("*");

                StorageFolder? folder = await folderPicker.PickSingleFolderAsync();
                if (folder == null)
                {
                    SendRpcSuccessResponse(id, new JsonObject { ["canceled"] = true, ["path"] = null });
                    return;
                }

                SendRpcSuccessResponse(id, new JsonObject { ["canceled"] = false, ["path"] = folder.Path });
            }
            else if (channel.Equals("dialog.openFile", StringComparison.OrdinalIgnoreCase))
            {
                var filePicker = new FileOpenPicker();
                WinRT.Interop.InitializeWithWindow.Initialize(filePicker, _hwnd);
                filePicker.FileTypeFilter.Add("*");

                StorageFile? file = await filePicker.PickSingleFileAsync();
                if (file == null)
                {
                    SendRpcSuccessResponse(id, new JsonObject { ["canceled"] = true, ["path"] = null });
                    return;
                }

                SendRpcSuccessResponse(id, new JsonObject { ["canceled"] = false, ["path"] = file.Path });
            }
            else if (channel.Equals("dialog.saveFile", StringComparison.OrdinalIgnoreCase))
            {
                var savePicker = new FileSavePicker();
                WinRT.Interop.InitializeWithWindow.Initialize(savePicker, _hwnd);
                savePicker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
                savePicker.FileTypeChoices.Add("Novel Agent 项目文件 (*.novelproj)", new List<string> { ".novelproj" });
                savePicker.FileTypeChoices.Add("文本文件 (*.txt)", new List<string> { ".txt" });
                savePicker.FileTypeChoices.Add("所有文件 (*.*)", new List<string> { "*" });

                StorageFile? file = await savePicker.PickSaveFileAsync();
                if (file == null)
                {
                    SendRpcSuccessResponse(id, new JsonObject { ["canceled"] = true, ["path"] = null });
                    return;
                }

                SendRpcSuccessResponse(id, new JsonObject { ["canceled"] = false, ["path"] = file.Path });
            }
            else if (channel.Equals("project.previewImport", StringComparison.OrdinalIgnoreCase))
            {
                string? existingSource = payload?["source"]?.ToString();
                if (string.IsNullOrEmpty(existingSource))
                {
                    var filePicker = new FileOpenPicker();
                    WinRT.Interop.InitializeWithWindow.Initialize(filePicker, _hwnd);
                    filePicker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
                    filePicker.FileTypeFilter.Add(".txt");
                    filePicker.FileTypeFilter.Add(".md");
                    filePicker.FileTypeFilter.Add(".markdown");

                    StorageFile? file = await filePicker.PickSingleFileAsync();
                    if (file == null)
                    {
                        // User canceled: return null
                        SendRpcSuccessResponse(id, null);
                        return;
                    }
                    existingSource = file.Path;
                }

                if (_sidecar.IsRunning)
                {
                    var forwardedPayload = payload is JsonObject obj ? (JsonObject)obj.DeepClone() : new JsonObject();
                    forwardedPayload["source"] = existingSource;

                    var rpcReq = new JsonObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = id,
                        ["method"] = "project.previewImport",
                        ["params"] = forwardedPayload
                    };
                    await _sidecar.SendMessageAsync(rpcReq.ToJsonString());
                }
                else
                {
                    SendRpcErrorResponse(id, "SIDECAR_NOT_RUNNING", "Sidecar is not running.");
                }
            }
            else if (channel.Equals("project.export", StringComparison.OrdinalIgnoreCase) ||
                     channel.Equals("analysis.exportSummary", StringComparison.OrdinalIgnoreCase))
            {
                string? existingDest = payload?["destination"]?.ToString();
                if (string.IsNullOrEmpty(existingDest))
                {
                    var savePicker = new FileSavePicker();
                    WinRT.Interop.InitializeWithWindow.Initialize(savePicker, _hwnd);
                    savePicker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
                    string format = channel.Equals("analysis.exportSummary", StringComparison.OrdinalIgnoreCase)
                        ? "md" : payload?["format"]?.ToString()?.ToLowerInvariant() ?? "txt";
                    if (format == "txt")
                    {
                        savePicker.FileTypeChoices.Add("文本文档 (*.txt)", new List<string> { ".txt" });
                    }
                    else
                    {
                        savePicker.FileTypeChoices.Add("Markdown 文档 (*.md)", new List<string> { ".md" });
                    }

                    StorageFile? file = await savePicker.PickSaveFileAsync();
                    if (file == null)
                    {
                        // User canceled: return null
                        SendRpcSuccessResponse(id, null);
                        return;
                    }
                    existingDest = file.Path;
                }

                if (_sidecar.IsRunning)
                {
                    var forwardedPayload = payload is JsonObject obj ? (JsonObject)obj.DeepClone() : new JsonObject();
                    forwardedPayload["destination"] = existingDest;

                    var rpcReq = new JsonObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = id,
                        ["method"] = channel,
                        ["params"] = forwardedPayload
                    };
                    await _sidecar.SendMessageAsync(rpcReq.ToJsonString());
                }
                else
                {
                    SendRpcErrorResponse(id, "SIDECAR_NOT_RUNNING", "Sidecar is not running.");
                }
            }
            else
            {
                // Fallback: forward to Sidecar
                if (_sidecar.IsRunning)
                {
                    var rpcReq = new JsonObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = id,
                        ["method"] = channel
                    };
                    if (payload != null)
                    {
                        rpcReq["params"] = payload.DeepClone();
                    }
                    await _sidecar.SendMessageAsync(rpcReq.ToJsonString());
                }
                else
                {
                    SendRpcErrorResponse(id, "SIDECAR_NOT_RUNNING", "Sidecar is not running.");
                }
            }
        }
        catch (Exception ex)
        {
            SendRpcErrorResponse(id, "DIALOG_ERROR", ex.Message);
        }
    }

    public void NotifyExternalProjectOpen(string projectPath)
    {
        PostPushEvent("project:open-path", JsonValue.Create(projectPath));
    }

    private void PostPushEvent(string channel, JsonNode? payload) => PostPushEvent(_coreWebView2, channel, payload);

    private void PostPushEvent(CoreWebView2 target, string channel, JsonNode? payload)
    {
        var ev = new JsonObject
        {
            ["type"] = "event",
            ["channel"] = channel,
            ["payload"] = payload
        };
        PostWebMessage(target, ev.ToJsonString());
    }

    private void SendRpcSuccessResponse(string id, JsonNode? value) => SendRpcSuccessResponse(ResolveResponseTarget(id), id, value);

    private void SendRpcSuccessResponse(CoreWebView2 target, string id, JsonNode? value)
    {
        var response = new JsonObject
        {
            ["type"] = "rpc_response",
            ["id"] = id,
            ["ok"] = true,
            ["value"] = value
        };
        PostWebMessage(target, response.ToJsonString());
        _responseTargets.TryRemove(id, out _);
    }

    private void SendRpcErrorResponse(string id, string code, string message) => SendRpcErrorResponse(ResolveResponseTarget(id), id, code, message);

    private void SendRpcErrorResponse(CoreWebView2 target, string id, string code, string message)
    {
        var response = new JsonObject
        {
            ["type"] = "rpc_response",
            ["id"] = id,
            ["ok"] = false,
            ["error"] = new JsonObject
            {
                ["code"] = code,
                ["message"] = message
            }
        };
        PostWebMessage(target, response.ToJsonString());
        _responseTargets.TryRemove(id, out _);
    }

    private CoreWebView2 ResolveResponseTarget(string id)
    {
        return _responseTargets.TryGetValue(id, out var target) ? target : _coreWebView2;
    }

    private void PostWebMessage(CoreWebView2 target, string json)
    {
        _dispatcherQueue.TryEnqueue(() =>
        {
            try
            {
                target.PostWebMessageAsJson(json);
            }
            catch (Exception ex)
            {
                Debug.WriteLine($"[IpcBridge] Error posting message to WebView2: {ex.Message}");
            }
        });
    }
}

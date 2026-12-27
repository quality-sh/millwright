## 52119651184-cpu-packed-v8cc-pc-w8

Node non-idle samples: 11893

other 46.22%, HTTP/socket 22.27%, CDP/JSON 14.12%, assetCache 6.16%, GC 5.81%, ALS/async hooks 3.73%, runner/reporter 0.93%, TLS 0.77%

Self sample % | Frame
---:|---
6.819 | `writev :0`
5.810 | `(garbage collector) :0`
5.676 | `(program) :0`
4.044 | `writeUtf8String :0`
3.119 | `<anonymous> coreBundle.js:39240`
2.464 | `<anonymous> coreBundle.js:39248`
2.295 | `send coreBundle.js:39223`
1.993 | `writeLatin1String :0`
1.539 | `<anonymous> coreBundle.js:15305`
1.471 | `captureLibraryStackTrace coreBundle.js:56990`
1.387 | `socketOnData node:_http_client:608`
1.354 | `__mwFormatCallSite utilsBundle.js:24757`
1.278 | `emit node:events:466`
1.278 | `parsePackConfigFromEnv configLoader.js:589`
1.219 | `methodProxy wrap:808`

## 52119651184-cpu-v8cc-20ms-pc-w8

Node non-idle samples: 18176

other 41.00%, CDP/JSON 26.13%, HTTP/socket 20.35%, GC 5.44%, ALS/async hooks 3.19%, assetCache 2.65%, runner/reporter 0.85%, TLS 0.39%

Self sample % | Frame
---:|---
16.159 | `writeUtf8String :0`
7.246 | `writev :0`
5.441 | `(garbage collector) :0`
3.538 | `(program) :0`
2.872 | `<anonymous> coreBundle.js:39248`
2.866 | `writeLatin1String :0`
2.459 | `<anonymous> coreBundle.js:39240`
1.876 | `__mwFormatCallSite utilsBundle.js:24757`
1.794 | `send coreBundle.js:39223`
1.507 | `<anonymous> coreBundle.js:15305`
1.287 | `captureRawStack coreBundle.js:9690`
1.172 | `runMicrotasks :0`
1.155 | `methodProxy wrap:808`
0.979 | `socketOnData node:_http_client:608`
0.908 | `emit node:events:466`

**Browser** (0.2123 covered thread seconds): other 93.114%, Mojo 6.767%, DevTools 0.119%

Leading exclusive slices: `ThreadPool_RunTask InitializeGlobalFontConfigAsync` 70.551%, `Receive mojo message` 6.121%, `EpollEvent` 4.488%, `ThreadPool_RunTask InitializeDatabase` 3.026%, `SimpleWatcher::OnHandleReady` 1.870%, `ThreadPool_RunTask SetThreadTypes` 1.738%, `ThreadControllerImpl::RunTask PostDelayedTask` 1.653%, `ThreadPool_RunTask StartLaunchOnClientThread` 1.567%, `ThreadControllerImpl::RunTask Notify` 1.086%, `ThreadPool_RunTask InitWithDatabase` 1.075%
**GPU Process** (0.0293 covered thread seconds): other 61.612%, Mojo 33.784%, Viz 4.604%

Leading exclusive slices: `Receive mojo message` 29.020%, `EpollEvent` 26.421%, `SimpleWatcher::OnHandleReady` 11.209%, `ThreadControllerImpl::RunTask PostDelayedTask` 10.488%, `ThreadControllerImpl::RunTask Notify` 7.585%, `Receive mojo reply` 4.686%, `ThreadControllerImpl::RunTask EstablishGpuChannel viz/` 3.719%, `ThreadControllerImpl::RunTask MaybeScheduleTask` 2.237%, `ThreadControllerImpl::RunTask PushOntoDelayedIncomingQueue` 1.438%, `ThreadControllerImpl::RunTask Bind viz/` 0.396%
**Service: tracing.mojom.TracingService** (0.0832 covered thread seconds): Mojo 51.156%, other 48.844%

Leading exclusive slices: `Receive mojo message` 49.360%, `ThreadControllerImpl::RunTask PostDelayedTask` 25.587%, `SimpleWatcher::OnHandleReady` 8.341%, `EpollEvent` 7.672%, `ThreadControllerImpl::RunTask Notify` 4.514%, `Receive mojo reply` 1.751%, `ThreadControllerImpl::RunTask MaybeScheduleTask` 0.940%, `ThreadControllerImpl::RunTask PushOntoDelayedIncomingQueue` 0.511%, `ThreadControllerImpl::RunTask PostDispatchNextMessageFromPipe` 0.440%, `ThreadControllerImpl::RunTask RunThreadCachePeriodicPurge` 0.145%
**Service: network.mojom.NetworkService** (0.0349 covered thread seconds): other 64.617%, Mojo 35.383%

Leading exclusive slices: `Receive mojo message` 30.518%, `EpollEvent` 23.448%, `SimpleWatcher::OnHandleReady` 9.578%, `ThreadControllerImpl::RunTask PostDelayedTask` 7.236%, `ThreadPool_RunTask DeleteExpiredDictionaries` 6.420%, `ThreadControllerImpl::RunTask Notify` 6.062%, `ThreadControllerImpl::RunTask WillClearIncrementalState` 4.146%, `Receive mojo reply` 3.321%, `ThreadControllerImpl::RunTask MaybeScheduleTask` 1.675%, `Closed mojo endpoint` 1.543%
## 52119651229-cpu-packed-v8cc-pc-w16

Node non-idle samples: 3886

other 68.09%, CDP/JSON 13.69%, GC 6.05%, ALS/async hooks 4.99%, HTTP/socket 3.91%, assetCache 2.03%, runner/reporter 0.75%, TLS 0.49%

Self sample % | Frame
---:|---
6.485 | `writeUtf8String :0`
6.047 | `(garbage collector) :0`
4.297 | `send coreBundle.js:39223`
2.831 | `__mwFormatCallSite utilsBundle.js:24757`
2.779 | `(program) :0`
2.625 | `wrapSafe loader:1671`
1.570 | `captureRawStack coreBundle.js:9690`
1.544 | `runMicrotasks :0`
1.364 | `_propagate async_hooks:64`
1.107 | `_race coreBundle.js:3220`
0.926 | `promiseInitHook async_hooks:328`
0.926 | `writev :0`
0.849 | `internalModuleStat :0`
0.823 | `__init coreBundle.js:10`
0.721 | `emit node:events:466`

**Browser** (2.4604 covered thread seconds): other 44.971%, DevTools 29.732%, Mojo 24.038%, Paint/compositor 0.633%, Viz 0.622%, Compile/cache 0.004%

Leading exclusive slices: `ThreadControllerImpl::RunTask HandleMessage DevTools` 17.466%, `Receive mojo message` 13.206%, `EpollEvent` 11.010%, `Receive mojo reply` 9.101%, `SimpleWatcher::OnHandleReady` 6.282%, `ThreadPool_RunTask InitializeGlobalFontConfigAsync` 5.830%, `ThreadControllerImpl::RunTask SendMessage` 5.544%, `DevToolsSession::HandleCommand in Browser` 4.994%, `ThreadControllerImpl::RunTask Accept` 4.474%, `ThreadControllerImpl::RunTask Write DevTools` 3.295%
**GPU Process** (0.3765 covered thread seconds): other 47.905%, Viz 31.780%, Mojo 11.336%, Paint/compositor 7.523%, GC 1.455%

Leading exclusive slices: `EpollEvent` 19.831%, `Graphics.Pipeline` 17.661%, `Receive mojo message` 11.013%, `SimpleWatcher::OnHandleReady` 8.236%, `ThreadControllerImpl::RunTask RunNextTask` 6.561%, `SoftwareRenderer::DoDrawQuad` 4.917%, `FrameSinkManagerImpl::InvalidateFrameSinkId` 4.050%, `ThreadControllerImpl::RunTask Notify` 3.016%, `ThreadControllerImpl::RunTask OnChannelError` 2.852%, `DisplayScheduler::ScheduleBeginFrameDeadline` 2.470%
**Renderer** (12.8533 covered thread seconds): other 27.157%, Parse 20.641%, Compile/cache 20.218%, JS 15.305%, Style/layout 4.467%, Mojo 3.773%, Paint/compositor 2.507%, Maglev 2.203%, GC 2.086%, DevTools 0.945%, Viz 0.641%, Deopt 0.058%

Leading exclusive slices: `V8.PreParse` 14.824%, `BackgroundCompileTask::Run` 11.015%, `FunctionCall` 10.680%, `api_call` 8.543%, `v8.evaluateModule` 3.909%, `V8.CompileIgnition` 3.822%, `Receive mojo message` 3.088%, `V8.ParseFunction` 2.906%, `V8.ParseProgram` 2.719%, `TextResourceDecoder::Decode` 2.301%
**Service: network.mojom.NetworkService** (0.5419 covered thread seconds): other 75.451%, Mojo 24.549%

Leading exclusive slices: `EpollEvent` 30.718%, `ThreadControllerImpl::RunTask ReadMoreAsync` 28.328%, `Receive mojo message` 18.209%, `ThreadControllerImpl::RunTask ProcessQueuedTransactions` 6.911%, `Closed mojo endpoint` 6.320%, `SimpleWatcher::OnHandleReady` 4.515%, `ThreadControllerImpl::RunTask RunLoop` 2.994%, `ThreadPool_RunTask DeleteExpiredDictionaries` 0.396%, `ThreadControllerImpl::RunTask ShutDownImpl` 0.370%, `ThreadControllerImpl::RunTask AddEffectiveConnectionTypeObserver` 0.196%
**Service: tracing.mojom.TracingService** (0.167 covered thread seconds): Mojo 86.777%, other 13.223%

Leading exclusive slices: `Receive mojo message` 75.964%, `Closed mojo endpoint` 10.287%, `EpollEvent` 4.621%, `ThreadControllerImpl::RunTask PostDelayedTask` 3.376%, `SimpleWatcher::OnHandleReady` 2.087%, `ThreadControllerImpl::RunTask ShutDownImpl` 1.303%, `ThreadControllerImpl::RunTask Notify` 0.777%, `ThreadControllerImpl::RunTask PostDispatchNextMessageFromPipe` 0.673%, `Receive mojo reply` 0.526%, `ThreadControllerImpl::RunTask ArmOrNotify` 0.120%
## 52158417616-cpu-packed-v8cc-pc-w8

Node non-idle samples: 1810

other 51.99%, HTTP/socket 20.00%, CDP/JSON 9.39%, GC 8.67%, assetCache 4.86%, ALS/async hooks 2.98%, TLS 1.27%, runner/reporter 0.83%

Self sample % | Frame
---:|---
8.674 | `(garbage collector) :0`
4.420 | `writev :0`
3.149 | `(program) :0`
2.486 | `writeUtf8String :0`
1.547 | `<anonymous> coreBundle.js:39240`
1.381 | `wrapSafe loader:1671`
1.326 | `writeLatin1String :0`
1.160 | `emit node:events:466`
1.160 | `<anonymous> coreBundle.js:39248`
1.105 | `readFileSync node:fs:433`
0.994 | `<anonymous> coreBundle.js:15305`
0.994 | `socketOnData node:_http_client:608`
0.994 | `methodProxy wrap:808`
0.939 | `send coreBundle.js:39223`
0.884 | `__init coreBundle.js:10`

**Browser** (1.0881 covered thread seconds): Mojo 44.444%, other 41.356%, DevTools 13.902%, Paint/compositor 0.151%, Viz 0.146%, Compile/cache 0.001%

Leading exclusive slices: `Receive mojo message` 37.603%, `EpollEvent` 14.281%, `SimpleWatcher::OnHandleReady` 7.879%, `ThreadControllerImpl::RunTask HandleMessage DevTools` 6.093%, `ThreadControllerImpl::RunTask Accept` 4.971%, `Receive mojo reply` 4.947%, `ThreadControllerImpl::RunTask Write DevTools` 4.617%, `ThreadControllerImpl::RunTask Notify` 2.227%, `ThreadPool_RunTask SetThreadTypes` 2.129%, `ThreadControllerImpl::RunTask SendMessage` 1.972%
**GPU Process** (0.2014 covered thread seconds): other 59.195%, Viz 22.598%, Mojo 9.680%, Paint/compositor 8.026%, GC 0.501%

Leading exclusive slices: `EpollEvent` 19.702%, `Graphics.Pipeline` 18.804%, `ThreadControllerImpl::RunTask CreateCommandBuffer` 13.219%, `Receive mojo message` 9.443%, `SimpleWatcher::OnHandleReady` 7.947%, `ThreadControllerImpl::RunTask RunNextTask` 4.090%, `ThreadControllerImpl::RunTask TryScheduleSequence` 3.622%, `ExternalBeginFrameSource::OnBeginFrame` 2.949%, `ThreadControllerImpl::RunTask Notify` 2.743%, `DisplayScheduler::BeginFrame` 2.714%
**Renderer** (14.6988 covered thread seconds): JS 29.690%, Parse 26.079%, Compile/cache 14.003%, other 13.314%, Maglev 5.605%, GC 5.579%, Style/layout 2.884%, Mojo 1.472%, Paint/compositor 0.834%, DevTools 0.196%, Deopt 0.174%, Viz 0.170%

Leading exclusive slices: `V8.ParseFunction` 15.243%, `FunctionCall` 13.878%, `v8.run` 13.855%, `V8.PreParse` 8.987%, `V8.CompileSerialize` 4.502%, `V8.CompileIgnition` 3.539%, `V8.CompileCode` 3.426%, `V8.Maglev.GraphBuilding` 2.910%, `V8.GC_SCAVENGER_BACKGROUND_SCAVENGE_PARALLEL` 2.260%, `V8.GC_SCAVENGER_SCAVENGE_PARALLEL` 2.127%
**Service: tracing.mojom.TracingService** (0.1122 covered thread seconds): Mojo 86.330%, other 13.670%

Leading exclusive slices: `Receive mojo message` 80.007%, `Closed mojo endpoint` 5.922%, `EpollEvent` 5.090%, `ThreadControllerImpl::RunTask PostDelayedTask` 3.889%, `SimpleWatcher::OnHandleReady` 2.475%, `ThreadControllerImpl::RunTask Notify` 0.852%, `ThreadControllerImpl::RunTask ShutDownImpl` 0.584%, `ThreadControllerImpl::RunTask PostDispatchNextMessageFromPipe` 0.450%, `Receive mojo reply` 0.401%, `ThreadControllerImpl::RunTask SendMessage` 0.061%
**Service: network.mojom.NetworkService** (0.8007 covered thread seconds): other 82.396%, Mojo 17.604%

Leading exclusive slices: `EpollEvent` 37.034%, `ThreadControllerImpl::RunTask ReadMoreAsync` 33.661%, `Receive mojo message` 15.902%, `ThreadControllerImpl::RunTask RunLoop` 6.033%, `ThreadControllerImpl::RunTask ProcessQueuedTransactions` 2.122%, `Closed mojo endpoint` 1.691%, `SimpleWatcher::OnHandleReady` 1.637%, `ThreadControllerImpl::RunTask WebSocket` 0.475%, `ThreadControllerImpl::RunTask Start` 0.414%, `ThreadPool_RunTask DeleteExpiredDictionaries` 0.179%
## 52158417616-cpu-v8cc-20ms-pc-w8

Node non-idle samples: 2352

other 53.40%, HTTP/socket 16.11%, CDP/JSON 15.39%, GC 6.38%, assetCache 3.78%, ALS/async hooks 3.61%, runner/reporter 0.98%, TLS 0.34%

Self sample % | Frame
---:|---
7.228 | `writeUtf8String :0`
6.378 | `(garbage collector) :0`
4.592 | `writev :0`
3.614 | `(program) :0`
2.423 | `wrapSafe loader:1671`
1.998 | `<anonymous> coreBundle.js:39240`
1.786 | `writeLatin1String :0`
1.361 | `send coreBundle.js:39223`
1.276 | `<anonymous> coreBundle.js:39248`
1.105 | `emit node:events:466`
1.020 | `callbackTrampoline async_hooks:118`
0.893 | `spawn child_process:354`
0.893 | `<anonymous> coreBundle.js:15305`
0.808 | `_drainRound lazyPaintDriver.js:74`
0.765 | `__mwFormatCallSite utilsBundle.js:24757`

**Browser** (2.545 covered thread seconds): other 52.164%, Mojo 35.109%, DevTools 12.440%, Viz 0.150%, Paint/compositor 0.137%, Compile/cache 0.001%

Leading exclusive slices: `Receive mojo message` 29.006%, `ThreadPool_RunTask InitializeGlobalFontConfigAsync` 14.948%, `EpollEvent` 10.601%, `ThreadControllerImpl::RunTask HandleMessage DevTools` 7.186%, `SimpleWatcher::OnHandleReady` 5.562%, `Receive mojo reply` 5.161%, `ThreadControllerImpl::RunTask Write DevTools` 3.369%, `ThreadControllerImpl::RunTask Accept` 2.458%, `ThreadPool_RunTask SetThreadTypes` 1.689%, `ThreadControllerImpl::RunTask Notify` 1.623%
**GPU Process** (0.6484 covered thread seconds): other 49.566%, Viz 25.526%, Paint/compositor 13.877%, Mojo 10.980%, GC 0.051%

Leading exclusive slices: `EpollEvent` 24.664%, `Graphics.Pipeline` 22.839%, `SimpleWatcher::OnHandleReady` 10.682%, `Receive mojo message` 10.671%, `ExternalBeginFrameSource::OnBeginFrame` 5.378%, `DisplayScheduler::BeginFrame` 4.671%, `ThreadControllerImpl::RunTask Notify` 4.506%, `ThreadControllerImpl::RunTask CreateCommandBuffer` 3.904%, `DisplayScheduler::OnBeginFrameDeadline` 1.603%, `DisplayScheduler::ScheduleBeginFrameDeadline` 1.507%
**Service: tracing.mojom.TracingService** (0.242 covered thread seconds): Mojo 74.486%, other 25.514%

Leading exclusive slices: `Receive mojo message` 73.437%, `ThreadControllerImpl::RunTask PostDelayedTask` 10.223%, `EpollEvent` 6.794%, `SimpleWatcher::OnHandleReady` 4.377%, `ThreadControllerImpl::RunTask Notify` 1.750%, `ThreadControllerImpl::RunTask PostDispatchNextMessageFromPipe` 0.942%, `Receive mojo reply` 0.907%, `ThreadControllerImpl::RunTask BindServiceInterface` 0.295%, `ThreadControllerImpl::RunTask SendMessage` 0.238%, `ThreadControllerImpl::RunTask PushOntoDelayedIncomingQueue` 0.167%
**Service: network.mojom.NetworkService** (1.2104 covered thread seconds): other 80.788%, Mojo 19.212%

Leading exclusive slices: `EpollEvent` 39.044%, `Receive mojo message` 17.385%, `ThreadControllerImpl::RunTask ReadMoreAsync` 14.181%, `ThreadControllerImpl::RunTask RunLoop` 5.986%, `ThreadControllerImpl::RunTask EntryOperationComplete` 5.227%, `ThreadPool_RunTask WriteDataInternal` 2.935%, `SimpleWatcher::OnHandleReady` 1.791%, `ThreadPool_RunTask OpenOrCreateEntryInternal` 1.722%, `Closed mojo endpoint` 1.665%, `ThreadPool_RunTask DoomEntryInternal` 1.635%
**Renderer** (15.0722 covered thread seconds): JS 28.149%, Parse 23.875%, other 16.386%, Compile/cache 13.407%, Maglev 5.302%, Style/layout 4.163%, GC 4.031%, Paint/compositor 1.939%, Mojo 1.884%, Viz 0.506%, Deopt 0.181%, DevTools 0.176%

Leading exclusive slices: `V8.ParseFunction` 14.039%, `FunctionCall` 13.645%, `v8.run` 12.909%, `V8.PreParse` 8.775%, `V8.CompileSerialize` 4.235%, `V8.CompileCode` 3.410%, `V8.CompileIgnition` 3.356%, `V8.Maglev.GraphBuilding` 2.695%, `V8.GC_SCAVENGER_BACKGROUND_SCAVENGE_PARALLEL` 2.141%, `Receive mojo message` 1.690%

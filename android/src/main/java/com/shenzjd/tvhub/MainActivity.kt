package com.shenzjd.tvhub

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.inputmethod.EditorInfo
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject

/**
 * 本地网页负责浏览、搜索和收藏，播放交给原生 ExoPlayer。
 * 手机/平板使用响应式触屏布局；只有电视设备启用 TV 模式。
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var bridge: ShellBridge
    private lateinit var localWeb: LocalWeb
    // 详情页窗口里的 DLNA 投屏（手机/平板壳）：第一次点「投屏」时才创建
    private var webCast: WebCast? = null
    // 手机/平板壳的横屏舞台是否开着（网页把播放窗口原地转 90°，壳这边锁竖屏方向 + 收起系统栏）
    private var landscapeStage = false
    private lateinit var errorPanel: LinearLayout
    private lateinit var errorTitle: TextView
    private lateinit var errorDetail: TextView
    private lateinit var errorHint: TextView
    private lateinit var splashView: LinearLayout
    private var splashPulse: ValueAnimator? = null
    private var updateChecked = false
    private var downloadId = -1L
    private var currentUrl = ""
    val isTelevision: Boolean by lazy { DeviceMode.isTelevision(this) }
    private var lastBackAt = 0L
    // 网页 <input type="file">（设置页「导入接口」）交给系统文件选择器时挂起的回调，选完要原样回传
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    // 从原生播放器退回来时不要重置首页滚动位置：用户刚在那一屏挑的片，滚回顶部等于把他扔回开头
    private var returningFromPlayer = false

    // 电视上网络异常时 WebView 要等半分钟才回调错误，先自己盯一个超时，别让用户对着黑屏等
    private val mainHandler = Handler(Looper.getMainLooper())
    private var pageLoaded = false
    private val loadWatchdog = Runnable {
        Log.i(TAG, "watchdog fired, pageLoaded=$pageLoaded")
        if (!pageLoaded) showError("加载超时：15 秒内没有收到页面响应")
    }

    // 网页内核（Chromium）的主版本号。页面脚本用了可选链等新语法，老内核连解析都过不去，
    // 只会留下一块空页面，所以要把它量出来，出问题时说清楚是内核太旧。
    @Volatile
    private var chromium = 0

    // 页面加载完成、网页却一直没有回「已启动」（见 ShellBridge.booted）：
    // 多半是内核太旧、脚本解析失败，给一句看得懂的提示，而不是留一块空页面。
    private var pageBooted = false
    private val bootWatchdog = Runnable {
        if (!pageBooted && !errorPanel.isShown) {
            Log.w(TAG, "boot watchdog fired, chromium=$chromium")
            showBootFailure()
        }
    }

    // 下载完成由系统通知，拿到 DownloadManager 的 content:// 地址直接调安装器
    private val downloadReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) return
            val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
            if (id != downloadId) return
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val uri = manager.getUriForDownloadedFile(id)
            if (uri == null) {
                Toast.makeText(this@MainActivity, "更新包下载失败，可以稍后重试", Toast.LENGTH_LONG).show()
                return
            }
            val install = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                startActivity(install)
            } catch (error: Exception) {
                Toast.makeText(this@MainActivity, "没有找到安装程序，请手动打开下载好的 APK", Toast.LENGTH_LONG).show()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (isTelevision) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
            window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
        }

        val root = FrameLayout(this)
        root.setBackgroundColor(BG)
        root.fitsSystemWindows = true

        localWeb = LocalWeb(this, BuildConfig.TVHUB_REMOTE)

        webView = WebView(this)
        webView.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        webView.setBackgroundColor(BG)
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        // 趁 UA 还是默认值先读内核版本；下面的 UA 标记只追加在末尾，不影响这个数
        chromium = Regex("Chrome/(\\d+)").find(webView.settings.userAgentString.orEmpty())
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
        Log.i(TAG, "webView chromium=$chromium sdk=${Build.VERSION.SDK_INT}")
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            // 电视壳的视频全由 ExoPlayer 处理，网页保持严格的混合内容保护；
            // 手机/平板壳详情页的视频窗口用网页 <video>/hls.js 播，很多采集源的分片还是 http，得放开
            mixedContentMode = if (isTelevision) {
                WebSettings.MIXED_CONTENT_NEVER_ALLOW
            } else {
                WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            }
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            // 电视上系统字号可能被放大，CSS 版式按 960×540 设计，别让 textZoom 把布局撑坏
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            javaScriptCanOpenWindowsAutomatically = false
            val device = if (isTelevision) "TvHubTV" else "TvHubMobile"
            userAgentString = "$userAgentString $device/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        bridge = ShellBridge(this, webView)
        // 海报缓存没命中时壳先回占位图、后台下完再通过这个回调通知网页换真图（这一次请求直接命中缓存）
        localWeb.onImageReady = { url ->
            webView.post {
                if (isDestroyed) return@post
                webView.evaluateJavascript(
                    "window.__tvhubImageReady&&window.__tvhubImageReady(" + JSONObject.quote(url) + ")",
                    null
                )
            }
        }
        // 原生能力只向随包的受信页面开放，不向远端站点注入。
        if (BuildConfig.USE_LOCAL_WEB) webView.addJavascriptInterface(bridge, ShellBridge.NAME)
        // 老 WebView（电视上常见 Chromium 83）出错时只能靠 console 和 logcat 判断，先把 console 落到日志
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.i(TAG, "console ${message.messageLevel()} ${message.sourceId()}:${message.lineNumber()} ${message.message()}")
                return true
            }

            // 设置页「导入接口」是网页里的 <input type="file">。WebView 不会自己弹文件选择器，
            // 不在这里接住回调的话，点按钮不会有任何反应；接住后拉起系统文件管理器，选完经 onActivityResult 回传。
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: WebChromeClient.FileChooserParams
            ): Boolean {
                // 上一次还没回来又点了一次：先把旧回调按取消结掉，不然 WebView 会一直卡在等文件状态
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = filePathCallback
                // 页面 accept 写的是 .json / application/json / text/plain，但不少文件管理器把 .json
                // 标成 application/octet-stream，按 MIME 过滤反而会把文件藏起来；这里放开 */*，内容由页面校验
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent, "选择接口 JSON 文件"), REQ_FILE_CHOOSER)
                    true
                } catch (error: Exception) {
                    Log.w(TAG, "no file chooser available", error)
                    pendingFileCallback = null
                    filePathCallback.onReceiveValue(null)
                    Toast.makeText(this@MainActivity, "没有找到可用的文件选择器", Toast.LENGTH_LONG).show()
                    false
                }
            }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                localWeb.intercept(request)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                // 本地模式下 iframe 已由 CSP frame-src 'none' 禁止；远端回退模式保留网页线路 iframe。
                if (!request.isForMainFrame) return BuildConfig.USE_LOCAL_WEB
                val uri = request.url
                if (uri.scheme == "https" && uri.host == LOCAL_HOST && uri.port == -1) return false
                return openExternal(uri)
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                Log.i(TAG, "onPageStarted $url")
                pageLoaded = false
                pageBooted = false
                mainHandler.removeCallbacks(bootWatchdog)
                startWatchdog()
            }

            override fun onPageFinished(view: WebView, url: String) {
                Log.i(TAG, "onPageFinished $url")
                pageLoaded = true
                mainHandler.removeCallbacks(loadWatchdog)
                view.evaluateJavascript("window.__TVHUB_TV__=$isTelevision", null)
                // 只有随包的页面保证会回「已启动」。远端站点的版本不受这里控制，不盯它
                val localPage = BuildConfig.USE_LOCAL_WEB && Uri.parse(url).host == LOCAL_HOST
                // 随包的页面：开机页先别收，等网页把首页画出来（ShellBridge.booted）再淡出，
                // 否则 onPageFinished 到 init() 拉完片源路由完首页之间会露出一整块黑底
                if (!localPage) hideSplash()
                if (localPage) armBootWatchdog()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                pageLoaded = true
                mainHandler.removeCallbacks(loadWatchdog)
                mainHandler.removeCallbacks(bootWatchdog)
                hideSplash()
                // error.description 在 83 上就是 net::ERR_CONNECTION_TIMED_OUT 这类串，直接给用户看
                showError(error.description?.toString().orEmpty())
            }
        }

        root.addView(webView)
        splashView = buildSplash()
        root.addView(splashView)
        errorPanel = buildErrorPanel()
        root.addView(errorPanel)
        setContentView(root)

        // loadUrl 之后 onPageStarted 可能迟迟不来（DNS 或 TCP 卡住），看门狗从这一刻就开始盯
        startWatchdog()
        val entry = startUrl()
        Log.i(TAG, "loadUrl $entry")
        load(entry)

        val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(downloadReceiver, filter, Context.RECEIVER_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(downloadReceiver, filter)
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        if (!errorPanel.isShown) {
            // 从播放器返回保持原样：这里再 requestFocus 会让 WebView 把 DOM 焦点挪到页面首个控件，
            // 焦点一跳到顶部搜索框，用户就得从头再走一遍。
            if (returningFromPlayer) {
                returningFromPlayer = false
            } else {
                webView.requestFocus()
                // 从桌面/最近任务重新进来时 WebView 还停在原滚动位置，回到首页要重新从 banner 看起。
                // 详情页/搜索页不动。
                if (isTelevision) webView.evaluateJavascript(
                    "(function(){try{if(location.hash===''||location.hash==='#/')window.scrollTo(0,0)}catch(e){}return true})()", null
                )
            }
        }
        if (!updateChecked) {
            updateChecked = true
            checkUpdate()
        }
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_FILE_CHOOSER) {
            val callback = pendingFileCallback
            pendingFileCallback = null
            val picked = if (resultCode == RESULT_OK) WebChromeClient.FileChooserParams.parseResult(resultCode, data) else null
            // 取消/没选也要回 null，WebView 才会结束这次选择，下一次点击才能重新触发回调
            callback?.onReceiveValue(picked)
            return
        }
        // 播放器回来只跳过这一次首页回顶，其它来源（桌面、最近任务）照旧
        if (requestCode == ShellBridge.REQ_PLAYER) returningFromPlayer = true
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(loadWatchdog)
        mainHandler.removeCallbacks(bootWatchdog)
        webCast?.destroy()
        webCast = null
        runCatching { unregisterReceiver(downloadReceiver) }
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = null
        bridge.destroy()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    /**
     * 返回键先交给网页处理（弹层、二级页、播放页），网页返回 true 就吞掉；否则退出应用。
     * 用 evaluateJavascript 的异步回调判断，避免壳和网页各退一层。
     */
    @Suppress("DEPRECATION", "OverridingDeprecatedMember")
    override fun onBackPressed() {
        if (errorPanel.isShown) {
            finish()
            return
        }
        webView.evaluateJavascript(BACK_SCRIPT) { result ->
            if (result == "true") {
                lastBackAt = 0L
            } else if (isTelevision || (lastBackAt != 0L && SystemClock.elapsedRealtime() - lastBackAt < 2000L)) {
                finish()
            } else {
                lastBackAt = SystemClock.elapsedRealtime()
                Toast.makeText(this, "再按一次返回退出 TvHub", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun buildSplash(): LinearLayout {
        val box = LinearLayout(this)
        box.orientation = LinearLayout.VERTICAL
        box.gravity = Gravity.CENTER
        box.setBackgroundColor(Color.BLACK)
        box.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )

        // Apple TV 式开机：黑场 + 应用图标轻轻呼吸，不再用老式的圆形进度圈
        val icon = ImageView(this)
        icon.setImageResource(R.mipmap.ic_launcher)
        icon.layoutParams = LinearLayout.LayoutParams(dp(84), dp(84))
        box.addView(icon)

        val title = TextView(this)
        title.text = "TvHub"
        title.setTextColor(Color.parseColor("#f5f5f7"))
        title.textSize = 20f
        title.gravity = Gravity.CENTER
        title.letterSpacing = 0.08f
        title.setPadding(0, dp(20), 0, 0)
        box.addView(title)

        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        bar.isIndeterminate = true
        bar.indeterminateTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#f5f5f7"))
        bar.layoutParams = LinearLayout.LayoutParams(dp(120), dp(3)).apply { topMargin = dp(28) }
        box.addView(bar)

        splashPulse = ValueAnimator.ofFloat(1f, 1.06f).apply {
            duration = 1100
            repeatCount = ValueAnimator.INFINITE
            repeatMode = ValueAnimator.REVERSE
            interpolator = AccelerateDecelerateInterpolator()
            addUpdateListener { animation ->
                val scale = animation.animatedValue as Float
                icon.scaleX = scale
                icon.scaleY = scale
            }
            start()
        }
        return box
    }

    private fun hideSplash() {
        if (!::splashView.isInitialized) return
        val view = splashView
        splashPulse?.cancel()
        splashPulse = null
        if (view.parent == null || view.alpha == 0f) return
        view.animate().alpha(0f).setDuration(160).withEndAction {
            (view.parent as? ViewGroup)?.removeView(view)
        }.start()
    }

    private fun buildErrorPanel(): LinearLayout {
        val panel = LinearLayout(this)
        panel.orientation = LinearLayout.VERTICAL
        panel.gravity = android.view.Gravity.CENTER
        panel.setBackgroundColor(BG)
        panel.visibility = View.GONE
        panel.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )

        errorTitle = TextView(this)
        errorTitle.setTextColor(Color.parseColor("#e6edf7"))
        errorTitle.textSize = 20f
        errorTitle.gravity = android.view.Gravity.CENTER
        errorTitle.text = LOAD_ERROR_TITLE
        panel.addView(errorTitle)

        errorDetail = TextView(this)
        errorDetail.setTextColor(Color.parseColor("#8f9bb3"))
        errorDetail.textSize = 14f
        errorDetail.gravity = android.view.Gravity.CENTER
        errorDetail.setPadding(64, 18, 64, 0)
        panel.addView(errorDetail)

        errorHint = TextView(this)
        errorHint.setTextColor(Color.parseColor("#6b7689"))
        errorHint.textSize = 13f
        errorHint.gravity = android.view.Gravity.CENTER
        errorHint.setPadding(64, 26, 64, 0)
        errorHint.text = LOAD_ERROR_HINT
        panel.addView(errorHint)

        val retry = Button(this)
        retry.text = "重新加载"
        val params = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        )
        params.topMargin = 32
        retry.layoutParams = params
        retry.setOnClickListener { reload() }
        panel.addView(retry)
        return panel
    }

    // 默认是「网络不通」的说法；脚本没跑起来时由 showBootFailure 换成内核相关的说法
    private fun showError(detail: String = "", title: String = LOAD_ERROR_TITLE, hint: String = LOAD_ERROR_HINT) {
        hideSplash()
        errorTitle.text = title
        errorDetail.text = detail
        errorHint.text = hint
        errorPanel.visibility = View.VISIBLE
        errorPanel.requestFocus()
    }

    private fun armBootWatchdog() {
        mainHandler.removeCallbacks(bootWatchdog)
        mainHandler.postDelayed(bootWatchdog, BOOT_TIMEOUT_MS)
    }

    /** 网页首屏画完了（网页侧经 ShellBridge.booted 回调）。 */
    fun onPageBooted() {
        pageBooted = true
        mainHandler.removeCallbacks(bootWatchdog)
        Log.i(TAG, "page booted, chromium=$chromium")
        // 首页 DOM 已经铺好（带加载骨架和进度条），这时再收开机页，衔接处不会出现黑屏
        hideSplash()
    }

    fun chromiumVersion(): Int = chromium

    private fun showBootFailure() {
        val version = if (chromium > 0) "Chromium $chromium" else "未知版本"
        if (chromium in 1 until MIN_CHROMIUM) {
            showError(
                detail = "网页内核是 $version，TvHub 需要 Chromium $MIN_CHROMIUM 及以上",
                title = "系统网页内核版本过旧",
                hint = "请升级 Android System WebView 或系统固件后重试"
            )
            return
        }
        showError(
            detail = "页面加载完成，但脚本没有运行起来（网页内核 $version）",
            title = "页面没有启动",
            hint = "可以点「重新加载」再试一次"
        )
    }

    private fun startUrl(): String =
        if (BuildConfig.USE_LOCAL_WEB) BuildConfig.TVHUB_URL
        else BuildConfig.TVHUB_REMOTE + if (isTelevision) "/?tv=1" else "/?tv=0"

    private fun load(url: String) {
        currentUrl = url
        pageLoaded = false
        errorPanel.visibility = View.GONE
        webView.loadUrl(url)
    }

    private fun openExternal(uri: Uri): Boolean {
        if (uri.scheme != "https" && uri.scheme != "http") return true
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        } catch (error: Exception) {
            Toast.makeText(this, "没有可以打开这个链接的应用", Toast.LENGTH_SHORT).show()
            true
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun startWatchdog() {
        Log.i(TAG, "watchdog armed")
        mainHandler.removeCallbacks(loadWatchdog)
        mainHandler.postDelayed(loadWatchdog, LOAD_TIMEOUT_MS)
    }

    private fun reload() {
        errorPanel.visibility = View.GONE
        pageLoaded = false
        pageBooted = false
        mainHandler.removeCallbacks(bootWatchdog)
        webView.requestFocus()
        startWatchdog()
        val url = currentUrl.ifBlank { startUrl() }
        Log.i(TAG, "reload $url")
        load(url)
    }

    /**
     * 原生搜索输入框。
     *
     * WebView 里对 input 调 focus() 弹系统输入法的时序在部分电视盒子上不可靠，
     * 这里改用系统 Dialog + EditText，输入法和遥控器选字都交给系统；
     * 结果通过回调交回 ShellBridge，再注入 window.__tvhubInputResult，null 表示取消。
     */
    fun showSearchInput(initial: String, onResult: (String?) -> Unit) {
        val input = EditText(this).apply {
            hint = "片名、剧名或演员"
            setText(initial)
            setSelection(text.length)
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT
            imeOptions = EditorInfo.IME_ACTION_SEARCH
            textSize = 22f
            setPadding(dp(20), dp(10), dp(20), dp(10))
        }
        val box = FrameLayout(this).apply {
            setPadding(dp(20), dp(4), dp(20), 0)
            addView(
                input,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                )
            )
        }

        var settled = false
        val finish: (String?) -> Unit = { value ->
            if (!settled) {
                settled = true
                onResult(value)
            }
        }

        val dialog = AlertDialog.Builder(this)
            .setTitle("搜索影视")
            .setView(box)
            .setPositiveButton("搜索", null)
            .setNegativeButton("取消", null)
            .setOnCancelListener { finish(null) }
            .create()

        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                finish(input.text.toString())
                dialog.dismiss()
            }
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.setOnClickListener {
                finish(null)
                dialog.dismiss()
            }
            // 输入法右下角的「搜索」直接提交，不用再按方向键找按钮
            input.setOnEditorActionListener { _, actionId, event ->
                val submitted = actionId == EditorInfo.IME_ACTION_SEARCH ||
                    (event != null && event.keyCode == android.view.KeyEvent.KEYCODE_ENTER)
                if (!submitted) return@setOnEditorActionListener false
                finish(input.text.toString())
                dialog.dismiss()
                true
            }
            dialog.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)
            input.requestFocus()
        }

        dialog.show()
        input.requestFocus()
    }

    /**
     * 详情页窗口里的「投屏到电视」：设备列表面板画在网页的播放窗口内部（横屏舞台里跟着一起转），
     * 壳这边按网页的指令干活：搜索设备 / 投给选中的设备 / 断开投屏。
     */
    private fun webCast(): WebCast = webCast ?: WebCast(this).also { webCast = it }

    fun webCastSearch() {
        webCast().search()
    }

    fun webCastPlay(json: JSONObject) {
        webCast().play(json)
    }

    fun webCastStop() {
        webCast()?.stop()
    }

    /**
     * 手机/平板壳的「横屏播放」：网页自己把播放窗口转 90° 铺满整屏（同一个 <video> 接着播，不重新加载）。
     * 壳这边只锁竖屏方向，免得系统跟着传感器先把 Activity 转过去、把网页转好的画面再拧一次；
     * 同时收起系统栏让画面真正铺满，并保持屏幕常亮（网页播放器没有原生播放页的常亮标记）。
     */
    @Suppress("DEPRECATION")
    fun setLandscapeStage(on: Boolean) {
        if (isTelevision) return
        landscapeStage = on
        requestedOrientation = if (on) {
            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        } else {
            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
        window.decorView.systemUiVisibility = if (on) {
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
        } else {
            View.SYSTEM_UI_FLAG_VISIBLE
        }
        webView.keepScreenOn = on
    }

    /** 只检查本仓库的 Release，避免误装上游电视版更新。 */
    private fun checkUpdate() {
        UpdateChecker.check(BuildConfig.RELEASE_REPOSITORY, BuildConfig.VERSION_NAME) { info ->
            if (isFinishing || isDestroyed) return@check
            if (info == null || !info.updateAvailable || info.apkUrl.isBlank()) return@check
            showUpdateDialog(info)
        }
    }

    private fun showUpdateDialog(info: UpdateChecker.Info) {
        val notes = info.notes.trim().lineSequence().filter { it.isNotBlank() }.take(6).joinToString("\n")
        AlertDialog.Builder(this)
            .setTitle("发现新版本 ${info.version}")
            .setMessage(notes.ifBlank { "建议更新到最新版本，修复已知问题。" })
            .setPositiveButton("下载更新") { _, _ -> startUpdateDownload(info) }
            .setNegativeButton("以后再说", null)
            .show()
    }

    /** 用系统下载器落到应用私有目录，完成后调安装器，不需要存储权限。 */
    private fun startUpdateDownload(info: UpdateChecker.Info) {
        val request = DownloadManager.Request(Uri.parse(info.apkUrl))
            .setTitle("TvHub ${info.version}")
            .setDescription("正在下载更新")
            .setMimeType("application/vnd.android.package-archive")
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, "tvhub-${info.version}.apk")
        try {
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            downloadId = manager.enqueue(request)
            Toast.makeText(this, "开始下载更新，完成后会提示安装", Toast.LENGTH_SHORT).show()
        } catch (error: Exception) {
            Toast.makeText(this, "下载启动失败，可以稍后重试", Toast.LENGTH_LONG).show()
        }
    }

    private companion object {
        val BG: Int = Color.parseColor("#0b0f16")
        const val TAG = "TvHubWeb"
        // 网页文件选择器的回调请求码（播放器是 7001）
        const val REQ_FILE_CHOOSER = 7002
        const val LOCAL_HOST = "appassets.androidplatform.net"
        const val LOAD_TIMEOUT_MS = 15000L
        // 随包的页面从本地加载，首屏在页面加载完成的一瞬间就画好了；等这么久还没有「已启动」就是脚本没跑起来
        const val BOOT_TIMEOUT_MS = 8000L
        // 页面脚本用了可选链和空值合并，Chromium 80 才支持；更老的内核会在解析阶段直接失败
        const val MIN_CHROMIUM = 80
        const val LOAD_ERROR_TITLE = "网络连接失败，请检查网络后重试"
        const val LOAD_ERROR_HINT = "页面已内置到安装包。可尝试重新加载；如果仍无法打开，请更新系统 WebView 或重新安装"
        const val BACK_SCRIPT =
            "(function(){try{return !!(window.__tvhubBack&&window.__tvhubBack())}catch(e){return false}})()"
    }
}

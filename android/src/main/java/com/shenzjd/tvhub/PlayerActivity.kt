@file:OptIn(androidx.media3.common.util.UnstableApi::class)

package com.shenzjd.tvhub

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.text.TextUtils
import android.util.Log
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/**
 * 原生播放页：整屏视频，手机/平板用触屏控制栏，电视保留遥控器操作。
 *
 * - 手机/平板：默认竖屏播放不自动横屏，可点「横屏 / 竖屏」手动切换；点画面唤出/收起控制栏，
 *   双击播放/暂停，长按 2 倍速，进度条可拖动，右上角常驻时钟/网速/进度时间，返回先关面板/控制栏再退出
 * - 电视：方向键移动焦点，OK 确认，左右快进/快退，菜单键显示信息
 * - 控制栏：进度、播放/暂停、快退/快进、上下集、选集、线路、画面比例、倍速、投屏、收藏
 * - 投屏：搜索同一 Wi-Fi 下的 DLNA 电视/盒子，把当前视频推过去播放，支持断开回到本机
 *
 * 线路与选集数据随起播一起下发，换集/换线都在本页完成，不需要回到网页详情页。
 */
@OptIn(UnstableApi::class)
class PlayerActivity : Activity() {

    private data class Episode(val name: String, val url: String)

    /** note 是网页试播出来的结论（耗时/清晰度/失败原因），线路面板里跟在线路名后面。 */
    private data class Line(val name: String, val sourceName: String, val note: String, val episodes: List<Episode>)

    private enum class Panel { NONE, EPISODES, LINES, ASPECT, CAST }

    private var playerView: PlayerView? = null
    private var root: FrameLayout? = null
    private var exo: ExoPlayer? = null

    private var osd: View? = null
    private var titleView: TextView? = null
    private var subtitleView: TextView? = null
    private var seekBar: SeekBar? = null
    private var timeView: TextView? = null
    private var playButton: TextView? = null
    private var speedButton: TextView? = null
    private var orientationButton: TextView? = null
    private var landscapeMode = false
    private var panelHost: FrameLayout? = null
    private var infoView: TextView? = null
    private var favoriteButton: TextView? = null

    // 右上角常驻 HUD：时钟 + 实时网速 + 播放进度时间
    private var hudView: LinearLayout? = null
    private var hudClockView: TextView? = null
    private var hudNetView: TextView? = null
    private var hudTimeView: TextView? = null
    private val clockFormat = SimpleDateFormat("HH:mm", Locale.getDefault())
    private var lastClockText = ""
    private val trafficBytes = AtomicLong(0)
    private var trafficLastBytes = 0L
    private var trafficLastSampleAt = 0L
    private var netSpeedBps = 0.0

    // 长按 2 倍速 / 双击播放暂停时短暂显示的提示标签
    private var speedTagView: TextView? = null
    private var speedTagHideRunnable: Runnable? = null
    private var holdSpeedActive = false
    private var holdRestoreSpeed = 1f
    private var touchTracking = false
    private var touchMoved = false
    private var touchDownX = 0f
    private var touchDownY = 0f
    private var longPressFired = false
    private var lastTapUpAt = 0L
    private var lastTapX = 0f
    private var lastTapY = 0f
    private var pendingTapRunnable: Runnable? = null
    private val touchSlop by lazy { ViewConfiguration.get(this).scaledTouchSlop.toFloat() }

    // 投屏（DLNA）
    private val castExecutor = Executors.newCachedThreadPool()
    private var castDevices: List<DlnaDevice> = emptyList()
    private var castDiscovering = false
    private var castDiscoverToken = 0
    private var castingDevice: DlnaDevice? = null
    private var castPaused = false
    private var castBusy = false
    private var castPollInFlight = false
    private var lastCastPollAt = 0L
    private var castPositionMs = 0L
    private var castDurationMs = C.TIME_UNSET

    private var lines: List<Line> = emptyList()
    private var lineIndex = 0
    private var episodeIndex = 0
    private var mediaTitle = ""
    private var mediaUrl = ""
    private var mediaSession = ""
    private var userAgent = ""
    private var playbackSpeed = 1f
    private var resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
    // 收藏记录存在网页的 localStorage 里，壳只保存这次播放期间按钮该显示什么
    private var favorite = false

    private var osdVisible = false
    private var panel = Panel.NONE
    private var seeking = false
    private var announcedReady = false
    private var closed = false
    private var pausedInBackground = false
    // 起播数据在进程里的编号（见 PlayPayloads），播放页销毁时按它清掉
    private var payloadToken = ""
    private val isTelevision: Boolean by lazy { DeviceMode.isTelevision(this) }

    private val ticker = Handler(Looper.getMainLooper())

    private var longPressSeek = false
    private var seekKeyActive = false
    private var longSeekDirection = 0
    private val longSeek = Runnable {
        if (!seekKeyActive || longSeekDirection == 0) return@Runnable
        longPressSeek = true
        seekBy(if (longSeekDirection < 0) -LONG_SEEK_MS else LONG_SEEK_MS)
        longSeekDirection = 0
    }
    private val holdSpeedRunnable = Runnable {
        if (!touchTracking || touchMoved || longPressFired) return@Runnable
        val player = exo ?: return@Runnable
        if (!player.isPlaying) return@Runnable
        // 长按生效：取消还没落地的单击，临时切到 2 倍速，松手恢复用户原来的倍速
        pendingTapRunnable?.let { ticker.removeCallbacks(it) }
        pendingTapRunnable = null
        lastTapUpAt = 0L
        longPressFired = true
        holdSpeedActive = true
        holdRestoreSpeed = playbackSpeed
        player.setPlaybackSpeed(HOLD_SPEED)
        showSpeedTag("${formatSpeed(HOLD_SPEED)} 倍速中", autoHide = false)
        playerView?.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    }
    private val hideOsdTask = Runnable { hideOsd() }

    private val tick = object : Runnable {
        override fun run() {
            if (closed) return
            emit("time")
            updateOsdProgress()
            updateHud()
            maybePollCast()
            if (infoView?.isShown == true) updateInfo()
            ticker.postDelayed(this, APPEAR_TICK_MS)
        }
    }

    private val listener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            when (playbackState) {
                Player.STATE_READY -> {
                    updateOsdProgress()
                    updateHud()
                    if (!announcedReady) {
                        announcedReady = true
                        emit("ready")
                        startTicker()
                        // 起播先把控制栏亮几秒，让用户知道片名、线路和进度的落点。
                        // 电视上顺手把焦点放到「播放」，遥控器可以直接操作。
                        if (!osdVisible && panel == Panel.NONE) showOsd(isTelevision)
                    }
                }
                Player.STATE_ENDED -> handleEnded()
                Player.STATE_BUFFERING -> updateHud()
                else -> Unit
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (castingDevice == null) playButton?.text = if (isPlaying) "暂停" else "播放"
            updateOsdProgress()
            updateHud()
        }

        override fun onPlayerError(error: PlaybackException) {
            val detail = error.cause?.message ?: error.message ?: ""
            emit("error", "${error.errorCodeName} ${detail}".trim())
            close(false)
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        payloadToken = intent?.getStringExtra(EXTRA_PAYLOAD).orEmpty()
        val payload = PlayPayloads.peek(payloadToken)
        // 手机/平板默认竖屏，不跟随手机方向自动横屏，横屏由用户点「横屏 / 竖屏」手动切；
        // 从详情页窗口点「横屏播放」进来时 payload 带 landscape=true，直接横屏起播
        applyOrientation(isTelevision || payload?.optBoolean("landscape", false) == true)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        enterImmersiveMode()

        val view = PlayerView(this)
        view.useController = false
        view.setShowBuffering(PlayerView.SHOW_BUFFERING_ALWAYS)
        view.setKeepContentOnPlayerReset(true)
        view.resizeMode = resizeMode
        view.setBackgroundColor(Color.BLACK)
        view.setShutterBackgroundColor(Color.BLACK)
        if (!isTelevision) {
            view.isClickable = true
            view.setOnTouchListener { _, event -> handlePlayerTouch(event) }
        }
        playerView = view

        val container = FrameLayout(this)
        container.setBackgroundColor(Color.BLACK)
        container.addView(
            view,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        container.addView(buildOsd())
        container.addView(buildHud())
        container.addView(buildSpeedTag())
        container.addView(buildInfo())
        root = container
        setContentView(container)

        if (payload == null) {
            // 进程被系统回收后又恢复：线路表已经不在了，没有可播的东西
            Log.i(TAG, "起播数据不在了，关闭播放页")
            finish()
            return
        }
        open(payload)
    }

    /** 换片复用同一个播放页，避免黑屏闪一下。 */
    fun open(payload: JSONObject) {
        cancelGestureState()
        stopCastingSilently()
        resetTraffic()
        speedTagView?.visibility = View.GONE
        lines = parseLines(payload.optJSONArray("lines"))
        val url = payload.optString("url")
        if (lines.isEmpty() && url.isNotBlank()) {
            lines = listOf(
                Line(
                    payload.optString("lineName").ifBlank { "线路" },
                    "",
                    "",
                    listOf(Episode(payload.optString("episodeName").ifBlank { "正片" }, url))
                )
            )
        }
        if (lines.isEmpty()) return

        mediaTitle = payload.optString("name").ifBlank { payload.optString("title") }
        mediaSession = payload.optString("session")
        userAgent = payload.optString("userAgent").ifBlank { Util.getUserAgent(this, "TvHub") }
        favorite = payload.optBoolean("favorite", false)
        favoriteButton?.text = favoriteLabel()
        // 横屏里线路出错、网页换线后复用同一个播放页重开：按 payload 的目标方向摆正
        if (!isTelevision && payload.has("landscape")) applyOrientation(payload.optBoolean("landscape"))
        lineIndex = payload.optInt("lineIndex", 0).coerceIn(0, lines.lastIndex)
        episodeIndex = payload.optInt("episodeIndex", 0).coerceIn(0, lines[lineIndex].episodes.lastIndex)

        // 起播地址以 payload 为准：网页已经算好续播点，这里只负责打开对应集合
        val named = findEpisode(url)
        if (named != null) {
            lineIndex = named.first
            episodeIndex = named.second
        }

        closed = false
        longPressSeek = false
        seekKeyActive = false
        closePanel()
        hideOsd(true)
        infoView?.visibility = View.GONE
        ensurePlayer()
        startEpisode(lineIndex, episodeIndex, (payload.optDouble("startTime", 0.0) * 1000.0).toLong(), false)
    }

    private fun parseLines(array: JSONArray?): List<Line> {
        if (array == null) return emptyList()
        val list = ArrayList<Line>()
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            val episodes = ArrayList<Episode>()
            val items = row.optJSONArray("episodes")
            if (items != null) {
                for (position in 0 until items.length()) {
                    val item = items.optJSONObject(position) ?: continue
                    val url = item.optString("url")
                    if (Uri.parse(url).scheme !in listOf("https", "http")) continue
                    episodes.add(Episode(item.optString("name").ifBlank { "第${position + 1}集" }, url))
                }
            }
            if (episodes.isEmpty()) continue
            list.add(
                Line(
                    row.optString("name").ifBlank { "线路${list.size + 1}" },
                    row.optString("sourceName"),
                    row.optString("note"),
                    episodes
                )
            )
        }
        return list
    }

    private fun findEpisode(url: String): Pair<Int, Int>? {
        if (url.isBlank()) return null
        lines.forEachIndexed { line, item ->
            val episode = item.episodes.indexOfFirst { it.url == url }
            if (episode >= 0) return line to episode
        }
        return null
    }

    private fun ensurePlayer() {
        if (exo != null) return

        // 每条线路的域名不同，Referer 按实际请求地址现算，换线也能带上正确来源
        val baseFactory = DefaultHttpDataSource.Factory()
            .setUserAgent(userAgent)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(20_000)
            .setAllowCrossProtocolRedirects(true)
        val trackedFactory = object : DataSource.Factory {
            override fun createDataSource(): DataSource = TrafficDataSource(baseFactory.createDataSource(), trafficBytes)
        }
        val dataSource = ResolvingDataSource.Factory(
            trackedFactory,
            object : ResolvingDataSource.Resolver {
                override fun resolveDataSpec(dataSpec: DataSpec): DataSpec {
                    val referer = originOf(dataSpec.uri.toString())
                    return if (referer.isEmpty()) dataSpec else dataSpec.withAdditionalHeaders(mapOf("Referer" to referer))
                }
            }
        )

        // 电视盒子换缓冲时容易顿一下：起播缓冲 2.5s，回缓冲 5s，最多吃 60s
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(15_000, 60_000, 2_500, 5_000)
            .build()

        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dataSource))
            .setLoadControl(loadControl)
            .setSeekBackIncrementMs(SEEK_MS)
            .setSeekForwardIncrementMs(SEEK_MS)
            .build()
        player.setWakeMode(C.WAKE_MODE_NETWORK)
        player.setHandleAudioBecomingNoisy(true)
        player.setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                .build(),
            true
        )
        player.addListener(listener)
        player.setPlaybackSpeed(playbackSpeed)
        exo = player
        playerView?.player = player
        playerView?.requestFocus()
    }

    private fun startEpisode(line: Int, episode: Int, startMs: Long, announce: Boolean) {
        val target = lines.getOrNull(line) ?: return
        val item = target.episodes.getOrNull(episode) ?: return
        val player = exo ?: return

        if (holdSpeedActive) endHoldSpeed(false)
        lineIndex = line
        episodeIndex = episode
        mediaUrl = item.url
        announcedReady = false
        resetTraffic()
        updateOsdHeader()
        updateOsdProgress()
        if (announce) emit("switch")

        // 投屏中换集/换线：直接把新地址推给电视，本机保持暂停
        val device = castingDevice
        if (device != null) {
            castPaused = false
            castBusy = true
            castPositionMs = startMs.coerceAtLeast(0L)
            castDurationMs = C.TIME_UNSET
            showSpeedTag("正在切换投屏内容…", autoHide = false)
            val title = displayTitle()
            castExecutor.execute {
                try {
                    DlnaCaster.playMedia(device, item.url, title, startMs)
                    ticker.post {
                        if (closed || isFinishing || castingDevice?.controlUrl != device.controlUrl) return@post
                        castBusy = false
                        castPollInFlight = false
                        lastCastPollAt = SystemClock.uptimeMillis()
                        flashTag("正在投屏到 ${device.name}")
                        if (panel == Panel.CAST) openPanel(Panel.CAST)
                    }
                } catch (error: Exception) {
                    ticker.post {
                        if (closed || isFinishing || castingDevice?.controlUrl != device.controlUrl) return@post
                        castBusy = false
                        disconnectCastInternal("投屏切换失败，已回到本机播放", true)
                    }
                }
            }
            return
        }

        val mediaItem = MediaItem.Builder()
            .setUri(item.url)
            .setMediaMetadata(MediaMetadata.Builder().setTitle(displayTitle()).build())
            .build()
        player.setMediaItem(mediaItem, startMs.coerceAtLeast(0L))
        player.prepare()
        player.setPlaybackSpeed(playbackSpeed)
        player.playWhenReady = true
    }

    private fun togglePlayback() {
        val device = castingDevice
        if (device != null) {
            toggleCastPlayback(device)
            return
        }
        val player = exo ?: return
        if (player.isPlaying) {
            player.pause()
        } else {
            if (player.playbackState == Player.STATE_ENDED) {
                player.seekTo(0)
            }
            player.play()
        }
        updateHud()
    }

    private fun toggleCastPlayback(device: DlnaDevice) {
        if (castBusy) return
        val pause = !castPaused
        castPaused = pause
        playButton?.text = if (pause) "播放" else "暂停"
        flashTag(if (pause) "投屏已暂停" else "投屏继续播放")
        castExecutor.execute {
            try {
                if (pause) DlnaCaster.pause(device) else DlnaCaster.resume(device)
            } catch (error: Exception) {
                ticker.post {
                    if (closed || isFinishing || castingDevice?.controlUrl != device.controlUrl) return@post
                    castPaused = !pause
                    playButton?.text = if (castPaused) "播放" else "暂停"
                    Toast.makeText(this@PlayerActivity, "投屏控制失败：${castError(error)}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun seekBy(deltaMs: Long) {
        val duration = mediaDurationMs()
        val target = (currentPositionMs() + deltaMs).coerceAtLeast(0L)
        seekTo(if (duration == C.TIME_UNSET || duration <= 0) target else target.coerceAtMost(duration))
    }

    private fun seekTo(targetMs: Long) {
        val device = castingDevice
        if (device != null) {
            castPositionMs = targetMs.coerceAtLeast(0L)
            updateHud()
            if (seeking) return
            castExecutor.execute {
                try {
                    DlnaCaster.seek(device, castPositionMs)
                } catch (_: Exception) {
                }
            }
            return
        }
        val player = exo ?: return
        player.seekTo(targetMs)
        updateOsdProgress()
        updateHud()
    }

    private fun currentPositionMs(): Long = if (castingDevice != null) castPositionMs else (exo?.currentPosition ?: 0L)

    private fun mediaDurationMs(): Long {
        if (castingDevice != null) {
            if (castDurationMs != C.TIME_UNSET && castDurationMs > 0) return castDurationMs
            return C.TIME_UNSET
        }
        return exo?.duration ?: C.TIME_UNSET
    }

    private fun handleEnded() {
        emit("ended")
        val line = lines.getOrNull(lineIndex)
        if (line != null && episodeIndex + 1 < line.episodes.size) {
            startEpisode(lineIndex, episodeIndex + 1, 0, true)
            return
        }
        // 最后一集：停在结尾，把控制栏亮出来，用户可以直接选集重播或返回
        updateOsdProgress()
        showOsd(isTelevision)
    }

    private fun nextEpisode() {
        val line = lines.getOrNull(lineIndex) ?: return
        if (episodeIndex + 1 >= line.episodes.size) return
        startEpisode(lineIndex, episodeIndex + 1, 0, true)
    }

    private fun prevEpisode() {
        if (episodeIndex <= 0) return
        startEpisode(lineIndex, episodeIndex - 1, 0, true)
    }

    private fun switchLine(target: Int) {
        val next = lines.getOrNull(target) ?: return
        if (next.episodes.isEmpty()) return
        val currentName = currentEpisode()?.name.orEmpty()
        val mapped = mapEpisode(next, currentName)
        val position = exo?.currentPosition ?: 0L
        startEpisode(target, mapped, position, true)
    }

    // 换线时按集数对齐：新线路里有同一集就放到同一集，没有就按原位置兜底
    private fun mapEpisode(line: Line, currentName: String): Int {
        val number = episodeNumber(currentName)
        if (number != null) {
            val index = line.episodes.indexOfFirst { episodeNumber(it.name) == number }
            if (index >= 0) return index
        }
        return episodeIndex.coerceIn(0, line.episodes.lastIndex)
    }

    private fun currentEpisode(): Episode? = lines.getOrNull(lineIndex)?.episodes?.getOrNull(episodeIndex)

    private fun currentLine(): Line? = lines.getOrNull(lineIndex)

    private fun displayTitle(): String {
        val episode = currentEpisode()?.name.orEmpty()
        return if (mediaTitle.isBlank()) episode else listOf(mediaTitle, episode).filter { it.isNotBlank() }.joinToString(" · ")
    }

    /* ---------------- 横竖屏切换 ---------------- */

    private fun orientationButtonLabel(): String = if (landscapeMode) "竖屏" else "横屏"

    /** 摆正播放页方向：手机横屏用 SENSOR_LANDSCAPE（左右都能转），电视恒为横屏。 */
    private fun applyOrientation(landscape: Boolean) {
        landscapeMode = landscape
        requestedOrientation = when {
            isTelevision -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
            landscapeMode -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        orientationButton?.text = orientationButtonLabel()
    }

    private fun toggleOrientation() {
        if (isTelevision) return
        applyOrientation(!landscapeMode)
        flashTag(if (landscapeMode) "已切换横屏播放" else "已切换竖屏播放")
        armHideOsd()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        landscapeMode = newConfig.orientation == Configuration.ORIENTATION_LANDSCAPE
        orientationButton?.text = orientationButtonLabel()
        enterImmersiveMode()
        updateHud()
        updateOsdProgress()
    }

    /* ---------------- 控制栏 ---------------- */

    @SuppressLint("ClickableViewAccessibility")
    private fun buildOsd(): View {
        val layer = FrameLayout(this)
        layer.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        layer.visibility = View.GONE
        if (!isTelevision) layer.setOnTouchListener { _, event -> handlePlayerTouch(event) }
        osd = layer

        // 顶部标题
        val top = LinearLayout(this)
        top.orientation = LinearLayout.VERTICAL
        top.setPadding(dp(if (isTelevision) 56 else 20), dp(if (isTelevision) 32 else 12), dp(20), dp(16))
        top.background = GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            intArrayOf(Color.argb(200, 0, 0, 0), Color.TRANSPARENT)
        )

        val heading = LinearLayout(this)
        heading.orientation = LinearLayout.HORIZONTAL
        heading.gravity = Gravity.CENTER_VERTICAL
        if (!isTelevision) heading.addView(actionButton("‹ 返回") { close(true) })

        val title = TextView(this)
        title.setTextColor(Color.WHITE)
        title.textSize = if (isTelevision) 22f else 18f
        title.maxLines = 1
        title.ellipsize = TextUtils.TruncateAt.END
        // 右上角留给常驻 HUD（时钟 / 网速 / 进度），长片名提前截断不互相压字
        val titleParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        titleParams.marginEnd = dp(if (isTelevision) 184 else 150)
        heading.addView(title, titleParams)
        top.addView(heading)
        titleView = title

        val subtitle = TextView(this)
        subtitle.setTextColor(Color.parseColor("#b8c2d4"))
        subtitle.textSize = 13f
        subtitle.setPadding(0, dp(6), 0, 0)
        top.addView(subtitle)
        subtitleView = subtitle

        layer.addView(
            top,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            )
        )

        // 底部控制栏
        val bottom = LinearLayout(this)
        bottom.orientation = LinearLayout.VERTICAL
        val side = dp(if (isTelevision) 56 else 20)
        bottom.setPadding(side, dp(20), side, dp(if (isTelevision) 30 else 12))
        bottom.background = GradientDrawable(
            GradientDrawable.Orientation.BOTTOM_TOP,
            intArrayOf(Color.argb(215, 0, 0, 0), Color.TRANSPARENT)
        )

        val progressRow = LinearLayout(this)
        progressRow.orientation = LinearLayout.HORIZONTAL
        progressRow.gravity = Gravity.CENTER_VERTICAL

        val time = TextView(this)
        time.setTextColor(Color.parseColor("#e6edf7"))
        time.textSize = 12f
        time.text = "--:-- / --:--"
        time.minWidth = dp(110)
        progressRow.addView(time)
        timeView = time

        val bar = SeekBar(this)
        bar.isFocusable = true
        bar.max = 1000
        bar.keyProgressIncrement = 4
        bar.progressTintList = ColorStateList.valueOf(ACCENT)
        bar.thumbTintList = ColorStateList.valueOf(ACCENT)
        bar.progressBackgroundTintList = ColorStateList.valueOf(Color.argb(70, 255, 255, 255))
        bar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar, progress: Int, fromUser: Boolean) {
                if (!fromUser) return
                val duration = mediaDurationMs()
                if (duration == C.TIME_UNSET || duration <= 0) return
                seekTo(duration * progress / 1000L)
            }

            override fun onStartTrackingTouch(seekBar: SeekBar) {
                seeking = true
                ticker.removeCallbacks(hideOsdTask)
            }

            override fun onStopTrackingTouch(seekBar: SeekBar) {
                seeking = false
                if (castingDevice != null) seekTo(castPositionMs)
                armHideOsd()
            }
        })
        bar.setOnFocusChangeListener { view, focused ->
            seeking = false
            view.animate().scaleX(if (focused) 1.02f else 1f).scaleY(if (focused) 1.02f else 1f)
                .setDuration(120).start()
        }
        progressRow.addView(
            bar,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(18)
                marginEnd = dp(18)
            }
        )
        seekBar = bar

        bottom.addView(progressRow)

        val actions = LinearLayout(this)
        actions.orientation = LinearLayout.HORIZONTAL
        actions.gravity = Gravity.CENTER_VERTICAL
        actions.setPadding(0, dp(14), 0, 0)

        val play = actionButton("播放") { togglePlayback() }
        playButton = play
        actions.addView(play)

        if (!isTelevision) {
            actions.addView(actionButton("快退 10 秒") { seekBy(-SEEK_MS); armHideOsd() })
            actions.addView(actionButton("快进 10 秒") { seekBy(SEEK_MS); armHideOsd() })
            val orientation = actionButton(orientationButtonLabel()) { toggleOrientation() }
            orientationButton = orientation
            actions.addView(orientation)
        }

        actions.addView(actionButton("上一集") { prevEpisode() })
        actions.addView(actionButton("下一集") { nextEpisode() })
        actions.addView(actionButton("选集") { openPanel(Panel.EPISODES) })
        actions.addView(actionButton("线路") { openPanel(Panel.LINES) })
        actions.addView(actionButton("画面") { openPanel(Panel.ASPECT) })

        val speed = actionButton("倍速 1.0x") {
            cycleSpeed()
        }
        speedButton = speed
        actions.addView(speed)

        actions.addView(actionButton("投屏") { openCastPanel() })

        actions.addView(actionButton("信息") { toggleInfo() })

        // 收藏记录存在网页那边（片匣要读）：这里只翻转按钮状态，再把新状态回传
        val favoriteView = actionButton(favoriteLabel()) { toggleFavorite() }
        favoriteButton = favoriteView
        actions.addView(favoriteView)

        val scroller = HorizontalScrollView(this)
        scroller.isHorizontalScrollBarEnabled = false
        scroller.addView(
            actions,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        )
        bottom.addView(scroller)

        layer.addView(
            bottom,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM
            )
        )

        // 选集/线路/画面比例面板
        val host = FrameLayout(this)
        host.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        host.setBackgroundColor(Color.argb(150, 0, 0, 0))
        host.visibility = View.GONE
        host.isClickable = true
        if (!isTelevision) host.setOnClickListener { closePanel() }
        layer.addView(host)
        panelHost = host

        return layer
    }

    private fun buildInfo(): View {
        val info = TextView(this)
        info.setTextColor(Color.WHITE)
        info.textSize = 14f
        info.gravity = Gravity.TOP or Gravity.START
        info.setPadding(dp(48), dp(40), dp(48), dp(20))
        info.setBackgroundColor(Color.argb(180, 0, 0, 0))
        info.isFocusable = false
        info.isClickable = false
        info.visibility = View.GONE
        info.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.START
        )
        infoView = info
        return info
    }

    /** 右上角常驻 HUD：第一行「时钟 + 实时网速」，第二行「当前进度 / 总时长」。 */
    private fun buildHud(): View {
        val box = LinearLayout(this)
        box.orientation = LinearLayout.VERTICAL
        box.setPadding(dp(8), dp(5), dp(8), dp(5))
        // 时钟 / 网速 / 进度背景透明度为 0：只留文字和描边阴影，不压暗画面
        box.background = GradientDrawable().apply {
            cornerRadius = dp(7).toFloat()
            setColor(Color.argb(0, 8, 9, 12))
        }
        box.isClickable = false
        box.isFocusable = false
        box.visibility = View.GONE

        val row = LinearLayout(this)
        row.orientation = LinearLayout.HORIZONTAL
        row.gravity = Gravity.CENTER_VERTICAL

        val clock = hudText(Color.parseColor("#e6edf7"))
        clock.text = "--:--"
        row.addView(clock)

        val net = hudText(ACCENT)
        net.text = "0 KB/s"
        net.setPadding(dp(8), 0, 0, 0)
        row.addView(net)

        val time = hudText(Color.parseColor("#dce3ef"))
        time.text = "00:00 / --:--"
        time.setPadding(0, dp(1), 0, 0)

        box.addView(row)
        box.addView(time)

        val params = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.END
        )
        params.topMargin = dp(if (isTelevision) 26 else 12)
        params.marginEnd = dp(if (isTelevision) 42 else 14)
        box.layoutParams = params
        hudView = box
        hudClockView = clock
        hudNetView = net
        hudTimeView = time
        return box
    }

    private fun hudText(color: Int): TextView {
        val view = TextView(this)
        view.setTextColor(color)
        view.textSize = 11f
        view.typeface = Typeface.MONOSPACE
        view.includeFontPadding = false
        view.maxLines = 1
        return view
    }

    /** 长按 2 倍速 / 双击暂停时在画面上方出现的小标签。 */
    private fun buildSpeedTag(): View {
        val tag = TextView(this)
        tag.textSize = 12f
        tag.setTextColor(Color.parseColor("#1b1305"))
        tag.gravity = Gravity.CENTER
        tag.setPadding(dp(12), dp(5), dp(12), dp(5))
        tag.background = GradientDrawable().apply {
            cornerRadius = dp(999).toFloat()
            setColor(Color.parseColor("#ebf5c451"))
        }
        tag.visibility = View.GONE
        tag.isClickable = false
        tag.isFocusable = false
        val params = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.CENTER_HORIZONTAL
        )
        params.topMargin = dp(56)
        tag.layoutParams = params
        speedTagView = tag
        return tag
    }

    /* ---------------- 触摸手势：单击显隐控制栏 / 双击播放暂停 / 长按 2 倍速 ---------------- */

    private fun handlePlayerTouch(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                touchDownX = event.rawX
                touchDownY = event.rawY
                touchMoved = false
                longPressFired = false
                touchTracking = true
                ticker.removeCallbacks(holdSpeedRunnable)
                ticker.postDelayed(holdSpeedRunnable, HOLD_SPEED_DELAY_MS)
            }
            MotionEvent.ACTION_MOVE -> {
                if (touchTracking && !holdSpeedActive && !longPressFired) {
                    val dx = event.rawX - touchDownX
                    val dy = event.rawY - touchDownY
                    val limit = touchSlop * 1.4f
                    if (dx * dx + dy * dy > limit * limit) {
                        touchMoved = true
                        ticker.removeCallbacks(holdSpeedRunnable)
                    }
                }
            }
            MotionEvent.ACTION_UP -> {
                touchTracking = false
                ticker.removeCallbacks(holdSpeedRunnable)
                if (holdSpeedActive) {
                    endHoldSpeed(true)
                } else if (!longPressFired && !touchMoved) {
                    registerTap(event.rawX, event.rawY)
                }
                longPressFired = false
                touchMoved = false
            }
            MotionEvent.ACTION_CANCEL -> {
                touchTracking = false
                ticker.removeCallbacks(holdSpeedRunnable)
                if (holdSpeedActive) endHoldSpeed(true)
                longPressFired = false
                touchMoved = false
            }
        }
        return true
    }

    private fun registerTap(x: Float, y: Float) {
        val now = SystemClock.uptimeMillis()
        val slop = touchSlop * 2f
        val isDoubleTap = now - lastTapUpAt in 0..DOUBLE_TAP_MS &&
            Math.abs(x - lastTapX) <= slop && Math.abs(y - lastTapY) <= slop
        if (isDoubleTap) {
            pendingTapRunnable?.let { ticker.removeCallbacks(it) }
            pendingTapRunnable = null
            lastTapUpAt = 0L
            if (panel == Panel.NONE) {
                val casting = castingDevice != null
                togglePlayback()
                val playing = if (casting) !castPaused else exo?.playWhenReady == true
                flashTag(if (playing) "继续播放" else "已暂停")
                armHideOsd()
            }
            return
        }
        lastTapUpAt = now
        lastTapX = x
        lastTapY = y
        pendingTapRunnable?.let { ticker.removeCallbacks(it) }
        val single = Runnable {
            pendingTapRunnable = null
            if (panel == Panel.NONE) toggleTouchControls()
        }
        pendingTapRunnable = single
        ticker.postDelayed(single, DOUBLE_TAP_MS)
    }

    private fun endHoldSpeed(showRestore: Boolean) {
        if (!holdSpeedActive) return
        holdSpeedActive = false
        exo?.setPlaybackSpeed(holdRestoreSpeed)
        if (showRestore) flashTag("恢复 ${formatSpeed(holdRestoreSpeed)}")
    }

    /** 退出/换集/暂停时清掉手势残留，避免 2 倍速卡住或单击延迟触发。 */
    private fun cancelGestureState() {
        touchTracking = false
        touchMoved = false
        longPressFired = false
        ticker.removeCallbacks(holdSpeedRunnable)
        pendingTapRunnable?.let { ticker.removeCallbacks(it) }
        pendingTapRunnable = null
        lastTapUpAt = 0L
        if (holdSpeedActive) {
            holdSpeedActive = false
            exo?.setPlaybackSpeed(holdRestoreSpeed)
        }
    }

    private fun flashTag(text: String) {
        val tag = speedTagView ?: return
        speedTagHideRunnable?.let { ticker.removeCallbacks(it) }
        tag.text = text
        tag.visibility = View.VISIBLE
        val hide = Runnable {
            speedTagHideRunnable = null
            if (!holdSpeedActive) speedTagView?.visibility = View.GONE
        }
        speedTagHideRunnable = hide
        ticker.postDelayed(hide, TAG_FLASH_MS)
    }

    private fun showSpeedTag(text: String, autoHide: Boolean) {
        val tag = speedTagView ?: return
        speedTagHideRunnable?.let { ticker.removeCallbacks(it) }
        speedTagHideRunnable = null
        tag.text = text
        tag.visibility = View.VISIBLE
        if (autoHide) {
            val hide = Runnable {
                speedTagHideRunnable = null
                if (!holdSpeedActive) speedTagView?.visibility = View.GONE
            }
            speedTagHideRunnable = hide
            ticker.postDelayed(hide, TAG_FLASH_MS)
        }
    }

    /* ---------------- 右上角 HUD：时钟 / 网速 / 进度 ---------------- */

    private fun resetTraffic() {
        trafficBytes.set(0)
        trafficLastBytes = 0
        trafficLastSampleAt = 0
        netSpeedBps = 0.0
    }

    private fun updateHud() {
        val box = hudView ?: return
        if (!announcedReady && castingDevice == null) {
            box.visibility = View.GONE
            return
        }
        box.visibility = View.VISIBLE

        val clock = clockFormat.format(Date())
        if (clock != lastClockText) {
            lastClockText = clock
            hudClockView?.text = clock
        }

        val device = castingDevice
        if (device != null) {
            hudNetView?.text = if (castPaused) "已暂停" else "投屏中"
            hudTimeView?.text = progressText(castPositionMs, castDurationMs)
            return
        }

        val player = exo ?: return
        val now = SystemClock.uptimeMillis()
        val bytes = trafficBytes.get()
        if (trafficLastSampleAt == 0L) {
            trafficLastSampleAt = now
            trafficLastBytes = bytes
            netSpeedBps = 0.0
        }
        val elapsed = now - trafficLastSampleAt
        if (elapsed >= 400) {
            val delta = (bytes - trafficLastBytes).coerceAtLeast(0)
            val instant = delta * 1000.0 / elapsed
            netSpeedBps = if (delta == 0L) netSpeedBps * 0.35 else netSpeedBps * 0.45 + instant * 0.55
            if (netSpeedBps < 40.0) netSpeedBps = 0.0
            trafficLastSampleAt = now
            trafficLastBytes = bytes
        }
        hudNetView?.text = if (player.playbackState == Player.STATE_BUFFERING) "缓冲中…" else formatNetSpeed(netSpeedBps)
        hudTimeView?.text = progressText(player.currentPosition.coerceAtLeast(0), player.duration)
    }

    private fun progressText(positionMs: Long, durationMs: Long): String {
        val current = formatClock(positionMs)
        val total = if (durationMs != C.TIME_UNSET && durationMs > 0) formatClock(durationMs) else "直播"
        return "$current / $total"
    }

    private fun formatNetSpeed(bytesPerSecond: Double): String {
        if (bytesPerSecond <= 0.0 || !bytesPerSecond.isFinite()) return "0 KB/s"
        val kb = bytesPerSecond / 1024.0
        return if (kb < 1024.0) {
            if (kb < 9.95) String.format(Locale.US, "%.1f KB/s", kb)
            else String.format(Locale.US, "%.0f KB/s", kb)
        } else {
            String.format(Locale.US, "%.2f MB/s", kb / 1024.0)
        }
    }

    /* ---------------- 投屏（DLNA） ---------------- */

    private fun openCastPanel() {
        openPanel(Panel.CAST)
        if (!castDiscovering && castingDevice == null) startCastDiscovery()
    }

    private fun startCastDiscovery() {
        if (castDiscovering) return
        castDiscovering = true
        val token = ++castDiscoverToken
        if (panel == Panel.CAST) openPanel(Panel.CAST)
        castExecutor.execute {
            val found = try {
                DlnaCaster.discover(this, 2800L)
            } catch (_: Exception) {
                emptyList()
            }
            ticker.post {
                if (closed || isFinishing || token != castDiscoverToken) return@post
                val merged = ArrayList(found)
                castingDevice?.let { active ->
                    if (merged.none { it.controlUrl == active.controlUrl }) merged.add(0, active)
                }
                castDevices = merged
                castDiscovering = false
                if (panel == Panel.CAST) openPanel(Panel.CAST)
            }
        }
    }

    private fun startCast(device: DlnaDevice) {
        if (castBusy) return
        val url = mediaUrl
        if (url.isBlank()) return
        val title = displayTitle()
        val startMs = if (castingDevice != null) castPositionMs else (exo?.currentPosition ?: 0L)
        val previous = castingDevice
        castBusy = true
        showSpeedTag("正在连接 ${device.name}…", autoHide = false)
        castExecutor.execute {
            try {
                if (previous != null && previous.controlUrl != device.controlUrl) {
                    try { DlnaCaster.stop(previous) } catch (_: Exception) {}
                }
                DlnaCaster.playMedia(device, url, title, startMs)
                ticker.post {
                    if (closed || isFinishing) return@post
                    castingDevice = device
                    castPaused = false
                    castBusy = false
                    castPollInFlight = false
                    castPositionMs = startMs
                    val localDuration = exo?.duration ?: C.TIME_UNSET
                    castDurationMs = if (localDuration != C.TIME_UNSET && localDuration > 0) localDuration else C.TIME_UNSET
                    lastCastPollAt = SystemClock.uptimeMillis()
                    exo?.pause()
                    playButton?.text = "暂停"
                    if (panel == Panel.CAST) openPanel(Panel.CAST)
                    toast("正在投屏到 ${device.name}")
                    flashTag("正在投屏到 ${device.name}")
                    updateHud()
                }
            } catch (error: Exception) {
                val message = castError(error)
                ticker.post {
                    if (closed || isFinishing) return@post
                    castBusy = false
                    showSpeedTag("投屏失败：$message", autoHide = true)
                    toast("投屏失败：$message")
                    if (panel == Panel.CAST) openPanel(Panel.CAST)
                }
            }
        }
    }

    private fun disconnectCast() {
        disconnectCastInternal("已断开投屏，回到本机播放", true)
    }

    private fun disconnectCastInternal(message: String, resumeLocal: Boolean) {
        val device = castingDevice ?: return
        val position = castPositionMs
        castingDevice = null
        castPaused = false
        castBusy = false
        castPollInFlight = false
        castDurationMs = C.TIME_UNSET
        castExecutor.execute {
            try { DlnaCaster.stop(device) } catch (_: Exception) {}
        }
        val player = exo
        val item = currentEpisode()
        if (player != null && item != null && resumeLocal) {
            val mediaItem = MediaItem.Builder()
                .setUri(item.url)
                .setMediaMetadata(MediaMetadata.Builder().setTitle(displayTitle()).build())
                .build()
            announcedReady = false
            resetTraffic()
            player.setMediaItem(mediaItem, position.coerceAtLeast(0L))
            player.prepare()
            player.setPlaybackSpeed(playbackSpeed)
            player.playWhenReady = true
        }
        updateOsdHeader()
        updateOsdProgress()
        updateHud()
        showSpeedTag(message, autoHide = true)
        if (panel == Panel.CAST) openPanel(Panel.CAST)
        armHideOsd()
    }

    private fun stopCastingSilently() {
        val device = castingDevice ?: return
        castingDevice = null
        castPaused = false
        castBusy = false
        castPollInFlight = false
        castPositionMs = 0
        castDurationMs = C.TIME_UNSET
        castExecutor.execute {
            try { DlnaCaster.stop(device) } catch (_: Exception) {}
        }
    }

    private fun maybePollCast() {
        val device = castingDevice ?: return
        if (castBusy || castPollInFlight) return
        val now = SystemClock.uptimeMillis()
        if (now - lastCastPollAt < CAST_POLL_INTERVAL_MS) return
        lastCastPollAt = now
        castPollInFlight = true
        castExecutor.execute {
            val status = try { DlnaCaster.status(device) } catch (_: Exception) { null }
            ticker.post {
                castPollInFlight = false
                if (closed || castingDevice?.controlUrl != device.controlUrl) return@post
                if (status != null) {
                    castPositionMs = status.positionMs
                    if (status.durationMs > 0) castDurationMs = status.durationMs
                    if (status.state.isNotBlank()) {
                        castPaused = status.state.contains("PAUSED", true)
                        playButton?.text = if (castPaused) "播放" else "暂停"
                    }
                    updateHud()
                }
            }
        }
    }

    private fun openSystemCastSettings() {
        val intents = listOf(
            Intent("android.settings.CAST_SETTINGS"),
            Intent(Settings.ACTION_WIRELESS_SETTINGS)
        )
        for (intent in intents) {
            try {
                startActivity(intent)
                return
            } catch (_: Exception) {
            }
        }
        toast("当前系统没有投屏设置页")
    }

    private fun castError(error: Exception): String {
        val raw = error.message?.trim().orEmpty()
        return when {
            raw.isEmpty() -> "连接失败"
            raw.length > 60 -> raw.take(60) + "…"
            else -> raw
        }
    }

    private fun toast(message: String) {
        try {
            Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
        } catch (_: Exception) {
        }
    }

    private fun fillCast(body: LinearLayout) {
        val active = castingDevice
        val status = TextView(this)
        status.setTextColor(if (active != null) ACCENT else Color.parseColor("#b8c2d4"))
        status.textSize = 13f
        status.setPadding(0, 0, 0, dp(10))
        status.text = when {
            active != null -> "正在投屏到：${active.name}（本机已暂停）"
            castDiscovering -> "正在搜索同一 Wi-Fi 下的电视 / 盒子…"
            castDevices.isEmpty() -> "没有发现可用设备，确认手机与电视在同一 Wi-Fi 后点「刷新搜索」"
            else -> "发现 ${castDevices.size} 台设备，点选即可投屏"
        }
        body.addView(status)

        if (active != null) {
            val stop = actionButton("断开投屏（回到本机播放）") { disconnectCast() }
            panelButtonLayout(stop)
            body.addView(stop)
        }

        castDevices.forEach { device ->
            val current = active?.controlUrl == device.controlUrl
            val label = buildString {
                if (current) append("● ")
                append(device.name)
                if (device.host.isNotBlank()) append("  ·  ").append(device.host)
            }
            val button = actionButton(label) { startCast(device) }
            panelButtonLayout(button)
            if (current) button.setTextColor(activeTextColors())
            body.addView(button)
        }

        val refresh = actionButton(if (castDiscovering) "正在搜索…" else "刷新搜索") {
            if (!castDiscovering) startCastDiscovery()
        }
        panelButtonLayout(refresh)
        refresh.isEnabled = !castDiscovering
        body.addView(refresh)

        val system = actionButton("打开系统投屏设置（无线显示 / 更多设备）") { openSystemCastSettings() }
        panelButtonLayout(system)
        body.addView(system)

        val note = TextView(this)
        note.setTextColor(Color.parseColor("#8f9bb3"))
        note.textSize = 11f
        note.setPadding(dp(2), dp(8), dp(2), 0)
        note.text = "App 投屏走 DLNA（多数智能电视、盒子支持）。如需镜像整个屏幕或连接 Chromecast，请用系统投屏；投屏期间手机和电视需在同一 Wi-Fi。"
        body.addView(note)

        body.post {
            for (index in 0 until body.childCount) {
                val child = body.getChildAt(index)
                if (child is TextView && child.isFocusable) {
                    child.requestFocus()
                    break
                }
            }
        }
    }

    private fun panelButtonLayout(button: TextView) {
        button.gravity = Gravity.START or Gravity.CENTER_VERTICAL
        val params = button.layoutParams as LinearLayout.LayoutParams
        params.width = if (isTelevision) ViewGroup.LayoutParams.WRAP_CONTENT else ViewGroup.LayoutParams.MATCH_PARENT
        button.minWidth = if (isTelevision) dp(420) else 0
        params.marginEnd = 0
        params.bottomMargin = dp(8)
        button.layoutParams = params
    }

    private fun actionButton(label: String, onClick: () -> Unit): TextView {
        val view = TextView(this)
        view.text = label
        view.textSize = 14f
        view.gravity = Gravity.CENTER
        view.setPadding(dp(16), dp(9), dp(16), dp(9))
        view.isFocusable = true
        view.isClickable = true
        view.minHeight = dp(48)
        view.contentDescription = label
        view.maxLines = 1
        view.ellipsize = TextUtils.TruncateAt.END
        view.setTextColor(buttonTextColors())
        view.background = buttonBackground()
        view.setOnFocusChangeListener { target, focused ->
            val scale = if (focused) 1.07f else 1f
            target.animate().scaleX(scale).scaleY(scale).setDuration(120).start()
        }
        view.setOnClickListener {
            onClick()
            if (panel == Panel.NONE) armHideOsd()
        }
        val params = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        )
        params.marginEnd = dp(10)
        view.layoutParams = params
        return view
    }

    private fun buttonBackground(): StateListDrawable {
        val normal = GradientDrawable().apply {
            cornerRadius = dp(9).toFloat()
            setColor(Color.argb(46, 255, 255, 255))
        }
        val focused = GradientDrawable().apply {
            cornerRadius = dp(9).toFloat()
            setColor(ACCENT)
        }
        return StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_focused), focused)
            addState(intArrayOf(android.R.attr.state_pressed), focused)
            addState(intArrayOf(), normal)
        }
    }

    private fun buttonTextColors(): ColorStateList = ColorStateList(
        arrayOf(
            intArrayOf(android.R.attr.state_focused),
            intArrayOf(android.R.attr.state_pressed),
            intArrayOf()
        ),
        intArrayOf(
            Color.parseColor("#121722"),
            Color.parseColor("#121722"),
            Color.parseColor("#e6edf7")
        )
    )

    // 当前集/当前线路平时用强调色，聚焦/按下黄色按钮上时必须换回深色文字
    private fun activeTextColors(): ColorStateList = ColorStateList(
        arrayOf(
            intArrayOf(android.R.attr.state_focused),
            intArrayOf(android.R.attr.state_pressed),
            intArrayOf()
        ),
        intArrayOf(
            Color.parseColor("#121722"),
            Color.parseColor("#121722"),
            ACCENT
        )
    )

    private fun showOsd(focusPlay: Boolean = false) {
        val layer = osd ?: return
        layer.visibility = View.VISIBLE
        osdVisible = true
        updateOsdHeader()
        updateOsdProgress()
        if (focusPlay && isTelevision) playButton?.requestFocus()
        armHideOsd()
    }

    private fun hideOsd(force: Boolean = false) {
        if (panel != Panel.NONE && !force) return
        if (force) closePanel()
        ticker.removeCallbacks(hideOsdTask)
        osd?.visibility = View.GONE
        osdVisible = false
        playerView?.requestFocus()
    }

    private fun armHideOsd() {
        ticker.removeCallbacks(hideOsdTask)
        if (panel != Panel.NONE || seeking) return
        ticker.postDelayed(hideOsdTask, OSD_TIMEOUT_MS)
    }

    private fun updateOsdHeader() {
        titleView?.text = mediaTitle.ifBlank { displayTitle() }
        val line = currentLine()
        val pieces = ArrayList<String>()
        line?.sourceName?.takeIf { it.isNotBlank() }?.let { pieces.add(it) }
        line?.name?.takeIf { it.isNotBlank() }?.let { pieces.add(it) }
        currentEpisode()?.name?.takeIf { it.isNotBlank() }?.let { pieces.add(it) }
        subtitleView?.text = pieces.joinToString(" · ")
        speedButton?.text = "倍速 " + formatSpeed(playbackSpeed)
        playButton?.text = when {
            castingDevice != null -> if (castPaused) "播放" else "暂停"
            exo?.isPlaying == true -> "暂停"
            else -> "播放"
        }
    }

    private fun updateOsdProgress() {
        val player = exo ?: return
        val duration = if (castingDevice != null) castDurationMs else player.duration
        val position = currentPositionMs().coerceAtLeast(0)
        // 焦点在进度条上时不要回写，否则会把用户刚按到的位置顶回去
        if (!seeking && seekBar?.isFocused != true) {
            val progress = if (duration != C.TIME_UNSET && duration > 0) {
                (position * 1000 / duration).coerceIn(0, 1000).toInt()
            } else {
                0
            }
            seekBar?.progress = progress
        }
        timeView?.text = buildString {
            append(formatClock(position))
            append(" / ")
            append(if (duration != C.TIME_UNSET && duration > 0) formatClock(duration) else "--:--")
        }
    }

    private fun formatClock(ms: Long): String {
        val total = (ms / 1000).coerceAtLeast(0)
        val hours = total / 3600
        val minutes = (total % 3600) / 60
        val seconds = total % 60
        return if (hours > 0) String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
        else String.format(Locale.US, "%02d:%02d", minutes, seconds)
    }

    private fun formatSpeed(speed: Float): String {
        val value = String.format(Locale.US, "%.2f", speed).trimEnd('0').trimEnd('.')
        return "${value}x"
    }

    /* ---------------- 面板 ---------------- */

    private fun openPanel(kind: Panel) {
        val host = panelHost ?: return
        if (kind == Panel.EPISODES && lines.isEmpty()) return
        panel = kind
        ticker.removeCallbacks(hideOsdTask)
        host.removeAllViews()
        host.visibility = View.VISIBLE
        host.addView(buildPanelCard(kind), FrameLayout.LayoutParams(
            if (isTelevision) ViewGroup.LayoutParams.WRAP_CONTENT else panelWidth(),
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER
        ))
    }

    private fun closePanel() {
        val host = panelHost ?: return
        panel = Panel.NONE
        host.removeAllViews()
        host.visibility = View.GONE
        if (osdVisible) armHideOsd()
    }

    private fun buildPanelCard(kind: Panel): View {
        val card = LinearLayout(this)
        card.orientation = LinearLayout.VERTICAL
        card.isClickable = true
        card.setPadding(dp(20), dp(16), dp(20), dp(16))
        card.background = GradientDrawable().apply {
            cornerRadius = dp(16).toFloat()
            setColor(Color.parseColor("#151b26"))
        }
        card.minimumWidth = if (isTelevision) dp(420) else 0

        val head = TextView(this)
        head.setTextColor(Color.WHITE)
        head.textSize = 18f
        head.text = when (kind) {
            Panel.EPISODES -> "选集"
            Panel.LINES -> "线路"
            Panel.CAST -> "投屏到电视"
            else -> "画面比例"
        }
        card.addView(head)

        val hint = TextView(this)
        hint.setTextColor(Color.parseColor("#8f9bb3"))
        hint.textSize = 12f
        hint.setPadding(0, dp(4), 0, dp(12))
        hint.text = when {
            kind == Panel.CAST && isTelevision -> "同一 Wi-Fi 下的 DLNA 电视/盒子 · 方向键选择 · OK 确认"
            kind == Panel.CAST -> "同一 Wi-Fi 下的 DLNA 电视/盒子 · 点选连接 · 点面板外关闭"
            isTelevision -> "方向键选择 · OK 确认 · 返回关闭"
            else -> "点选切换 · 点击面板外关闭"
        }
        card.addView(hint)

        val scroll = ScrollView(this)
        scroll.isVerticalScrollBarEnabled = false
        val body = LinearLayout(this)
        body.orientation = LinearLayout.VERTICAL
        scroll.addView(body)
        val scrollParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dp(260)
        )
        card.addView(scroll, scrollParams)

        when (kind) {
            Panel.EPISODES -> fillEpisodes(body)
            Panel.LINES -> fillLines(body)
            Panel.ASPECT -> fillAspect(body)
            Panel.CAST -> fillCast(body)
            Panel.NONE -> Unit
        }
        // 只有几集时别撑出一大块空白；集数多时封顶 260dp 再滚动
        val rowHeight = if (kind == Panel.EPISODES) dp(58) else dp(54)
        val available = (resources.displayMetrics.heightPixels - dp(160)).coerceAtLeast(dp(80))
        scrollParams.height = if (kind == Panel.CAST) {
            minOf(dp(380), available)
        } else {
            minOf(dp(260), available, body.childCount * rowHeight + dp(12))
        }
        return card
    }

    private fun fillEpisodes(body: LinearLayout) {
        val line = currentLine() ?: return
        val perRow = if (isTelevision) 7 else ((panelWidth() - dp(40)) / dp(78)).coerceIn(2, 7)
        var row: LinearLayout? = null
        var focusTarget: TextView? = null
        line.episodes.forEachIndexed { index, episode ->
            if (index % perRow == 0) {
                row = LinearLayout(this)
                row?.orientation = LinearLayout.HORIZONTAL
                row?.setPadding(0, 0, 0, dp(8))
                body.addView(row)
            }
            val button = episodeButton(episode, index == episodeIndex)
            button.setOnClickListener {
                closePanel()
                startEpisode(lineIndex, index, 0, true)
            }
            if (index == episodeIndex) focusTarget = button
            row?.addView(button)
        }
        val target = focusTarget ?: (body.getChildAt(0) as? LinearLayout)?.getChildAt(0) as? TextView
        body.post { target?.requestFocus() }
    }

    private fun episodeButton(episode: Episode, active: Boolean): TextView {
        val view = actionButton(shortEpisodeName(episode.name)) {}
        val params = view.layoutParams as LinearLayout.LayoutParams
        params.width = ViewGroup.LayoutParams.WRAP_CONTENT
        view.minWidth = dp(58)
        params.gravity = Gravity.CENTER
        view.layoutParams = params
        if (active) view.text = "▶" + view.text
        if (active) view.setTextColor(activeTextColors())
        return view
    }

    private fun fillLines(body: LinearLayout) {
        lines.forEachIndexed { index, line ->
            val label = buildString {
                append(line.name)
                if (line.sourceName.isNotBlank() && line.sourceName != line.name) append("  ").append(line.sourceName)
                append("  ·  ").append(line.episodes.size).append(" 集")
                if (line.note.isNotBlank()) append("  ·  ").append(line.note)
                if (index == lineIndex) append("  ·  当前")
            }
            val button = actionButton(label) {
                closePanel()
                switchLine(index)
            }
            button.gravity = Gravity.START or Gravity.CENTER_VERTICAL
            val params = button.layoutParams as LinearLayout.LayoutParams
            params.width = if (isTelevision) ViewGroup.LayoutParams.WRAP_CONTENT else ViewGroup.LayoutParams.MATCH_PARENT
            button.minWidth = if (isTelevision) dp(420) else 0
            params.marginEnd = 0
            params.bottomMargin = dp(8)
            button.layoutParams = params
            if (index == lineIndex) button.setTextColor(activeTextColors())
            body.addView(button)
        }
        body.post { (body.getChildAt(if (lineIndex in lines.indices) lineIndex else 0) as? TextView)?.requestFocus() }
    }

    // 画面比例：适配（黑边）/ 拉伸铺满 / 裁剪放大 / 16:9 / 4:3
    private fun fillAspect(body: LinearLayout) {
        val options = listOf(
            "自适应（保留黑边）" to AspectRatioFrameLayout.RESIZE_MODE_FIT,
            "拉伸铺满" to AspectRatioFrameLayout.RESIZE_MODE_FILL,
            "裁剪放大" to AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
            "16:9" to AspectRatioFrameLayout.RESIZE_MODE_FIXED_WIDTH,
            "4:3" to AspectRatioFrameLayout.RESIZE_MODE_FIXED_HEIGHT
        )
        options.forEachIndexed { index, option ->
            val active = option.second == resizeMode
            val button = actionButton(if (active) "✓ ${option.first}" else option.first) {
                resizeMode = option.second
                playerView?.resizeMode = option.second
                closePanel()
                showOsd()
            }
            button.gravity = Gravity.START or Gravity.CENTER_VERTICAL
            val params = button.layoutParams as LinearLayout.LayoutParams
            params.width = if (isTelevision) ViewGroup.LayoutParams.WRAP_CONTENT else ViewGroup.LayoutParams.MATCH_PARENT
            button.minWidth = if (isTelevision) dp(420) else 0
            params.marginEnd = 0
            params.bottomMargin = dp(8)
            button.layoutParams = params
            if (active) button.setTextColor(activeTextColors())
            body.addView(button)
        }
        body.post { (body.getChildAt(0) as? TextView)?.requestFocus() }
    }

    private fun cycleSpeed() {
        val speeds = listOf(1f, 1.25f, 1.5f, 2f, 0.75f)
        val next = speeds[(speeds.indexOf(playbackSpeed).takeIf { it >= 0 }?.plus(1) ?: 0) % speeds.size]
        playbackSpeed = next
        exo?.setPlaybackSpeed(next)
        speedButton?.text = "倍速 " + formatSpeed(next)
        armHideOsd()
    }

    private fun shortEpisodeName(name: String): String {
        val number = episodeNumber(name)
        return if (number != null) String.format(Locale.US, "%02d", number) else name.take(6)
    }

    private fun episodeNumber(name: String): Int? {
        val match = Regex("(\\d{1,4})").find(name) ?: return null
        return match.groupValues[1].toIntOrNull()
    }

    /* ---------------- 信息层与遥控器 ---------------- */

    private fun favoriteLabel(): String = if (favorite) "已收藏" else "收藏"

    private fun toggleFavorite() {
        favorite = !favorite
        favoriteButton?.text = favoriteLabel()
        // 网页按回传的 favorite 字段落库；它自己的收藏状态以这里为准
        emit("favorite")
        armHideOsd()
    }

    private fun toggleInfo() {
        val info = infoView ?: return
        if (info.isShown) {
            info.visibility = View.GONE
        } else {
            updateInfo()
            info.visibility = View.VISIBLE
        }
    }

    private fun updateInfo() {
        val info = infoView ?: return
        val player = exo ?: return
        val format = player.videoFormat
        val width = format?.width ?: 0
        val height = format?.height ?: 0
        val duration = player.duration
        val state = when (player.playbackState) {
            Player.STATE_BUFFERING -> "缓冲中"
            Player.STATE_READY -> if (player.playWhenReady) "播放中" else "已暂停"
            Player.STATE_ENDED -> "已结束"
            else -> "准备中"
        }
        info.text = buildString {
            append(displayTitle())
            if (width > 0 && height > 0) append("  ").append(width).append('×').append(height)
            append("  ").append(player.currentPosition / 1000).append("s")
            if (duration != C.TIME_UNSET && duration > 0) append(" / ").append(duration / 1000).append("s")
            append("  缓冲 ").append(player.bufferedPercentage).append('%')
            append("  ").append(formatSpeed(player.playbackParameters.speed))
            append("  ").append(state)
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val down = event.action == KeyEvent.ACTION_DOWN
        val keyCode = event.keyCode

        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_INFO) {
            if (down) toggleInfo()
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE && down) {
            togglePlayback()
            return true
        }

        // 面板打开时，方向键在面板里移动，返回键只关面板
        if (panel != Panel.NONE) {
            if (keyCode == KeyEvent.KEYCODE_BACK && down) {
                closePanel()
                return true
            }
            if (down) ticker.removeCallbacks(hideOsdTask)
            return super.dispatchKeyEvent(event)
        }

        // 控制栏显示时交给焦点系统；返回键先收起控制栏
        if (osdVisible) {
            if (keyCode == KeyEvent.KEYCODE_BACK) {
                if (down) hideOsd(true)
                return true
            }
            if (down) armHideOsd()
            return super.dispatchKeyEvent(event)
        }

        when (keyCode) {
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                if (down) {
                    if (event.repeatCount == 0) {
                        seekKeyActive = true
                        longPressSeek = false
                        longSeekDirection = if (keyCode == KeyEvent.KEYCODE_DPAD_LEFT) -1 else 1
                        ticker.postDelayed(longSeek, LONG_PRESS_MS)
                    }
                    return true
                }
                ticker.removeCallbacks(longSeek)
                if (seekKeyActive && !longPressSeek) {
                    seekBy(if (keyCode == KeyEvent.KEYCODE_DPAD_LEFT) -SEEK_MS else SEEK_MS)
                }
                seekKeyActive = false
                longPressSeek = false
                longSeekDirection = 0
                return true
            }
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                if (down) showOsd(true)
                return true
            }
            KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> {
                if (down) showOsd()
                return true
            }
            KeyEvent.KEYCODE_BACK -> {
                if (down) close(true)
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    @Suppress("DEPRECATION", "OverridingDeprecatedMember")
    override fun onBackPressed() {
        if (panel != Panel.NONE) {
            closePanel()
            return
        }
        if (osdVisible) {
            hideOsd(true)
            return
        }
        close(true)
    }

    private fun toggleTouchControls() {
        if (panel != Panel.NONE) closePanel()
        else if (osdVisible) hideOsd() else showOsd()
    }

    @Suppress("DEPRECATION")
    private fun enterImmersiveMode() {
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
            View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_FULLSCREEN or
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enterImmersiveMode()
    }

    override fun onResume() {
        super.onResume()
        // 从锁屏、来电或其它应用切回来时暂停过播放：只亮出控制栏，由用户决定何时继续。
        // 首次进入不在这里弹控制栏，等真正 READY 后再显示。
        if (pausedInBackground) {
            pausedInBackground = false
            if (exo != null && exo?.isPlaying != true && !isTelevision) showOsd()
        }
    }

    override fun onPause() {
        pausedInBackground = true
        cancelGestureState()
        super.onPause()
        exo?.pause()
        emit("time")
    }

    override fun onDestroy() {
        castDiscoverToken += 1
        if (isFinishing) stopCastingSilently()
        releasePlayer()
        // 真正退出才释放起播数据；配置变化引起的重建还要照着它再起播
        if (isFinishing) PlayPayloads.drop(payloadToken)
        if (current === this) current = null
        castExecutor.shutdown()
        super.onDestroy()
    }

    private fun close(notifyClosed: Boolean) {
        if (closed) return
        closed = true
        if (notifyClosed) emit("closed")
        stopCastingSilently()
        if (current === this) current = null
        releasePlayer()
        finish()
    }

    private fun startTicker() {
        ticker.removeCallbacks(tick)
        ticker.postDelayed(tick, APPEAR_TICK_MS)
    }

    private fun releasePlayer() {
        cancelGestureState()
        ticker.removeCallbacks(tick)
        ticker.removeCallbacks(longSeek)
        ticker.removeCallbacks(hideOsdTask)
        speedTagHideRunnable?.let { ticker.removeCallbacks(it) }
        speedTagHideRunnable = null
        seekKeyActive = false
        longPressSeek = false
        longSeekDirection = 0
        exo?.let { player ->
            player.removeListener(listener)
            player.release()
        }
        exo = null
        playerView?.player = null
    }

    private fun emit(event: String, message: String? = null) {
        val payload = JSONObject()
        payload.put("type", "player")
        payload.put("event", event)
        payload.put("url", mediaUrl)
        payload.put("session", mediaSession)
        payload.put("lineIndex", lineIndex)
        payload.put("episodeIndex", episodeIndex)
        payload.put("favorite", favorite)
        exo?.let { player ->
            payload.put("position", player.currentPosition / 1000.0)
            val duration = player.duration
            payload.put("duration", if (duration == C.TIME_UNSET || duration < 0) 0.0 else duration / 1000.0)
            payload.put(
                "playing",
                player.playWhenReady && player.playbackState != Player.STATE_ENDED && player.playbackState != Player.STATE_IDLE
            )
        }
        if (message != null) payload.put("message", message)
        ShellBridge.current?.emit(payload)
    }

    private fun originOf(raw: String): String {
        return try {
            val uri = URI(raw)
            val scheme = uri.scheme ?: return ""
            val host = uri.host ?: return ""
            if (scheme != "http" && scheme != "https") return ""
            val port = if (uri.port > 0) ":${uri.port}" else ""
            "$scheme://$host$port/"
        } catch (error: Exception) {
            ""
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun panelWidth(): Int = minOf(resources.displayMetrics.widthPixels - dp(32), dp(640))

    companion object {
        private const val TAG = "TvHubPlayer"
        private const val EXTRA_PAYLOAD = "payload"
        private const val SEEK_MS = 10_000L
        private const val LONG_SEEK_MS = 60_000L
        private const val LONG_PRESS_MS = 550L
        private const val APPEAR_TICK_MS = 500L
        private const val OSD_TIMEOUT_MS = 5_000L
        private const val DOUBLE_TAP_MS = 280L
        private const val HOLD_SPEED_DELAY_MS = 350L
        private const val HOLD_SPEED = 2f
        private const val TAG_FLASH_MS = 900L
        private const val CAST_POLL_INTERVAL_MS = 2_500L
        private val ACCENT: Int = Color.parseColor("#f5c451")

        @Volatile
        var current: PlayerActivity? = null
            private set

        // Intent 里只放起播数据的编号：线路表本身在 PlayPayloads 里，不走 Binder
        fun intentFor(context: Context, payloadToken: String): Intent =
            Intent(context, PlayerActivity::class.java).putExtra(EXTRA_PAYLOAD, payloadToken)

        fun closeCurrent() {
            current?.let { activity ->
                activity.runOnUiThread { activity.close(true) }
            }
        }
    }
}

/** 统计播放器实际下载的字节数，交给右上角 HUD 折算实时网速。 */
private class TrafficDataSource(
    private val upstream: DataSource,
    private val counter: AtomicLong
) : DataSource {

    override fun addTransferListener(transferListener: TransferListener) {
        upstream.addTransferListener(transferListener)
    }

    override fun open(dataSpec: DataSpec): Long = upstream.open(dataSpec)

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val read = upstream.read(buffer, offset, length)
        if (read > 0) counter.addAndGet(read.toLong())
        return read
    }

    override fun getUri(): Uri? = upstream.uri

    override fun close() {
        upstream.close()
    }
}

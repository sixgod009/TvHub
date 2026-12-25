package com.shenzjd.tvhub

import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

/** 只读取本项目仓库的正式 Release。无发布、网络失败或限流时不影响正常使用。 */
object UpdateChecker {
    data class Info(
        val version: String,
        val notes: String,
        val apkUrl: String,
        val size: Long,
        val updateAvailable: Boolean
    )

    fun check(repository: String, currentVersion: String, onResult: (Info?) -> Unit) {
        Thread {
            val info = runCatching { request(repository, currentVersion) }.getOrNull()
            Handler(Looper.getMainLooper()).post { onResult(info) }
        }.apply { isDaemon = true; name = "TvHubUpdate" }.start()
    }

    private fun request(repository: String, currentVersion: String): Info? {
        if (!Regex("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+").matches(repository)) return null
        val connection = URL("https://api.github.com/repos/$repository/releases/latest")
            .openConnection() as HttpURLConnection
        connection.connectTimeout = 6000
        connection.readTimeout = 6000
        connection.setRequestProperty("Accept", "application/vnd.github+json")
        connection.setRequestProperty("User-Agent", "TvHub/${BuildConfig.VERSION_NAME}")
        try {
            if (connection.responseCode != 200) return null
            val json = JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            if (json.optBoolean("draft") || json.optBoolean("prerelease")) return null
            val version = json.optString("tag_name").removePrefix("v")
            if (!Regex("\\d+\\.\\d+\\.\\d+").matches(version)) return null
            val assets = json.optJSONArray("assets") ?: return null
            val candidates = (0 until assets.length()).mapNotNull { assets.optJSONObject(it) }
                .filter { it.optString("name").endsWith(".apk") && !it.optString("name").contains("debug", true) }
                .sortedByDescending { it.optString("name").contains("universal", true) }
            val asset = candidates.firstOrNull {
                val uri = runCatching { URI(it.optString("browser_download_url")) }.getOrNull()
                uri?.scheme == "https" && uri.host == "github.com" && uri.port == -1 &&
                    uri.rawPath.startsWith("/$repository/releases/download/")
            } ?: return null
            val next = version.split('.').map { it.toLong() }
            val current = currentVersion.split('.').map { it.toLongOrNull() ?: 0L }
            val difference = (0..2).firstOrNull { next[it] != current.getOrElse(it) { 0L } }
            val newer = difference != null && next[difference] > current.getOrElse(difference) { 0L }
            return Info(version, json.optString("body").take(2000), asset.optString("browser_download_url"),
                asset.optLong("size"), newer)
        } finally {
            connection.disconnect()
        }
    }
}

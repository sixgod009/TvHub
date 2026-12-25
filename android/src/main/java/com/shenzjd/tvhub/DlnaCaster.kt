package com.shenzjd.tvhub

import android.content.Context
import android.net.wifi.WifiManager
import android.os.SystemClock
import android.util.Xml
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.xmlpull.v1.XmlPullParser
import java.io.StringReader
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.util.Locale
import java.util.concurrent.TimeUnit

/** 同一局域网内可被 DLNA/UPnP AVTransport 控制的媒体渲染设备（智能电视、盒子等）。 */
data class DlnaDevice(
    val name: String,
    val host: String,
    val location: String,
    val controlUrl: String
)

data class DlnaStatus(
    val positionMs: Long,
    val durationMs: Long,
    val state: String
)

class DlnaException(message: String) : Exception(message)

/**
 * 轻量 DLNA 投屏：SSDP 搜索 MediaRenderer，解析设备描述里的 AVTransport 控制地址，
 * 再用 SOAP 把当前视频地址推给电视播放。只依赖 OkHttp 与系统 XML 解析器。
 */
object DlnaCaster {

    private const val SERVICE_TYPE = "urn:schemas-upnp-org:service:AVTransport:1"
    private val XML_MEDIA = "text/xml; charset=utf-8".toMediaType()
    private val client = OkHttpClient.Builder()
        .connectTimeout(3, TimeUnit.SECONDS)
        .readTimeout(4, TimeUnit.SECONDS)
        .writeTimeout(4, TimeUnit.SECONDS)
        .build()

    fun discover(context: Context, timeoutMs: Long = 3000L): List<DlnaDevice> {
        val locations = LinkedHashSet<String>()
        var lock: WifiManager.MulticastLock? = null
        try {
            val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            lock = wifi?.createMulticastLock("tvhub-dlna")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            lock = null
        }
        try {
            val searchTargets = listOf(
                "urn:schemas-upnp-org:device:MediaRenderer:1",
                "urn:schemas-upnp-org:service:AVTransport:1"
            )
            val address = InetAddress.getByName("239.255.255.250")
            DatagramSocket().use { socket ->
                socket.soTimeout = 500
                for (target in searchTargets) {
                    val message = buildString {
                        append("M-SEARCH * HTTP/1.1\r\n")
                        append("HOST: 239.255.255.250:1900\r\n")
                        append("MAN: \"ssdp:discover\"\r\n")
                        append("MX: 2\r\n")
                        append("ST: ").append(target).append("\r\n")
                        append("\r\n")
                    }.toByteArray(Charsets.UTF_8)
                    val packet = DatagramPacket(message, message.size, address, 1900)
                    repeat(2) {
                        try {
                            socket.send(packet)
                        } catch (_: Exception) {
                        }
                    }
                }
                val deadline = SystemClock.elapsedRealtime() + timeoutMs
                val buffer = ByteArray(4096)
                while (SystemClock.elapsedRealtime() < deadline) {
                    val incoming = DatagramPacket(buffer, buffer.size)
                    try {
                        socket.receive(incoming)
                    } catch (_: SocketTimeoutException) {
                        continue
                    } catch (_: Exception) {
                        break
                    }
                    val text = String(incoming.data, incoming.offset, incoming.length, Charsets.UTF_8)
                    val location = headerValue(text, "location") ?: continue
                    if (location.startsWith("http://", true) || location.startsWith("https://", true)) {
                        locations.add(location)
                    }
                }
            }
        } catch (_: Exception) {
            // 没有网络或系统限制多播时，返回已经发现的设备
        } finally {
            try {
                lock?.release()
            } catch (_: Exception) {
            }
        }

        val devices = ArrayList<DlnaDevice>()
        for (location in locations.take(16)) {
            val device = try {
                fetchDevice(location)
            } catch (_: Exception) {
                null
            } ?: continue
            devices.add(device)
        }
        return devices.distinctBy { it.controlUrl }
    }

    fun playMedia(device: DlnaDevice, url: String, title: String, startMs: Long) {
        val mime = when {
            url.contains(".m3u8", true) -> "application/vnd.apple.mpegurl"
            url.contains(".mp4", true) || url.contains(".m4v", true) -> "video/mp4"
            url.contains(".flv", true) -> "video/x-flv"
            else -> "video/*"
        }
        val metadata = buildDidl(title, url, mime)
        call(
            device,
            "SetAVTransportURI",
            listOf("CurrentURI" to url, "CurrentURIMetaData" to metadata)
        )
        if (startMs > 1500) {
            try {
                call(
                    device,
                    "Seek",
                    listOf("Unit" to "REL_TIME", "Target" to formatUpnpTime(startMs))
                )
            } catch (_: Exception) {
                // 部分电视不支持起播 Seeking，忽略即可从片头开始
            }
        }
        call(device, "Play", listOf("Speed" to "1"))
    }

    fun pause(device: DlnaDevice) {
        call(device, "Pause", emptyList())
    }

    fun resume(device: DlnaDevice) {
        call(device, "Play", listOf("Speed" to "1"))
    }

    fun stop(device: DlnaDevice) {
        call(device, "Stop", emptyList())
    }

    fun seek(device: DlnaDevice, positionMs: Long) {
        call(
            device,
            "Seek",
            listOf("Unit" to "REL_TIME", "Target" to formatUpnpTime(positionMs))
        )
    }

    fun status(device: DlnaDevice): DlnaStatus? {
        val positionXml = try {
            call(device, "GetPositionInfo", emptyList())
        } catch (_: Exception) {
            return null
        }
        val position = parseUpnpTime(xmlTag(positionXml, "RelTime"))
        val duration = parseUpnpTime(xmlTag(positionXml, "TrackDuration"))
        val transportXml = try {
            call(device, "GetTransportInfo", emptyList())
        } catch (_: Exception) {
            ""
        }
        val state = if (transportXml.isNotBlank()) xmlTag(transportXml, "CurrentTransportState") else ""
        return DlnaStatus(position, duration, state)
    }

    /* ---------------- 内部实现 ---------------- */

    private fun fetchDevice(location: String): DlnaDevice? {
        val xml = try {
            val request = Request.Builder().url(location).get().build()
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return null
                response.body?.string() ?: return null
            }
        } catch (_: Exception) {
            return null
        }
        return parseDescription(location, xml)
    }

    private fun parseDescription(location: String, xml: String): DlnaDevice? {
        val parser = Xml.newPullParser()
        parser.setInput(StringReader(xml))
        var friendlyName = ""
        var fallbackName = ""
        var inService = false
        var serviceType = ""
        var controlUrl = ""
        var chosenControl = ""
        val text = StringBuilder()
        var event = parser.eventType
        while (event != XmlPullParser.END_DOCUMENT) {
            when (event) {
                XmlPullParser.START_TAG -> {
                    val tag = parser.name.substringAfter(':')
                    text.setLength(0)
                    if (tag == "service") {
                        inService = true
                        serviceType = ""
                        controlUrl = ""
                    }
                }
                XmlPullParser.TEXT -> text.append(parser.text ?: "")
                XmlPullParser.END_TAG -> {
                    val tag = parser.name.substringAfter(':')
                    val value = text.toString().trim()
                    when (tag) {
                        "friendlyName" -> if (value.isNotEmpty()) {
                            if (friendlyName.isEmpty() && !inService) friendlyName = value
                            if (fallbackName.isEmpty()) fallbackName = value
                        }
                        "serviceType" -> if (inService) serviceType = value
                        "controlURL" -> if (inService) controlUrl = value
                        "service" -> {
                            if (inService && controlUrl.isNotEmpty() &&
                                serviceType.contains("AVTransport", true) && chosenControl.isEmpty()
                            ) {
                                chosenControl = controlUrl
                            }
                            inService = false
                        }
                    }
                    text.setLength(0)
                }
            }
            event = parser.next()
        }
        if (chosenControl.isEmpty()) return null
        val control = try {
            URI(location).resolve(chosenControl).toString()
        } catch (_: Exception) {
            chosenControl
        }
        val host = try {
            URI(location).host.orEmpty()
        } catch (_: Exception) {
            ""
        }
        val name = friendlyName.ifEmpty { fallbackName.ifEmpty { host.ifEmpty { "DLNA 设备" } } }
        return DlnaDevice(name, host, location, control)
    }

    private fun call(device: DlnaDevice, action: String, fields: List<Pair<String, String>>): String {
        val body = buildString {
            append("<?xml version=\"1.0\" encoding=\"utf-8\"?>")
            append("<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" ")
            append("s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">")
            append("<s:Body><u:").append(action).append(" xmlns:u=\"").append(SERVICE_TYPE).append("\">")
            append("<InstanceID>0</InstanceID>")
            for ((key, value) in fields) {
                append('<').append(key).append('>')
                append(escapeXml(value))
                append("</").append(key).append('>')
            }
            append("</u:").append(action).append("></s:Body></s:Envelope>")
        }
        val request = Request.Builder()
            .url(device.controlUrl)
            .header("SOAPACTION", "\"$SERVICE_TYPE#$action\"")
            .post(body.toRequestBody(XML_MEDIA))
            .build()
        client.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val description = xmlTag(text, "errorDescription")
                val code = xmlTag(text, "errorCode")
                val detail = description.ifBlank { code }.ifBlank { "HTTP ${response.code}" }
                throw DlnaException(detail)
            }
            return text
        }
    }

    private fun buildDidl(title: String, url: String, mime: String): String {
        val safeTitle = escapeXml(title.ifBlank { "TvHub" })
        val safeUrl = escapeXml(url)
        return "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
            "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
            "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
            "<item id=\"0\" parentID=\"-1\" restricted=\"1\">" +
            "<dc:title>$safeTitle</dc:title>" +
            "<upnp:class>object.item.videoItem</upnp:class>" +
            "<res protocolInfo=\"http-get:*:$mime:*\">$safeUrl</res>" +
            "</item></DIDL-Lite>"
    }

    private fun headerValue(text: String, name: String): String? {
        for (line in text.lineSequence()) {
            val index = line.indexOf(':')
            if (index <= 0) continue
            if (line.substring(0, index).trim().equals(name, ignoreCase = true)) {
                return line.substring(index + 1).trim()
            }
        }
        return null
    }

    private fun xmlTag(xml: String, tag: String): String {
        val start = xml.indexOf("<$tag>")
        if (start < 0) return ""
        val end = xml.indexOf("</$tag>", start)
        if (end < 0) return ""
        return xml.substring(start + tag.length + 2, end).trim()
    }

    private fun parseUpnpTime(raw: String): Long {
        val parts = raw.trim().split(":")
        if (parts.size < 3) return 0
        val hours = parts[0].toLongOrNull() ?: return 0
        val minutes = parts[1].toLongOrNull() ?: return 0
        val seconds = parts[2].toDoubleOrNull() ?: return 0
        return ((hours * 3600 + minutes * 60) * 1000.0 + seconds * 1000.0).toLong().coerceAtLeast(0)
    }

    private fun formatUpnpTime(ms: Long): String {
        val total = (ms.coerceAtLeast(0) / 1000)
        val hours = total / 3600
        val minutes = (total % 3600) / 60
        val seconds = total % 60
        return String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
    }

    private fun escapeXml(raw: String): String = buildString(raw.length + 16) {
        for (ch in raw) {
            when (ch) {
                '&' -> append("&amp;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                '"' -> append("&quot;")
                '\'' -> append("&apos;")
                else -> append(ch)
            }
        }
    }
}

package com.shenzjd.tvhub

import android.app.UiModeManager
import android.content.Context
import android.content.res.Configuration

/** 同一安装包在手机/平板上使用触屏布局，在电视上保留遥控器布局。 */
object DeviceMode {
    fun isTelevision(context: Context): Boolean =
        (context.getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager)
            ?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
}

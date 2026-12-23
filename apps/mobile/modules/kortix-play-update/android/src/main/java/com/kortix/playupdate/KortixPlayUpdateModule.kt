package com.kortix.playupdate

import android.content.Context
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.InstallStateUpdatedListener
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.InstallStatus
import com.google.android.play.core.install.model.UpdateAvailability
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private class PlayUpdateException(cause: Throwable) :
  CodedException("Google Play could not check for or install an update: ${cause.message}", cause)

/**
 * Google Play in-app updates (Play Core `AppUpdateManager`), flexible flow:
 * Play draws its own "Update available" dialog over the app and downloads in
 * the background. Every call rejects on a build Play did not install.
 */
class KortixPlayUpdateModule : Module() {
  private var manager: AppUpdateManager? = null

  private val listener = InstallStateUpdatedListener { state ->
    if (state.installStatus() == InstallStatus.DOWNLOADED) sendEvent("onDownloaded")
  }

  private fun requireManager(): AppUpdateManager =
    manager ?: AppUpdateManagerFactory.create(context.applicationContext).also {
      it.registerListener(listener)
      manager = it
    }

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("KortixPlayUpdate")

    Events("onDownloaded")

    AsyncFunction("check") { promise: Promise ->
      requireManager().appUpdateInfo
        .addOnSuccessListener { info ->
          promise.resolve(
            mapOf(
              "available" to (
                info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE &&
                  info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE)
                ),
              "downloaded" to (info.installStatus() == InstallStatus.DOWNLOADED),
              "versionCode" to info.availableVersionCode()
            )
          )
        }
        .addOnFailureListener { promise.reject(PlayUpdateException(it)) }
    }

    // Shows Play's dialog. An `AppUpdateInfo` starts one flow only, so this
    // reads a fresh one. Resolves true when the user accepted.
    AsyncFunction("prompt") { promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val updates = requireManager()
      updates.appUpdateInfo
        .addOnSuccessListener { info ->
          val options = AppUpdateOptions.defaultOptions(AppUpdateType.FLEXIBLE)
          if (
            info.updateAvailability() != UpdateAvailability.UPDATE_AVAILABLE ||
            !info.isUpdateTypeAllowed(options)
          ) {
            promise.resolve(false)
            return@addOnSuccessListener
          }
          updates.startUpdateFlow(info, activity, options)
            .addOnSuccessListener { result -> promise.resolve(result == android.app.Activity.RESULT_OK) }
            .addOnFailureListener { promise.reject(PlayUpdateException(it)) }
        }
        .addOnFailureListener { promise.reject(PlayUpdateException(it)) }
    }.runOnQueue(Queues.MAIN)

    // Installs a downloaded update. Play covers the app, then restarts it.
    AsyncFunction("install") { promise: Promise ->
      requireManager().completeUpdate()
        .addOnSuccessListener { promise.resolve(null) }
        .addOnFailureListener { promise.reject(PlayUpdateException(it)) }
    }

    OnDestroy {
      manager?.unregisterListener(listener)
      manager = null
    }
  }
}

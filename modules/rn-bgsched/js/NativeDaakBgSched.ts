import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  /**
   * One-shot platform setup. iOS needs no work here: the BGTaskScheduler
   * handlers are registered by the APP TARGET at launch (see
   * DaakBgLaunch.swift), because iOS launches the process for a BGTask and the
   * TurboModule does not exist until the bridge has booted. Android's half is
   * the periodic WorkManager job.
   */
  configure(): Promise<void>;
  /**
   * iOS BGAppRefreshTaskRequest. No-op on Android, which uses WorkManager.
   * ALSO A NO-OP ON iOS, on purpose: the request is submitted by the APP TARGET
   * (`apps/mobile/ios/Daak/DaakBgLaunch.swift`) at launch and at the end of
   * every launch handler. A submit from JS is a duplicate request and iOS
   * rejects the second one, so calling this does NOT schedule a refresh (R80).
   */
  scheduleAppRefresh(): Promise<void>;
  /**
   * iOS BGProcessingTaskRequest. No-op on Android, which uses WorkManager, and
   * a no-op on iOS for the same reason as scheduleAppRefresh: the app target
   * owns the submit.
   */
  scheduleProcessing(earliestSeconds: number): Promise<void>;
  /**
   * Android: raise a low-importance dataSync foreground service so a long
   * transfer is not killed. iOS: start the transfer Live Activity, or change
   * its title.
   */
  startForegroundSync(label: string): Promise<void>;
  /**
   * The progress of one transfer. Android: the notification. iOS: the Live
   * Activity, with no name. The native side passes at most one update each
   * second. `itemCount` is the number of file items of the transfer. iOS
   * shows it on the Live Activity. Android ignores it.
   */
  updateForegroundSync(
    transferId: string,
    deviceName: string,
    fileName: string,
    bytesDone: number,
    bytesTotal: number,
    itemCount: number,
  ): void;
  /**
   * One transfer ended (done, failed, or stopped in the app). iOS: the Live
   * Activity removes its file count. Android: no-op.
   */
  finishForegroundSync(transferId: string): void;
  stopForegroundSync(): Promise<void>;
  /**
   * Wakes the engine's outbox. NOT a drain: the outbox worker has its own
   * 5s ticker and is poked on every enqueue and on peer presence, so a queued
   * row is delivered on reconnect with nobody asking. See the GAP 1 ruling in
   * the Task 10 report.
   */
  enqueueDrain(): Promise<void>;
  /**
   * Opens the OS battery-optimisation settings. USER-INITIATED: it may only be
   * called from an explicit tap, never on launch.
   */
  requestBatteryExemption(): Promise<void>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('DaakBgSched');

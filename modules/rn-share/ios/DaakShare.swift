import AVFoundation
import CryptoKit
import Foundation
import ImageIO
import Photos
import PhotosUI
import React
import UIKit
import UniformTypeIdentifiers

private let kDarwinShareInboxChanged = "dev.darshit.daak.share.inbox.changed"

@objc(DaakShare)
class DaakShare: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { true }

  /// The maximum number of items in one media pick. Android has the same cap.
  static let maxMedia = 5000
  /// The free space that materialize keeps above the size of one item.
  /// A NO_SPACE code holds the size plus this margin. Android adds the same margin.
  static let mediaMargin: Int64 = 16 * 1024 * 1024
  /// The maximum UTF-8 length of a cleaned file name. Android has the same cap.
  static let maxLeafBytes = 200
  /// The maximum length of an extension that safeLeaf keeps when it cuts a name.
  static let maxExtChars = 16

  /// The item provider of each picked item in this process, keyed by token.
  /// It holds the items of each pick in this process. A success does not
  /// remove a provider. So a second materialize of the same token does not go
  /// to the asset path, which can show the Photos prompt. A provider is small.
  /// mediaLock guards it.
  private var mediaProviders: [String: NSItemProvider] = [:]
  private let mediaLock = NSLock()
  /// The promise of the open media pick. Main thread only.
  private var mediaResolve: RCTPromiseResolveBlock?
  private var mediaReject: RCTPromiseRejectBlock?
  /// The picker of the open media pick. Main thread only. It is weak, so a
  /// picker that closed without a delegate call becomes nil.
  private weak var mediaPicker: PHPickerViewController?

  /// The share extension posts this Darwin notification when it has staged
  /// something. Registered so the cross-process wakeup is wired end to end, but
  /// it has NO consumer until Tasks 7/9/11 give it one: the callback
  /// deliberately does nothing, and consumePendingInbox does not consult any
  /// flag. A dead flag that nothing reads is worse than no flag, so there is
  /// none. Until a consumer lands, nothing drains the inbox automatically (R22:
  /// draining with no consumer would delete the batch that names the files).
  override init() {
    super.init()
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      { _, _, _, _, _ in },
      kDarwinShareInboxChanged as CFString, nil, .deliverImmediately)
  }

  // The observer is registered with an unretained self, so it MUST be removed
  // on dealloc or a later post hits freed memory.
  deinit {
    CFNotificationCenterRemoveObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(), nil, nil)
  }

  @objc func present(_ text: String, urls: [String], mime: String,
                     resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    var items: [Any] = []
    if !text.isEmpty { items.append(text) }
    items.append(contentsOf: urls.map { URL(fileURLWithPath: $0) as Any })
    DispatchQueue.main.async {
      guard let root = Self.rootViewController() else {
        reject("E_NO_VC", "no root view controller", nil); return
      }
      let vc = UIActivityViewController(activityItems: items, applicationActivities: nil)
      if let pop = vc.popoverPresentationController {
        pop.sourceView = root.view
        pop.sourceRect = CGRect(x: root.view.bounds.midX, y: root.view.bounds.midY, width: 0, height: 0)
      }
      root.present(vc, animated: true) { resolve(nil) }
    }
  }

  @objc func pickDocuments(_ multiple: Bool,
                           resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
    picker.allowsMultipleSelection = multiple
    let delegate = DocumentPickerDelegate(resolve: resolve, reject: reject)
    // Assigning the delegate is the WHOLE contract. It was retained with
    // objc_setAssociatedObject and never assigned, so no callback ever fired:
    // the promise never settled, the Send screen never received a file, and its
    // button stayed disabled. Retaining is not assigning.
    picker.delegate = delegate
    objc_setAssociatedObject(picker, &documentPickerDelegateKey, delegate, .OBJC_ASSOCIATION_RETAIN)
    DispatchQueue.main.async {
      guard let root = Self.rootViewController() else {
        reject("E_NO_VC", "no root view controller", nil); return
      }
      root.present(picker, animated: true)
    }
  }

  /// Ask for one folder, then copy its tree into
  /// `<caches>/daak-send/<uuid>/<folder name>`. Resolves the absolute path of
  /// the copy, or nil on cancel. The picked folder is outside the sandbox and
  /// its security scope closes, so the engine sends from the copy.
  /// Rejects `NO_SPACE:<needed bytes>` or `EMPTY`.
  @objc func pickFolder(_ resolve: @escaping RCTPromiseResolveBlock,
                        reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      guard let root = Self.rootViewController() else {
        reject("E_NO_VC", "no root view controller", nil); return
      }
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
      picker.allowsMultipleSelection = false
      let delegate = FolderPickerDelegate(resolve: resolve, reject: reject)
      picker.delegate = delegate
      // The picker holds its delegate weakly. The picker keeps this one alive.
      objc_setAssociatedObject(picker, &folderPickerDelegateKey, delegate, .OBJC_ASSOCIATION_RETAIN)
      root.present(picker, animated: true)
    }
  }

  /// Ask for files and folders in one picker. Each picked folder is copied as
  /// `pickFolder` copies it. Each picked file is copied into its own slot in
  /// `<caches>/daak-send`, so `discardPickedCopy` deletes it alone. Resolves the
  /// JSON text of `{ files, folders }` with the paths of the copies, or nil on
  /// cancel. Rejects with the codes of `pickFolder`. A failure deletes every copy.
  @objc func pickFilesOrFolders(_ resolve: @escaping RCTPromiseResolveBlock,
                                reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      guard let root = Self.rootViewController() else {
        reject("E_NO_VC", "no root view controller", nil); return
      }
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item, .folder])
      picker.allowsMultipleSelection = true
      let delegate = MergedPickerDelegate(resolve: resolve, reject: reject)
      picker.delegate = delegate
      // The picker holds its delegate weakly. The picker keeps this one alive.
      objc_setAssociatedObject(picker, &mergedPickerDelegateKey, delegate, .OBJC_ASSOCIATION_RETAIN)
      root.present(picker, animated: true)
    }
  }

  /// Ask for photos and videos. Resolves the JSON text of
  /// `[{ token, name, size }]`. The pick copies no bytes. A cancel gives `[]`.
  /// Rejects `E_PICK_BUSY` when a pick is open, and `E_TOO_MANY` for more than
  /// maxMedia items. The pick does not ask for Photos access.
  @objc func pickMedia(_ resolve: @escaping RCTPromiseResolveBlock,
                       reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      if self.mediaResolve != nil {
        // A picker on the screen: the new call rejects. The open pick keeps its promise.
        let open = self.mediaPicker.map { $0.presentingViewController != nil || $0.isBeingPresented } ?? false
        if open {
          reject("E_PICK_BUSY", "a pick is open", nil); return
        }
        // The old picker closed without a delegate call. A sheet under it
        // can close it, or UIKit can refuse the presentation. The old promise
        // gets an empty pick, and the new call continues.
        self.mediaResolve?("[]")
        self.mediaResolve = nil
        self.mediaReject = nil
        self.mediaPicker = nil
      }
      guard let root = Self.rootViewController() else {
        reject("E_NO_VC", "no root view controller", nil); return
      }
      var config = PHPickerConfiguration(photoLibrary: .shared())
      config.filter = .any(of: [.images, .videos])
      config.selectionLimit = 0
      // .current gives the original bytes. .compatible transcodes (device test
      // 2026-11-11: HEIC became JPEG and the videos changed).
      config.preferredAssetRepresentationMode = .current
      let picker = PHPickerViewController(configuration: config)
      picker.delegate = self
      // A swipe must not close the sheet. The delegate must get each close,
      // or the busy state stays set.
      picker.isModalInPresentation = true
      // Present from the top sheet. A root with an open sheet presents
      // nothing, and then the busy state stays set.
      var top = root
      while let next = top.presentedViewController { top = next }
      self.mediaResolve = resolve
      self.mediaReject = reject
      self.mediaPicker = picker
      // UIKit can refuse the presentation in silence, for example during a
      // dismiss transition. Then this call rejects. When UIKit does not run
      // this completion, the busy check of the next call frees the state.
      top.present(picker, animated: true) {
        // mediaPicker === picker: the state still belongs to this call.
        guard picker.presentingViewController == nil, self.mediaPicker === picker,
              self.mediaReject != nil else { return }
        self.mediaResolve = nil
        self.mediaReject = nil
        self.mediaPicker = nil
        reject("E_PICK", "the media picker did not open", nil)
      }
    }
  }

  /// Copy ONE picked item into `<caches>/daak-send/<uuid>/<cleaned name>` and
  /// resolve the absolute path of the copy. Rejects `NO_SPACE:<needed bytes>`,
  /// `E_SOURCE_GONE`, `NOT_DOWNLOADED`, or `E_MATERIALIZE`. No reject message
  /// holds a name, a token, or a path.
  @objc func materialize(_ token: String,
                         resolve: @escaping RCTPromiseResolveBlock,
                         reject: @escaping RCTPromiseRejectBlock) {
    // The copy can take minutes. It must not block the main thread.
    DispatchQueue.global(qos: .userInitiated).async {
      self.mediaLock.lock()
      let provider = self.mediaProviders[token]
      self.mediaLock.unlock()
      if let provider {
        self.materializeProvider(token, provider, resolve: resolve, reject: reject)
      } else if token.hasPrefix("provider:") {
        // A provider token has no asset. It cannot come back after a restart.
        MediaFailure.sourceGone.reject(reject)
      } else {
        self.materializeAsset(token, resolve: resolve, reject: reject)
      }
    }
  }

  /// Copy an item of a pick in this process. This needs no Photos access.
  private func materializeProvider(_ token: String, _ provider: NSItemProvider,
                                   resolve: @escaping RCTPromiseResolveBlock,
                                   reject: @escaping RCTPromiseRejectBlock) {
    guard let type = Self.mediaType(provider) else {
      MediaFailure.failed.reject(reject); return
    }
    let name = Self.mediaName(provider)
    let slot = DaakShare.newSendSlot()
    provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
      let fm = FileManager.default
      // A load error or a nil URL is an iCloud item that did not download.
      // A full disk during the system temp copy gives NO_SPACE.
      guard let url, error == nil else {
        try? fm.removeItem(at: slot)
        let failure = error.map { MediaFailure.from($0, size: nil, other: .notDownloaded) } ?? .notDownloaded
        failure.reject(reject); return
      }
      // The system deletes the temp file when this handler returns. So the
      // move must be here.
      let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize.map { Int64($0) }
      let dest = slot.appendingPathComponent(name)
      do {
        try fm.createDirectory(at: slot, withIntermediateDirectories: true)
        do {
          try fm.moveItem(at: url, to: dest)
        } catch {
          try fm.copyItem(at: url, to: dest)
        }
      } catch {
        try? fm.removeItem(at: slot)
        MediaFailure.from(error, size: size, other: .failed).reject(reject); return
      }
      // The provider stays in mediaProviders. A later load of it works,
      // because loadFileRepresentation makes a new temp copy each time.
      resolve(dest.path)
    }
  }

  /// Copy an asset of a restored plan or of an album. Only this path asks for
  /// Photos access. Under limited access an asset outside the selection does
  /// not resolve. A token with `liveVideoPrefix` copies the paired video of a
  /// Live Photo. The user picked the item or its album before this call, so
  /// the iCloud download below is allowed (plan rule: Photos).
  private func materializeAsset(_ token: String,
                                resolve: @escaping RCTPromiseResolveBlock,
                                reject: @escaping RCTPromiseRejectBlock) {
    let live = token.hasPrefix(Self.liveVideoPrefix)
    let token = live ? String(token.dropFirst(Self.liveVideoPrefix.count)) : token
    var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    if status == .notDetermined {
      // This runs on a background queue, so the wait does not block the UI.
      let done = DispatchSemaphore(value: 0)
      PHPhotoLibrary.requestAuthorization(for: .readWrite) { _ in done.signal() }
      done.wait()
      status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    }
    guard status == .authorized || status == .limited else {
      MediaFailure.sourceGone.reject(reject); return
    }
    guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [token], options: nil).firstObject,
          let resource = live ? Self.pairedVideoResource(asset) : Self.originalResource(asset) else {
      MediaFailure.sourceGone.reject(reject); return
    }
    let size = Self.resourceSize(resource)
    let fm = FileManager.default
    let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    let free = (try? caches.resourceValues(
      forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
      .volumeAvailableCapacityForImportantUsage
    // An unknown size or free space is not a refusal. A full disk fails the write.
    if let size, let free, free < size + Self.mediaMargin {
      MediaFailure.noSpace(size + Self.mediaMargin).reject(reject); return
    }
    let slot = DaakShare.newSendSlot()
    let dest = slot.appendingPathComponent(
      Self.safeLeaf(Self.assetFileName(resource, among: PHAssetResource.assetResources(for: asset))))
    do {
      try fm.createDirectory(at: slot, withIntermediateDirectories: true)
    } catch {
      try? fm.removeItem(at: slot)
      MediaFailure.from(error, size: size, other: .failed).reject(reject); return
    }
    let options = PHAssetResourceRequestOptions()
    // The original can be in iCloud only. The download is part of the write.
    options.isNetworkAccessAllowed = true
    PHAssetResourceManager.default().writeData(for: resource, toFile: dest, options: options) { error in
      if let error {
        try? fm.removeItem(at: slot)
        MediaFailure.from(error, size: size, other: .notDownloaded).reject(reject); return
      }
      resolve(dest.path)
    }
  }

  /// Describe the picked items as JSON text. This reads no file bytes and
  /// does not ask for Photos access.
  private func describeMedia(_ results: [PHPickerResult]) -> String? {
    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    var assets: [String: PHAsset] = [:]
    if status == .authorized || status == .limited {
      let ids = results.compactMap { $0.assetIdentifier }
      PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
        .enumerateObjects { asset, _, _ in assets[asset.localIdentifier] = asset }
    }
    var items: [[String: Any]] = []
    var found: [String: NSItemProvider] = [:]
    for r in results {
      let token = r.assetIdentifier ?? "provider:" + UUID().uuidString
      found[token] = r.itemProvider
      var size: Any = NSNull()
      if let asset = assets[token], let resource = Self.originalResource(asset),
         let n = Self.resourceSize(resource) {
        size = n
      }
      items.append(["token": token, "name": Self.mediaName(r.itemProvider), "size": size])
    }
    mediaLock.lock()
    mediaProviders.merge(found) { _, new in new }
    mediaLock.unlock()
    DaakThumb.noteTokens(items.compactMap { $0["token"] as? String })
    guard let data = try? JSONSerialization.data(withJSONObject: items) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// A new slot `<caches>/daak-send/<uuid>`. The caller makes the folder.
  /// DaakFsPaths sweeps and discards under the same root.
  static func newSendSlot() -> URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("daak-send", isDirectory: true)
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
  }

  /// The first registered type that is an image or a movie.
  static func mediaType(_ provider: NSItemProvider) -> String? {
    provider.registeredTypeIdentifiers.first { id in
      guard let type = UTType(id) else { return false }
      return type.conforms(to: .image) || type.conforms(to: .movie)
    }
  }

  /// The suggested name plus the extension of the media type, cleaned.
  static func mediaName(_ provider: NSItemProvider) -> String {
    let base = provider.suggestedName ?? "media"
    guard let type = mediaType(provider),
          let ext = UTType(type)?.preferredFilenameExtension,
          (base as NSString).pathExtension.lowercased() != ext.lowercased()
    else { return safeLeaf(base) }
    return safeLeaf(base + "." + ext)
  }

  /// The current photo or video of an asset. An edited asset has a full size
  /// render, and the provider path with .current sends that render. So the
  /// render comes first. An unedited asset has only .photo or .video.
  static func originalResource(in all: [PHAssetResource]) -> PHAssetResource? {
    let order: [PHAssetResourceType] = [.fullSizePhoto, .fullSizeVideo, .photo, .video]
    for type in order {
      if let found = all.first(where: { $0.type == type }) { return found }
    }
    return nil
  }

  /// The same choice, for an asset. It reads the resource list of the asset.
  static func originalResource(_ asset: PHAsset) -> PHAssetResource? {
    originalResource(in: PHAssetResource.assetResources(for: asset))
  }

  /// The size of the file, or nil. A size of 0 gives nil, so the plan counts
  /// its default size. `fileSize` is not a documented
  /// key. value(forKey:) raises an Objective-C exception for an unknown key,
  /// and Swift cannot catch it. So the getter is checked first.
  static func resourceSize(_ resource: PHAssetResource) -> Int64? {
    guard resource.responds(to: NSSelectorFromString("fileSize")) else { return nil }
    return ((resource.value(forKey: "fileSize") as? NSNumber)?.int64Value).flatMap { $0 > 0 ? $0 : nil }
  }

  /// Clean one file name. The rule is the same as Android ShareInbox.safeLeaf:
  /// keep the last path part, replace control characters and `/:*?"<>|\` with
  /// `_`, and cut to maxLeafBytes of UTF-8. A short extension stays. An empty
  /// result gives `media`.
  static func safeLeaf(_ name: String) -> String {
    let leaf = name.split(separator: "/", omittingEmptySubsequences: false).last
      .map { $0.split(separator: "\\", omittingEmptySubsequences: false).last.map(String.init) ?? "" } ?? ""
    let bad = Set("/:*?\"<>|\\".unicodeScalars)
    var scalars = String.UnicodeScalarView()
    for s in leaf.unicodeScalars {
      scalars.append(s.value < 0x20 || bad.contains(s) ? "_" : s)
    }
    let cleaned = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.isEmpty || cleaned == "." || cleaned == ".." { return "media" }
    if cleaned.utf8.count <= maxLeafBytes { return cleaned }
    var ext = ""
    if let dot = cleaned.lastIndex(of: "."), dot > cleaned.startIndex {
      let candidate = String(cleaned[dot...])
      if candidate.count - 1 <= maxExtChars { ext = candidate }
    }
    let stem = cleaned.dropLast(ext.count)
    let budget = maxLeafBytes - ext.utf8.count
    var out = ""
    var used = 0
    for c in stem {
      let n = String(c).utf8.count
      if used + n > budget { break }
      out.append(c)
      used += n
    }
    return out + ext
  }

  /// iOS holds no URI grants for picked media, so nothing is released. The
  /// Spec is a shared contract, so the method must exist.
  @objc func releaseMedia(_ tokensJson: String,
                          resolve: @escaping RCTPromiseResolveBlock,
                          reject: @escaping RCTPromiseRejectBlock) {
    resolve(nil)
  }

  // App Group drain. Moves staged bytes OUT of the share-inbox and into the
  // app's Documents dir. It does NOT send: the engine outbox owns sending.
  @objc func consumePendingInbox(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    let fm = FileManager.default
    guard let container = fm.containerURL(forSecurityApplicationGroupIdentifier: "group.dev.darshit.daak") else {
      resolve("[]")
      return
    }
    let inbox = container.appendingPathComponent("share-inbox", isDirectory: true)
    // Batches have their own subdir so a staged payload file can never be read
    // as metadata. A suffix filter cannot do this: a shared "report.batch" is
    // staged as "<uuid>-report.batch". Scanned non-recursively.
    let batchDir = inbox.appendingPathComponent("batches", isDirectory: true)
    let batches = ((try? fm.contentsOfDirectory(at: batchDir, includingPropertiesForKeys: nil)) ?? [])
    var merged: [[String: String]] = []
    for batch in batches {
      // Delete ONLY after a successful parse: a batch we cannot read holds the
      // only copy of the user's files, so it stays put for a later drain.
      guard let data = try? Data(contentsOf: batch),
            let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: String]]
      else { continue }
      // A file item whose move FAILED is still described only by this batch:
      // the relative staged path is meaningless to JS (it has no App Group
      // container URL). Deleting the batch would therefore destroy the last
      // pointer to bytes nothing else can find. So the batch is kept until
      // every file in it has landed in Documents, and its already-moved items
      // are still reported (moveItem is skipped next time for a missing src).
      var allFilesMoved = true
      for var item in arr {
        if item["kind"] == "file", let rel = item["path"],
           let docs = try? fm.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true) {
          let src = inbox.appendingPathComponent(rel)
          let dest = docs.appendingPathComponent(rel)
          let moved: Bool
          if !fm.fileExists(atPath: src.path) && fm.fileExists(atPath: dest.path) {
            // Already moved by an earlier drain that could not retire the batch.
            // The absolute path is the whole reason this can be recognised.
            moved = true
          } else if fm.fileExists(atPath: dest.path) {
            // moveItem fails when dest already exists, so replace instead.
            moved = (try? fm.replaceItemAt(dest, withItemAt: src)) != nil
          } else {
            moved = (try? fm.moveItem(at: src, to: dest)) != nil
          }
          if moved {
            item["path"] = dest.path
          } else {
            allFilesMoved = false
          }
        }
        merged.append(item)
      }
      // ponytail: a file that can never move (disk full, bad Documents path)
      // pins this batch forever and its already-moved items are re-handed to JS
      // on every drain, which becomes duplicate outbox entries once a consumer
      // with no dedupe lands. No byte loss is the deliberate priority here.
      // Upgrade in Tasks 7/9/11: rewrite item["path"] to the absolute dest.path
      // back into the batch so a retry is idempotent, or retire a batch whose
      // only residue is permanently-failed items.
      if allFilesMoved { try? fm.removeItem(at: batch) }
    }
    let json = (try? JSONSerialization.data(withJSONObject: merged)).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
    resolve(json)
  }

  /// Drains ONLY `share-inbox/intent-sends/` (R25). A sibling directory of
  /// `batches/`, listed non-recursively, so it physically cannot see or delete
  /// the metadata naming a staged text/file share. consumePendingInbox above is
  /// all-or-nothing by design and stays that way: nothing routes a text/file
  /// item until Task 11, so a drain from the send path would orphan the bytes.
  @objc func consumeIntentSends(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    let fm = FileManager.default
    guard let container = fm.containerURL(forSecurityApplicationGroupIdentifier: "group.dev.darshit.daak") else {
      resolve("[]")
      return
    }
    let dir = container.appendingPathComponent("share-inbox/intent-sends", isDirectory: true)
    var merged: [[String: String]] = []
    // Non-recursive, and only the `.json` rename target: a process killed
    // mid-write leaves a `.tmp` that must never be read as a real item.
    let files = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
    for f in files where f.pathExtension == "json" {
      // Delete only after a successful parse, so a corrupt file is retried
      // rather than dropped on the floor.
      guard let data = try? Data(contentsOf: f),
            let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: String]]
      else { continue }
      merged.append(contentsOf: arr)
      try? fm.removeItem(at: f)
    }
    let json = (try? JSONSerialization.data(withJSONObject: merged)).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
    resolve(json)
  }

  /// The ONLY writer of the App Group `pairedDevices` key (R26). iOS has no
  /// dynamic shortcuts, so the shortcut half of this method is a no-op here;
  /// publishing the peer list here is what makes DaakIntentBridge answer Siri's
  /// entity query without booting Rust. Kept as a conforming implementation
  /// because the Spec is a shared contract -- leaving it out is a compile error.
  @objc func updateShortcutTargets(_ devicesJson: String,
                                   resolve: @escaping RCTPromiseResolveBlock,
                                   reject: @escaping RCTPromiseRejectBlock) {
    guard let data = devicesJson.data(using: .utf8),
          let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: String]]
    else {
      reject("E_SHORTCUTS", "devicesJson is not a JSON array of {deviceId,name}", nil)
      return
    }
    // Store JSON DATA, never the array itself. UserDefaults stores a Swift
    // [[String:String]] as a plist ARRAY, and DaakIntentBridge reads it back
    // with data(forKey:) -- which is nil for a plist array, because that is not
    // a Data value. The pair was compiled and run: the plist-array writer makes
    // devices() return [] unconditionally, i.e. Siri sees zero devices. This
    // exact data(forKey:) + JSONSerialization round-trip is what fixes it.
    // `[]` is a real answer: an unpaired peer must stop being offered to Siri.
    guard let data = try? JSONSerialization.data(withJSONObject: arr) else {
      reject("E_SHORTCUTS", "devicesJson is not JSON-serializable", nil)
      return
    }
    UserDefaults(suiteName: "group.dev.darshit.daak")?.set(data, forKey: "pairedDevices")
    resolve(nil)
  }

  private static func rootViewController() -> UIViewController? {
    UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.keyWindow }
      .first?.rootViewController
  }
}

extension DaakShare: PHPickerViewControllerDelegate {
  /// The system calls this on the main thread for a pick and for a cancel.
  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    mediaPicker = nil
    guard let resolve = mediaResolve, let reject = mediaReject else { return }
    mediaResolve = nil
    mediaReject = nil
    if results.isEmpty { resolve("[]"); return }
    // A cut list sends fewer items than the user picked, in silence.
    if results.count > Self.maxMedia {
      reject("E_TOO_MANY", "too many items; pick fewer", nil); return
    }
    // The size lookup reads the Photos library. It must not block the main thread.
    DispatchQueue.global(qos: .userInitiated).async {
      if let json = self.describeMedia(results) {
        resolve(json)
      } else {
        reject("E_PICK", "the media selection could not be read", nil)
      }
    }
  }
}

/// Why a media materialize stopped. JS reads the reject code and message.
/// No message holds a name, a token, or a path.
enum MediaFailure: Error {
  case noSpace(Int64)
  case sourceGone
  case notDownloaded
  case failed

  /// A full disk gives noSpace with the item size plus mediaMargin, or 0 for
  /// an unknown size. Any other error gives `other`.
  static func from(_ error: Error, size: Int64?, other: MediaFailure) -> MediaFailure {
    let e = error as NSError
    let under = e.userInfo[NSUnderlyingErrorKey] as? NSError
    let full = (e.domain == NSCocoaErrorDomain && e.code == NSFileWriteOutOfSpaceError)
      || (e.domain == NSPOSIXErrorDomain && e.code == Int(ENOSPC))
      || (under?.domain == NSPOSIXErrorDomain && under?.code == Int(ENOSPC))
    return full ? .noSpace(size.map { $0 + DaakShare.mediaMargin } ?? 0) : other
  }

  func reject(_ reject: RCTPromiseRejectBlock) {
    switch self {
    case .noSpace(let needed): reject("NO_SPACE", "NO_SPACE:\(needed)", nil)
    case .sourceGone: reject("E_SOURCE_GONE", "E_SOURCE_GONE", nil)
    case .notDownloaded: reject("NOT_DOWNLOADED", "NOT_DOWNLOADED", nil)
    case .failed: reject("E_MATERIALIZE", "Daak could not prepare a file for sending.", nil)
    }
  }
}

private var documentPickerDelegateKey: UInt8 = 0

final class DocumentPickerDelegate: NSObject, UIDocumentPickerDelegate {
  let resolve: RCTPromiseResolveBlock
  let reject: RCTPromiseRejectBlock
  init(resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    self.resolve = resolve; self.reject = reject
  }
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    resolve(urls.map { $0.path })
  }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { resolve([]) }
}

private var folderPickerDelegateKey: UInt8 = 0

/// Why a folder copy stopped. JS reads the reject message.
enum FolderCopyError: Error {
  case noSpace(Int64)
  case empty
  /// An iCloud Drive file in the tree is not on the device.
  case notDownloaded
}

final class FolderPickerDelegate: NSObject, UIDocumentPickerDelegate {
  let resolve: RCTPromiseResolveBlock
  let reject: RCTPromiseRejectBlock
  init(resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    self.resolve = resolve; self.reject = reject
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let folder = urls.first else { resolve(nil); return }
    let resolve = self.resolve
    let reject = self.reject
    // The copy can take minutes. It must not block the main thread.
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        resolve(try Self.copyPickedFolder(folder).path)
      } catch {
        Self.rejectCopy(error, reject)
      }
    }
  }

  /// Reject with the code of a failed copy. The message holds no path.
  static func rejectCopy(_ error: Error, _ reject: RCTPromiseRejectBlock) {
    switch error {
    case FolderCopyError.noSpace(let needed):
      reject("NO_SPACE", "NO_SPACE:\(needed)", nil)
    case FolderCopyError.empty:
      reject("EMPTY", "EMPTY", nil)
    case FolderCopyError.notDownloaded:
      reject("NOT_DOWNLOADED", "NOT_DOWNLOADED", nil)
    default:
      NSLog("Daak: E_COPY: the picked folder could not be copied (\((error as NSError).domain) \((error as NSError).code))")
      reject("E_COPY", "the folder could not be copied", nil)
    }
  }

  // Cancel starts no copy, so nothing is on disk to delete.
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { resolve(nil) }

  /// One item of the picked tree. `parts` is the path below the picked folder.
  struct Entry {
    let src: URL
    let parts: [String]
    let isDir: Bool
    let size: Int64
  }

  /// Copy the tree below `folder` into a new slot in `<caches>/daak-send`.
  /// The copy is file by file with `copyItem`, which streams or clones on disk.
  /// No file goes into memory. Any failure deletes the slot.
  static func copyPickedFolder(_ folder: URL) throws -> URL {
    let opened = folder.startAccessingSecurityScopedResource()
    defer { if opened { folder.stopAccessingSecurityScopedResource() } }
    let fm = FileManager.default
    let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    let slot = DaakShare.newSendSlot()
    let dest = slot.appendingPathComponent(folder.lastPathComponent, isDirectory: true)
    do {
      var entries: [Entry] = []
      try listTree(folder, parts: [], into: &entries)
      let files = entries.filter { !$0.isDir }
      if files.isEmpty { throw FolderCopyError.empty }
      let total = files.reduce(Int64(0)) { $0 + $1.size }
      let needed = Int64((Double(total) * 1.1).rounded(.up))
      let free = (try? caches.resourceValues(
        forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
        .volumeAvailableCapacityForImportantUsage
      // An unknown free space is not a refusal. A full disk fails the copy.
      if let free, free < needed { throw FolderCopyError.noSpace(needed) }
      try fm.createDirectory(at: dest, withIntermediateDirectories: true)
      // listTree puts each folder before its contents, so a parent exists.
      for entry in entries {
        let target = entry.parts.reduce(dest) { $0.appendingPathComponent($1) }
        if entry.isDir {
          try fm.createDirectory(at: target, withIntermediateDirectories: true)
        } else {
          try fm.copyItem(at: entry.src, to: target)
        }
      }
      return dest
    } catch {
      try? fm.removeItem(at: slot)
      throw error
    }
  }

  /// True for the hidden placeholder `.<name>.icloud` that iOS shows for an
  /// iCloud Drive file that is not on the device.
  static func isICloudPlaceholder(_ name: String) -> Bool {
    name.range(of: #"^\.(.+)\.icloud$"#, options: .regularExpression) != nil
  }

  /// List every folder and regular file below `dir`, hidden files included.
  /// A symlink is skipped, so the copy cannot leave the picked tree.
  /// An unreadable folder throws, so a copy never misses files in silence.
  /// An iCloud placeholder throws `notDownloaded`. A copy of it sends the
  /// placeholder and not the file. The listing runs before the first write,
  /// so this refusal leaves nothing on disk.
  static func listTree(_ dir: URL, parts: [String], into out: inout [Entry]) throws {
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey]
    let children = try FileManager.default.contentsOfDirectory(
      at: dir, includingPropertiesForKeys: Array(keys), options: [])
    for child in children {
      if isICloudPlaceholder(child.lastPathComponent) { throw FolderCopyError.notDownloaded }
      let v = try child.resourceValues(forKeys: keys)
      if v.isSymbolicLink == true { continue }
      let p = parts + [child.lastPathComponent]
      if v.isDirectory == true {
        out.append(Entry(src: child, parts: p, isDir: true, size: 0))
        try listTree(child, parts: p, into: &out)
      } else if v.isRegularFile == true {
        out.append(Entry(src: child, parts: p, isDir: false, size: Int64(v.fileSize ?? 0)))
      }
    }
  }
}

private var mergedPickerDelegateKey: UInt8 = 0

/// The delegate of `pickFilesOrFolders`. iOS gives a folder and a file in the
/// same list, so each URL is sorted by its directory flag.
final class MergedPickerDelegate: NSObject, UIDocumentPickerDelegate {
  let resolve: RCTPromiseResolveBlock
  let reject: RCTPromiseRejectBlock
  init(resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    self.resolve = resolve; self.reject = reject
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    if urls.isEmpty { resolve(Self.json([], [])); return }
    let resolve = self.resolve
    let reject = self.reject
    // The copy can take minutes. It must not block the main thread.
    DispatchQueue.global(qos: .userInitiated).async {
      let fm = FileManager.default
      var files: [String] = []
      var folders: [String] = []
      // The slot of each copy, so a failure deletes all of them.
      var made: [URL] = []
      do {
        for url in urls {
          if Self.isFolder(url) {
            let copy = try FolderPickerDelegate.copyPickedFolder(url)
            made.append(copy.deletingLastPathComponent())
            folders.append(copy.path)
          } else if let copy = try Self.copyPickedFile(url) {
            made.append(copy.deletingLastPathComponent())
            files.append(copy.path)
          }
        }
        resolve(Self.json(files, folders))
      } catch {
        made.forEach { try? fm.removeItem(at: $0) }
        FolderPickerDelegate.rejectCopy(error, reject)
      }
    }
  }

  // Cancel starts no copy, so nothing is on disk to delete.
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { resolve(nil) }

  /// True for a folder. The scope opens for the read and closes after it.
  static func isFolder(_ url: URL) -> Bool {
    let opened = url.startAccessingSecurityScopedResource()
    defer { if opened { url.stopAccessingSecurityScopedResource() } }
    let v = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
    if v?.isSymbolicLink == true { return false }
    return v?.isDirectory == true
  }

  /// Copy one picked file into `<caches>/daak-send/<uuid>/<name>`. Returns nil
  /// for a symlink or an item that is not a regular file, so the copy cannot
  /// leave the picked item. An iCloud placeholder throws `notDownloaded`.
  /// Any failure deletes the slot.
  static func copyPickedFile(_ file: URL) throws -> URL? {
    let opened = file.startAccessingSecurityScopedResource()
    defer { if opened { file.stopAccessingSecurityScopedResource() } }
    let fm = FileManager.default
    if FolderPickerDelegate.isICloudPlaceholder(file.lastPathComponent) { throw FolderCopyError.notDownloaded }
    let v = try file.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey])
    if v.isSymbolicLink == true || v.isRegularFile != true { return nil }
    let size = Int64(v.fileSize ?? 0)
    let needed = Int64((Double(size) * 1.1).rounded(.up))
    let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    let free = (try? caches.resourceValues(
      forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
      .volumeAvailableCapacityForImportantUsage
    // An unknown free space is not a refusal. A full disk fails the copy.
    if let free, free < needed { throw FolderCopyError.noSpace(needed) }
    let slot = DaakShare.newSendSlot()
    do {
      try fm.createDirectory(at: slot, withIntermediateDirectories: true)
      let target = slot.appendingPathComponent(DaakShare.safeLeaf(file.lastPathComponent))
      try fm.copyItem(at: file, to: target)
      return target
    } catch {
      try? fm.removeItem(at: slot)
      throw error
    }
  }

  /// The JSON text of the result. JavaScript reads it with `parsePicked`.
  static func json(_ files: [String], _ folders: [String]) -> String? {
    guard let data = try? JSONSerialization.data(withJSONObject: ["files": files, "folders": folders]) else { return nil }
    return String(data: data, encoding: .utf8)
  }
}

// MARK: - Albums

/// The album methods (spec section 7). The code is in this file and not in a
/// new file, because a new file needs `pod install` before Xcode compiles it.
///
/// Access: PhotoKit has two levels. `.addOnly` cannot read. `.readWrite` is the
/// only level that reads the library. Daak uses it to READ only. No code here
/// writes to the library or deletes from it.
///
/// No call here logs a name, an identifier, or a path.
extension DaakShare {
  /// The token prefix of the paired video of a Live Photo. A PhotoKit local
  /// identifier never starts with it.
  static let liveVideoPrefix = "live-video:"
  /// At most this count of iCloud probes run at one time. It is
  /// MAX_OPEN_HANDLES in `packages/platform/src/albums.ts`.
  static let maxOpenProbes = 16
  /// A probe with no answer in this time counts as "not known".
  static let probeDeadline: TimeInterval = 10
  /// The whole probe of one album stops after this time. A resource with no
  /// answer by then counts as "not known".
  static let probeTotalDeadline: TimeInterval = 30

  /// The smart albums of the list. Hidden and Recently Deleted are not in it.
  static let smartAlbums: [PHAssetCollectionSubtype] = [
    .smartAlbumUserLibrary, .smartAlbumFavorites, .smartAlbumRecentlyAdded,
    .smartAlbumVideos, .smartAlbumSelfPortraits, .smartAlbumLivePhotos,
    .smartAlbumScreenshots, .smartAlbumPanoramas, .smartAlbumBursts,
    .smartAlbumSlomoVideos, .smartAlbumTimelapses, .smartAlbumDepthEffect,
    .smartAlbumLongExposures, .smartAlbumAnimated, .smartAlbumRAW,
  ]

  /// One file of an album: a photo, a video, or the video of a Live Photo.
  struct AlbumItem {
    let token: String
    let name: String
    let resource: PHAssetResource
  }

  /// The JavaScript state word. `notDetermined` gives `denied`: JavaScript has
  /// no "not asked" state, and `requestAlbumAccess` asks.
  static func albumState(_ status: PHAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "full"
    case .limited: return "limited"
    default: return "denied"
    }
  }

  static func canReadAlbums() -> Bool {
    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    return status == .authorized || status == .limited
  }

  /// The access state. It reads the status only and never asks the user.
  @objc func albumAccess(_ resolve: @escaping RCTPromiseResolveBlock,
                         reject: @escaping RCTPromiseRejectBlock) {
    resolve(Self.albumState(PHPhotoLibrary.authorizationStatus(for: .readWrite)))
  }

  /// Ask for read access. The system shows the prompt only when the user was
  /// never asked. Otherwise it gives the current status at once.
  @objc func requestAlbumAccess(_ resolve: @escaping RCTPromiseResolveBlock,
                                reject: @escaping RCTPromiseRejectBlock) {
    PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
      resolve(Self.albumState(status))
    }
  }

  /// The albums as JSON text: `[{ id, name, count, bytes, coverUri? }]`.
  /// `coverUri` is a `file://` URI of a small JPEG of the newest item. It is
  /// left out when the item has no local copy or the cover work ran past 4 s. `count` is the
  /// count of refs that albumRefs gives: each photo or video, plus 1 for each
  /// Live Photo (its video). An album with no photo and no video has count 0.
  /// Under limited access PhotoKit gives only the allowed assets. `[]` without
  /// access. `bytes` is always 0 (unknown): a byte sum reads the resources of
  /// every asset, and that takes too long on a large library. The UI hides a
  /// size of 0. The cost of this call is 2 fetch counts for each album.
  @objc func listAlbums(_ resolve: @escaping RCTPromiseResolveBlock,
                        reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard Self.canReadAlbums() else { resolve("[]"); return }
      var out: [[String: Any]] = []
      // The cover work stops at this time. Later albums have no cover.
      let coverDeadline = Date().addingTimeInterval(DaakThumb.coverTotalDeadline)
      for collection in Self.albumCollections() {
        let assets = Self.fetchMedia(in: collection).count
        let live = Self.fetchMedia(in: collection, liveOnly: true).count
        var row: [String: Any] = [
          "id": collection.localIdentifier,
          "name": collection.localizedTitle ?? "Album",
          "count": assets + live,
          "bytes": 0,
        ]
        if let cover = DaakThumb.albumCover(collection, until: coverDeadline) {
          row["coverUri"] = cover
        }
        out.append(row)
      }
      resolve(Self.albumJSON(out))
    }
  }

  /// The items of one album as media refs: `[{ token, name, size, iCloud? }]`.
  /// Each token goes to `materialize`, the same path as a picked photo. An
  /// unknown album id gives `[]`. With `skipICloud`, an item that is only in
  /// iCloud is left out. The probe never downloads.
  @objc func albumRefs(_ albumId: String, skipICloud: Bool,
                       resolve: @escaping RCTPromiseResolveBlock,
                       reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard Self.canReadAlbums(),
            let collection = PHAssetCollection.fetchAssetCollections(
              withLocalIdentifiers: [albumId], options: nil).firstObject
      else { resolve("[]"); return }
      var items: [AlbumItem] = []
      Self.fetchMedia(in: collection).enumerateObjects { asset, _, _ in
        items.append(contentsOf: Self.albumItems(asset))
      }
      let local = Self.probeLocal(items.map { $0.resource })
      var out: [[String: Any]] = []
      for (i, item) in items.enumerated() {
        // Only a clear "needs the network" answer is iCloud. An unknown answer
        // is not: materialize then downloads it or rejects NOT_DOWNLOADED.
        let iCloud = local[i] == false
        if iCloud && skipICloud { continue }
        var ref: [String: Any] = [
          "token": item.token,
          "name": item.name,
          "size": Self.resourceSize(item.resource).map { $0 as Any } ?? NSNull(),
        ]
        if iCloud { ref["iCloud"] = true }
        out.append(ref)
      }
      DaakThumb.noteTokens(out.compactMap { $0["token"] as? String })
      resolve(Self.albumJSON(out))
    }
  }

  static func albumJSON(_ value: [[String: Any]]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return "[]" }
    return String(data: data, encoding: .utf8) ?? "[]"
  }

  /// The smart albums of `smartAlbums`, then the albums that the user made.
  static func albumCollections() -> [PHAssetCollection] {
    var out: [PHAssetCollection] = []
    for subtype in smartAlbums {
      PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: subtype, options: nil)
        .enumerateObjects { c, _, _ in out.append(c) }
    }
    PHAssetCollection.fetchAssetCollections(with: .album, subtype: .albumRegular, options: nil)
      .enumerateObjects { c, _, _ in out.append(c) }
    return out
  }

  /// The photos and videos of an album, newest first. Hidden assets are not in
  /// it. With `liveOnly`, only the Live Photos (for the count of listAlbums).
  static func fetchMedia(in collection: PHAssetCollection, liveOnly: Bool = false) -> PHFetchResult<PHAsset> {
    let options = PHFetchOptions()
    let media = NSPredicate(
      format: "mediaType == %d OR mediaType == %d",
      PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue)
    options.predicate = liveOnly
      ? NSCompoundPredicate(andPredicateWithSubpredicates: [
          media, NSPredicate(format: "(mediaSubtypes & %d) != 0", PHAssetMediaSubtype.photoLive.rawValue)])
      : media
    options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
    return PHAsset.fetchAssets(in: collection, options: options)
  }

  /// The files of one asset. A Live Photo gives the still image and the paired
  /// video. An edited asset gives its edited version (see originalResource).
  static func albumItems(_ asset: PHAsset) -> [AlbumItem] {
    // One read of the resource list for each asset.
    let all = PHAssetResource.assetResources(for: asset)
    var items: [AlbumItem] = []
    if let still = originalResource(in: all) {
      items.append(AlbumItem(token: asset.localIdentifier,
                             name: safeLeaf(assetFileName(still, among: all)), resource: still))
    }
    if asset.mediaSubtypes.contains(.photoLive), let video = pairedVideoResource(in: all) {
      items.append(AlbumItem(token: liveVideoPrefix + asset.localIdentifier,
                             name: safeLeaf(assetFileName(video, among: all)), resource: video))
    }
    return items
  }

  /// The video of a Live Photo. An edited Live Photo gives its edited video.
  static func pairedVideoResource(_ asset: PHAsset) -> PHAssetResource? {
    pairedVideoResource(in: PHAssetResource.assetResources(for: asset))
  }

  static func pairedVideoResource(in all: [PHAssetResource]) -> PHAssetResource? {
    let order: [PHAssetResourceType] = [.fullSizePairedVideo, .pairedVideo]
    for type in order {
      if let found = all.first(where: { $0.type == type }) { return found }
    }
    return nil
  }

  /// The file name of a resource. An edited resource has the name
  /// `FullSizeRender`, so the name of the unedited resource gives the stem.
  /// The extension comes from the resource that is sent.
  static func assetFileName(_ resource: PHAssetResource, among all: [PHAssetResource]) -> String {
    let video = resource.type == .pairedVideo || resource.type == .fullSizePairedVideo
    let baseTypes: [PHAssetResourceType] = video ? [.pairedVideo] : [.photo, .video]
    let base = all.first(where: { baseTypes.contains($0.type) })?.originalFilename ?? resource.originalFilename
    let ext = (resource.originalFilename as NSString).pathExtension
    if ext.isEmpty { return base }
    return (base as NSString).deletingPathExtension + "." + ext
  }

  /// For each resource: true when its bytes are on the device, false when
  /// PhotoKit needs the network (an iCloud-only item), nil when not known.
  /// At most maxOpenProbes requests are open at one time. This blocks the
  /// caller, so it must run off the main thread. The whole probe stops after
  /// probeTotalDeadline. A resource with no answer by then stays nil, and
  /// albumRefs treats nil as local: nothing is skipped by mistake.
  static func probeLocal(_ resources: [PHAssetResource]) -> [Bool?] {
    var results = [Bool?](repeating: nil, count: resources.count)
    let lock = NSLock()
    let gate = DispatchSemaphore(value: maxOpenProbes)
    let group = DispatchGroup()
    let end = DispatchTime.now() + probeTotalDeadline
    for (i, resource) in resources.enumerated() {
      // A free slot after the deadline does not start a probe.
      if DispatchTime.now() >= end { break }
      if gate.wait(timeout: end) == .timedOut { break }
      group.enter()
      probe(resource) { answer in
        lock.lock()
        results[i] = answer
        lock.unlock()
        gate.signal()
        group.leave()
      }
    }
    // A probe that answers after this writes under the lock. The copy below
    // is taken under the lock, so it does not see a half write.
    _ = group.wait(timeout: end)
    lock.lock()
    let out = results
    lock.unlock()
    return out
  }

  /// The state of one probe. `lock` guards every field.
  final class Probe {
    let lock = NSLock()
    var settled = false
    var id: PHAssetResourceDataRequestID?
    var cancelWanted = false
  }

  /// The documented check: a data request with network access off. The first
  /// bytes mean the item is on the device, and the request stops there. The
  /// error `networkAccessRequired` means the item is only in iCloud. Calls
  /// `done` exactly once, also at the deadline.
  static func probe(_ resource: PHAssetResource, done: @escaping (Bool?) -> Void) {
    let manager = PHAssetResourceManager.default()
    let options = PHAssetResourceRequestOptions()
    // The probe never downloads. A download leaves the LAN.
    options.isNetworkAccessAllowed = false
    let state = Probe()
    let finish: (Bool?) -> Void = { answer in
      state.lock.lock()
      let first = !state.settled
      state.settled = true
      state.lock.unlock()
      if first { done(answer) }
    }
    let id = manager.requestData(for: resource, options: options, dataReceivedHandler: { _ in
      state.lock.lock()
      let id = state.id
      if id == nil { state.cancelWanted = true }
      state.lock.unlock()
      if let id { manager.cancelDataRequest(id) }
      finish(true)
    }, completionHandler: { error in
      guard let error else { return finish(true) }
      let e = error as NSError
      let remote = e.domain == PHPhotosErrorDomain && e.code == PHPhotosError.Code.networkAccessRequired.rawValue
      finish(remote ? false : nil)
    })
    state.lock.lock()
    state.id = id
    let cancel = state.cancelWanted
    state.lock.unlock()
    if cancel { manager.cancelDataRequest(id) }
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + probeDeadline) {
      state.lock.lock()
      let open = !state.settled
      state.lock.unlock()
      if open { manager.cancelDataRequest(id) }
      finish(nil)
    }
  }
}

// MARK: - Thumbnails

extension DaakShare {
  /// A JPEG thumbnail of `path` in `<caches>/thumbs`, as a `file://` URI, or
  /// null. DaakThumb holds the rules. Each failure resolves null, so the UI
  /// shows the extension tile. This never rejects and logs nothing, because a
  /// path is user data.
  @objc func makeThumbnail(_ path: String,
                           resolve: @escaping RCTPromiseResolveBlock,
                           reject: @escaping RCTPromiseRejectBlock) {
    let provider: (String) -> NSItemProvider? = { token in
      self.mediaLock.lock()
      defer { self.mediaLock.unlock() }
      return self.mediaProviders[token]
    }
    DaakThumb.make(path, provider: provider) { resolve($0 ?? NSNull()) }
  }

  /// Deletes one thumbnail of a notification whose transfer is gone (Task 3).
  /// DaakThumb.discard holds the rules. It always resolves null.
  @objc func discardThumbnail(_ path: String,
                              resolve: @escaping RCTPromiseResolveBlock,
                              reject: @escaping RCTPromiseRejectBlock) {
    DaakThumb.discard(path)
    resolve(NSNull())
  }
}

/// The rules of makeThumbnail. Android has the same rules in ThumbPath.kt, and
/// macOS has them in RNShare.mm. Keep the three in step.
enum DaakThumb {
  /// The decoder refuses an image above this count of pixels.
  static let maxPixels = 64_000_000
  /// The decoder refuses an image file larger than 256 MiB.
  static let maxImageBytes: Int64 = 256 * 1024 * 1024
  /// The long side of a thumbnail, in pixels.
  static let maxSide = 256
  /// A decode that takes longer than this resolves null.
  static let deadline: TimeInterval = 5
  /// At most this count of decodes run at one time, also after a deadline.
  static let maxDecodes = 3
  private static let queue = DispatchQueue(
    label: "dev.darshit.daak.thumb", qos: .utility, attributes: .concurrent)
  /// The deadline timers. A serial queue of its own, so a busy decode queue
  /// cannot make a deadline late. It also guards each Job.
  private static let timerQueue = DispatchQueue(label: "dev.darshit.daak.thumb.deadline")
  /// One slot for each decode that runs. A decode that passes its deadline
  /// keeps its slot until it really ends, because ImageIO does not stop.
  private static let gate = DispatchSemaphore(value: maxDecodes)

  enum Kind { case image, video }

  /// The state of one call. Read and write it on timerQueue only.
  final class Job {
    var settled = false
    var generator: AVAssetImageGenerator?
  }

  /// Calls `done` once: with the result, or with nil at the deadline. At the
  /// cap, it calls `done(nil)` at once and starts no decode.
  static func make(_ path: String, provider: @escaping (String) -> NSItemProvider? = { _ in nil },
                   done: @escaping (String?) -> Void) {
    guard gate.wait(timeout: .now()) == .success else { return done(nil) }
    let job = Job()
    let finish: (String?) -> Void = { result in
      let first: Bool = timerQueue.sync {
        let first = !job.settled
        job.settled = true
        return first
      }
      if first { done(result) }
    }
    timerQueue.asyncAfter(deadline: .now() + deadline) {
      // The video decode stops here. An image decode runs to its end. The
      // cancel runs OFF this queue: AVFoundation can call the handler inside the
      // cancel, and the handler does a timerQueue.sync.
      let generator = job.generator
      job.generator = nil
      if let generator { queue.async { generator.cancelAllCGImageGeneration() } }
      let first = !job.settled
      job.settled = true
      if first { done(nil) }
    }
    queue.async {
      render(path, provider: provider, job: job) { result in
        finish(result)
        // The decode really ends here, so its slot goes back.
        gate.signal()
      }
    }
  }

  /// Calls `done` exactly once, when the decode really ends.
  private static func render(_ path: String, provider: (String) -> NSItemProvider?, job: Job,
                             done: @escaping (String?) -> Void) {
    let fm = FileManager.default
    let dir = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("thumbs", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    // A token that this module gave out in this process. Any other token is
    // a path and takes the path rules below.
    if isGivenToken(path) {
      return renderToken(path, provider: provider, dir: dir, job: job, done: done)
    }
    // A copy under daak-send has a name from its path alone. The check is
    // lexical, so it runs before any file is read.
    let sendName = sendCopyName(path, sendRoot: sendRoot())
    guard let file = resolve(path) else {
      // The copy is deleted after the send. Its thumbnail stays.
      guard let sendName else { return done(nil) }
      let kept = dir.appendingPathComponent(sendName)
      guard let keptSize = (try? fm.attributesOfItem(atPath: kept.path))?[.size] as? NSNumber,
            keptSize.int64Value > 0
      else { return done(nil) }
      try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: kept.path)
      return done(kept.absoluteString)
    }
    guard let attrs = try? fm.attributesOfItem(atPath: file.path),
          let size = (attrs[.size] as? NSNumber)?.int64Value,
          let mtime = attrs[.modificationDate] as? Date,
          let kind = sniff(header(file))
    else { return done(nil) }
    let millis = Int64((mtime.timeIntervalSince1970 * 1000).rounded())
    let out = dir.appendingPathComponent(sendName ?? cacheName(file.path, size: size, mtime: millis))
    if let made = (try? fm.attributesOfItem(atPath: out.path))?[.size] as? NSNumber,
       made.int64Value > 0 {
      // The sweep deletes a thumbnail that nobody used for 7 days.
      try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: out.path)
      return done(out.absoluteString)
    }
    switch kind {
    case .image:
      guard size <= maxImageBytes, let image = decodeImage(file) else { return done(nil) }
      done(write(image, to: out))
    case .video:
      decodePoster(file, job: job) { image in done(image.flatMap { write($0, to: out) }) }
    }
  }

  /// The most tokens that the set keeps. The oldest token goes first.
  static let maxGivenTokens = 20_000
  private static let tokenLock = NSLock()
  private static var givenSet = Set<String>()
  private static var givenOrder: [String] = []

  /// Records the tokens that pickMedia or albumRefs give to JavaScript.
  static func noteTokens(_ tokens: [String]) {
    tokenLock.lock()
    defer { tokenLock.unlock() }
    for token in tokens where givenSet.insert(token).inserted { givenOrder.append(token) }
    let extra = givenOrder.count - maxGivenTokens
    if extra > 0 {
      for old in givenOrder.prefix(extra) { givenSet.remove(old) }
      givenOrder.removeFirst(extra)
    }
  }

  private static func isGivenToken(_ token: String) -> Bool {
    tokenLock.lock()
    defer { tokenLock.unlock() }
    return givenSet.contains(token)
  }

  /// The cache name of a token thumbnail: 32 hex and `.jpg`.
  static func tokenCacheName(_ token: String) -> String {
    let digest = SHA256.hash(data: Data("token\u{0}\(token)".utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(32)) + ".jpg"
  }

  /// The thumbnail of a token that this module gave out. A failure gives nil.
  private static func renderToken(_ token: String, provider: (String) -> NSItemProvider?,
                                  dir: URL, job: Job, done: @escaping (String?) -> Void) {
    guard isGivenToken(token) else { return done(nil) }
    let fm = FileManager.default
    let out = dir.appendingPathComponent(tokenCacheName(token))
    if let made = (try? fm.attributesOfItem(atPath: out.path))?[.size] as? NSNumber,
       made.int64Value > 0 {
      try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: out.path)
      return done(out.absoluteString)
    }
    if let item = provider(token) {
      renderProvider(item, out: out, job: job, done: done)
    } else if token.hasPrefix("provider:") {
      done(nil)  // A provider token cannot come back after a restart.
    } else {
      done(renderAsset(token, out: out))
    }
  }

  /// A PHAsset token. This never uses the network and never asks for access.
  private static func renderAsset(_ token: String, out: URL) -> String? {
    let id = token.hasPrefix(DaakShare.liveVideoPrefix)
      ? String(token.dropFirst(DaakShare.liveVideoPrefix.count)) : token
    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    guard status == .authorized || status == .limited,
          let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject
    else { return nil }
    let options = PHImageRequestOptions()
    options.isNetworkAccessAllowed = false
    options.isSynchronous = true
    options.deliveryMode = .highQualityFormat
    options.resizeMode = .fast
    var image: UIImage?
    PHImageManager.default().requestImage(
      for: asset, targetSize: CGSize(width: maxSide, height: maxSide),
      contentMode: .aspectFit, options: options) { result, _ in image = result }
    guard let cg = image?.cgImage else { return nil }
    return write(cg, to: out)
  }

  /// A picker item of this process. The system temp copy of the file stays
  /// there. This makes no copy in the app cache.
  private static func renderProvider(_ item: NSItemProvider, out: URL, job: Job,
                                     done: @escaping (String?) -> Void) {
    guard let type = DaakShare.mediaType(item) else { return done(nil) }
    let isVideo = UTType(type)?.conforms(to: .movie) ?? false
    item.loadFileRepresentation(forTypeIdentifier: type) { url, error in
      // The system deletes the temp file when this handler returns.
      guard let url, error == nil else { return done(nil) }
      if isVideo {
        let wait = DispatchSemaphore(value: 0)
        var result: String?
        decodePoster(url, job: job) { image in
          result = image.flatMap { write($0, to: out) }
          wait.signal()
        }
        wait.wait()
        done(result)
      } else {
        done(decodeImage(url).flatMap { write($0, to: out) })
      }
    }
  }

  /// Deletes `<caches>/thumbs/<name>` when `path` (a path or a `file://` URL)
  /// names a cache name (`cacheName`) directly in that dir. Any other path does
  /// nothing.
  static func discard(_ path: String) {
    let url = path.hasPrefix("file://") ? URL(string: path) : URL(fileURLWithPath: path)
    guard let url, url.isFileURL else { return }
    let name = url.lastPathComponent
    guard name.range(of: "^[0-9a-f]{32}\\.jpg$", options: .regularExpression) != nil else { return }
    let fm = FileManager.default
    let dir = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("thumbs", isDirectory: true)
    guard let root = realPath(dir.path),
          realPath(url.deletingLastPathComponent().path) == root
    else { return }
    try? fm.removeItem(at: dir.appendingPathComponent(name))
  }

  /// realpath(3) of an existing path, or nil.
  private static func realPath(_ path: String) -> String? {
    guard let buf = realpath(path, nil) else { return nil }
    defer { free(buf) }
    return String(cString: buf)
  }

  /// `<caches>/daak-send`: the parent of every picked copy.
  private static func sendRoot() -> URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("daak-send", isDirectory: true)
  }

  /// The roots that makeThumbnail reads: the receive store (its `staging` dir is
  /// below it) and the picked copies.
  private static func roots() -> [URL] {
    let fm = FileManager.default
    let docs = fm.urls(for: .documentDirectory, in: .userDomainMask)[0]
    let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    return [
      docs.appendingPathComponent("daak/downloads", isDirectory: true),
      caches.appendingPathComponent("daak-send", isDirectory: true),
    ]
  }

  /// The canonical file of `path`, or nil. The result is a regular file below a
  /// root after the symlinks and the `..` parts are resolved. A path whose last
  /// part is a symlink gives nil. A path with a `quarantine` part gives nil.
  static func resolve(_ path: String) -> URL? {
    guard path.hasPrefix("/") else { return nil }
    let fm = FileManager.default
    // attributesOfItem does not follow a symlink in the last part.
    if (try? fm.attributesOfItem(atPath: path))?[.type] as? FileAttributeType == .typeSymbolicLink {
      return nil
    }
    let canonical = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
    let target = withoutPrivate(canonical.path)
    if target.split(separator: "/").contains("quarantine") { return nil }
    let inside = roots().contains { root in
      let r = withoutPrivate(root.standardizedFileURL.resolvingSymlinksInPath().path)
      return target.hasPrefix(r.hasSuffix("/") ? r : r + "/")
    }
    guard inside,
          (try? fm.attributesOfItem(atPath: canonical.path))?[.type] as? FileAttributeType == .typeRegular
    else { return nil }
    return canonical
  }

  /// `resolvingSymlinksInPath` drops a leading `/private` only for a path that
  /// exists. So drop it on both sides of a compare (see DaakFsPaths).
  private static func withoutPrivate(_ path: String) -> String {
    path.hasPrefix("/private/") ? String(path.dropFirst("/private".count)) : path
  }

  /// `<caches>/thumbs` holds at most this many bytes after each write.
  static let thumbDirCapBytes: Int64 = 10 * 1024 * 1024

  /// The cache name of a copy under `sendRoot` (`<caches>/daak-send`), or nil.
  /// The name comes from the path alone: the uuid folder makes the path unique,
  /// so the name stays the same after the copy is deleted. The check is
  /// lexical, so it reads no file. The path must be absolute, with no NUL and no
  /// `.` or `..` part, and at least a uuid folder and a name below the root. The
  /// root matches by its given path or by its resolved path.
  static func sendCopyName(_ path: String, sendRoot: URL) -> String? {
    guard path.hasPrefix("/"), !path.contains("\u{0}") else { return nil }
    func parts(_ p: String) -> [String] { p.split(separator: "/").map(String.init) }
    let given = parts(path)
    if given.contains("..") || given.contains(".") { return nil }
    var roots = [parts(sendRoot.path)]
    if let real = realPath(sendRoot.path) { roots.append(parts(real)) }
    guard roots.contains(where: { given.count >= $0.count + 2 && Array(given[0..<$0.count]) == $0 })
    else { return nil }
    let digest = SHA256.hash(data: Data("send\u{0}\(given.joined(separator: "/"))".utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(32)) + ".jpg"
  }

  /// Deletes the files of `dir` with the oldest modified time first, until the
  /// files total `cap` bytes or less. It never deletes `keep`. A `.tmp` file is
  /// a write that runs now, so it stays and does not count.
  static func trim(_ dir: URL, cap: Int64, keep: URL) {
    let fm = FileManager.default
    guard let names = try? fm.contentsOfDirectory(atPath: dir.path) else { return }
    var files: [(url: URL, size: Int64, mtime: Date)] = []
    var total: Int64 = 0
    for name in names where !name.hasSuffix(".tmp") {
      let url = dir.appendingPathComponent(name)
      guard let attrs = try? fm.attributesOfItem(atPath: url.path),
            attrs[.type] as? FileAttributeType == .typeRegular
      else { continue }
      let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
      total += size
      files.append((url, size, attrs[.modificationDate] as? Date ?? .distantPast))
    }
    for file in files.sorted(by: { $0.mtime < $1.mtime }) {
      if total <= cap { return }
      if file.url.path == keep.path { continue }
      if (try? fm.removeItem(at: file.url)) != nil { total -= file.size }
    }
  }

  /// The cover work of one listAlbums call stops after this many seconds.
  static let coverTotalDeadline: TimeInterval = 4

  /// The cache name of an album cover. It starts with the word "cover", so it
  /// cannot equal a cacheName or a sendCopyName.
  static func coverName(_ collectionId: String, _ assetId: String, _ modifiedMillis: Int64) -> String {
    let digest = SHA256.hash(data: Data("cover\u{0}\(collectionId)\u{0}\(assetId)\u{0}\(modifiedMillis)".utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(32)) + ".jpg"
  }

  /// The `file://` URI of the cover of `collection`, or nil. The cover is a
  /// JPEG of the newest item. The request reads local data only: it never
  /// downloads from iCloud. After `until` it makes no new cover.
  static func albumCover(_ collection: PHAssetCollection, until: Date) -> String? {
    guard Date() < until,
          let asset = DaakShare.fetchMedia(in: collection).firstObject else { return nil }
    let fm = FileManager.default
    let dir = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("thumbs", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let millis = Int64(((asset.modificationDate ?? .distantPast).timeIntervalSince1970 * 1000).rounded())
    let out = dir.appendingPathComponent(coverName(collection.localIdentifier, asset.localIdentifier, millis))
    if let made = (try? fm.attributesOfItem(atPath: out.path))?[.size] as? NSNumber, made.int64Value > 0 {
      try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: out.path)
      return out.absoluteString
    }
    let options = PHImageRequestOptions()
    options.isNetworkAccessAllowed = false
    options.deliveryMode = .highQualityFormat
    options.isSynchronous = true
    options.resizeMode = .fast
    var image: UIImage?
    PHImageManager.default().requestImage(
      for: asset, targetSize: CGSize(width: maxSide, height: maxSide),
      contentMode: .aspectFill, options: options) { result, _ in image = result }
    guard let cg = image?.cgImage else { return nil }
    return write(cg, to: out)
  }

  /// The first 32 hex digits of SHA-256 over the canonical path, the size, and
  /// the mtime. The name never holds the peer file name.
  static func cacheName(_ path: String, size: Int64, mtime: Int64) -> String {
    let digest = SHA256.hash(data: Data("\(path)\u{0}\(size)\u{0}\(mtime)".utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(32)) + ".jpg"
  }

  static func tooLarge(_ width: Int, _ height: Int) -> Bool {
    width <= 0 || height <= 0 || width * height > maxPixels
  }

  private static func header(_ url: URL) -> [UInt8] {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return [] }
    defer { try? handle.close() }
    return [UInt8]((try? handle.read(upToCount: 12)) ?? Data())
  }

  private static let heifBrands: Set<String> = ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]
  private static let otherImageBrands: Set<String> = ["avif", "avis"]

  /// The type from the first 12 bytes of the file. The file name is not used.
  static func sniff(_ h: [UInt8]) -> Kind? {
    func at(_ i: Int, _ b: [UInt8]) -> Bool { h.count >= i + b.count && Array(h[i..<i + b.count]) == b }
    func ascii(_ i: Int, _ s: String) -> Bool { at(i, Array(s.utf8)) }
    if at(0, [0xFF, 0xD8, 0xFF]) { return .image }
    if at(0, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return .image }
    if ascii(0, "GIF87a") || ascii(0, "GIF89a") { return .image }
    if ascii(0, "RIFF") && ascii(8, "WEBP") { return .image }
    if ascii(4, "ftyp") && h.count >= 12 {
      let brand = String(decoding: h[8..<12], as: UTF8.self)
      if heifBrands.contains(brand) { return .image }
      if otherImageBrands.contains(brand) { return nil }
      return .video
    }
    return nil
  }

  /// The size first, then an ImageIO thumbnail, so a decompression bomb never
  /// gets a full-size buffer.
  private static func decodeImage(_ url: URL) -> CGImage? {
    let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url as CFURL, noCache),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, noCache) as? [CFString: Any],
          let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
          let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
          !tooLarge(w, h)
    else { return nil }
    let opts: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceThumbnailMaxPixelSize: maxSide,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary)
  }

  /// The poster frame of a video. AVFoundation runs it off the main thread.
  private static func decodePoster(_ url: URL, job: Job, done: @escaping (CGImage?) -> Void) {
    // forbidAll: a QuickTime reference movie cannot make AVFoundation read
    // another file. The default allows a local-to-local reference, and that
    // file is not under the path check.
    let asset = AVURLAsset(url: url, options: [
      AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
    ])
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: maxSide, height: maxSide)
    // The deadline can cancel the generator only after it is in the job.
    let late: Bool = timerQueue.sync {
      if job.settled { return true }
      job.generator = generator
      return false
    }
    if late { return done(nil) }
    generator.generateCGImageAsynchronously(for: .zero) { image, _, _ in
      // The closure holds the generator until the frame is ready.
      _ = generator
      done(image)
    }
  }

  /// Write a JPEG (quality 0.7) to a temporary file, then move it to `out`.
  static func write(_ image: CGImage, to out: URL) -> String? {
    let fm = FileManager.default
    let tmp = out.deletingLastPathComponent()
      .appendingPathComponent("\(out.lastPathComponent).\(UUID().uuidString).tmp")
    defer { try? fm.removeItem(at: tmp) }
    guard let dest = CGImageDestinationCreateWithURL(
      tmp as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      dest, image, [kCGImageDestinationLossyCompressionQuality: 0.7] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    // A second call for the same file can win the move. Its file is the same.
    if (try? fm.moveItem(at: tmp, to: out)) == nil && !fm.fileExists(atPath: out.path) { return nil }
    trim(out.deletingLastPathComponent(), cap: thumbDirCapBytes, keep: out)
    return out.absoluteString
  }
}

import XCTest

// DaakTests compiles DaakAppGroup.swift, ThumbPathValidator.swift, and
// NotificationThumbStore.swift directly, as LiveActivityGateTests does. See the
// Task 13b report: the app module cannot be imported from this target.

/// A new empty directory under the test temp dir. The caller deletes it.
private func tempDir(_ name: String) throws -> URL {
  let dir = FileManager.default.temporaryDirectory
    .appendingPathComponent("daak-\(name)-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  return dir
}

private func writeBytes(_ count: Int, to url: URL) throws {
  try FileManager.default.createDirectory(
    at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
  try Data(repeating: 0xAB, count: count).write(to: url)
}

final class NotificationThumbStoreTests: XCTestCase {
  private var root: URL!
  private var container: URL!
  private var thumbs: URL!

  override func setUpWithError() throws {
    root = try tempDir("store")
    container = root.appendingPathComponent("group", isDirectory: true)
    thumbs = root.appendingPathComponent("caches/thumbs", isDirectory: true)
    try FileManager.default.createDirectory(at: container, withIntermediateDirectories: true)
    try writeBytes(1024, to: thumbs.appendingPathComponent("0123456789abcdef0123456789abcdef.jpg"))
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: root)
  }

  private let id = "share:0a1b2c3d:abcdef"
  private var source: String { thumbs.appendingPathComponent("0123456789abcdef0123456789abcdef.jpg").path }
  private var contentDir: URL { container.appendingPathComponent(DaakAppGroup.notificationContentDir) }
  private var json: URL { contentDir.appendingPathComponent(DaakAppGroup.thumbName) }
  private var copy: URL { contentDir.appendingPathComponent(NotificationThumbFile.copyName(for: id)) }

  private func write(_ path: String? = nil, id: String? = nil, title: String = "Daak") -> Bool {
    NotificationThumbStore.write(
      thumbPath: path ?? source, notificationId: id ?? self.id, title: title,
      container: container, thumbsDir: thumbs)
  }

  // Task 3: always on. No setting exists.
  func test_the_store_writes_thumb_json_when_the_App_Group_exists() throws {
    XCTAssertTrue(write())
    XCTAssertTrue(FileManager.default.fileExists(atPath: json.path))
    XCTAssertEqual(try Data(contentsOf: copy).count, 1024)
  }

  func test_does_nothing_and_does_not_crash_when_the_App_Group_is_missing() {
    let wrote = NotificationThumbStore.write(
      thumbPath: source, notificationId: id, title: "Daak", container: nil, thumbsDir: thumbs)
    XCTAssertFalse(wrote)
    NotificationThumbStore.clear(container: nil)
    NotificationThumbStore.sweep(container: nil)
    XCTAssertFalse(NotificationThumbStore.handle(
      ["id": id, "path": source], container: nil, thumbsDir: thumbs))
  }

  // The lock rule (Task 3 ruling): completeUnlessOpen. A locked device cannot
  // open the files, so the extension shows no picture on a locked screen.
  func test_the_files_have_a_protection_that_a_locked_device_cannot_read() throws {
    XCTAssertTrue(write())
    XCTAssertTrue(NotificationThumbStore.writeOptions.contains(.completeFileProtectionUnlessOpen))
    // The simulator reports no protection class (measured: nil), so the
    // attribute check runs on a device only.
    #if !targetEnvironment(simulator)
    for url in [json, copy] {
      let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
      XCTAssertEqual(attrs[.protectionKey] as? FileProtectionType, .completeUnlessOpen, url.lastPathComponent)
    }
    #endif
  }

  func test_the_extension_shows_the_picture_only_for_its_own_notification() throws {
    XCTAssertTrue(write())
    let file = try XCTUnwrap(NotificationThumbFile.decode(Data(contentsOf: json)))
    XCTAssertEqual(NotificationThumbFile.picturePath(file.path, for: id), file.path)
    XCTAssertNil(NotificationThumbFile.picturePath(file.path, for: "another"))
    // The copy name holds no part of the id.
    XCTAssertFalse(file.path.contains("share"))
    XCTAssertNotNil(file.path.range(of: "^[0-9a-f]{32}\\.jpg$", options: .regularExpression))
  }

  func test_a_second_notification_replaces_the_copy_of_the_first() throws {
    XCTAssertTrue(write())
    XCTAssertTrue(write(id: "p2"))
    let left = try FileManager.default.contentsOfDirectory(atPath: contentDir.path).sorted()
    XCTAssertEqual(left, [NotificationThumbFile.copyName(for: "p2"), DaakAppGroup.thumbName].sorted())
  }

  func test_the_written_json_holds_only_a_path_and_a_title() throws {
    // A file name as the title must not reach the App Group.
    XCTAssertTrue(write(title: "IMG_1234.jpg from Alice's iPhone"))
    let object = try JSONSerialization.jsonObject(with: Data(contentsOf: json))
    guard let dict = object as? [String: String] else { return XCTFail("thumb.json is not a string map") }
    XCTAssertEqual(dict.keys.sorted(), ["path", "title"])
    XCTAssertEqual(dict["title"], "Daak")
    guard let path = dict["path"] else { return XCTFail("no path") }
    XCTAssertFalse(path.hasPrefix("/"))
    XCTAssertFalse(path.contains("IMG_1234"))
    // The extension accepts the path that the store wrote.
    XCTAssertNotNil(ThumbPathValidator(dir: contentDir).resolve(path))

    // A generic title passes unchanged. A file URL source is accepted.
    XCTAssertTrue(write(URL(fileURLWithPath: source).absoluteString, title: "Received"))
    let again = try JSONSerialization.jsonObject(with: Data(contentsOf: json)) as? [String: String]
    XCTAssertEqual(again?["title"], "Received")
  }

  func test_write_refuses_a_source_outside_the_thumbs_dir() throws {
    let outside = root.appendingPathComponent("other/photo.jpg")
    try writeBytes(1024, to: outside)
    XCTAssertFalse(write(outside.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: json.path))
  }

  func test_clear_removes_the_file() throws {
    XCTAssertTrue(write())
    XCTAssertTrue(FileManager.default.fileExists(atPath: json.path))
    NotificationThumbStore.clear(container: container)
    XCTAssertFalse(FileManager.default.fileExists(atPath: json.path))
    let left = (try? FileManager.default.contentsOfDirectory(atPath: contentDir.path)) ?? []
    XCTAssertEqual(left, [])
  }

  func test_the_startup_sweep_deletes_a_thumbnail_older_than_1_day() throws {
    XCTAssertTrue(write())
    NotificationThumbStore.sweep(now: Date().addingTimeInterval(23 * 60 * 60), container: container)
    XCTAssertTrue(FileManager.default.fileExists(atPath: json.path))
    NotificationThumbStore.sweep(now: Date().addingTimeInterval(25 * 60 * 60), container: container)
    XCTAssertFalse(FileManager.default.fileExists(atPath: json.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: copy.path))
  }

  func test_a_post_from_the_notify_module_writes_the_store() {
    XCTAssertEqual(NotificationThumbStore.notificationName.rawValue, "dev.darshit.daak.notificationThumb")
    XCTAssertTrue(NotificationThumbStore.handle(["id": id, "path": source], container: container, thumbsDir: thumbs))
    XCTAssertTrue(FileManager.default.fileExists(atPath: copy.path))
    // A post with no path or no id writes nothing.
    XCTAssertFalse(NotificationThumbStore.handle(["id": id], container: container, thumbsDir: thumbs))
    XCTAssertFalse(NotificationThumbStore.handle(["path": source], container: container, thumbsDir: thumbs))
  }
}

final class ThumbPathValidatorTests: XCTestCase {
  private var root: URL!
  private var dir: URL!

  override func setUpWithError() throws {
    root = try tempDir("validator")
    dir = root.appendingPathComponent("notification-content", isDirectory: true)
    try writeBytes(1024, to: dir.appendingPathComponent("thumb.jpg"))
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: root)
  }

  func test_a_path_with_dot_dot_is_rejected() throws {
    try writeBytes(1024, to: root.appendingPathComponent("outside.jpg"))
    let validator = ThumbPathValidator(dir: dir)
    XCTAssertNil(validator.resolve("../outside.jpg"))
    // A `..` part is rejected also when the result stays inside the dir.
    try FileManager.default.createDirectory(
      at: dir.appendingPathComponent("sub"), withIntermediateDirectories: true)
    XCTAssertNil(validator.resolve("sub/../thumb.jpg"))
  }

  func test_an_absolute_path_is_rejected() {
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve(dir.appendingPathComponent("thumb.jpg").path))
  }

  func test_a_symlink_is_rejected() throws {
    let link = dir.appendingPathComponent("link.jpg")
    try FileManager.default.createSymbolicLink(
      at: link, withDestinationURL: dir.appendingPathComponent("thumb.jpg"))
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve("link.jpg"))
    // A symlinked directory that leaves the dir is rejected too.
    try writeBytes(1024, to: root.appendingPathComponent("elsewhere/x.jpg"))
    try FileManager.default.createSymbolicLink(
      at: dir.appendingPathComponent("away"),
      withDestinationURL: root.appendingPathComponent("elsewhere"))
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve("away/x.jpg"))
  }

  func test_a_file_over_512_KiB_is_rejected() throws {
    try writeBytes(512 * 1024 + 1, to: dir.appendingPathComponent("big.jpg"))
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve("big.jpg"))
    try writeBytes(512 * 1024, to: dir.appendingPathComponent("edge.jpg"))
    XCTAssertNotNil(ThumbPathValidator(dir: dir).resolve("edge.jpg"))
  }

  func test_a_valid_relative_path_inside_the_dir_is_accepted() throws {
    let url = ThumbPathValidator(dir: dir).resolve("thumb.jpg")
    XCTAssertNotNil(url)
    XCTAssertEqual(url?.lastPathComponent, "thumb.jpg")
    // A directory is not a regular file.
    try FileManager.default.createDirectory(
      at: dir.appendingPathComponent("folder.jpg"), withIntermediateDirectories: true)
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve("folder.jpg"))
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve(""))
    XCTAssertNil(ThumbPathValidator(dir: dir).resolve("missing.jpg"))
  }
}

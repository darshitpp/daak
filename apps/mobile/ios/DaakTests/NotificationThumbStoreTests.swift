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
    NotificationThumbStore.enabled = false
    try? FileManager.default.removeItem(at: root)
  }

  private var source: String { thumbs.appendingPathComponent("0123456789abcdef0123456789abcdef.jpg").path }
  private var contentDir: URL { container.appendingPathComponent(DaakAppGroup.notificationContentDir) }
  private var json: URL { contentDir.appendingPathComponent(DaakAppGroup.thumbName) }

  func test_the_store_is_off_by_default() {
    XCTAssertFalse(NotificationThumbStore.enabled)
    let wrote = NotificationThumbStore.write(
      thumbPath: source, title: "Daak", container: container, thumbsDir: thumbs)
    XCTAssertFalse(wrote)
    XCTAssertFalse(FileManager.default.fileExists(atPath: contentDir.path))
  }

  func test_write_does_nothing_when_the_App_Group_is_unavailable() {
    NotificationThumbStore.enabled = true
    let wrote = NotificationThumbStore.write(
      thumbPath: source, title: "Daak", container: nil, thumbsDir: thumbs)
    XCTAssertFalse(wrote)
  }

  func test_the_written_json_holds_only_a_path_and_a_title() throws {
    NotificationThumbStore.enabled = true
    // A file name as the title must not reach the App Group.
    XCTAssertTrue(NotificationThumbStore.write(
      thumbPath: source, title: "IMG_1234.jpg from Alice's iPhone",
      container: container, thumbsDir: thumbs))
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
    XCTAssertTrue(NotificationThumbStore.write(
      thumbPath: URL(fileURLWithPath: source).absoluteString, title: "Received",
      container: container, thumbsDir: thumbs))
    let again = try JSONSerialization.jsonObject(with: Data(contentsOf: json)) as? [String: String]
    XCTAssertEqual(again?["title"], "Received")
  }

  func test_write_refuses_a_source_outside_the_thumbs_dir() throws {
    NotificationThumbStore.enabled = true
    let outside = root.appendingPathComponent("other/photo.jpg")
    try writeBytes(1024, to: outside)
    XCTAssertFalse(NotificationThumbStore.write(
      thumbPath: outside.path, title: "Daak", container: container, thumbsDir: thumbs))
    XCTAssertFalse(FileManager.default.fileExists(atPath: json.path))
  }

  func test_clear_removes_the_file() throws {
    NotificationThumbStore.enabled = true
    XCTAssertTrue(NotificationThumbStore.write(
      thumbPath: source, title: "Daak", container: container, thumbsDir: thumbs))
    XCTAssertTrue(FileManager.default.fileExists(atPath: json.path))
    NotificationThumbStore.clear(container: container)
    XCTAssertFalse(FileManager.default.fileExists(atPath: json.path))
    let left = (try? FileManager.default.contentsOfDirectory(atPath: contentDir.path)) ?? []
    XCTAssertEqual(left, [])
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

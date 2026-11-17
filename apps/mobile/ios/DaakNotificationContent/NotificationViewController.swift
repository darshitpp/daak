import ImageIO
import UIKit
import UserNotifications
import UserNotificationsUI

/// The expanded view of a `daak.received` notification. iOS shows it only when
/// the user long-presses or pulls the notification. The lock screen keeps the
/// generic text of the app.
///
/// It shows a thumbnail ONLY when the app wrote one to the App Group for THIS
/// notification (`NotificationThumbStore`, always on). The app writes the
/// files with the protection `completeUnlessOpen`, so a locked device cannot
/// read them and shows no picture. Any failure shows the generic title and no
/// image. The view never reads a file name or a device name.
final class NotificationViewController: UIViewController, UNNotificationContentExtension {
  private let titleLabel = UILabel()
  private let imageView = UIImageView()

  override func viewDidLoad() {
    super.viewDidLoad()
    titleLabel.text = NotificationThumbFile.defaultTitle
    titleLabel.font = .preferredFont(forTextStyle: .headline)
    titleLabel.textAlignment = .center
    imageView.contentMode = .scaleAspectFit
    imageView.isHidden = true
    let stack = UIStackView(arrangedSubviews: [titleLabel, imageView])
    stack.axis = .vertical
    stack.spacing = 8
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 12),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
      stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 12),
      stack.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -12),
      imageView.heightAnchor.constraint(lessThanOrEqualToConstant: CGFloat(NotificationThumbLoader.maxSide)),
    ])
  }

  func didReceive(_ notification: UNNotification) {
    let shown = NotificationThumbLoader.load(for: notification.request.identifier)
    titleLabel.text = shown?.title ?? NotificationThumbFile.defaultTitle
    imageView.image = shown?.image
    imageView.isHidden = shown?.image == nil
  }
}

/// Reads `thumb.json` and its thumbnail from the App Group. The same decode
/// rules as the app thumbnail code (DaakThumb in modules/rn-share): the
/// platform decoder only, the pixel count from the header first, a 64 MP cap,
/// and a downsampled decode.
enum NotificationThumbLoader {
  static let maxPixels = 64_000_000
  static let maxSide = 256
  private static let imageTypes: Set<String> = ["public.jpeg", "public.png"]

  /// nil when the App Group or `thumb.json` is not there, or when the device
  /// is locked (the file protection refuses the read). `image` is nil when the
  /// thumbnail fails a check or belongs to another notification.
  static func load(for id: String) -> (title: String, image: UIImage?)? {
    guard let container = DaakAppGroup.containerURL() else { return nil }
    let dir = container.appendingPathComponent(DaakAppGroup.notificationContentDir, isDirectory: true)
    let validator = ThumbPathValidator(dir: dir)
    // The JSON file passes the same checks: no symlink, a regular file, a cap.
    guard let json = validator.resolve(DaakAppGroup.thumbName),
          let data = try? Data(contentsOf: json),
          let file = NotificationThumbFile.decode(data)
    else { return nil }
    let image = NotificationThumbFile.picturePath(file.path, for: id)
      .flatMap(validator.resolve).flatMap(decode)
    return (file.title, image.map { UIImage(cgImage: $0) })
  }

  static func decode(_ url: URL) -> CGImage? {
    let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url as CFURL, noCache),
          let type = CGImageSourceGetType(source) as String?,
          imageTypes.contains(type),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, noCache) as? [CFString: Any],
          let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
          let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
          w > 0, h > 0, w * h <= maxPixels
    else { return nil }
    let opts: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceThumbnailMaxPixelSize: maxSide,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary)
  }
}

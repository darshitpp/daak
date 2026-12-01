This release adds previews and albums. A photo or a video shows a thumbnail. You can send a whole album. A send keeps trying for 30 minutes when a device is away.

## Android

**New**
- A photo or a video shows a thumbnail in the thread. A tap opens a larger view.
- Photos or Videos opens an album screen with the cover of each album. Choose an album and press Add album. The album waits in the message box as one chip, for example `Holiday · 120 items`. A tap on the chip opens a list of the items. The list has a Remove button and a Send button. One album waits at a time. A second pick replaces it. The Send button sends the album after the files and the note.
- A choice of more than 3 files shows one "N files" chip. A tap opens a list with a thumbnail for each item. You can remove one item from the list.
- A chip for 3 files or fewer shows a thumbnail too. Only the × removes the chip.
- A folder review sheet lists the files of the folder as a tree.
- The send notification shows a clear title, Sending or Receiving.

**Changed**
- A send retries every 2 s. It stops 30 minutes after the first try. Before, it stopped after 100 tries. A tap on Retry starts a new 30 minutes.
- A received file with a name that exists gets the name `name-1.ext`, then `name-2.ext`. Before, Android added ` (1)` after the extension.
- The app keeps the status of a device live on every screen. It reads the status again every 5 s when a read fails.

**Fixed**
- The send service starts again after a stop.

## iOS

**New**
- Photos or Videos opens the album screen and the system photo picker. The album screen, the chips, the thumbnails and the review list are the same as on Android.
- Files or Folders is one picker for both. It copies each pick before it sends.
- The album screen mentions iCloud only on iOS. A photo that is only in iCloud can be skipped.

**Changed**
- The retry rule and the live device status are the same as on Android.

## macOS

**New**
- The Add button opens a menu next to the button. It has Photos or Videos, and Files or Folders.
- A photo or a video shows a thumbnail. The folder review has a Remove button and a Send button.
- A choice of more than 3 files shows one "N files" chip.

**Changed**
- The retry rule and the live device status are the same as on Android.

## Update both devices

0.1.6 and 0.1.7 use the same protocol version, so they still connect.

## Known limits

- The macOS app is not notarized. Run `xattr -dr com.apple.quarantine /Applications/Daak.app` once.
- The iOS app is not signed. You sign it with a free Apple ID, and that profile lasts 7 days.
- The iOS app from this release has no Live Activity and no notification content extension. A free Apple ID cannot sign them.
- Albums are on Android and iOS. macOS has no album screen.
- On iOS, the report text shows the device type (iPhone or iPad), not the model.

**Full Changelog**: https://github.com/darshitpp/daak/compare/v0.1.6...v0.1.7

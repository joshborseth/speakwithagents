// Prints the CoreGraphics window number of a process's largest normal window, for
// `screencapture -l <id>`. Prints nothing and exits 1 when the process has no such window.
//
//   xcrun swiftc -O window-id.swift -o window-id && ./window-id <pid>
//
// Owner PID, layer and bounds are listed without Screen Recording permission, so this works
// even where window titles are hidden.

import CoreGraphics
import Foundation

guard CommandLine.arguments.count == 2, let pid = Int(CommandLine.arguments[1]) else {
  FileHandle.standardError.write(Data("usage: window-id <pid>\n".utf8))
  exit(2)
}

let options: CGWindowListOption = [.optionAll, .excludeDesktopElements]
let windows = (CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]) ?? []

var best: (id: Int, area: Double)?
for window in windows {
  guard
    (window[kCGWindowOwnerPID as String] as? Int) == pid,
    (window[kCGWindowLayer as String] as? Int) == 0,
    let id = window[kCGWindowNumber as String] as? Int,
    let bounds = window[kCGWindowBounds as String] as? [String: Any],
    let width = (bounds["Width"] as? NSNumber)?.doubleValue,
    let height = (bounds["Height"] as? NSNumber)?.doubleValue,
    width >= 200, height >= 200
  else { continue }
  let onScreen = (window[kCGWindowIsOnscreen as String] as? Bool) ?? false
  // Prefer on-screen windows; among them the largest.
  let area = width * height * (onScreen ? 1 : 0.001)
  if best == nil || area > best!.area {
    best = (id, area)
  }
}

guard let found = best else { exit(1) }
print(found.id)

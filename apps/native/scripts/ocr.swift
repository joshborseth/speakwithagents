// Prints the text Apple's Vision framework recognizes in an image, one line per text
// observation, for the end-to-end test's screenshot checks (lib/gateway-e2e.sh).
//
//   xcrun swiftc -O ocr.swift -o ocr && ./ocr <image.png>
//
// Exits 1 when the image cannot be read or recognition fails.

import CoreGraphics
import Foundation
import ImageIO
import Vision

guard CommandLine.arguments.count == 2 else {
  FileHandle.standardError.write(Data("usage: ocr <image>\n".utf8))
  exit(2)
}

let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else {
  FileHandle.standardError.write(Data("cannot read \(url.path)\n".utf8))
  exit(1)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
do {
  try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
} catch {
  FileHandle.standardError.write(Data("recognition failed: \(error.localizedDescription)\n".utf8))
  exit(1)
}
for observation in request.results ?? [] {
  if let text = observation.topCandidates(1).first?.string {
    print(text)
  }
}

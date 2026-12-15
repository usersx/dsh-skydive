import CoreGraphics
import CoreText
import Foundation
import ImageIO

// Render the exercise without reading any window or connecting to the desktop.
let ctx = CGContext(data: nil, width: 640, height: 320, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
ctx.fill(CGRect(x: 0, y: 0, width: 640, height: 320))
ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
let text = NSAttributedString(string: "123 × 789", attributes: [
    NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 90, nil)
])
ctx.textPosition = CGPoint(x: 98, y: 127)
CTLineDraw(CTLineCreateWithAttributedString(text), ctx)
let buffer = NSMutableData()
let dest = CGImageDestinationCreateWithData(buffer, "public.jpeg" as CFString, 1, nil)!
CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
guard CGImageDestinationFinalize(dest) else { exit(1) }
FileHandle.standardOutput.write(buffer as Data)

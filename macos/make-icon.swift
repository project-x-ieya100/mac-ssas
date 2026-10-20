import AppKit
import Foundation

let destination = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
func render(_ size: Int, _ name: String) throws {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = context
    let s = CGFloat(size), margin = s * 0.06
    NSColor(calibratedRed: 0.09, green: 0.40, blue: 0.31, alpha: 1).setFill()
    NSBezierPath(roundedRect: NSRect(x: margin, y: margin, width: s-2*margin, height: s-2*margin), xRadius: s*0.19, yRadius: s*0.19).fill()
    let path = NSBezierPath(); path.lineWidth = s*0.052; path.lineCapStyle = .round
    for angle in [CGFloat(90), 30, -30] {
        let r = angle * .pi / 180, dx = cos(r)*s*0.29, dy = sin(r)*s*0.29
        path.move(to: NSPoint(x: s/2-dx, y: s/2-dy)); path.line(to: NSPoint(x: s/2+dx, y: s/2+dy))
    }
    NSColor.white.setStroke(); path.stroke()
    NSGraphicsContext.restoreGraphicsState()
    try rep.representation(using: .png, properties: [:])!.write(to: destination.appendingPathComponent(name))
}
for size in [16, 32, 128, 256, 512] {
    try render(size, "icon_\(size)x\(size).png")
    try render(size*2, "icon_\(size)x\(size)@2x.png")
}

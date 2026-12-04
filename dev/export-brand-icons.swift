#!/usr/bin/env swift
// Run from the repository root: swift dev/export-brand-icons.swift
import AppKit
import Foundation

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let fileManager = FileManager.default

func color(_ rgb: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255,
            green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: 1)
}

enum Tile {
    case desktop, mobile, favicon, kit
}

func drawIcon(_ tile: Tile, size: Int, to url: URL) throws {
    let opaque = tile == .mobile
    let alpha = !opaque
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let alphaInfo: CGImageAlphaInfo = alpha ? .premultipliedLast : .noneSkipLast
    let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                            bytesPerRow: 0, space: colorSpace, bitmapInfo: alphaInfo.rawValue)!
    let scale = CGFloat(size) / 1024
    context.scaleBy(x: scale, y: scale)
    let background = tile == .kit ? color(0xD8F476) : color(0x3B44EC)
    let foreground = tile == .kit ? color(0x23236E) : color(0xF7F5EB)

    let inset: CGFloat = tile == .desktop ? 90 : 0
    let box = CGRect(x: inset, y: inset, width: 1024 - inset * 2, height: 1024 - inset * 2)
    let corner: CGFloat = tile == .mobile ? 0 : tile == .desktop ? 192 : 238
    let tilePath = CGPath(roundedRect: box, cornerWidth: corner, cornerHeight: corner, transform: nil)
    if tile == .desktop {
        let shadow = CGRect(x: 84, y: 68, width: 856, height: 836)
        context.setFillColor(NSColor(srgbRed: 0.10, green: 0.12, blue: 0.35, alpha: 0.23).cgColor)
        context.addPath(CGPath(roundedRect: shadow, cornerWidth: 196, cornerHeight: 196, transform: nil))
        context.fillPath()
    }
    context.addPath(tilePath)
    context.setFillColor(background.cgColor)
    context.fillPath()

    // Three seats face each other. The empty center remains legible at 16 points.
    let markScale: CGFloat = tile == .desktop ? 0.86 : 1
    context.translateBy(x: 512 * (1 - markScale), y: 512 * (1 - markScale))
    context.scaleBy(x: markScale, y: markScale)
    if tile == .kit {
        context.setFillColor(foreground.cgColor)
        context.fillEllipse(in: CGRect(x: 290, y: 490, width: 150, height: 150))
        context.fillEllipse(in: CGRect(x: 584, y: 490, width: 150, height: 150))
        let smile = CGMutablePath()
        smile.move(to: CGPoint(x: 392, y: 413))
        smile.addQuadCurve(to: CGPoint(x: 632, y: 413), control: CGPoint(x: 512, y: 259))
        context.addPath(smile)
        context.setStrokeColor(foreground.cgColor)
        context.setLineWidth(46)
        context.setLineCap(.round)
        context.strokePath()
    } else {
        context.setFillColor(color(0xCAD1FF).cgColor)
        context.fillEllipse(in: CGRect(x: 218, y: 318, width: 251, height: 251))
        context.setFillColor(color(0xD8F476).cgColor)
        context.fillEllipse(in: CGRect(x: 555, y: 318, width: 251, height: 251))
        context.setFillColor(foreground.cgColor)
        context.fillEllipse(in: CGRect(x: 381, y: 523, width: 262, height: 262))
    }

    let image = NSBitmapImageRep(cgImage: context.makeImage()!)
    guard let png = image.representation(using: .png, properties: [:]) else {
        fatalError("Cannot encode brand PNG.")
    }
    try png.write(to: url, options: .atomic)
}

let exports: [(Tile, Int, String)] = [
    (.desktop, 1024, "apps/desktop/resources/icon.png"),
    (.mobile, 1024, "apps/ios/Assets.xcassets/AppIcon.appiconset/PileIn.png"),
    (.mobile, 1024, "apps/mobile/assets/icon.png"),
    (.favicon, 48, "apps/mobile/assets/favicon.png"),
    (.favicon, 72, "packages/brand/assets/pile-in-favicon.png"),
    (.mobile, 256, "packages/brand/assets/pile-in.png"),
    (.kit, 256, "packages/brand/assets/kit.png"),
    (.kit, 256, "apps/ios/Assets.xcassets/Roomie.imageset/Roomie.png"),
    (.favicon, 256, "apps/ios/Assets.xcassets/PileInMark.imageset/PileInMark.png"),
]
for (tile, size, path) in exports {
    try drawIcon(tile, size: size, to: root.appendingPathComponent(path))
}

let iconset = fileManager.temporaryDirectory.appendingPathComponent("pile-in-\(UUID().uuidString).iconset")
try fileManager.createDirectory(at: iconset, withIntermediateDirectories: false)
defer { try? fileManager.removeItem(at: iconset) }
for points in [16, 32, 128, 256, 512] {
    try drawIcon(.desktop, size: points, to: iconset.appendingPathComponent("icon_\(points)x\(points).png"))
    try drawIcon(.desktop, size: points * 2, to: iconset.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}
let pack = Process()
pack.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
pack.arguments = ["-c", "icns", iconset.path, "-o", root.appendingPathComponent("apps/desktop/resources/icon.icns").path]
try pack.run()
pack.waitUntilExit()
if pack.terminationStatus != 0 { exit(pack.terminationStatus) }

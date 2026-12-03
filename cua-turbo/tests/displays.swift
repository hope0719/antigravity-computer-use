// 显示器几何探测器：输出 JSON，供测试台与 server 诊断共用。
// 编译：swiftc -O displays.swift -o displays
import AppKit
import CoreGraphics

func pixelSize(_ id: CGDirectDisplayID) -> (Int, Int) {
    // 用当前 display mode 取真实像素尺寸（Retina 下是逻辑点的 2 倍）
    if let mode = CGDisplayCopyDisplayMode(id) {
        return (mode.pixelWidth, mode.pixelHeight)
    }
    return (CGDisplayPixelsWide(id), CGDisplayPixelsHigh(id))
}

var out: [String: Any] = [:]
var list: [[String: Any]] = []

let ns = NSScreen.screens
for (i, s) in ns.enumerated() {
    let f = s.frame
    let num = (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    let (pw, ph) = num != 0 ? pixelSize(num) : (0, 0)
    list.append([
        "index": i,
        "name": s.localizedName,
        "x": Int(f.origin.x),
        "y": Int(f.origin.y),
        "w": Int(f.width),
        "h": Int(f.height),
        "pixel_w": pw,
        "pixel_h": ph,
        "scale": Double(s.backingScaleFactor),
        "main": s == NSScreen.main,
        "display_id": num,
    ])
}

// 全局桌面包围盒（多屏合并后的坐标系范围）
var union = CGRect.null
for s in ns { union = union.union(s.frame) }

out["count"] = ns.count
out["screens"] = list
out["union"] = [
    "x": Int(union.origin.x), "y": Int(union.origin.y),
    "w": Int(union.width), "h": Int(union.height),
]
out["has_negative_origin"] = ns.contains { $0.frame.origin.x < 0 || $0.frame.origin.y < 0 }
out["mixed_scale"] = Set(ns.map { $0.backingScaleFactor }).count > 1

let data = try! JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys])
print(String(data: data, encoding: .utf8)!)

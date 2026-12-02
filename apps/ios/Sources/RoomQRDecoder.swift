import CoreImage
import Foundation
import Vision

enum RoomQRDecoder {
    enum ScanError: LocalizedError {
        case unreadable, multipleCodes, oversized

        var errorDescription: String? {
            switch self {
            case .unreadable: String(localized: "No QR code found in this photo.")
            case .multipleCodes: String(localized: "Select a photo with one QR code.")
            case .oversized: String(localized: "This photo is too large to scan.")
            }
        }
    }

    static func decode(_ data: Data) throws -> String {
        guard data.count <= 12 * 1024 * 1024 else { throw ScanError.oversized }
        let values = try payloads(in: data)
        guard values.count <= 1 else { throw ScanError.multipleCodes }
        guard let value = values.first, !value.isEmpty, value.utf8.count <= 4096 else { throw ScanError.unreadable }
        return value
    }

    private static func payloads(in data: Data) throws -> [String] {
        let request = VNDetectBarcodesRequest()
        request.symbologies = [.qr]
        do {
            try VNImageRequestHandler(data: data).perform([request])
            return (request.results ?? []).compactMap(\.payloadStringValue)
        } catch {
            guard let image = CIImage(data: data, options: [.applyOrientationProperty: true]),
                  let detector = CIDetector(ofType: CIDetectorTypeQRCode,
                                            context: CIContext(options: [.useSoftwareRenderer: true]),
                                            options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]) else {
                throw ScanError.unreadable
            }
            return detector.features(in: image).compactMap { ($0 as? CIQRCodeFeature)?.messageString }
        }
    }
}

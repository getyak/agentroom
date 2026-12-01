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
        let request = VNDetectBarcodesRequest()
        request.symbologies = [.qr]
        try VNImageRequestHandler(data: data).perform([request])
        let values = Set((request.results ?? []).compactMap(\.payloadStringValue))
        guard values.count <= 1 else { throw ScanError.multipleCodes }
        guard let value = values.first, !value.isEmpty, value.utf8.count <= 4096 else { throw ScanError.unreadable }
        return value
    }
}
